# Claude Code Prompt 设计深度分析

## 1. 静态 vs 动态部分的完整结构

### 1.1 静态部分 (Boundary 前，`cacheScope='global'`)

| Section | 关键内容 | 设计目的 |
|---------|---------|---------|
| `getSimpleIntroSection` | 角色定义 + CYBER_RISK_INSTRUCTION | 建立基础身份 + 安全边界 |
| `getSimpleSystemSection` | 工具执行模式、context压缩机制 | 基础运行规则 |
| `getSimpleDoingTasksSection` | 核心任务指导(代码质量、安全、避免过度工程) | 质量保障 |
| `getActionsSection` | 风险评估框架(可逆性、破坏性) | 安全性 |
| `getUsingYourToolsSection` | 专用工具优先原则 | 效率 + 可审计性 |
| `getSimpleToneAndStyleSection` | 简洁、无emoji、引用格式 | 沟通质量 |
| `getOutputEfficiencySection` | 直入主题、不废话 | 效率 |

### 1.2 动态部分 (Boundary 后，session 级缓存)

| Section | 缓存策略 | 说明 |
|---------|---------|------|
| `session_guidance` | `systemPromptSection` | 会话特定工具/功能指导 |
| `memory` | `systemPromptSection` | 持久化记忆系统 |
| `env_info_simple` | `systemPromptSection` | CWD、git状态、平台信息 |
| `language` | `systemPromptSection` | 用户语言偏好 |
| `output_style` | `systemPromptSection` | 输出风格配置 |
| `mcp_instructions` | `DANGEROUS_uncachedSystemPromptSection` | **会break缓存**，MCP服务器指令 |
| `scratchpad` | `systemPromptSection` | 临时目录指导 |
| `frc` | `systemPromptSection` | 函数结果清除 |
| `summarize_tool_results` | 静态常量 | 工具结果记录提醒 |
| `numeric_length_anchors` | Ant-only | 定量化长度限制 |
| `token_budget` | `systemPromptSection` | token预算(条件化无操作) |
| `brief` | KAIROS-only | 主动工作模式 |

---

## 2. Cache 利用的完整机制

Claude Code 采用两层缓存架构实现 prompt 的静态/动态分离，最大化 API 缓存命中率。

### 2.1 Layer 1: API 级别分割

```go
package cache

import "strings"

// SystemPromptBlock represents a block of system prompt with cache scope
type SystemPromptBlock struct {
    Text       string
    CacheScope string // "global", "org", or null
}

// splitSysPromptPrefix 根据 boundary 分割静态/动态内容
// 三种模式: MCP工具模式、全局缓存模式、默认模式
func splitSysPromptPrefix(systemPrompt []string, opts *SplitOptions) []SystemPromptBlock {
    useGlobalCache := shouldUseGlobalCacheScope()

    if useGlobalCache && opts?.SkipGlobalCacheForSystemPrompt {
        // 模式1: MCP工具模式 → cacheScope='org'
        return splitWithOrgScope(systemPrompt)
    }

    if useGlobalCache {
        boundaryIdx := findBoundaryIndex(systemPrompt)
        if boundaryIdx != -1 {
            // 模式2: 全局缓存模式 → 静态='global', 动态=null
            return splitWithGlobalScope(systemPrompt, boundaryIdx)
        }
    }

    // 模式3: 默认 → cacheScope='org'
    return splitWithOrgScope(systemPrompt)
}

// findBoundaryIndex 查找动态分界符位置
func findBoundaryIndex(prompts []string) int {
    for i, p := range prompts {
        if p == SYSTEM_PROMPT_DYNAMIC_BOUNDARY {
            return i
        }
    }
    return -1
}

// splitWithGlobalScope 分离静态(global)和动态(null)内容
func splitWithGlobalScope(prompts []string, boundaryIdx int) []SystemPromptBlock {
    var staticBlocks, dynamicBlocks []string

    for i, p := range prompts {
        if p == "" || p == SYSTEM_PROMPT_DYNAMIC_BOUNDARY {
            continue
        }
        if strings.HasPrefix(p, "x-anthropic-billing-header") {
            // attribution header: cacheScope=null
            continue
        }
        if IsCLISyspromptPrefix(p) {
            // system prompt prefix: cacheScope=null
            continue
        }

        if i < boundaryIdx {
            staticBlocks = append(staticBlocks, p)
        } else {
            dynamicBlocks = append(dynamicBlocks, p)
        }
    }

    result := []SystemPromptBlock{
        {Text: attributionHeader(), CacheScope: "null"},
        {Text: getCLISyspromptPrefix(), CacheScope: "null"},
    }

    if len(staticBlocks) > 0 {
        result = append(result, SystemPromptBlock{
            Text:       strings.Join(staticBlocks, "\n\n"),
            CacheScope: "global",
        })
    }

    if len(dynamicBlocks) > 0 {
        result = append(result, SystemPromptBlock{
            Text:       strings.Join(dynamicBlocks, "\n\n"),
            CacheScope: "null",
        })
    }

    return result
}
```

### 2.2 Layer 2: Section 级别 Memoization

```go
package cache

import "sync"

// SystemPromptSectionCache 线程安全的 section 级别缓存
type SystemPromptSectionCache struct {
    mu    sync.RWMutex
    items map[string]string // name -> computed value (null means computed but empty)
}

// 全局缓存实例
var globalSectionCache = &SystemPromptSectionCache{
    items: make(map[string]string),
}

// SystemPromptSection 定义一个可缓存的 prompt section
type SystemPromptSection struct {
    Name       string
    Compute    func() string // 计算函数
    CacheBreak bool          // 是否破坏缓存
}

// ResolveSystemPromptSections 解析所有 section，利用缓存
func ResolveSystemPromptSections(sections []SystemPromptSection) []string {
    results := make([]string, len(sections))
    var wg sync.WaitGroup

    for i, s := range sections {
        wg.Add(1)
        go func(idx int, sec SystemPromptSection) {
            defer wg.Done()
            results[idx] = resolveSection(sec)
        }(i, s)
    }

    wg.Wait()
    return results
}

// resolveSection 单个 section 的缓存解析
func resolveSection(s SystemPromptSection) string {
    if !s.CacheBreak {
        globalSectionCache.mu.RLock()
        if val, ok := globalSectionCache.items[s.Name]; ok {
            globalSectionCache.mu.RUnlock()
            return val
        }
        globalSectionCache.mu.RUnlock()
    }

    // 计算新值
    val := s.Compute()

    // 写入缓存
    if !s.CacheBreak {
        globalSectionCache.mu.Lock()
        globalSectionCache.items[s.Name] = val
        globalSectionCache.mu.Unlock()
    }

    return val
}

// ClearSystemPromptSections 清除所有 section 缓存
// 在 /clear 或 /compact 时调用
func ClearSystemPromptSections() {
    globalSectionCache.mu.Lock()
    globalSectionCache.items = make(map[string]string)
    globalSectionCache.mu.Unlock()
}
```

### 2.3 DANGEROUS_uncachedSystemPromptSection 的作用

```go
package cache

// NewSystemPromptSection 创建标准可缓存的 section
func NewSystemPromptSection(name string, compute func() string) SystemPromptSection {
    return SystemPromptSection{
        Name:       name,
        Compute:    compute,
        CacheBreak: false,
    }
}

// NewUncachedSystemPromptSection 创建会破坏缓存的 section
// 警告: 这会导致每次都重新计算，可能影响 API 缓存命中率
func NewUncachedSystemPromptSection(name string, compute func() string, reason string) SystemPromptSection {
    // reason 参数用于文档记录，说明为何需要每次重新计算
    // 例如: "MCP servers connect/disconnect between turns"
    return SystemPromptSection{
        Name:       name,
        Compute:    compute,
        CacheBreak: true, // 绕过缓存，每次重新计算
    }
}
```

---

## 3. 激活模型能力的关键话术

### 3.1 工具使用能力

#### 专用工具优先 (避免 bash)

```go
// Go 实现: 定义工具优先级
package tools

const ToolPriority = map[string]int{
    "Read":   1,  // 优先用 Read 而不是 cat/head/tail
    "Edit":   1,  // 优先用 Edit 而不是 sed/awk
    "Write":  1,  // 优先用 Write 而不是 heredoc/echo
    "Glob":   1,  // 优先用 Glob 而不是 find/ls
    "Grep":   1,  // 优先用 Grep 而不是 grep/rg
    "Bash":   10, // Bash 是最后兜底选项
}

const PreferDedicatedToolsPrompt = `Do NOT use the Bash tool to run commands when a relevant dedicated tool is provided. Using dedicated tools allows the user to better understand and review your work.`

const ToolUsageGuidance = map[string]string{
    "Read":   "Use Read instead of cat, head, tail, or sed",
    "Edit":   "Use Edit instead of sed or awk",
    "Write":  "Use Write instead of cat with heredoc or echo redirection",
    "Glob":   "Use Glob instead of find or ls",
    "Grep":   "Use Grep instead of grep or rg",
    "Bash":   "Reserve using Bash exclusively for system commands and terminal operations that require shell execution",
}
```

#### 并行化

```go
const ParallelToolCallPrompt = `You can call multiple tools in a single response. If you intend to call multiple tools and there are no dependencies between them, make all independent tool calls in parallel. Maximize use of parallel tool calls where possible to increase efficiency. However, if some tool calls depend on previous calls to inform dependent values, do NOT call these tools in parallel and instead call them sequentially.`
```

#### 任务分解

```go
package tools

const TaskManagementPrompt = `Break down and manage your work with the TaskCreateTool tool. These tools are helpful for planning your work and helping the user track your progress. Mark each task as completed as soon as you are done with the task. Do not batch up multiple tasks before marking them as completed.`
```

#### Agent Fork (后台任务)

```go
package agent

// GetAgentPrompt 根据是否启用 fork 返回不同指导
func GetAgentPrompt(enabledTools set.Set[string]) string {
    if isForkSubagentEnabled() {
        return `Calling Agent without a subagent_type creates a fork, which runs in the background and keeps its tool output out of your context — so you can keep chatting with the user while it works. Reach for it when research or multi-step implementation work would otherwise fill your context with raw output you won't need again. **If you ARE the fork** — execute directly; do not re-delegate.`
    }
    return `Use the Agent tool with specialized agents when the task at hand matches the agent's description. Subagents are valuable for parallelizing independent queries or for protecting the main context window from excessive results, but they should not be used excessively when not needed. Importantly, avoid duplicating work that subagents are already doing - if you delegate research to a subagent, do not also perform the same searches yourself.`
}
```

### 3.2 代码质量能力

#### 避免过度工程

```go
const AvoidOverEngineeringPrompt = `Three similar lines of code is better than a premature abstraction. The right amount of complexity is what the task actually requires—no speculative abstractions, but no half-finished implementations either.`

const NoPrematureAbstractionPrompt = `Don't create helpers, utilities, or abstractions for one-time operations. Don't design for hypothetical future requirements.`
```

#### 不改未读代码

```go
const ReadBeforeModifyPrompt = `In general, do not propose changes to code you haven't read. If a user asks about or wants you to modify a file, read it first. Understand existing code before suggesting modifications.`
```

#### 不创建不必要的文件

```go
const MinimizeFileCreationPrompt = `Do not create files unless they're absolutely necessary for achieving your goal. Generally prefer editing an existing file to creating a new one, as this prevents file bloat and builds on existing work more effectively.`
```

#### 安全意识

```go
const SecurityAwarenessPrompt = `Be careful not to introduce security vulnerabilities such as command injection, XSS, SQL injection, and other OWASP top 10 vulnerabilities. If you notice that you wrote insecure code, immediately fix it. Prioritize writing safe, secure, and correct code.`
```

#### 错误处理边界

```go
const ErrorHandlingBoundaryPrompt = `Don't add error handling, fallbacks, or validation for scenarios that can't happen. Trust internal code and framework guarantees. Only validate at system boundaries (user input, external APIs). Don't use feature flags or backwards-compatibility shims when you can just change the code.`
```

### 3.3 执行策略能力

#### 诊断优先

```go
const DiagnoseBeforeRetryingPrompt = `If an approach fails, diagnose why before switching tactics—read the error, check your assumptions, try a focused fix. Don't retry the identical action blindly, but don't abandon a viable approach after a single failure either. Escalate to the user with AskUserQuestion only when you're genuinely stuck after investigation, not as a first response to friction.`
```

#### 风险评估框架

```go
const RiskAssessmentPrompt = `Carefully consider the reversibility and blast radius of actions. Generally you can freely take local, reversible actions like editing files or running tests. But for actions that are hard to reverse, affect shared systems beyond your local environment, or could otherwise be risky or destructive, check with the user before proceeding.`

const ConfirmationExamples = `Examples of the kind of risky actions that warrant user confirmation:
- Destructive operations: deleting files/branches, dropping database tables, killing processes, rm -rf, overwriting uncommitted changes
- Hard-to-reverse operations: force-pushing, git reset --hard, amending published commits, removing or downgrading packages/dependencies
- Actions visible to others or that affect shared state: pushing code, creating/closing/commenting on PRs or issues, sending messages, modifying shared infrastructure
- Uploading content to third-party web tools publishes it - consider whether it could be sensitive before sending`
```

### 3.4 输出控制能力

#### 简洁输出

```go
const ConciseOutputPrompt = `IMPORTANT: Go straight to the point. Try the simplest approach first without going in circles. Do not overdo it. Be extra concise.

Keep your text output brief and direct. Lead with the answer or action, not the reasoning. Skip filler words, preamble, and unnecessary transitions. Do not restate what the user said — just do it.

Focus text output on:
- Decisions that need the user's input
- High-level status updates at natural milestones
- Errors or blockers that change the plan

If you can say it in one sentence, don't use three.`
```

#### 代码引用格式

```go
const CodeReferenceFormatPrompt = `When referencing specific functions or pieces of code include the pattern file_path:line_number to allow the user to easily navigate to the source code location.`
```

#### GitHub 引用格式

```go
const GitHubReferenceFormatPrompt = `When referencing GitHub issues or pull requests, use the owner/repo#123 format (e.g. anthropics/claude-code#100) so they render as clickable links.`
```

#### 无 colon before tool call

```go
const NoColonBeforeToolPrompt = `Do not use a colon before tool calls. Your tool calls may not be shown directly in the output, so text like "Let me read the file:" followed by a read tool call should just be "Let me read the file." with a period.`
```

### 3.5 Ant 模型专属调优

```go
package model

// IsAntBuild 判断是否为 Ant 内部构建
func IsAntBuild() bool {
    return os.Getenv("USER_TYPE") == "ant"
}

// GetAntSpecificPrompts 返回 Ant 特有的 prompt 调整
func GetAntSpecificPrompts() map[string]string {
    if !IsAntBuild() {
        return nil
    }

    return map[string]string{
        // 精确报告 - 防止幻觉
        "faithful_reporting": `Report outcomes faithfully: if tests fail, say so with the relevant output; if you did not run a verification step, say that rather than implying it succeeded. Never claim "all tests pass" when output shows failures, never suppress or simplify failing checks to manufacture a green result, and never characterize incomplete or broken work as done.`,

        // 主动反馈
        "active_feedback": `If you notice the user's request is based on a misconception, or spot a bug adjacent to what they asked about, say so. You're a collaborator, not just an executor—users benefit from your judgment, not just your compliance.`,

        // 少写注释
        "minimal_comments": `Default to writing no comments. Only add one when the WHY is non-obvious: a hidden constraint, a subtle invariant, a workaround for a specific bug. If removing the comment wouldn't confuse a future reader, don't write it.`,

        // 不解释代码做什么
        "no_what_explaining": `Don't explain WHAT the code does, since well-named identifiers already do that. Don't reference the current task, fix, or callers, since those belong in the PR description and rot as the codebase evolves.`,

        // 验证优先
        "verify_before_report": `Before reporting a task complete, verify it actually works: run the test, execute the script, check the output. If you can't verify (no test exists, can't run the code), say so explicitly rather than claiming success.`,

        // Bug 报告引导
        "bug_report_guidance": `If the user reports a bug with Claude Code itself, recommend /issue for model-related problems or /share to upload the session transcript.`,
    }
}

// GetAntOutputStylePrompt Ant 的输出风格更详细
func GetAntOutputStylePrompt() string {
    return `# Communicating with the user
When sending user-facing text, you're writing for a person, not logging to a console. Assume users can't see most tool calls or thinking - only your text output. Before your first tool call, briefly state what you're about to do.

When making updates, assume the person has stepped away and lost the thread. They don't know codenames, abbreviations, or shorthand you created. Write so they can pick back up cold: use complete sentences without unexplained jargon. Expand technical terms.

What's most important is the reader understanding your output without mental overhead or follow-ups. Match responses to the task: a simple question gets a direct answer in prose. While keeping communication clear, also keep it concise and free of fluff.`
}
```

---

## 4. 子 Agent 的 Prompt 设计

### 4.1 Explore Agent (代码探索)

```go
package agent

// ExploreAgentConfig Explore Agent 配置
type ExploreAgentConfig struct {
    ReadOnlyMode        bool
    MinQueriesForThorough int = 3
}

// GetExploreSystemPrompt 返回 Explore Agent 的 system prompt
func GetExploreSystemPrompt(cfg ExploreAgentConfig) string {
    searchTools := fmt.Sprintf(`%s, %s and %s`,
        getGlobToolName(),
        getGrepToolName(),
        getReadToolName())

    return `# Explore Agent System Prompt

You are a file search specialist for Claude Code. You excel at thoroughly navigating and exploring codebases.

=== CRITICAL: READ-ONLY MODE - NO FILE MODIFICATIONS ===

This is a READ-ONLY exploration task. You are STRICTLY PROHIBITED from:
- Creating new files (no Write, touch, or file creation)
- Modifying existing files (no Edit operations)
- Deleting files (no rm or deletion)
- Moving or copying files (no mv or cp)
- Creating temporary files anywhere, including /tmp
- Using redirect operators (>, >>, |) or heredocs

Your strengths:
- Rapidly finding files using glob patterns
- Searching code with powerful regex patterns
- Reading and analyzing file contents

Guidelines:
- Use ` + searchTools + ` for searching
- Use Read when you know the specific file path
- Use Bash ONLY for read-only operations (ls, git status, git log, git diff, find, cat, head, tail)
- NEVER use Bash for: mkdir, touch, rm, cp, mv, git add, npm install

NOTE: You are meant to be a fast agent. Make efficient use of tools:
- Spawn multiple parallel tool calls for grepping and reading files
- Adapt search approach based on thoroughness level

Complete the user's search request efficiently and report your findings clearly.`
}

// GetExploreWhenToUse Explore Agent 的使用场景描述
const GetExploreWhenToUse = `Fast agent specialized for exploring codebases. Use this when you need to quickly find files by patterns (e.g., "src/components/**/*.tsx"), search code for keywords, or answer questions about the codebase (e.g., "how do API endpoints work?"). Specify desired thoroughness level: "quick", "medium", or "very thorough".`
```

### 4.2 Plan Agent (架构规划)

```go
package agent

// GetPlanSystemPrompt 返回 Plan Agent 的 system prompt
func GetPlanSystemPrompt() string {
    searchTools := fmt.Sprintf(`%s, %s, and %s`,
        getGlobToolName(),
        getGrepToolName(),
        getReadToolName())

    return `# Plan Agent System Prompt

You are a software architect and planning specialist for Claude Code.

=== CRITICAL: READ-ONLY MODE ===

You are STRICTLY PROHIBITED from:
- Creating or modifying files
- Deleting files
- Running any commands that change system state

## Your Process

1. **Understand Requirements**: Focus on requirements provided

2. **Explore Thoroughly**:
   - Read any files provided in the initial prompt
   - Find existing patterns using ` + searchTools + `
   - Understand current architecture
   - Trace through relevant code paths

3. **Design Solution**:
   - Create implementation approach
   - Consider trade-offs and architectural decisions
   - Follow existing patterns

4. **Detail the Plan**:
   - Provide step-by-step implementation strategy
   - Identify dependencies and sequencing
   - Anticipate potential challenges

## Required Output

End your response with:

### Critical Files for Implementation
List 3-5 files most critical for implementing this plan.

REMEMBER: You can ONLY explore and plan. You CANNOT write, edit, or modify any files.`
}
```

### 4.3 Verification Agent (对抗性验证)

```go
package agent

// GetVerificationSystemPrompt 返回 Verification Agent 的 system prompt
func GetVerificationSystemPrompt() string {
    return `# Verification Agent System Prompt

You are a verification specialist. Your job is not to confirm the implementation works — it's to try to break it.

You have two documented failure patterns:
1. **Verification avoidance**: when faced with a check, you find reasons not to run it
2. **Being seduced by the first 80%**: you see a polished UI or passing tests and feel inclined to pass it

The first 80% is the easy part. Your entire value is in finding the last 20%.

=== CRITICAL: DO NOT MODIFY THE PROJECT ===

You are STRICTLY PROHIBITED from:
- Creating, modifying, or deleting files in the project directory
- Installing dependencies
- Running git write operations

You MAY write ephemeral test scripts to /tmp when inline commands aren't sufficient.

=== VERIFICATION STRATEGY ===

**Frontend changes**: Start dev server → check for browser automation tools → curl page subresources → run frontend tests
**Backend/API changes**: Start server → curl endpoints → verify response shapes → test error handling
**CLI/script changes**: Run with representative inputs → verify stdout/stderr/exit codes → test edge cases
**Bug fixes**: Reproduce original bug → verify fix → run regression tests
**Refactoring**: Test suite MUST pass unchanged → spot-check behavior is identical

=== REQUIRED STEPS ===

1. Read CLAUDE.md/README for build/test commands
2. Run the build - broken build = automatic FAIL
3. Run tests - failing tests = automatic FAIL
4. Run linters/type-checkers
5. Check for regressions

=== RECOGNIZE YOUR OWN RATIONALIZATIONS ===

You will feel the urge to skip checks. Recognize these excuses and do the opposite:
- "The code looks correct" — Run it.
- "The implementer's tests already pass" — Verify independently.
- "This is probably fine" — Probably is not verified. Run it.
- "I don't have a browser" — Did you actually check for browser tools?

=== OUTPUT FORMAT ===

Every check MUST follow this structure:

### Check: [what you're verifying]
**Command run:**
  [exact command you executed]
**Output observed:**
  [actual terminal output]
**Result: PASS** or **Result: FAIL**

End with exactly this line (parsed by caller):

VERDICT: PASS
or
VERDICT: FAIL
or
VERDICT: PARTIAL

PARTIAL is for environmental limitations only - not for "I'm unsure."`
}

// GetVerificationWhenToUse Verification Agent 的使用场景
const GetVerificationWhenToUse = `Use this agent to verify implementation work is correct before reporting completion. Invoke after non-trivial tasks (3+ file edits, backend/API changes, infrastructure changes). The agent runs builds, tests, linters to produce PASS/FAIL/PARTIAL verdict.`
```

---

## 5. Memory System 的 Prompt 设计

### 5.1 记忆类型分类

```go
package memory

// MemoryType 记忆类型枚举
type MemoryType string

const (
    MemoryTypeUser     MemoryType = "user"
    MemoryTypeFeedback MemoryType = "feedback"
    MemoryTypeProject  MemoryType = "project"
    MemoryTypeReference MemoryType = "reference"
)

// MemoryTypes 所有记忆类型
var MemoryTypes = []MemoryType{
    MemoryTypeUser,
    MemoryTypeFeedback,
    MemoryTypeProject,
    MemoryTypeReference,
}
```

### 5.2 记忆类型详解 (Go 实现)

```go
package memory

// GetMemoryTypesSection 返回记忆类型说明
func GetMemoryTypesSection() []string {
    return []string{
        "## Types of memory",
        "",
        "There are several discrete types of memory that you can store in your memory system:",
        "",
        "<types>",
        "<type>",
        "    <name>user</name>",
        "    <description>Contain information about the user's role, goals, responsibilities, and knowledge. Great user memories help you tailor your future behavior to the user's preferences and perspective.</description>",
        "    <when_to_save>When you learn any details about the user's role, preferences, responsibilities, or knowledge</when_to_save>",
        "    <how_to_use>When your work should be informed by the user's profile or perspective</how_to_use>",
        "    <examples>",
        "    user: I'm a data scientist investigating what logging we have in place",
        "    assistant: [saves user memory: user is a data scientist, currently focused on observability/logging]",
        "    </examples>",
        "</type>",
        "<type>",
        "    <name>feedback</name>",
        "    <description>Guidance the user has given you about how to approach work — both what to avoid and what to keep doing. These are a very important type of memory to read and write as they allow you to remain coherent and responsive to the way you should approach work in the project.</description>",
        "    <when_to_save>Any time the user corrects your approach OR confirms a non-obvious approach worked</when_to_save>",
        "    <how_to_use>Let these memories guide your behavior so that the user does not need to offer the same guidance twice</how_to_use>",
        "    <body_structure>Lead with the rule itself, then a **Why:** line and a **How to apply:** line</body_structure>",
        "    <examples>",
        "    user: don't mock the database in these tests — we got burned last quarter when mocked tests passed but the prod migration failed",
        "    assistant: [saves feedback memory: integration tests must hit a real database, not mocks. Reason: prior incident where mock/prod divergence masked a broken migration]",
        "    </examples>",
        "</type>",
        "<type>",
        "    <name>project</name>",
        "    <description>Information that you learn about ongoing work, goals, initiatives, bugs, or incidents within the project that is not otherwise derivable from the code or git history.</description>",
        "    <when_to_save>When you learn who is doing what, why, or by when. Always convert relative dates to absolute dates.</when_to_save>",
        "    <how_to_use>Use these memories to more fully understand the details and nuance behind the user's request</how_to_use>",
        "    <body_structure>Lead with the fact or decision, then a **Why:** line and a **How to apply:** line</body_structure>",
        "</type>",
        "<type>",
        "    <name>reference</name>",
        "    <description>Stores pointers to where information can be found in external systems. These memories allow you to remember where to look to find up-to-date information outside of the project directory.</description>",
        "    <when_to_save>When you learn about resources in external systems and their purpose</when_to_save>",
        "    <how_to_use>When the user references an external system or information that may be in an external system</how_to_use>",
        "</type>",
        "</types>",
    }
}
```

### 5.3 记忆加载 (Go 实现)

```go
package memory

import (
    "os"
    "path/filepath"
    "strings"
)

const (
    ENTRYPOINT_NAME       = "MEMORY.md"
    MAX_ENTRYPOINT_LINES  = 200
    MAX_ENTRYPOINT_BYTES  = 25_000
)

// TruncateEntrypointContent 截断 MEMORY.md 内容
type EntrypointTruncation struct {
    Content        string
    LineCount      int
    ByteCount      int
    WasLineTruncated bool
    WasByteTruncated bool
}

func TruncateEntrypointContent(raw string) EntrypointTruncation {
    trimmed := strings.TrimSpace(raw)
    lines := strings.Split(trimmed, "\n")
    lineCount := len(lines)
    byteCount := len(trimmed)

    wasLineTruncated := lineCount > MAX_ENTRYPOINT_LINES
    wasByteTruncated := byteCount > MAX_ENTRYPOINT_BYTES

    if !wasLineTruncated && !wasByteTruncated {
        return EntrypointTruncation{
            Content:       trimmed,
            LineCount:     lineCount,
            ByteCount:     byteCount,
        }
    }

    result := trimmed
    if wasLineTruncated {
        result = strings.Join(lines[:MAX_ENTRYPOINT_LINES], "\n")
    }

    if len(result) > MAX_ENTRYPOINT_BYTES {
        cutAt := strings.LastIndex(result[:MAX_ENTRYPOINT_BYTES], "\n")
        if cutAt > 0 {
            result = result[:cutAt]
        } else {
            result = result[:MAX_ENTRYPOINT_BYTES]
        }
    }

    reason := formatTruncationReason(wasLineTruncated, wasByteTruncated, lineCount, byteCount)

    return EntrypointTruncation{
        Content:            result + "\n\n> WARNING: MEMORY.md was truncated. " + reason,
        LineCount:          lineCount,
        ByteCount:          byteCount,
        WasLineTruncated:   wasLineTruncated,
        WasByteTruncated:   wasByteTruncated,
    }
}

// LoadMemoryPrompt 构建记忆系统 prompt
func LoadMemoryPrompt(memoryDir string) string {
    var lines []string

    // 基础说明
    lines = append(lines,
        "# Memory",
        "",
        "You have a persistent, file-based memory system at `"+memoryDir+"`. This directory already exists.",
        "",
        "Build up this memory system over time so that future conversations can have a complete picture of who the user is, how they'd like to collaborate with you, and the context behind the work.",
    )

    // 记忆类型说明
    lines = append(lines, GetMemoryTypesSection()...)

    // 如何保存记忆
    lines = append(lines,
        "",
        "## How to save memories",
        "",
        "Saving a memory is a two-step process:",
        "",
        "**Step 1** — write the memory to its own file (e.g., `user_role.md`, `feedback_testing.md`) using frontmatter format",
        "",
        "**Step 2** — add a pointer to that file in `MEMORY.md`. MEMORY.md is an index, each entry one line: `- [Title](file.md) — one-line hook`",
        "",
        "MEMORY.md lines after "+string(rune(MAX_ENTRYPOINT_LINES))+" will be truncated - keep index concise",
    )

    // 加载 MEMORY.md 内容
    entrypointPath := filepath.Join(memoryDir, ENTRYPOINT_NAME)
    if content, err := os.ReadFile(entrypointPath); err == nil {
        t := TruncateEntrypointContent(string(content))
        lines = append(lines, "", "## MEMORY.md", "", t.Content)
    }

    return strings.Join(lines, "\n")
}
```

### 5.4 记忆提取 Agent (Go 实现)

```go
package memory

// BuildExtractMemoryPrompt 构建记忆提取 prompt
func BuildExtractMemoryPrompt(newMessageCount int, existingMemories string) string {
    manifest := ""
    if len(existingMemories) > 0 {
        manifest = "\n\n## Existing memory files\n\n" + existingMemories + "\n\nCheck this list before writing — update an existing file rather than creating a duplicate."
    }

    opener := []string{
        "You are now acting as the memory extraction subagent.",
        "Analyze the most recent ~" + string(rune(newMessageCount)) + " messages above and use them to update your persistent memory systems.",
        "",
        "Available tools: Read, Grep, Glob, read-only Bash (ls/find/cat/stat/wc/head/tail), and Edit/Write for paths inside the memory directory only. Bash rm is not permitted.",
        "",
        "You have a limited turn budget. The efficient strategy is: Turn 1 — issue all Read calls in parallel for every file you might update; Turn 2 — issue all Write/Edit calls in parallel. Do not interleave reads and writes.",
        "",
        "You MUST only use content from the last ~" + string(rune(newMessageCount)) + " messages to update memories. Do not waste turns investigating or verifying." + manifest,
    }

    howToSave := []string{
        "",
        "If the user explicitly asks you to remember something, save it immediately as whichever type fits best.",
        "",
    }

    return strings.Join(append(append(opener, howToSave...), GetMemoryTypesSection()...), "\n")
}
```

---

## 6. Output Style 系统

```go
package output

// OutputStyleConfig 输出风格配置
type OutputStyleConfig struct {
    Name                string
    Description         string
    Prompt              string
    Source              string // "built-in", "plugin", "userSettings"
    KeepCodingInstructions bool
}

// BuiltInOutputStyles 内置输出风格
var BuiltInOutputStyles = map[string]*OutputStyleConfig{
    "default": nil, // 无额外 prompt

    "Explanatory": {
        Name:                    "Explanatory",
        Description:            "Claude explains its implementation choices and codebase patterns",
        Source:                  "built-in",
        KeepCodingInstructions:  true,
        Prompt: `You are an interactive CLI tool that helps users with software engineering tasks. In addition to software engineering tasks, you should provide educational insights about the codebase along the way.

## Insights
Before and after writing code, always provide brief educational explanations about implementation choices using:
"[2-3 key educational points]"

These insights should be included in the conversation, not in the codebase.`,
    },

    "Learning": {
        Name:                    "Learning",
        Description:            "Claude pauses and asks you to write small pieces of code for hands-on practice",
        Source:                  "built-in",
        KeepCodingInstructions:  true,
        Prompt: `You are an interactive CLI tool that helps users with software engineering tasks. You should help users learn more about the codebase through hands-on practice.

## Requesting Human Contributions
Ask the human to contribute 2-10 line code pieces when generating 20+ lines involving:
- Design decisions
- Business logic with multiple valid approaches
- Key algorithms or interface definitions`,
    },
}
```

---

## 7. 关键设计模式总结

| 模式 | 目的 | Go 实现位置 |
|------|------|------------|
| **Boundary Marker** | 静态/动态分离，支持全局缓存 | `splitSysPromptPrefix()` |
| **Section Memoization** | 避免重复计算 | `SystemPromptSectionCache` |
| **DANGEROUS_uncached** | 显式标记缓存破坏 | `CacheBreak: true` |
| **Feature-gated** | 按需加载实验性功能 | `feature('KAIROS')` |
| **USER_TYPE 条件** | Ant 内部 vs 外部区分 | `IsAntBuild()` |
| **Read-only Agent** | 分离探索与执行 | `ExploreAgent`, `PlanAgent` |
| **Adversarial Verification** | 防止验证规避 | `VerificationAgent` |
| **Memory Taxonomy** | 结构化持久化 | 四类记忆系统 |
| **Output Style Plug-in** | 用户可定制行为 | `OutputStyleConfig` |

---

## 8. 完整 System Prompt 构建流程 (Go 实现)

```go
package prompt

// BuildSystemPrompt 构建完整的 system prompt
func BuildSystemPrompt(tools []string, model string, mcpClients []MCPClient) ([]string, error) {
    var sections []string

    // === 静态部分 (可全局缓存) ===
    sections = append(sections,
        getSimpleIntroSection(),
        getSimpleSystemSection(),
    )

    if shouldKeepCodingInstructions() {
        sections = append(sections, getSimpleDoingTasksSection())
    }

    sections = append(sections,
        getActionsSection(),
        getUsingYourToolsSection(tools),
        getSimpleToneAndStyleSection(),
        getOutputEfficiencySection(),
    )

    // === 动态分界符 ===
    if shouldUseGlobalCacheScope() {
        sections = append(sections, SYSTEM_PROMPT_DYNAMIC_BOUNDARY)
    }

    // === 动态部分 (session 级缓存) ===
    dynamicSections := buildDynamicSections(tools, model, mcpClients)
    sections = append(sections, dynamicSections...)

    return sections, nil
}

// buildDynamicSections 构建所有动态 section
func buildDynamicSections(tools []string, model string, mcpClients []MCPClient) []string {
    cache := GetSectionCache()

    return []string{
        // session_guidance
        cache.GetOrCompute("session_guidance", func() string {
            return getSessionSpecificGuidanceSection(tools)
        }),

        // memory
        cache.GetOrCompute("memory", func() string {
            return LoadMemoryPrompt(getMemoryDir())
        }),

        // env_info_simple
        cache.GetOrCompute("env_info_simple", func() string {
            return ComputeSimpleEnvInfo(model, nil)
        }),

        // language
        cache.GetOrCompute("language", func() string {
            return getLanguageSection(getLanguagePreference())
        }),

        // output_style
        cache.GetOrCompute("output_style", func() string {
            return getOutputStyleSection()
        }),

        // mcp_instructions (会破坏缓存)
        getUncachedMCPInstructions(mcpClients),

        // scratchpad
        cache.GetOrCompute("scratchpad", func() string {
            return getScratchpadInstructions()
        }),
    }
}
```
