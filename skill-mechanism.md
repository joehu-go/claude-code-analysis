# Claude Code Skill 机制详解

本文档详细介绍 Claude Code 中 Skill 的发现、加载和使用机制。

## 目录

1. [Skill 来源](#1-skill-来源)
2. [Skill 发现机制](#2-skill-发现机制)
3. [Skill 加载过程](#3-skill-加载过程)
4. [SkillTool 执行机制](#4-skilltool-执行机制)
5. [Skill 消息集成](#5-skill-消息集成)
6. [文件与脚本加载](#6-文件与脚本加载)
7. [Skill 渐进式披露机制](#7-skill-渐进式披露机制)
8. [关键类型定义](#9-关键类型定义)

---

## 1. Skill 来源

Claude Code 支持多种 Skill 来源：

| 来源 | 位置 | 说明 |
|------|------|------|
| Bundled Skills | 代码注册 | 编译进 CLI 二进制的内置 skill |
| User Skills | `~/.claude/skills/` | 用户自定义 skill |
| Project Skills | `.claude/skills/` | 项目级 skill |
| Managed Skills | `~/.claude/managed/skills/` | 托管策略管理的 skill |
| Plugin Skills | 插件目录 | 来自插件的 skill |
| MCP Skills | MCP 服务器 | 通过 MCP 协议提供的 skill |
| Conditional Skills | 带 `paths` frontmatter | 根据文件路径条件激活的 skill |

---

## 2. Skill 发现机制

### 2.1 启动时加载

Claude Code 在启动时从多个来源收集所有可用的命令和 skill：

```go
// 聚合所有命令来源
type CommandSource int

const (
    SourceBundled      CommandSource = iota // 内置 skill
    SourceBuiltinPlugin                       // 内置插件 skill
    SourceSkillsDir                          // /skills/ 目录
    SourceWorkflow                           // 工作流
    SourcePlugin                             // 插件
    SourcePluginSkill                        // 插件 skill
    SourceBuiltin                            // 内置命令
)

func GetCommands(cwd string) ([]Command, error) {
    // 并行加载多个来源
    bundled := GetBundledSkills()
    pluginSkills := GetPluginSkills()
    skillDirCommands, err := GetSkillDirCommands(cwd)
    // ... 合并所有来源
    
    return append(bundled, append(pluginSkills, skillDirCommands...)...), nil
}
```

### 2.2 目录扫描

扫描以下目录查找 skill：

```go
type SkillLocation struct {
    UserSkillsDir    string  // ~/.claude/skills/
    ManagedSkillsDir string  // ~/.claude/managed/skills/
    ProjectSkillsDir string  // .claude/skills/ (多个)
}

func GetSkillsPaths(cwd string) SkillLocation {
    homeDir := os.UserHomeDir()
    return SkillLocation{
        UserSkillsDir:    filepath.Join(homeDir, ".claude", "skills"),
        ManagedSkillsDir: filepath.Join(homeDir, ".claude", "managed", ".claude", "skills"),
        ProjectSkillsDir: ".claude/skills",
    }
}
```

### 2.3 Skill 格式

支持两种目录格式：

**目录格式（推荐）**：
```
.claude/skills/my-skill/
└── SKILL.md
```

**单文件格式（传统）**：
```
.claude/commands/my-command.md
```

### 2.4 动态发现

当访问特定文件路径时，动态发现嵌套的 skill 目录：

```go
// 向上遍历目录，查找 .claude/skills/
func DiscoverSkillDirsForPaths(filePaths []string, cwd string) []string {
    var newDirs []string
    resolvedCwd := filepath.Clean(cwd)
    
    for _, filePath := range filePaths {
        dir := filepath.Dir(filePath)
        
        // 从文件所在目录向上遍历到 cwd
        for dir != "" && strings.HasPrefix(dir, resolvedCwd+string(filepath.Separator)) {
            skillDir := filepath.Join(dir, ".claude", "skills")
            
            if _, err := os.Stat(skillDir); err == nil {
                newDirs = append(newDirs, skillDir)
            }
            
            // 继续向父目录遍历
            parent := filepath.Dir(dir)
            if parent == dir {
                break
            }
            dir = parent
        }
    }
    
    return newDirs
}
```

### 2.5 条件 Skill

带 `paths` frontmatter 的 skill 会延迟加载，仅在访问匹配路径时激活：

```yaml
---
name: my-skill
paths:
  - "**/*.go"
  - "src/**"
---

# Go 项目 Skill
当你在 Go 项目中工作时使用此 skill...
```

---

## 3. Skill 加载过程

### 3.1 核心入口

```
用户启动 Claude Code
         ↓
GetCommands(cwd) 聚合所有来源
         ↓
GetSkillDirCommands(cwd) 扫描目录
         ↓
解析 SKILL.md frontmatter
         ↓
CreateSkillCommand() 创建 Command 对象
         ↓
返回命令列表 → 供模型调用
```

### 3.2 Frontmatter 解析

SKILL.md 文件开头的 YAML 声明了 skill 的元数据：

```go
type SkillFrontmatter struct {
    Name        string   `yaml:"name"`
    Description string   `yaml:"description"`
    AllowedTools []string `yaml:"allowed-tools"`
    Arguments   []string `yaml:"arguments"`
    Model       string   `yaml:"model"`
    Effort      string   `yaml:"effort"`
    Context     string   `yaml:"context"`   // "fork" 或 "inline"
    Agent       string   `yaml:"agent"`
    Hooks       Hooks    `yaml:"hooks"`
    Paths       []string `yaml:"paths"`
    Version     string   `yaml:"version"`
}

func ParseSkillFrontmatter(content string) (*SkillFrontmatter, error) {
    // 解析 --- 之间的 YAML
    frontmatter, _, err := splitFrontmatter(content)
    if err != nil {
        return nil, err
    }
    
    var fm SkillFrontmatter
    if err := yaml.Unmarshal([]byte(frontmatter), &fm); err != nil {
        return nil, err
    }
    
    return &fm, nil
}
```

### 3.3 Command 对象结构

```go
type CommandType string

const (
    CommandTypePrompt  CommandType = "prompt"  // Skill 类型
    CommandTypeLocal   CommandType = "local"   // 本地命令
    CommandTypeLocalJSX CommandType = "local-jsx"  // JSX UI 命令
)

type LoadedFrom string

const (
    LoadedFromSkills           LoadedFrom = "skills"
    LoadedFromCommandsDeprecated LoadedFrom = "commands_DEPRECATED"
    LoadedFromPlugin          LoadedFrom = "plugin"
    LoadedFromManaged         LoadedFrom = "managed"
    LoadedFromBundled         LoadedFrom = "bundled"
    LoadedFromMCP             LoadedFrom = "mcp"
)

// PromptCommand 表示一个 Skill
type PromptCommand struct {
    Type                 CommandType `json:"type"`  // 固定为 "prompt"
    Name                 string      `json:"name"`
    Description          string      `json:"description"`
    AllowedTools         []string    `json:"allowedTools,omitempty"`
    ArgumentHint         string      `json:"argumentHint,omitempty"`
    ArgNames             []string    `json:"argNames,omitempty"`
    WhenToUse            string      `json:"whenToUse,omitempty"`
    Version              string      `json:"version,omitempty"`
    Model                string      `json:"model,omitempty"`
    DisableModelInvocation bool      `json:"disableModelInvocation,omitempty"`
    UserInvocable        bool        `json:"userInvocable,omitempty"`
    Context              string      `json:"context,omitempty"`  // "fork" 或 "inline"
    Agent                string      `json:"agent,omitempty"`
    Effort               int         `json:"effort,omitempty"`
    Paths                []string    `json:"paths,omitempty"`
    Source               string      `json:"source"`
    LoadedFrom           LoadedFrom  `json:"loadedFrom"`
    Hooks                *Hooks      `json:"hooks,omitempty"`
    SkillRoot            string      `json:"skillRoot,omitempty"`
    ProgressMessage      string      `json:"progressMessage,omitempty"`
    
    // 获取 Skill 内容的函数
    GetPromptForCommand func(args string, ctx ToolUseContext) ([]ContentBlock, error)
}

type ContentBlock struct {
    Type string `json:"type"`  // "text", "image", etc.
    Text string `json:"text,omitempty"`
}
```

### 3.4 加载来源类型

```go
// Skill 的来源标识
type LoadedFrom string

const (
    LoadedFromCommandsDeprecated LoadedFrom = "commands_DEPRECATED"  // 传统 /commands/ 目录
    LoadedFromSkills           LoadedFrom = "skills"               // /skills/ 目录
    LoadedFromPlugin          LoadedFrom = "plugin"                // 插件
    LoadedFromManaged         LoadedFrom = "managed"               // 托管策略
    LoadedFromBundled        LoadedFrom = "bundled"               // 代码注册
    LoadedFromMCP            LoadedFrom = "mcp"                   // MCP 服务器
)
```

---

## 4. SkillTool 执行机制

### 4.1 工具定义

SkillTool 是一个工具，模型通过调用它来执行 skill：

```go
// SkillTool 的输入
type SkillToolInput struct {
    Skill string `json:"skill"`  // skill 名称，如 "commit"
    Args  string `json:"args"`   // 可选参数
}

// SkillTool 的输出
type SkillToolOutput struct {
    Success       bool     `json:"success"`
    CommandName   string   `json:"commandName"`
    AllowedTools  []string `json:"allowedTools,omitempty"`
    Model         string   `json:"model,omitempty"`
    Status        string   `json:"status"`  // "inline" 或 "forked"
    
    // Fork 模式特有字段
    AgentId       string   `json:"agentId,omitempty"`
    Result        string   `json:"result,omitempty"`
}

// SkillTool 工具定义
type Tool struct {
    Name          string
    InputSchema   Schema
    OutputSchema  Schema
    
    // 验证输入
    ValidateInput func(input SkillToolInput, ctx ToolUseContext) (ValidationResult, error)
    
    // 检查权限
    CheckPermissions func(input SkillToolInput, ctx ToolUseContext) (PermissionDecision, error)
    
    // 执行
    Call func(input SkillToolInput, ctx ToolUseContext, canUseTool CanUseToolFn, 
              parentMessage Message, onProgress ProgressCallback) (ToolResult, error)
}
```

### 4.2 执行流程

```
模型调用 SkillTool(skill="commit", args="fix bug")
         ↓
ValidateInput() 验证
    ├─ 规范化 skill 名称（去除前导 /）
    ├─ FindCommand("commit", commands) 查找命令
    ├─ 检查 DisableModelInvocation 标志
    └─ 确认是 prompt 类型
         ↓
CheckPermissions() 权限检查
    ├─ 检查 deny 规则
    ├─ 检查 allow 规则
    ├─ 安全属性白名单自动放行
    └─ 返回 allow/deny/ask
         ↓
Call() 执行
    ├─ Context === "fork"
    │   └─ ExecuteForkedSkill() → 创建子 Agent → 返回结果
    │
    └─ Context === "inline"（默认）
        └─ ProcessPromptSlashCommand()
            ├─ GetPromptForCommand() 获取内容
            ├─ 替换 $ARGUMENTS 参数
            ├─ 执行 !`shell` 命令
            ├─ 注册 Hooks
            └─ 保存到压缩状态
         ↓
返回 ToolResult
    ├─ Data: SkillToolOutput
    ├─ NewMessages: []Message (展开的 skill 内容)
    └─ ContextModifier: 权限上下文修改器
```

### 4.3 两种执行模式

| 模式 | Frontmatter | 执行方式 |
|------|-------------|----------|
| **inline** | `context: inline` 或无 | 通过 ProcessPromptSlashCommand 展开为用户消息 |
| **fork** | `context: fork` | 在独立子 Agent 中运行 |

**Inline 模式**：
- Skill 内容展开为消息注入对话
- 模型直接处理 skill prompt
- 适用于轻量级 skill

**Fork 模式**：
- 创建独立子 Agent (RunAgent)
- 子 Agent 有自己的 Token 预算
- 适用于复杂、长时间运行的 skill
- 结果通过 AgentMessages 收集

```go
// Fork 模式执行
func ExecuteForkedSkill(cmd *PromptCommand, args string, ctx ToolUseContext) (*ToolResult, error) {
    agentId := CreateAgentId()
    
    // 创建子 Agent 定义
    agentDef := &AgentDefinition{
        AgentType: cmd.Agent,
        Effort:    cmd.Effort,
    }
    
    // 运行子 Agent
    var agentMessages []Message
    for msg := range RunAgent(agentDef, promptMessages, ctx) {
        agentMessages = append(agentMessages, msg)
    }
    
    // 提取结果
    resultText := ExtractResultText(agentMessages, "Skill execution completed")
    
    return &ToolResult{
        Data: SkillToolOutput{
            Success:     true,
            CommandName: cmd.Name,
            Status:      "forked",
            AgentId:     agentId,
            Result:      resultText,
        },
    }, nil
}
```

---

## 5. Skill 消息集成

### 5.1 NewMessages 结构

SkillTool.Call() 返回的 NewMessages 包含展开后的 skill 内容：

```go
type MessageType string

const (
    MessageTypeUser         MessageType = "user"
    MessageTypeAssistant    MessageType = "assistant"
    MessageTypeSystem       MessageType = "system"
    MessageTypeAttachment   MessageType = "attachment"
)

type Message struct {
    Type    MessageType `json:"type"`
    Content []ContentBlock `json:"content"`
    IsMeta  bool `json:"isMeta,omitempty"`  // 元消息，不显示给用户
}

// SkillTool 返回的 NewMessages 结构
type NewMessages struct {
    // 1. 元数据消息 - 标记 skill 名称
    MetadataMessage Message
    
    // 2. Skill 内容消息 - SKILL.md 的实际内容
    SkillContentMessage Message
    
    // 3. 附件消息（可选）- @-mentions 引用的文件
    AttachmentMessages []Message
    
    // 4. 权限消息 - 声明允许的工具
    PermissionMessage Message
}

// 构建 NewMessages
func BuildSkillMessages(cmd *PromptCommand, content string) []Message {
    return []Message{
        // 元数据
        {
            Type: MessageTypeUser,
            Content: []ContentBlock{
                {Type: "text", Text: "<command-name>" + cmd.Name + "</command-name><skill-format>true</skill-format>"},
            },
        },
        // Skill 内容
        {
            Type: MessageTypeUser,
            Content: []ContentBlock{
                {Type: "text", Text: "Base directory for this skill: " + cmd.SkillRoot + "\n\n" + content},
            },
            IsMeta: true,
        },
        // 权限声明
        {
            Type: MessageTypeAttachment,
            Content: []ContentBlock{
                {Type: "text", Text: "command_permissions:" + strings.Join(cmd.AllowedTools, ",")},
            },
        },
    }
}
```

### 5.2 消息流处理

```
Tool.Call() 返回 ToolResult
         ↓
ToolExecution.CheckPermissionsAndCallTool()
    ├─ 收集 Result.NewMessages
    └─ 收集 Result.ContextModifier
         ↓
StreamingToolExecutor 并发执行工具
    ├─ 收集所有工具结果
    ├─ 应用 ContextModifiers
    └─ Yield MessageUpdate
         ↓
Query 处理消息更新
    ├─ 过滤消息类型
    └─ 添加到消息列表 → 发送给模型
```

### 5.3 ContextModifier

SkillTool 的 ContextModifier 用于修改工具权限上下文：

```go
// ContextModifier 修改工具权限
type ContextModifier func(ctx ToolUseContext) ToolUseContext

func BuildSkillContextModifier(allowedTools []string, model string, effort int) ContextModifier {
    return func(ctx ToolUseContext) ToolUseContext {
        originalGetAppState := ctx.GetAppState
        
        // 返回修改后的上下文
        return ToolUseContext{
            // ... 其他字段
            
            GetAppState: func() AppState {
                appState := originalGetAppState()
                
                // 添加允许的工具到 alwaysAllowRules
                alwaysAllow := appState.ToolPermissionContext.AlwaysAllowRules.Command
                combined := append(alwaysAllow, allowedTools...)
                
                return AppState{
                    // ... 其他字段
                    ToolPermissionContext: PermissionContext{
                        AlwaysAllowRules: AlwaysAllowRules{
                            Command: unique(combined),
                        },
                    },
                }
            },
        }
    }
}
```

---

## 6. 文件与脚本加载

### 6.1 Base Directory 注入

Skill 目录的路径会注入到内容开头：

```go
// 注入 Base Directory
func InjectSkillRoot(content string, skillRoot string) string {
    if skillRoot == "" {
        return content
    }
    
    // 标准化 Windows 路径
    normalizedRoot := skillRoot
    if runtime.GOOS == "windows" {
        normalizedRoot = strings.ReplaceAll(skillRoot, "\\", "/")
    }
    
    return "Base directory for this skill: " + normalizedRoot + "\n\n" + content
}
```

### 6.2 变量替换

支持两个内置变量：

```go
// 替换内置变量
func SubstituteVariables(content string, skillRoot string, sessionID string) string {
    // 替换 ${CLAUDE_SKILL_DIR}
    content = strings.ReplaceAll(content, "${CLAUDE_SKILL_DIR}", skillRoot)
    
    // 替换 ${CLAUDE_SESSION_ID}
    content = strings.ReplaceAll(content, "${CLAUDE_SESSION_ID}", sessionID)
    
    return content
}
```

### 6.3 Shell 命令执行

支持两种语法在 skill 中执行 shell 命令：

**Inline 语法**：
```markdown
The config is !`cat ${CLAUDE_SKILL_DIR}/config.json`
```

**Code block 语法**：
```markdown
Run the script:
```!
${CLAUDE_SKILL_DIR}/scripts/helper.sh
```
```

```go
// 执行 Skill 中的 shell 命令
func ExecuteShellCommandsInPrompt(text string, ctx ToolUseContext, skillName string) (string, error) {
    // 正则匹配两种语法
    inlinePattern := regexp.MustCompile(`(?<=^|\s)!` + "`" + `([^`]+)` + "`" + `(?=\s|$)`)
    blockPattern := regexp.MustCompile("```!\\s*\\n?([\\s\\S]*?)\\n?```")
    
    // 执行所有匹配的命令
    var wg sync.WaitGroup
    results := make(chan string, 1)
    results <- text
    
    for _, match := range blockPattern.FindAllStringSubmatch(text, -1) {
        wg.Add(1)
        go func(cmd string) {
            defer wg.Done()
            
            // 权限检查
            if !CheckPermission(ctx, "bash", cmd) {
                return
            }
            
            // 执行命令
            output, _ := RunBash(cmd)
            
            // 替换结果
            text = strings.Replace(text, match[0], output, 1)
        }(match[1])
    }
    
    wg.Wait()
    
    return text, nil
}
```

### 6.4 Bundled Skill 文件解压

对于代码注册的 bundled skill，可以附带文件：

```go
// 注册 Bundled Skill 时附带文件
type BundledSkillDefinition struct {
    Name        string
    Description string
    AllowedTools []string
    Context     string  // "fork" 或 "inline"
    
    // 附带文件 - 首次调用时解压
    Files map[string]string
    
    // 获取 Skill 内容的函数
    GetPromptForCommand func(args string, ctx ToolUseContext) ([]ContentBlock, error)
}

// 首次调用时解压文件
func (d *BundledSkillDefinition) GetPromptForCommand(args string, ctx ToolUseContext) ([]ContentBlock, error) {
    if len(d.Files) > 0 {
        // 解压文件到 ~/.claude/bundled-skills/<skill-name>/
        extractDir := GetBundledSkillExtractDir(d.Name)
        WriteSkillFiles(extractDir, d.Files)
        
        // 注入 base directory
        return []ContentBlock{
            {Type: "text", Text: "Base directory for this skill: " + extractDir + "\n\n" + d.Content},
        }, nil
    }
    
    return d.GetPromptForCommand(args, ctx)
}
```

### 6.5 Skill 目录示例

```
.claude/skills/my-skill/
├── SKILL.md
│   ---
│   name: my-skill
│   description: 一个示例 skill
│   allowed-tools:
│     - git
│     - bash
│   context: inline
│   ---
│   
│   # My Skill
│   
│   使用此 skill 完成特定任务。
│   
│   运行脚本: !`${CLAUDE_SKILL_DIR}/scripts/helper.sh`
│   
│   查看配置: Read ${CLAUDE_SKILL_DIR}/config.json
│   ```
├── scripts/
│   └── helper.sh
└── config.json
```

---

## 7. Skill 渐进式披露机制

### 7.1 设计思想

Skill 的渐进式披露（Progressive Disclosure）是一种用户体验设计模式，其核心思想是：

> **不要一次性展示所有信息，而是根据用户的上下文和需求，逐步展示相关信息。**

在 Claude Code 中，这一思想体现在以下几个层面：

#### 7.1.1 三层披露结构

```
┌─────────────────────────────────────────────────────────────────┐
│                     Layer 1: 发现层                               │
│  system-reminder: "Available skills: commit, review-pr, ..."    │
│  ─────────────────────────────────────────────────────────────  │
│  信息：Skill 名称 + 简短描述                                    │
│  触发：会话开始、动态加载新 skill                               │
│  目的：让模型知道有哪些 skill 可用                              │
└─────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────────┐
│                     Layer 2: 上下文层                            │
│  模型调用 SkillTool(skill="commit")                             │
│  ─────────────────────────────────────────────────────────────  │
│  信息：SKILL.md 完整内容                                        │
│  触发：用户明确调用某个 skill                                    │
│  目的：提供完整的 skill 指令和知识                              │
└─────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────────┐
│                     Layer 3: 动态层                             │
│  访问 ${CLAUDE_SKILL_DIR}/config.json                          │
│  ─────────────────────────────────────────────────────────────  │
│  信息：Skill 关联的配置文件、脚本、数据                         │
│  触发：模型根据 skill 内容自主读取                              │
│  目的：提供具体执行所需的上下文                                 │
└─────────────────────────────────────────────────────────────────┘
```

#### 7.1.2 为什么需要渐进式披露

1. **Token 成本控制**
   - 全部 skill 内容注入会消耗大量 context window
   - 假设 100 个 skill，每个 2KB = 200KB 纯文本
   - 渐进式披露只注入描述信息（约 5KB）

2. **模型注意力聚焦**
   - 一次性输入大量信息会稀释关键内容
   - 渐进式让模型在需要时聚焦特定 skill

3. **动态性支持**
   - 条件 skill 只在匹配路径时激活
   - 动态发现的 skill 不需要预加载

### 7.2 实现机制

#### 7.2.1 Skill Listing（发现层）

每个会话开始时，通过 `skill_listing` 附件注入可用 skill 列表：

```go
// 构建 Skill Listing 附件
type SkillListingAttachment struct {
    Type       string `json:"type"`  // "skill_listing"
    Content    string `json:"content"`  // 格式化后的 skill 列表
    SkillCount int    `json:"skillCount"`
    IsInitial  bool   `json:"isInitial"`
}

// 格式示例
// - commit: Create git commits with sensible defaults
// - review-pr: Request review for pull requests
// - superpowers:brainstorming: Use before any creative work
```

**内容生成逻辑**：

```go
// 格式化命令描述
func GetCommandDescription(cmd *PromptCommand) string {
    if cmd.WhenToUse != "" {
        // 如果有 whenToUse，组合 description + whenToUse
        return cmd.Description + " - " + cmd.WhenToUse
    }
    return cmd.Description
}

// 在预算内格式化命令列表
func FormatCommandsWithinBudget(commands []*PromptCommand, budget int) string {
    // 1. 优先保留 bundled skill 的完整描述
    // 2. 其他 skill 的描述截断到预算范围内
    // 3. 极端情况：只保留名称
    
    // 典型配置：
    // - 预算：context window 的 1%（约 2000 token = 8000 字符）
    // - 单条最大：250 字符
}
```

#### 7.2.2 过滤规则

并非所有 skill 都会出现在 listing 中：

```go
// 过滤规则
func ShouldIncludeInListing(cmd *PromptCommand) bool {
    // 1. 必须是 prompt 类型
    if cmd.Type != "prompt" {
        return false
    }
    
    // 2. 不能禁用模型调用
    if cmd.DisableModelInvocation {
        return false
    }
    
    // 3. 不能是内置命令
    if cmd.Source == "builtin" {
        return false
    }
    
    // 4. 来源过滤
    // /skills/ 目录、bundled、legacy /commands/ - 总是包含
    // 插件/MCP - 需要显式描述
    if cmd.LoadedFrom == "plugin" || cmd.LoadedFrom == "mcp" {
        return cmd.HasUserSpecifiedDescription || cmd.WhenToUse != ""
    }
    
    return true
}
```

#### 7.2.3 Skill 调用时的内容加载

当模型决定调用某个 skill 时，完整内容才被加载：

```go
// SkillTool.Call() 执行流程
func (s *SkillTool) Call(input SkillToolInput) (*ToolResult, error) {
    // 1. 查找 skill 命令
    cmd := FindCommand(input.Skill, allCommands)
    
    // 2. 获取完整内容（此时才加载）
    contentBlocks, err := cmd.GetPromptForCommand(input.Args, ctx)
    
    // 3. 变量替换
    content = SubstituteVariables(content, cmd.SkillRoot, sessionID)
    
    // 4. Shell 命令执行（!`command` 语法）
    content = ExecuteShellCommandsInPrompt(content)
    
    // 5. 构建消息
    messages := BuildSkillMessages(cmd, content)
    
    return &ToolResult{
        NewMessages: messages,
        ContextModifier: BuildSkillContextModifier(cmd.AllowedTools),
    }
}
```

#### 7.2.4 动态 Skill 发现

除了预加载的 skill，还有动态发现机制：

```go
// 动态发现场景
// 1. 条件 Skill：根据 paths frontmatter 匹配
func ActivateConditionalSkills(filePaths []string, cwd string) []*PromptCommand {
    activated := []*PromptCommand{}
    
    for name, skill := range conditionalSkills {
        if skill.Paths == nil {
            continue
        }
        
        // 检查文件路径是否匹配
        if MatchesPaths(filePaths, skill.Paths) {
            activated = append(activated, skill)
            dynamicSkills[name] = skill
        }
    }
    
    return activated
}

// 2. 动态目录发现：根据访问的文件路径向上搜索
func DiscoverSkillDirsForPaths(filePaths []string, cwd string) []string {
    // 向上遍历目录，查找 .claude/skills/
}
```

### 7.3 预算管理

#### 7.3.1 Token 预算计算

```go
// Skill listing 预算配置
const (
    BudgetPercent       = 0.01  // context window 的 1%
    CharsPerToken      = 4
    DefaultCharBudget  = 8000   // 200K * 1% * 4
    MaxDescChars       = 250    // 单条最大描述长度
)

func GetCharBudget(contextWindowTokens int) int {
    if env := os.Getenv("SLASH_COMMAND_TOOL_CHAR_BUDGET"); env != "" {
        return strconv.Atoi(env)
    }
    
    return contextWindowTokens * BudgetPercent * CharsPerToken
}
```

#### 7.3.2 截断策略

当描述总长度超过预算时：

```go
func TruncateToBudget(commands []*PromptCommand, budget int) string {
    // 1. 优先保留 bundled skill 的完整描述（从不截断）
    // 2. 其他 skill 平均分配剩余预算
    // 3. 极端情况：非 bundled 只保留名称
    
    // 示例：
    // - bundled: 3个，每个 50 字符 = 150
    // - 其他: 20个，预算 800 - 150 = 650，每个 32 字符
    // - 仍超预算：只保留名称
}
```

### 7.4 消息生命周期

```
1. 会话开始
   │
   ├─→ 注入 skill_listing (system-reminder)
   │      包含：名称 + 描述
   │
   ├─→ 用户请求 "/commit"
   │
   ├─→ SkillTool.Call()
   │      ├─ 加载完整 SKILL.md
   │      ├─ 注册 hooks
   │      └─ 返回展开的消息
   │
   ├─→ 模型读取 skill 内容
   │      ├─ 理解任务指令
   │      └─ 可选：Read ${CLAUDE_SKILL_DIR}/files
   │
   └─→ 执行任务
```

### 7.5 设计原则总结

| 原则 | 实现 |
|------|------|
| **按需加载** | 只有调用的 skill 才加载完整内容 |
| **预算控制** | listing 严格限制在 1% context window |
| **分层信息** | 描述 → 内容 → 引用文件 |
| **动态发现** | 条件 skill + 动态目录 |
| **来源感知** | bundled 永不截断，插件需要显式描述 |

---

## 9. 关键类型定义

### 9.1 ToolResult

```go
// 工具执行结果
type ToolResult struct {
    Data          interface{}
    NewMessages   []Message
    ContextModifier ContextModifier
}
```

### 9.2 SkillTool Input/Output

```go
// 输入
type SkillToolInput struct {
    Skill string  `json:"skill"`  // "commit", "review-pr" 等
    Args  string  `json:"args"`   // 可选参数
}

// 输出 - Inline 模式
type InlineSkillOutput struct {
    Success      bool     `json:"success"`
    CommandName  string   `json:"commandName"`
    AllowedTools []string `json:"allowedTools,omitempty"`
    Model        string   `json:"model,omitempty"`
    Status       string   `json:"status"`  // "inline"
}

// 输出 - Fork 模式
type ForkedSkillOutput struct {
    Success     bool   `json:"success"`
    CommandName string `json:"commandName"`
    Status      string `json:"status"`  // "forked"
    AgentId     string `json:"agentId"`
    Result      string `json:"result"`
}
```

### 9.3 PermissionDecision

```go
// 权限决策
type PermissionDecision struct {
    Behavior string  // "allow", "deny", "ask"
    Message  string
    UpdatedInput *SkillToolInput
}

func CheckSkillPermission(cmd *PromptCommand, ctx ToolUseContext) PermissionDecision {
    // 1. 检查 deny 规则
    for _, rule := range ctx.DenyRules {
        if rule.Match(cmd.Name) {
            return PermissionDecision{Behavior: "deny"}
        }
    }
    
    // 2. 检查 allow 规则
    for _, rule := range ctx.AllowRules {
        if rule.Match(cmd.Name) {
            return PermissionDecision{Behavior: "allow"}
        }
    }
    
    // 3. 安全属性白名单自动放行
    if HasOnlySafeProperties(cmd) {
        return PermissionDecision{Behavior: "allow"}
    }
    
    // 4. 询问用户
    return PermissionDecision{Behavior: "ask"}
}
```

---

## 架构图

```
┌─────────────────────────────────────────────────────────────────┐
│                         模型调用                                  │
│                  SkillTool(skill="commit", args="fix bug")       │
└─────────────────────────┬───────────────────────────────────────┘
                          │
                          ▼
┌─────────────────────────────────────────────────────────────────┐
│                    ValidateInput()                                │
│  ├─ 规范化 skill 名称                                            │
│  ├─ FindCommand() 查找命令                                       │
│  ├─ 检查 DisableModelInvocation                                   │
│  └─ 确认 Type === "prompt"                                       │
└─────────────────────────┬───────────────────────────────────────┘
                          │
                          ▼
┌─────────────────────────────────────────────────────────────────┐
│                   CheckPermissions()                             │
│  ├─ 检查 deny 规则                                               │
│  ├─ 检查 allow 规则                                               │
│  ├─ 安全属性白名单自动放行                                        │
│  └─ 返回 allow/deny/ask                                          │
└─────────────────────────┬───────────────────────────────────────┘
                          │
                          ▼
┌─────────────────────────────────────────────────────────────────┐
│                         Call()                                    │
│                                                                  │
│  ┌────────────────────────────────────────────────────────────┐ │
│  │ Context === "fork"                                        │ │
│  │   ExecuteForkedSkill()                                    │ │
│  │   ├─ 创建子 Agent                                         │ │
│  │   ├─ RunAgent() 运行                                      │ │
│  │   └─ 返回 AgentMessages                                    │ │
│  └────────────────────────────────────────────────────────────┘ │
│                                                                  │
│  ┌────────────────────────────────────────────────────────────┐ │
│  │ Context === "inline" (默认)                                │ │
│  │   ProcessPromptSlashCommand()                              │ │
│  │   ├─ GetPromptForCommand() 获取内容                       │ │
│  │   │   └─ 替换 $ARGUMENTS                                   │ │
│  │   │   └─ 执行 !`shell` 命令                                │ │
│  │   ├─ RegisterSkillHooks()                                 │ │
│  │   ├─ AddInvokedSkill() 保存到压缩状态                      │ │
│  │   └─ 返回展开的消息                                        │ │
│  └────────────────────────────────────────────────────────────┘ │
│                                                                  │
│  返回 ToolResult { Data, NewMessages, ContextModifier }         │
└─────────────────────────┬───────────────────────────────────────┘
                          │
                          ▼
┌─────────────────────────────────────────────────────────────────┐
│                      ToolExecution                                │
│  ├─ 收集 NewMessages                                            │
│  ├─ 收集 ContextModifier                                        │
│  └─ 返回 MessageUpdate                                          │
└─────────────────────────┬───────────────────────────────────────┘
                          │
                          ▼
┌─────────────────────────────────────────────────────────────────┐
│                  StreamingToolExecutor                           │
│  ├─ 并发执行多个工具                                            │
│  ├─ 应用 ContextModifiers                                      │
│  └─ Yield MessageUpdate                                         │
└─────────────────────────┬───────────────────────────────────────┘
                          │
                          ▼
┌─────────────────────────────────────────────────────────────────┐
│                        Query                                      │
│  ├─ 处理 MessageUpdate                                          │
│  ├─ 添加到消息列表                                              │
│  └─ 发送给模型                                                  │
└─────────────────────────────────────────────────────────────────┘
```

---

## 总结

Claude Code 的 Skill 机制是一个完整的系统，包含：

1. **多来源发现** - 从文件系统、插件、MCP 等多种来源发现 skill
2. **灵活加载** - 支持启动时加载、动态发现、条件激活等多种模式
3. **安全执行** - 权限检查、参数验证、沙箱隔离
4. **消息集成** - Skill 内容展开为消息，模型直接处理
5. **文件支持** - 变量替换、shell 执行、文件解压

这种设计使得：
- **用户**可以轻松创建自定义 skill
- **模型**可以发现和使用 skill 增强能力
- **系统**可以安全地执行和隔离 skill
