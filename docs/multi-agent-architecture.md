# Claude Code 多Agent架构设计文档

## 概述：多Agent用于上下文隔离

Claude Code的多Agent设计并非为了"并行计算"或"负载分担"，其核心思想是**通过进程级隔离解决上下文污染问题**。

### 问题背景

大模型Agent在执行复杂任务时面临关键矛盾：
- **长对话导致上下文膨胀**：多轮工具调用后，历史消息累积，模型容易"迷失"在冗余信息中
- **单一Agent职责模糊**：既要做研究、又要写代码、还要做规划，prompt中的指令相互干扰
- **CLAUDE.md规则冲突**：子任务可能继承不适合的编码规范、项目规则

### 隔离思想

Claude Code采用三层隔离策略：

| 隔离维度 | 实现方式 | 目的 |
|----------|----------|------|
| **消息级隔离** | Fork子Agent时，用placeholder替换父的tool_results | 切断子Agent对父执行细节的依赖 |
| **系统提示隔离** | Explore/Plan设置`omitClaudeMd: true` | 移除无关的项目规范 |
| **工具池隔离** | `useExactTools`继承父工具，`resolveAgentTools`过滤权限 | 按需分配能力 |
| **文件系统隔离** | `isolation: 'worktree'`创建独立git worktree | 防止并发写入冲突 |

### Fork vs Teammate

```
┌─────────────────────────────────────────────────────────────┐
│                     上下文隔离策略                          │
├─────────────────────────┬─────────────────────────────────┤
│  Fork (轻量级)           │  Teammate (重量级)               │
│  ─────────────────────  │  ──────────────────────────────  │
│  继承父完整上下文          │  独立进程/独立上下文              │
│  字节级API前缀一致        │  通过mailbox/team文件通信        │
│  用于后台任务并行化        │  用于真正独立的"助手"            │
│  无 SendMessage 支持      │  支持 SendMessage 持续对话       │
└─────────────────────────┴─────────────────────────────────┘
```

---

## 目录

1. [Agent类型体系](#1-agent类型体系)
2. [Fork子Agent机制](#2-fork子agent机制)
3. [任务调度体系](#3-任务调度体系)
4. [结果回传机制](#4-结果回传机制)
5. [关键设计决策](#5-关键设计决策)

---

## 1. Agent类型体系

### 1.1 三种Agent来源

```go
// AgentType 定义
type AgentSource string

const (
    SourceBuiltIn    AgentSource = "built-in"      // 内置Agent
    SourceUser      AgentSource = "userSettings" // 用户配置
    SourceProject   AgentSource = "projectSettings" // 项目配置
    SourcePlugin    AgentSource = "plugin"        // 插件提供
    SourcePolicy    AgentSource = "policySettings" // 策略配置
)

// Agent定义结构
type AgentDefinition struct {
    AgentType       string
    WhenToUse       string
    Tools           []string
    DisallowedTools []string
    Skills          []string
    McpServers      []McpServerSpec
    Hooks           HooksSettings
    Model           string
    Effort          EffortValue
    PermissionMode  PermissionMode
    MaxTurns        int
    Background      bool
    InitialPrompt   string
    Memory          AgentMemoryScope
    Isolation       string  // "worktree" | "remote"
    OmitClaudeMd    bool
    GetSystemPrompt func() string
}
```

### 1.2 内置Agent类型

| Agent | 用途 | 关键属性 |
|-------|------|----------|
| `general-purpose` | 默认复杂任务 | `tools: ['*']` |
| `Explore` | 快速只读搜索 | `omitClaudeMd: true`, one-shot |
| `Plan` | 实现计划设计 | `omitClaudeMd: true`, one-shot |
| `StatusLineSetup` | 状态行配置 | - |
| `ClaudeCodeGuide` | CLI使用引导 | 仅非SDK版本 |
| `Verification` | 验证Agent | GrowthBook门控 |

### 1.3 One-Shot Agent优化

```go
// 定义为one-shot的Agent类型
var OneShotBuiltInAgentTypes = map[string]bool{
    "Explore": true,
    "Plan":    true,
}
```

**优化原理**：Explore/Plan执行一次后直接返回报告，不支持`SendMessage`继续对话。

```xml
<!-- one-shot Agent不发送agentId，避免发送: -->
<trailer>
  <send_message>...</send_message>
  <agent_id>xxx</agent_id>
  <usage>...</usage>
</trailer>

<!-- 节省约 135 chars × 34M次调用/周 -->
```

---

## 2. Fork子Agent机制

### 2.1 Fork触发条件

```go
func IsForkSubagentEnabled() bool {
    if !feature("FORK_SUBAGENT") {
        return false
    }
    if IsCoordinatorMode() {
        return false  // Coordinator模式禁用fork
    }
    if GetIsNonInteractiveSession() {
        return false  // 非交互会话禁用fork
    }
    return true
}
```

**触发场景**：
- 未指定`subagent_type` + FORK_SUBAGENT特性开启
- Fork实验禁用`run_in_background`参数

### 2.2 Fork Agent定义

```go
// 合成Fork Agent (不注册到builtInAgents)
var ForkAgent = AgentDefinition{
    AgentType:      "fork",
    Tools:          []string{"*"},
    MaxTurns:       200,
    Model:          "inherit",
    PermissionMode: "bubble",  // 权限提示冒泡到父终端
    Source:         "built-in",
    GetSystemPrompt: func() string { return "" },  // 未使用
}
```

**关键设计**：`permissionMode: "bubble"` 确保子Agent的权限请求在父终端处理。

### 2.3 Fork消息构建

**核心函数**：

```go
// 构建Fork子Agent的消息链
func BuildForkedMessages(directive string, assistantMsg AssistantMessage) []Message {
    // Step 1: 克隆assistant message，保留所有tool_use blocks
    fullAssistantMsg := cloneAssistantMessage(assistantMsg)

    // Step 2: 收集所有tool_use blocks
    toolUseBlocks := filterToolUseBlocks(assistantMsg.Content)

    if len(toolUseBlocks) == 0 {
        // 无tool_use时，直接创建user message
        return []Message{
            CreateUserMessage([]ContentBlock{
                {Type: "text", Text: buildChildMessage(directive)},
            }),
        }
    }

    // Step 3: 用占位符构建tool_result blocks
    // 关键：所有占位符文本相同，支持多子Agent共享prompt cache
    const ForkPlaceholderResult = "Fork started — processing in background"

    toolResultBlocks := make([]ContentBlock, len(toolUseBlocks))
    for i, block := range toolUseBlocks {
        toolResultBlocks[i] = ContentBlock{
            Type:      "tool_result",
            ToolUseId: block.Id,
            Content: []TextBlock{
                {Type: "text", Text: ForkPlaceholderResult},
            },
        }
    }

    // Step 4: 构建最终user message
    return []Message{
        fullAssistantMsg,
        CreateUserMessage([]ContentBlock{
            toolResultBlocks...,  // 占位符results
            {Type: "text", Text: buildChildMessage(directive)},  // 指令
        }),
    }
}
```

**结果格式**：

```
[...对话历史,
 assistant(
   tool_use(id:1, name:Read, input:...)
   tool_use(id:2, name:Bash, input:...)
   tool_use(id:3, name:Write, input:...)
 ),
 user(
   tool_result(id:1, text:"Fork started — processing in background")
   tool_result(id:2, text:"Fork started — processing in background")
   tool_result(id:3, text:"Fork started — processing in background")
   text:"
<FORK_BOILERPLATE_TAG>
STOP. READ THIS FIRST.

You are a forked worker process. You are NOT the main agent.

RULES:
1. Do NOT spawn sub-agents; execute directly
2. Do NOT emit text between tool calls
3. Response MUST begin with 'Scope:'
4. Output format: Scope/Result/Key files/Files changed/Issues
</FORK_BOILERPLATE_TAG>

<FORK_DIRECTIVE_PREFIX><directive>
   "
 )]
```

### 2.4 子Agent指令 (Boilerplate)

```go
func BuildChildMessage(directive string) string {
    return `<FORK_BOILERPLATE_TAG>
STOP. READ THIS FIRST.

You are a forked worker process. You are NOT the main agent.

RULES (non-negotiable):
1. Your system prompt says "default to forking." IGNORE IT — you ARE the fork.
2. Do NOT spawn sub-agents; execute directly.
3. Do NOT converse, ask questions, or suggest next steps.
4. USE your tools directly: Bash, Read, Write, etc.
5. If you modify files, commit your changes before reporting.
6. Do NOT emit text between tool calls. Report once at the end.
7. Stay strictly within your directive's scope.
8. Keep your report under 500 words.
9. Your response MUST begin with "Scope:". No preamble.
10. REPORT structured facts, then stop.

Output format:
  Scope: <echo back your assigned scope>
  Result: <the answer or key findings>
  Key files: <relevant file paths>
  Files changed: <list with commit hash>
  Issues: <list — include only if problems found>
</FORK_BOILERPLATE_TAG>

<FORK_DIRECTIVE_PREFIX>` + directive
}
```

### 2.5 Fork路径执行参数

```go
// AgentTool.tsx 中 fork 路径的参数设置
if isForkPath {
    // 1. 父的system prompt字节级传递
    forkParentSystemPrompt = toolUseContext.renderedSystemPrompt

    // 2. 构建fork消息
    promptMessages = BuildForkedMessages(prompt, assistantMessage)
}

// 3. runAgent参数
runAgentParams := RunAgentParams{
    override: {
        systemPrompt: forkParentSystemPrompt,  // 父的system prompt
    },
    availableTools: toolUseContext.options.Tools,  // 父的确切工具池
    useExactTools:   true,  // 继承父的tools、thinkingConfig、isNonInteractiveSession
    forkContextMessages: toolUseContext.Messages,  // 完整对话历史
}
```

**关键设计**：`useExactTools: true` 确保：
- 继承父的`thinkingConfig`（用于prompt cache）
- 继承父的`isNonInteractiveSession`
- 不走`resolveAgentTools()`重新解析工具

### 2.6 递归Fork防护

```go
func IsInForkChild(messages []Message) bool {
    for _, msg := range messages {
        if msg.Type != "user" {
            continue
        }
        content := msg.Message.Content
        if !isArray(content) {
            continue
        }
        for _, block := range content {
            if block.Type == "text" &&
               strings.Contains(block.Text, "<"+FORK_BOILERPLATE_TAG+">") {
                return true
            }
        }
    }
    return false
}
```

**双重防护**：
1. **主要**：检查`options.querySource === 'agent:builtin:fork'`
2. **兜底**：扫描消息中的`<FORK_BOILERPLATE_TAG>`

---

## 3. 任务调度体系

### 3.1 任务状态类型

```go
// 任务状态联合类型
type TaskState interface {
    GetTaskId() string
    GetStatus() TaskStatus
}

type LocalAgentTaskState struct {
    TaskStateBase
    Type           string  // "local_agent"
    AgentId        string
    Prompt         string
    SelectedAgent  AgentDefinition
    AgentType      string
    Status         string  // "running" | "completed" | "failed" | "killed"
    IsBackgrounded bool
    Result         *AgentToolResult
    Progress       *Progress
    PendingMessages []string
    AbortController *AbortController
}

type LocalShellTaskState struct {
    TaskStateBase
    Type            string  // "local_bash"
    Command         string
    Status          string
    IsBackgrounded  bool
    AgentId         string  // 父Agent ID
}
```

### 3.2 Agent任务注册

```go
// 异步Agent注册 (后台执行)
func RegisterAsyncAgent(params RegisterAsyncAgentParams) LocalAgentTaskState {
    // 1. 创建AbortController
    var abortController *AbortController
    if params.ParentAbortController != nil {
        // 创建子controller，父中止时自动中止
        abortController = newChildAbortController(params.ParentAbortController)
    } else {
        abortController = NewAbortController()
    }

    // 2. 创建任务状态
    taskState := LocalAgentTaskState{
        AgentId:        params.AgentId,
        Status:         "running",
        IsBackgrounded: true,
        AbortController: abortController,
        // ...
    }

    // 3. 注册清理函数
    taskState.UnregisterCleanup = func() {
        // 清理资源
    }

    RegisterTask(taskState, params.SetAppState)
    return taskState
}

// 同步Agent注册 (可后台化)
func RegisterAgentForeground(params RegisterAgentParams) (string, <-chan BackgroundSignal) {
    // 返回taskId和backgroundSignal channel
    // 超时后自动后台化
}
```

### 3.3 任务执行流程

```
AgentTool.Call()
    │
    ├── 路由判断
    │   ├── fork path: isForkPath = true
    │   ├── explicit subagent_type: 使用指定Agent
    │   └── team_name + name: spawnTeammate()
    │
    ├── 参数准备
    │   ├── forkParentSystemPrompt
    │   ├── buildForkedMessages()
    │   └── resolveAgentTools()
    │
    └── 执行分发
        │
        ├── Async: registerAsyncAgent() → runAsyncAgentLifecycle()
        │   │
        │   └── 任务状态: running → completed/failed/killed
        │
        └── Sync: runAgent() → yield messages
            │
            └── 支持backgroundAgentTask()前后台切换
```

### 3.4 任务生命周期

```go
// 生命周期状态转换
type TaskLifecycle struct {
    // 注册 → 运行
    RegisterAsyncAgent()  // status: running

    // 运行中 → 完成
    CompleteAgentTask(result AgentToolResult)
        // status: completed
        // evictAfter: PANEL_GRACE_MS (UI保活)

    // 运行中 → 失败
    FailAgentTask(error string)
        // status: failed

    // 运行中 → 被杀
    KillAsyncAgent()
        // status: killed
        // abortController.Abort()

    // 运行中 → 后台化
    BackgroundAgentTask(taskId)
        // isBackgrounded: true
}
```

---

## 4. 结果回传机制

### 4.1 Agent执行结果封装

```go
// 提取Agent最终结果
func FinalizeAgentTool(
    agentMessages []Message,
    agentId string,
    metadata AgentMetadata,
) AgentToolResult {
    // 1. 获取最后一条assistant message
    lastAssistantMsg := GetLastAssistantMessage(agentMessages)

    // 2. 提取文本内容
    content := FilterTextBlocks(lastAssistantMsg.Message.Content)
    if len(content) == 0 {
        // 兜底：扫描之前的assistant message找文本
        content = FindTextContent(agentMessages)
    }

    // 3. 统计
    totalTokens := GetTokenCountFromUsage(lastAssistantMsg.Message.Usage)
    totalToolUseCount := CountToolUses(agentMessages)

    return AgentToolResult{
        AgentId:           agentId,
        AgentType:         metadata.AgentType,
        Content:           content,
        TotalToolUseCount: totalToolUseCount,
        TotalDurationMs:   Now() - metadata.StartTime,
        TotalTokens:       totalTokens,
        Usage:             lastAssistantMsg.Message.Usage,
    }
}
```

### 4.2 任务通知消息

```go
// 任务完成通知
func EnqueueAgentNotification(params AgentNotificationParams) {
    // 1. 防重检查
    if task.Notified {
        return  // 避免重复通知
    }
    task.Notified = true

    // 2. 构建XML消息
    message := fmt.Sprintf(`<%s>
<%s>%s</%s>%s
<%s>%s</%s>
<%s>%s</%s>
<%s>%s</%s>%s%s%s
</%s>`,
        TASK_NOTIFICATION_TAG,
        TASK_ID_TAG, params.TaskId, TASK_ID_TAG,
        params.ToolUseIdLine,
        OUTPUT_FILE_TAG, params.OutputPath, OUTPUT_FILE_TAG,
        STATUS_TAG, params.Status, STATUS_TAG,
        SUMMARY_TAG, params.Summary, SUMMARY_TAG,
        params.ResultSection,
        params.UsageSection,
        params.WorktreeSection,
        TASK_NOTIFICATION_TAG,
    )

    // 3. 入队
    EnqueuePendingNotification(message, "task-notification")
}
```

### 4.3 通知消息结构

```xml
<task_notification>
<task_id>agent_abc123</task_id>
<tool_use_id>tool_xyz</tool_use_id>
<output_file>/path/to/task/output</output_file>
<status>completed</status>
<summary>Agent "explore-api" completed</summary>
<result>
Scope: Find all API endpoints in the codebase
Result: Found 12 API endpoints across 4 files...
Key files: src/api/users.ts, src/api/orders.ts
Files changed: []
Issues: None
</result>
<usage><total_tokens>5432</total_tokens><tool_uses>8</tool_uses><duration_ms>1234</duration_ms></usage>
</task_notification>
```

### 4.4 安全审查 (TRANSCRIPT_CLASSIFIER)

```go
// 可选：结果安全审查
if feature("TRANSCRIPT_CLASSIFIER") {
    warning := ClassifyHandoffIfNeeded(
        agentMessages,
        toolUseContext.Options.Tools,
        toolPermissionContext,
        abortSignal,
        agentType,
        totalToolUseCount,
    )

    if warning != nil {
        // 追加警告到结果
        finalMessage = fmt.Sprintf("%s\n\n%s", warning, finalMessage)
    }
}
```

**分类结果**：
- `allowed`：正常放行
- `blocked`：安全警告，结果仍返回但带警告
- `unavailable`：分类器不可用，带警告放行

---

## 5. 关键设计决策

### 5.1 设计决策表

| 场景 | 决策 | 原因 |
|------|------|------|
| **Fork消息构建** | 用相同placeholder文本替换tool_results | 支持多子Agent共享prompt cache |
| **System prompt传递** | 字节级传递`renderedSystemPrompt` | 避免重算导致GrowthBook状态变化时cache miss |
| **UseExactTools** | Fork时继承父工具池 | 确保cache-identical API前缀 |
| **Boilerplate格式** | 严格要求`Scope:/Result:/...`结构 | 便于父Agent解析子Agent输出 |
| **One-shot优化** | Explore/Plan不支持SendMessage | 节省约135 chars × 34M次/周 |
| **递归Fork防护** | querySource检查 + 消息扫描 | 双重防护，第二个作为autocompact的兜底 |
| **Worktree隔离** | 可选`isolation: 'worktree'` | Git worktree提供文件系统级隔离 |
| **Permission冒泡** | `permissionMode: 'bubble'` | 子Agent权限请求在父终端处理 |
| **清理传播** | 子Agent退出时清理其bash任务 | 防止zombie进程 |

### 5.2 内存管理

```go
// runAgent finally块中的清理
defer func() {
    // 1. MCP服务器清理
    await mcpCleanup()

    // 2. Session hooks清理
    if agentDefinition.Hooks != nil {
        ClearSessionHooks(rootSetAppState, agentId)
    }

    // 3. Prompt cache tracking清理
    cleanupAgentTracking(agentId)

    // 4. 文件状态缓存释放
    agentToolUseContext.ReadFileState.Clear()

    // 5. Perfetto注册清理
    unregisterPerfettoAgent(agentId)

    // 6. Todos条目清理 (防止内存泄漏)
    rootSetAppState(func(prev AppState) AppState {
        delete(prev.Todos, agentId)
        return prev
    })

    // 7. 子Agent的bash任务清理
    killShellTasksForAgent(agentId, getAppState, rootSetAppState)

    // 8. Monitor任务清理
    if feature("MONITOR_TOOL") {
        killMonitorMcpTasksForAgent(agentId, getAppState, rootSetAppState)
    }
}()
```

### 5.3 隔离级别对比

| 维度 | Fork | Teammate (In-Process) | Teammate (Tmux) |
|------|------|----------------------|-----------------|
| **进程隔离** | ❌ 同一进程 | ❌ 同一进程 | ✅ 独立tmux pane |
| **上下文继承** | ✅ 完整继承 | ✅ 通过mailbox | ❌ 独立会话 |
| **通信方式** | 直接消息 | mailbox | team文件 |
| **工具池** | 继承父 | 独立解析 | 独立解析 |
| **适用场景** | 后台任务并行 | 真正独立的"助手" | 长时间独立任务 |

### 5.4 性能优化

```go
// 1. OmitClaudeMd for Explore/Plan
if shouldOmitClaudeMd {
    userContext = omitClaudeMd(userContext)
    // 节省约 5-15 Gtok/周

    // 2. OmitGitStatus for Explore/Plan
    if agentType == "Explore" || agentType == "Plan" {
        systemContext = omitGitStatus(systemContext)
        // 节省约 1-3 Gtok/周
    }
}

// 3. Fork时完全相同的placeholder
const ForkPlaceholderResult = "Fork started — processing in background"
// 所有fork子Agent共享相同API前缀 → prompt cache命中
```

---

## 附录：文件索引

| 文件 | 职责 |
|------|------|
| `tools/AgentTool/AgentTool.tsx` | AgentTool入口，路由决策 |
| `tools/AgentTool/forkSubagent.ts` | Fork消息构建，boilerplate生成 |
| `tools/AgentTool/runAgent.ts` | Agent执行生成器，清理逻辑 |
| `tools/AgentTool/agentToolUtils.ts` | 生命周期管理，结果封装 |
| `tools/AgentTool/loadAgentsDir.ts` | Agent定义加载，类型检查 |
| `tasks/LocalAgentTask/LocalAgentTask.tsx` | Agent任务状态管理 |
| `tasks/LocalShellTask/LocalShellTask.tsx` | Bash任务状态管理 |
| `tools/shared/spawnMultiAgent.ts` | Teammate生成 |

---

*文档版本：2026-04-06*
