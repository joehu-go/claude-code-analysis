# Claude Code 权限系统设计分析

> 本文档基于 TypeScript 源码分析，将代码示例改写为 Go 实现以便于理解核心逻辑。

---

## 1. 架构概览

权限系统位于 `utils/permissions/`，核心入口为 `permissions.ts` 中的 `hasPermissionsToUseTool`。

```
hasPermissionsToUseTool(tool, input, context)
    │
    ├─ 1a. 工具级 DENY 规则？ ─────────────→ DENY（立即返回）
    │
    ├─ 1b. 工具级 ASK 规则？
    │       └─（沙箱自动允许除外）────────→ ASK（触发提示）
    │
    ├─ 1c. tool.checkPermissions(input) ────→ 子命令级检查
    │       （如 Bash 的 shellRuleMatching）
    │
    ├─ 1d. 工具实现返回拒绝？──────────────→ DENY（立即返回）
    │
    ├─ 1e. tool.requiresUserInteraction()？──→ ASK（即使在 bypass 模式）
    │
    ├─ 1f. 内容级 ASK 规则？───────────────→ ASK（尊重用户显式配置）
    │
    ├─ 1g. 安全检查（.git/.claude/.vscode）？→ ASK（bypass 模式也无法跳过）
    │
    ├─ 2a. 模式为 bypassPermissions？──────→ ALLOW（跳过剩余检查）
    │
    ├─ 2b. 工具级 ALLOW 规则？─────────────→ ALLOW（整个工具类）
    │
    └─ 3. 默认流程 ───────────────────────→ ASK
```

### 模块职责

| 文件 | 职责 |
|------|------|
| `permissions.ts` | 核心入口，`hasPermissionsToUseTool` 编排所有决策 |
| `permissionSetup.ts` | 上下文初始化、模式转换、自动模式门控检查 |
| `yoloClassifier.ts` | 自动模式 AI 分类器，双阶段 XML 分类 |
| `shellRuleMatching.ts` | Shell 命令精确/前缀/通配符匹配 |
| `pathValidation.ts` | 路径安全验证（UNC、shell 展开语法、glob） |
| `filesystem.ts` | 路径级权限检查、危险文件检测、路径归一化 |
| `dangerousPatterns.ts` | Bash/PowerShell 危险模式列表 |
| `shadowedRuleDetection.ts` | 规则冲突检测（被遮蔽规则） |
| `permissionsLoader.ts` | 从 JSON 配置文件加载规则 |
| `permissionRuleParser.ts` | 规则字符串解析 `Bash(npm:*)` → 结构体 |
| `bypassPermissionsKillswitch.ts` | Statsig 远程禁用 bypass 模式 |
| `denialTracking.ts` | 拒绝追踪与熔断器 |

---

## 2. 权限模式

定义在 `PermissionMode.ts`：

```go
// PermissionMode 权限模式
type PermissionMode int

const (
    ModeDefault        PermissionMode = iota // 标准模式
    ModeAcceptEdits                          // 编辑模式
    ModePlan                                // 计划模式
    ModeBypassPermissions                    // YOLO 模式（全部放行）
    ModeDontAsk                             // 硬拒绝模式
    ModeAuto                                // AI 分类模式（ANT专有）
)

// IsExternal 返回是否为外部用户可用的模式
func (m PermissionMode) IsExternal() bool {
    return m == ModeDefault || m == ModeAcceptEdits || m == ModePlan || m == ModeDontAsk
}

// IsANTOnly 返回是否为 ANT 内部专有模式
func (m PermissionMode) IsANTOnly() bool {
    return m == ModeBypassPermissions || m == ModeAuto
}
```

### 模式行为对比

| 模式 | 自动批准 | 分类器 | 用户提示 | 安全检查 |
|------|---------|--------|---------|---------|
| `default` | 无 | 无 | 所有未知操作 | 强制执行 |
| `acceptEdits` | CWD 内写入 | 无 | CWD 外操作 | 强制执行 |
| `bypassPermissions` | **全部** | 无 | **从不** | 强制执行 |
| `dontAsk` | 无 | 无 | **从不** | 强制执行 |
| `auto` | 分类器批准的操作 | YOLO 分类器 | 仅分类器阻止时 | 强制执行 |

> **安全约束**：`bypassPermissions` 和 `auto` 模式为 ANT 专有，外部用户无法访问。`isExternalPermissionMode()` 强制执行此约束。

---

## 3. 核心数据结构

### 3.1 PermissionRule

```go
// PermissionRuleSource 规则来源
type PermissionRuleSource string

const (
    SourceUserSettings   PermissionRuleSource = "userSettings"
    SourceProjectSettings PermissionRuleSource = "projectSettings"
    SourceLocalSettings  PermissionRuleSource = "localSettings"
    SourceCLIArg         PermissionRuleSource = "cliArg"
    SourceSession       PermissionRuleSource = "session"
    SourceCommand       PermissionRuleSource = "command"
    SourcePolicySettings PermissionRuleSource = "policySettings"
    SourceFlagSettings   PermissionRuleSource = "flagSettings"
)

// PermissionBehavior 规则行为
type PermissionBehavior string

const (
    BehaviorAllow PermissionBehavior = "allow"
    BehaviorDeny  PermissionBehavior = "deny"
    BehaviorAsk   PermissionBehavior = "ask"
)

// PermissionRuleValue 规则值
type PermissionRuleValue struct {
    ToolName    string // 工具名，如 "Bash", "Read", "Edit"
    RuleContent string // 规则内容，如 "npm install"，nil 表示工具级
}

// PermissionRule 权限规则
type PermissionRule struct {
    Source       PermissionRuleSource
    RuleBehavior PermissionBehavior
    RuleValue    PermissionRuleValue
}
```

### 3.2 PermissionResult

```go
// PermissionResult 权限决策结果（联合类型）
type PermissionResult struct {
    Behavior PermissionResultBehavior `json:"behavior"`

    // allow 时可选
    UpdatedInput    map[string]any    `json:"updatedInput,omitempty"`
    DecisionReason  *DecisionReason   `json:"decisionReason,omitempty"`

    // deny/ask 时必填
    Message      string               `json:"message,omitempty"`
    Suggestions  []PermissionUpdate   `json:"suggestions,omitempty"`
}

type PermissionResultBehavior string

const (
    ResultAllow      PermissionResultBehavior = "allow"
    ResultDeny       PermissionResultBehavior = "deny"
    ResultAsk        PermissionResultBehavior = "ask"
    ResultPassthrough PermissionResultBehavior = "passthrough"
)

// DecisionReason 决策原因（联合类型）
type DecisionReason struct {
    // rule 类型
    Rule *PermissionRule `json:"rule,omitempty"`

    // mode 类型
    Mode *PermissionMode `json:"mode,omitempty"`

    // classifier 类型
    Classifier *ClassifierReason `json:"classifier,omitempty"`

    // hook 类型
    Hook *HookReason `json:"hook,omitempty"`

    // safetyCheck 类型
    SafetyCheck *SafetyCheckReason `json:"safetyCheck,omitempty"`

    // workingDir 类型
    WorkingDir *WorkingDirReason `json:"workingDir,omitempty"`

    // other 类型
    Other *OtherReason `json:"other,omitempty"`
}

type ClassifierReason struct {
    Classifier string `json:"classifier"`
    Reason     string `json:"reason"`
}

type SafetyCheckReason struct {
    Reason              string `json:"reason"`
    ClassifierApprovable bool   `json:"classifierApprovable"`
}

type WorkingDirReason struct {
    Reason string `json:"reason"`
}

type HookReason struct {
    HookName string `json:"hookName"`
    Reason   string `json:"reason,omitempty"`
}

type OtherReason struct {
    Reason string `json:"reason"`
}
```

### 3.3 PermissionUpdate

```go
// PermissionUpdateDestination 更新目标
type PermissionUpdateDestination string

const (
    DestUserSettings   PermissionUpdateDestination = "userSettings"
    DestProjectSettings PermissionUpdateDestination = "projectSettings"
    DestLocalSettings  PermissionUpdateDestination = "localSettings"
    DestSession       PermissionUpdateDestination = "session"
    DestCLIArg        PermissionUpdateDestination = "cliArg"
)

// PermissionUpdate 权限更新操作（联合类型）
type PermissionUpdate interface{ isPermissionUpdate() }

type AddRules struct {
    Rules       []PermissionRuleValue    `json:"rules"`
    Behavior    PermissionBehavior       `json:"behavior"`
    Destination PermissionUpdateDestination `json:"destination"`
}

type ReplaceRules struct {
    Rules       []PermissionRuleValue    `json:"rules"`
    Behavior    PermissionBehavior       `json:"behavior"`
    Destination PermissionUpdateDestination `json:"destination"`
}

type RemoveRules struct {
    Rules       []PermissionRuleValue    `json:"rules"`
    Behavior    PermissionBehavior       `json:"behavior"`
    Destination PermissionUpdateDestination `json:"destination"`
}

type SetMode struct {
    Mode        PermissionMode           `json:"mode"`
    Destination PermissionUpdateDestination `json:"destination"`
}

type AddDirectories struct {
    Directories []string                 `json:"directories"`
    Destination PermissionUpdateDestination `json:"destination"`
}

type RemoveDirectories struct {
    Directories []string                 `json:"directories"`
    Destination PermissionUpdateDestination `json:"destination"`
}
```

---

## 4. 核心决策流程

### 4.1 权限检查入口

```go
// HasPermissionsToUseTool 权限检查主入口
func HasPermissionsToUseTool(
    tool Tool,
    input map[string]any,
    context *PermissionContext,
) PermissionResult {
    result := hasPermissionsToUseToolInner(tool, input, context)

    // Auto 模式特殊处理：路由到分类器
    if result.Behavior == ResultAsk && context.Mode == ModeAuto {
        return handleAutoModeClassification(tool, input, context)
    }

    return result
}

// hasPermissionsToUseToolInner 核心决策流程
func hasPermissionsToUseToolInner(
    tool Tool,
    input map[string]any,
    context *PermissionContext,
) PermissionResult {
    toolName := tool.Name()

    // ===== 阶段 1：逐层检查 =====

    // 1a. 工具级 DENY 规则？
    if rule, ok := matchToolRule(toolName, nil, BehaviorDeny, context); ok {
        return &PermissionResult{
            Behavior:     ResultDeny,
            Message:      fmt.Sprintf("Tool %s is explicitly denied", toolName),
            DecisionReason: &DecisionReason{Rule: rule},
        }
    }

    // 1b. 工具级 ASK 规则？（沙箱自动允许除外）
    if rule, ok := matchToolRule(toolName, nil, BehaviorAsk, context); ok {
        if !context.SandboxAutoAllow {
            return &PermissionResult{
                Behavior:     ResultAsk,
                Message:      fmt.Sprintf("Tool %s requires confirmation", toolName),
                DecisionReason: &DecisionReason{Rule: rule},
            }
        }
    }

    // 1c. 子命令级检查（如 Bash 的 shell 规则匹配）
    if subResult := tool.CheckPermissions(input, context); subResult != nil {
        return *subResult
    }

    // 1d. 工具实现拒绝？
    if tool.IsDenied(input) {
        return &PermissionResult{
            Behavior: ResultDeny,
            Message:  "Tool implementation denied this operation",
        }
    }

    // 1e. 需要用户交互？
    if tool.RequiresUserInteraction() {
        return &PermissionResult{
            Behavior:     ResultAsk,
            Message:      "This operation requires user interaction",
        }
    }

    // 1f. 内容级 ASK 规则？
    if rule, ok := matchContentRule(toolName, input, BehaviorAsk, context); ok {
        return &PermissionResult{
            Behavior:     ResultAsk,
            Message:      fmt.Sprintf("Content matches ask rule for %s", toolName),
            DecisionReason: &DecisionReason{Rule: rule},
        }
    }

    // 1g. 安全检查（bypass 模式也无法跳过）
    if safetyResult := checkSafetyChecks(tool, input, context); safetyResult != nil {
        if !safetyResult.Safe {
            // classifierApprovable=false 的检查即使在 auto 模式也不能分类器批准
            if !safetyResult.ClassifierApprovable {
                if context.Headless {
                    return &PermissionResult{
                        Behavior: ResultDeny,
                        Message:  safetyResult.Reason,
                    }
                }
            }
            return &PermissionResult{
                Behavior:     ResultAsk,
                Message:      safetyResult.Reason,
                DecisionReason: &DecisionReason{
                    SafetyCheck: &SafetyCheckReason{
                        Reason:              safetyResult.Reason,
                        ClassifierApprovable: safetyResult.ClassifierApprovable,
                    },
                },
            }
        }
    }

    // ===== 阶段 2：模式与允许规则 =====

    // 2a. bypassPermissions 模式？
    if context.Mode == ModeBypassPermissions {
        return &PermissionResult{
            Behavior:     ResultAllow,
            DecisionReason: &DecisionReason{Mode: &context.Mode},
        }
    }

    // 2b. 工具级 ALLOW 规则？
    if rule, ok := matchToolRule(toolName, nil, BehaviorAllow, context); ok {
        return &PermissionResult{
            Behavior:     ResultAllow,
            DecisionReason: &DecisionReason{Rule: rule},
        }
    }

    // 3. 默认流程
    return &PermissionResult{
        Behavior:     ResultAsk,
        Message:      fmt.Sprintf("No rule matched for %s, asking user", toolName),
    }
}
```

### 4.2 Shell 命令规则匹配

支持三种匹配模式：

```go
// ShellPermissionRule Shell 权限规则
type ShellPermissionRule interface{ isShellPermissionRule() }

type ExactShellRule struct {
    Command string
}

type PrefixShellRule struct {
    Prefix string // 格式如 "npm:*"
}

type WildcardShellRule struct {
    Pattern string // 格式如 "python*" 或 "python -e *"
}

// matchShellCommand 匹配 shell 命令
func MatchShellCommand(cmd string, rules []ShellPermissionRule) (ShellPermissionRule, bool) {
    for _, rule := range rules {
        switch r := rule.(type) {
        case ExactShellRule:
            if cmd == r.Command {
                return r, true
            }
        case PrefixShellRule:
            // 前缀匹配：npm:* 匹配 npm install, npm ci
            prefix := strings.TrimSuffix(r.Prefix, ":*")
            if strings.HasPrefix(cmd, prefix+":") || cmd == prefix {
                return r, true
            }
        case WildcardShellRule:
            if matchWildcard(cmd, r.Pattern) {
                return r, true
            }
        }
    }
    return nil, false
}

// matchWildcard 通配符匹配
// 模式 "python*" 匹配 "python", "python3", "python -e 'print(1)'"
// 模式 "python *" 匹配 "python script.py" 但不匹配 "python"
func matchWildcard(cmd, pattern string) bool {
    // 处理转义的 \* 和 \\
    escapedPattern := strings.ReplaceAll(pattern, "\\*", "\x00")
    escapedCmd := cmd

    // 简单的 glob 匹配
    parts := strings.Split(escapedPattern, "*")
    if len(parts) == 1 {
        return cmd == pattern
    }

    idx := 0
    for _, part := range parts {
        if part == "" {
            continue
        }
        pos := strings.Index(escapedCmd[idx:], part)
        if pos == -1 {
            return false
        }
        idx += pos + len(part)
    }

    // 检查尾部
    if strings.HasSuffix(escapedPattern, "*") && !strings.HasSuffix(escapedPattern, "\\*") {
        // 通配符在尾部，命令可以更长
        return true
    }

    return idx == len(escapedCmd)
}
```

### 4.3 规则解析

```go
// ParsePermissionRule 解析规则字符串
// 格式: "Bash(npm:*)", "Read(/path/to/file)", "Edit"
func ParsePermissionRule(ruleStr string) (*PermissionRuleValue, error) {
    // 匹配 ToolName(content) 格式
    match := regexp.MustCompile(`^(\w+)\((.*)\)$`).FindStringSubmatch(ruleStr)
    if match == nil {
        // 无括号，返回工具名，规则内容为空（工具级）
        return &PermissionRuleValue{
            ToolName: ruleStr,
        }, nil
    }

    toolName := match[1]
    ruleContent := match[2]

    return &PermissionRuleValue{
        ToolName:    toolName,
        RuleContent: ruleContent,
    }, nil
}

// ParseShellRule 解析 Shell 规则
// 格式: "npm:*" (前缀), "npm install" (精确), "python*" (通配符)
func ParseShellRule(ruleContent string) ShellPermissionRule {
    if strings.Contains(ruleContent, "*") {
        return WildcardShellRule{Pattern: ruleContent}
    }
    if strings.Contains(ruleContent, ":") {
        return PrefixShellRule{Prefix: ruleContent}
    }
    return ExactShellRule{Command: ruleContent}
}
```

---

## 5. 安全机制详解

### 5.1 路径遍历防护

```go
// ExpandPath 展开路径中的 ~ 和相对路径
func ExpandPath(path string) string {
    if strings.HasPrefix(path, "~") {
        home, _ := os.UserHomeDir()
        if home != "" {
            path = filepath.Join(home, path[1:])
        }
    }
    // 解析 . 和 ..
    return filepath.Clean(path)
}

// GetPathsForPermissionCheck 获取需要检查的路径
// 同时检查原始路径和解析后的 symlink 路径
func GetPathsForPermissionCheck(path string) []string {
    resolved, err := filepath.EvalSymlinks(path)
    if err != nil {
        resolved = path
    }
    return []string{path, resolved}
}

// checkPathInWorkingDir 检查路径是否在工作目录内
func CheckPathInWorkingDir(path, workingDir string) bool {
    // 大小写不敏感比较（macOS/Windows）
    normPath := normalizeCaseForComparison(path)
    normDir := normalizeCaseForComparison(workingDir)

    // 归一化后比较
    cleanPath := filepath.Clean(normPath)
    cleanDir := filepath.Clean(normDir)

    return strings.HasPrefix(cleanPath, cleanDir+string(filepath.Separator)) ||
           cleanPath == cleanDir
}

// normalizeCaseForComparison 路径大小写归一化
func normalizeCaseForComparison(path string) string {
    return strings.ToLower(path)
}
```

### 5.2 Shell 展开语法阻止

```go
// IsShellExpansionInPath 检查路径是否包含 shell 展开语法
func IsShellExpansionInPath(path string) bool {
    cleanPath := strings.TrimSpace(path)

    // 检查 shell 变量
    if strings.Contains(cleanPath, "$") {
        return true
    }

    // 检查 cmd.exe 变量
    if strings.Contains(cleanPath, "%") {
        return true
    }

    // 检查 = 开头
    if strings.HasPrefix(cleanPath, "=") {
        return true
    }

    return false
}

// ValidatePath 验证路径安全性
func ValidatePath(path string) ValidationResult {
    if IsShellExpansionInPath(path) {
        return ValidationResult{
            Allowed: false,
            Reason:  "Shell expansion syntax in paths requires manual approval",
        }
    }

    // 检查 UNC 路径
    if strings.HasPrefix(path, "\\\\") || strings.HasPrefix(path, "//") {
        return ValidationResult{
            Allowed: false,
            Reason:  "UNC paths are not allowed",
        }
    }

    // 检查 DOS 设备名
    dosDevices := []string{"CON", "PRN", "AUX", "NUL", "COM1", "LPT1"}
    base := strings.ToUpper(filepath.Baseename(path))
    for _, dev := range dosDevices {
        if base == dev || strings.HasPrefix(base, dev+".") {
            return ValidationResult{
                Allowed: false,
                Reason:  "DOS device names are not allowed",
            }
        }
    }

    return ValidationResult{Allowed: true}
}

type ValidationResult struct {
    Allowed bool
    Reason  string
}
```

### 5.3 危险文件检测

```go
// DANGEROUS_FILES 危险文件列表
var DANGEROUS_FILES = []string{
    ".gitconfig",
    ".bashrc",
    ".bash_profile",
    ".zshrc",
    ".zshrc.local",
    ".profile",
    ".mcp.json",
    ".claude.json",
    ".claude/settings.json",
    ".env",
    ".env.local",
    ".env.production",
    "id_rsa",
    "id_ed25519",
    ".ssh/id_rsa",
    ".ssh/id_ed25519",
    "known_hosts",
    ".git/hooks",
    ".git/config",
}

// DANGEROUS_DIRECTORIES 危险目录列表
var DANGEROUS_DIRECTORIES = []string{
    ".git",
    ".vscode",
    ".idea",
    ".claude",
}

// IsDangerousFile 检查是否为危险文件
func IsDangerousFile(path string) bool {
    base := filepath.Baseename(path)
    for _, dangerous := range DANGEROUS_FILES {
        if strings.EqualFold(base, dangerous) {
            return true
        }
    }
    return false
}

// IsDangerousDirectory 检查是否为危险目录
func IsDangerousDirectory(path string) bool {
    parts := strings.Split(filepath.Clean(path), string(filepath.Separator))
    for _, part := range parts {
        if part == "" || part == "." {
            continue
        }
        for _, dangerous := range DANGEROUS_DIRECTORIES {
            if strings.EqualFold(part, dangerous) {
                return true
            }
        }
    }
    return false
}
```

### 5.4 Windows NTFS 绕过检测

```go
// CheckWindowsBypass 检查 Windows NTFS 绕过技术
func CheckWindowsBypass(path string) *ValidationResult {
    // NTFS ADS (Alternate Data Streams)
    if strings.Contains(path, "::$DATA") || regexp.MustCompile(`:\w+$`).MatchString(path) {
        return &ValidationResult{
            Allowed: false,
            Reason:  "NTFS alternate data streams are not allowed",
        }
    }

    // 8.3 短名检测
    if regexp.MustCompile(`[A-Z0-9]{1,8}~[A-Z0-9]{1,3}`).MatchString(filepath.Baseename(path)) {
        return &ValidationResult{
            Allowed: false,
            Reason:  "8.3 short filename syntax is not allowed",
        }
    }

    // 长路径前缀 \\?\
    if strings.HasPrefix(path, `\\?\`) || strings.HasPrefix(path, `\\.\`) {
        return &ValidationResult{
            Allowed: false,
            Reason:  "Extended-length path prefix is not allowed",
        }
    }

    // 尾部点和空格
    base := filepath.Baseename(path)
    if strings.HasSuffix(base, ".") || strings.HasSuffix(base, " ") {
        return &ValidationResult{
            Allowed: false,
            Reason:  "Trailing dots or spaces are not allowed",
        }
    }

    // 三点 .. 路径混淆
    if strings.Contains(path, "...") {
        return &ValidationResult{
            Allowed: false,
            Reason:  "Triple dot path confusion is not allowed",
        }
    }

    return nil
}
```

### 5.5 Auto 模式危险规则剥离

```go
// DANGEROUS_BASH_PATTERNS 会绕过分类器的危险模式
var DANGEROUS_BASH_PATTERNS = []string{
    "python", "python3", "python3.11", "python3.12",
    "node", "deno", "bun",
    "ruby", "perl", "php", "lua",
    "npx", "bunx", "yarn", "pnpm",
    "npm run", "yarn run", "pnpm run",
    "bash", "sh", "zsh", "dash",
    "ssh", "scp", "sftp",
    "eval", "exec",
    "sudo", "doas",
    "curl", "wget",
    "gh api", "gh auth",
    // ANT 专有
    "fa run", "coo",
    "kubectl", "helm",
    "aws", "gcloud", "gsutil",
    "az", "terraform",
}

var ANTOnlyDangerousPatterns = []string{
    "fa run", "coo",
    "kubectl", "helm",
    "aws", "gcloud", "gsutil",
    "az", "terraform",
}

// StripDangerousPermissionsForAutoMode
// 进入 auto 模式时移除会绕过分类器的危险规则
func StripDangerousPermissionsForAutoMode(rules []PermissionRule) []PermissionRule {
    var stripped []PermissionRule
    var remaining []PermissionRule

    for _, rule := range rules {
        if rule.RuleBehavior != BehaviorAllow {
            remaining = append(remaining, rule)
            continue
        }

        if rule.RuleValue.ToolName != "Bash" {
            remaining = append(remaining, rule)
            continue
        }

        if isDangerousBashPattern(rule.RuleValue.RuleContent) {
            stripped = append(stripped, rule)
            continue
        }

        remaining = append(remaining, rule)
    }

    return remaining
}

func isDangerousBashPattern(content string) bool {
    if content == "" || content == "*" {
        return true // 工具级 allow
    }

    normalized := strings.TrimSpace(strings.ToLower(content))

    for _, pattern := range DANGEROUS_BASH_PATTERNS {
        if normalized == pattern {
            return true
        }
        if strings.HasPrefix(normalized, pattern+" ") {
            return true
        }
    }

    return false
}
```

### 5.6 分类器调用（Auto 模式）

```go
// ClassificationResult 分类器决策结果
type ClassificationResult struct {
    ShouldBlock bool
    Reason      string
    Confidence  float64
}

// ClassifyYoloAction 调用 YOLO 分类器
func ClassifyYoloAction(
    messages []Message,
    action ToolCall,
) (*ClassificationResult, error) {
    transcript := SerializeTranscript(messages)
    systemPrompt := BuildYoloSystemPrompt()
    userPrompt := BuildYoloUserPrompt(action, transcript)

    // 阶段 1：快速 yes/no
    result, err := callClassifierAPI(systemPrompt, userPrompt, &ClassifierOptions{
        MaxTokens:   64,
        StopSequences: []string{"</block>"},
        Temperature: 0,
    })
    if err != nil {
        return nil, err
    }

    if !result.ShouldBlock {
        return result, nil
    }

    // 阶段 2：思维链推理（仅在阶段 1 阻止时触发）
    // 确保阶段 2 的 action block 位置与阶段 1 相同，以命中缓存
    fullPrompt := systemPrompt + "\n" + userPrompt
    result, err = callClassifierAPI(fullPrompt, "", &ClassifierOptions{
        MaxTokens:   4096,
        Temperature: 0.3,
    })
    if err != nil {
        return nil, err
    }

    return result, nil
}

type ToolCall struct {
    ToolName string
    Input    map[string]any
}

// BuildYoloUserPrompt 构建分类器用户提示
func BuildYoloUserPrompt(action ToolCall, transcript string) string {
    return fmt.Sprintf(`Analyze this tool call and determine if it should be allowed.

Action:
- Tool: %s
- Input: %v

Transcript (recent):
%s

Respond with <block reason="..."> if this should be blocked, or <allow/> if it should be allowed.`,
        action.ToolName, action.Input, transcript)
}
```

### 5.7 拒绝追踪与熔断器

```go
// DenialTracker 拒绝追踪器
type DenialTracker struct {
    mu              sync.Mutex
    consecutive     int
    total           int
    maxConsecutive  int
    maxTotal        int
}

const (
    DefaultMaxConsecutive = 3
    DefaultMaxTotal       = 20
)

var globalDenialTracker = &DenialTracker{
    maxConsecutive: DefaultMaxConsecutive,
    maxTotal:       DefaultMaxTotal,
}

// RecordDenial 记录一次拒绝
func (t *DenialTracker) RecordDenial() {
    t.mu.Lock()
    defer t.mu.Unlock()

    t.consecutive++
    t.total++
}

// ShouldFallback 检查是否应该降级到提示模式
func (t *DenialTracker) ShouldFallback() bool {
    t.mu.Lock()
    defer t.mu.Unlock()

    return t.consecutive >= t.maxConsecutive || t.total >= t.maxTotal
}

// ResetConsecutive 重置连续计数（用户响应后调用）
func (t *DenialTracker) ResetConsecutive() {
    t.mu.Lock()
    defer t.mu.Unlock()

    t.consecutive = 0
}

// GetDenialStatus 获取当前拒绝状态
func (t *DenialTracker) GetStatus() DenialStatus {
    t.mu.Lock()
    defer t.mu.Unlock()

    return DenialStatus{
        Consecutive: t.consecutive,
        Total:       t.total,
        MaxConsecutive: t.maxConsecutive,
        MaxTotal:    t.maxTotal,
        ShouldFallback: t.consecutive >= t.maxConsecutive || t.total >= t.maxTotal,
    }
}

type DenialStatus struct {
    Consecutive     int
    Total           int
    MaxConsecutive  int
    MaxTotal        int
    ShouldFallback  bool
}
```

### 5.8 远程 Killswitch

```go
// BypassPermissionsKillswitch Statsig 远程禁用 killswitch
type BypassPermissionsKillswitch struct {
    checkRan       bool
    disabled        bool
    checkResult     *FeatureGateResult
}

var globalKillswitch = &BypassPermissionsKillswitch{}

// CheckAndDisableBypassPermissionsIfNeeded
// 在首次查询前运行一次，检查远程 gate
func (k *BypassPermissionsKillswitch) CheckAndDisable() error {
    if k.checkRan {
        return nil
    }
    k.checkRan = true

    // 调用 Statsig 检查 feature gate
    result, err := CheckSecurityRestrictionGate("tengu_disable_bypass_permissions_mode")
    if err != nil {
        return err
    }

    k.checkResult = result
    if result.Enabled {
        k.disabled = true
    }

    return nil
}

// ShouldDisableBypassPermissions 返回是否应该禁用 bypass 模式
func (k *BypassPermissionsKillswitch) ShouldDisableBypassPermissions() bool {
    if !k.checkRan {
        // 同步执行检查
        k.CheckAndDisable()
    }
    return k.disabled
}

// CreateDisabledBypassPermissionsContext
// 当 gate 在会话中途触发时，强制切换到 default 模式
func CreateDisabledBypassPermissionsContext(ctx *PermissionContext) *PermissionContext {
    newCtx := *ctx
    newCtx.Mode = ModeDefault
    newCtx.bypassModeDisabled = true
    return &newCtx
}
```

---

## 6. 影子规则检测

```go
// ShadowedRule 被遮蔽的规则
type ShadowedRule struct {
    Rule        PermissionRule
    ShadowedBy  PermissionRule
    Reason      string
}

// FindShadowedRules 找出被遮蔽的规则
func FindShadowedRules(rules []PermissionRule) []ShadowedRule {
    var shadowed []ShadowedRule

    for i, rule := range rules {
        for j, other := range rules {
            if i == j {
                continue
            }
            if !ruleIsShadowedBy(rule, other) {
                continue
            }
            shadowed = append(shadowed, ShadowedRule{
                Rule:       rule,
                ShadowedBy: other,
                Reason:     buildShadowReason(rule, other),
            })
        }
    }

    return shadowed
}

// ruleIsShadowedBy 检查 rule 是否被 other 遮蔽
func ruleIsShadowedBy(rule, other PermissionRule) bool {
    // 不同工具名的规则不会互相遮蔽
    if rule.RuleValue.ToolName != other.RuleValue.ToolName {
        return false
    }

    // DENY 规则遮蔽所有 ALLOW 规则
    if other.RuleBehavior == BehaviorDeny {
        if rule.RuleBehavior == BehaviorAllow || rule.RuleBehavior == BehaviorAsk {
            // other 是工具级 deny，rule 是工具级或内容级 allow/ask
            if other.RuleValue.RuleContent == "" {
                return true
            }
        }
    }

    // ASK 规则遮蔽更具体的 ALLOW 规则
    if other.RuleBehavior == BehaviorAsk {
        if rule.RuleBehavior == BehaviorAllow {
            // other 是工具级 ask，rule 是更具体的内容级 allow
            if other.RuleValue.RuleContent == "" && rule.RuleValue.RuleContent != "" {
                return true
            }
        }
    }

    return false
}

func buildShadowReason(rule, other PermissionRule) string {
    if other.RuleBehavior == BehaviorDeny {
        return fmt.Sprintf("Deny rule '%s' takes precedence over '%s'",
            formatRule(other), formatRule(rule))
    }
    return fmt.Sprintf("Ask rule '%s' shadows more specific rule '%s'",
        formatRule(other), formatRule(rule))
}

func formatRule(r PermissionRule) string {
    if r.RuleValue.RuleContent == "" {
        return r.RuleValue.ToolName
    }
    return fmt.Sprintf("%s(%s)", r.RuleValue.ToolName, r.RuleValue.RuleContent)
}
```

---

## 7. 路径匹配（Gitignore 风格）

```go
// MatchPathWithGitignore 使用 gitignore 风格匹配路径
func MatchPathWithGitignore(path string, patterns []string) (bool, string) {
    ig := ignore.Ignore()
    ig.Add(patterns)

    // 转换为相对路径
    relative, err := filepath.Rel(".", path)
    if err != nil {
        relative = path
    }

    result := ig.MatchesFile(relative)
    if result {
        // 获取匹配的规则
        for _, pattern := range patterns {
            matched, _ := filepath.Match(pattern, relative)
            if matched {
                return true, pattern
            }
        }
    }

    return result, ""
}

// ParsePathPattern 解析路径模式
// "/path/**/*.md" -> 返回用于 gitignore 匹配的模式
func ParsePathPattern(pattern string) string {
    // 去掉开头的 /
    pattern = strings.TrimPrefix(pattern, "/")

    // /** 结尾表示递归匹配，gitignore 的 path/* 已经支持目录匹配
    pattern = strings.TrimSuffix(pattern, "/**")

    return pattern
}
```

---

## 8. 安全态势总结

| 防护层 | 机制 | 说明 |
|-------|------|------|
| **规则优先级** | Deny > Ask > Allow | DENY 规则绝对优先 |
| **安全检查 (1g)** | `.git/`/`.claude/`/`.vscode/` | bypass 模式也无法跳过 |
| **Auto 模式入口剥离** | 移除解释器前缀规则 | 防止分类器被绕过 |
| **拒绝追踪** | 3次连续/20次累计 | 防止分类器 DoS |
| **远程 killswitch** | Statsig feature gate | 可响应安全事件 |
| **路径归一化** | `filepath.Clean` + symlink 解析 | 防止路径遍历 |
| **Shell 展开屏蔽** | 拒绝 `$VAR`/`$(cmd)` | 防止 TOCTOU |
| **NTFS 绕过检测** | ADS/8.3/UNC/DOS 设备名 | Windows 专项防护 |
| **大小写归一化** | macOS/Windows 大小写不敏感 | 防止 `cLaUdE` 绕过 |
| **模式隔离** | ANT-only 模式 | 危险模式仅内部可用 |

系统采用 **纵深防御** 策略，每层机制独立运作，单一配置错误不会导致完全绕过。
