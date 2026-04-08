# Claude Code 上下文压缩机制详解

## 概述

Claude Code 实现了一套多层次的上下文压缩系统，用于管理长对话带来的 token 消耗。这套系统通过多层防御确保对话不会超出模型的上下文窗口限制，同时尽可能保留重要的上下文信息。

### 设计理念

1. **渐进式压缩**: 从轻量到重量，逐层递进
2. **预防优先**: 在超限前主动压缩，而非事后补救
3. **选择性保留**: 保留最新上下文，压缩旧内容
4. **可恢复性**: 多种兜底机制应对边界情况

---

## 一、API Round 分组机制

所有压缩机制的基础是 **API Round 分组**。理解这个概念对理解整个压缩系统至关重要。

### 什么是 API Round

一个 API Round 代表一次完整的请求-响应周期。当模型产生一个新的 assistant 消息（具有新的 message ID）时，表示上一轮结束，新一轮开始。

```
┌─────────────────────────────────────────────────────────────────────┐
│  对话结构                                                            │
├─────────────────────────────────────────────────────────────────────┤
│  [用户消息] → [Assistant消息 ID=a1] → [Tool_Use] → [Tool_Result]   │
│       ↑                                                              │
│       │  API Round 1 (所有消息共享同一个 assistant ID)              │
├─────────────────────────────────────────────────────────────────────┤
│  [用户消息] → [Assistant消息 ID=a2] → [Tool_Use] → [Tool_Result]   │
│       ↑                                                              │
│       │  API Round 2 (新的 assistant ID)                            │
└─────────────────────────────────────────────────────────────────────┘
```

### Go 实现

```go
package compact

import "github.com/anthropics/claude-code/src/types"

type MessageGroup struct {
    Messages []types.Message
}

// GroupMessagesByApiRound 将消息按 API Round 分组
// 边界条件：新的 assistant 消息 ID 与上一个不同时创建新分组
func GroupMessagesByApiRound(messages []types.Message) [][]types.Message {
    var groups [][]types.Message
    var current []types.Message
    var lastAssistantID string

    for _, msg := range messages {
        isNewRound := msg.Type == "assistant" &&
            msg.Message.ID != lastAssistantID &&
            len(current) > 0

        if isNewRound {
            groups = append(groups, current)
            current = []types.Message{msg}
        } else {
            current = append(current, msg)
        }

        if msg.Type == "assistant" {
            lastAssistantID = msg.Message.ID
        }
    }

    if len(current) > 0 {
        groups = append(groups, current)
    }

    return groups
}
```

---

## 二、Snip Compact (历史剪裁)

### 设计目标

Snip 是最轻量级的压缩机制，在其他所有压缩之前执行。它的目标是在不调用模型的情况下，快速释放 token 空间。

### 核心逻辑

1. **从最旧的 API Round 开始删除**
2. **保留最新的上下文**
3. **直到 token 数量低于阈值**

### Go 实现

```go
package compact

import (
    "github.com/anthropics/claude-code/src/types"
    "github.com/anthropics/claude-code/src/utils"
)

type SnipResult struct {
    Messages     []types.Message
    TokensFreed  int
    BoundaryMessage *types.Message
}

const (
    // 每个 API Round 预计的平均 token 数
    EstimatedTokensPerRound = 3000
)

// SnipCompactIfNeeded 执行轻量级剪裁
// 从最旧的 API Round 开始删除，直到 token 足够
func SnipCompactIfNeeded(messages []types.Message, options ...bool) *SnipResult {
    force := len(options) > 0 && options[0]

    currentTokens := utils.TokenCountWithEstimation(messages)
    targetTokens := getSnipTargetTokens()

    // 不需要剪裁
    if currentTokens <= targetTokens && !force {
        return &SnipResult{Messages: messages, TokensFreed: 0}
    }

    groups := GroupMessagesByApiRound(messages)
    tokensToFree := currentTokens - targetTokens
    tokensFreed := 0
    var groupsToKeep [][]types.Message

    // 从最旧的分组开始保留（保留最新的）
    for i := len(groups) - 1; i >= 0; i-- {
        groupTokens := utils.RoughTokenCountEstimationForMessages(groups[i])

        if tokensFreed + groupTokens <= tokensToFree || i == len(groups)-1 {
            // 保留这个分组
            groupsToKeep = append([][]types.Message{groups[i]}, groupsToKeep...)
            tokensFreed += groupTokens
        }
    }

    // 扁平化为消息列表
    result := flattenGroups(groupsToKeep)

    return &SnipResult{
        Messages:    result,
        TokensFreed: tokensFreed,
    }
}

func getSnipTargetTokens() int {
    // 目标：保留最后约 100K token 的上下文
    return 100000
}

func flattenGroups(groups [][]types.Message) []types.Message {
    var result []types.Message
    for _, group := range groups {
        result = append(result, group...)
    }
    return result
}
```

### 特点

| 特性 | 说明 |
|------|------|
| 调用模型 | 否 |
| 执行时机 | 每轮查询开始时 |
| 压缩方向 | 从头部删除 |
| 性能影响 | 极低 |

---

## 三、Microcompact (微压缩)

### 设计目标

Microcompact 专门针对工具结果（tool results）的压缩。与 Snip 不同，它需要理解消息内容的语义。

### 目标工具类型

```go
package compact

// 可压缩的工具集合
var CompactableTools = map[string]bool{
    "FileReadTool":   true,
    "BashTool":       true,
    "GrepTool":       true,
    "GlobTool":       true,
    "WebSearchTool":  true,
    "WebFetchTool":   true,
    "FileEditTool":   true,
    "FileWriteTool":  true,
}
```

### 触发策略

#### 1. 基于时间的触发

当距离最后活跃时间超过阈值时，服务器缓存已过期，内容会被重写。此时应提前清理旧内容。

```go
package compact

type TimeBasedConfig struct {
    LastActiveThresholdMinutes int
    MaxAgeHours               int
}

func EvaluateTimeBasedTrigger(messages []types.Message) *MicrocompactResult {
    lastAssistantTime := findLastAssistantTimestamp(messages)
    if lastAssistantTime == nil {
        return nil
    }

    elapsed := time.Since(*lastAssistantTime)
    config := getTimeBasedMCConfig()

    // 如果距离最后 assistant 消息超过阈值
    if elapsed.Minutes() > float64(config.LastActiveThresholdMinutes) {
        // 清理所有旧的工具结果
        return cleanupOldToolResults(messages)
    }

    return nil
}
```

#### 2. 基于缓存的触发 (Cached Microcompact)

使用缓存编辑 API，在不使缓存失效的情况下移除内容。

```go
package compact

type CachedMCState struct {
    RegisteredTools map[string]bool
    PinnedEdits    []PinnedCacheEdit
    // ... 其他状态
}

type CacheEditsBlock struct {
    ToolUseIDs   []string
    Trigger      string
    BaselineDeleted int
}

// CachedMicrocompactPath 使用缓存编辑 API
// 关键：不修改本地消息内容，而是添加 cache_reference 和 cache_edits
func CachedMicrocompactPath(messages []types.Message, querySource string) *MicrocompactResult {
    state := getOrCreateCachedMCState()
    config := getCachedMCConfig()

    // 1. 收集可压缩的工具 ID
    compactableIDs := collectCompactableToolIDs(messages)

    // 2. 注册工具结果
    for _, msg := range messages {
        if msg.Type != "user" {
            continue
        }

        var groupIDs []string
        for _, block := range msg.Message.Content {
            if block.Type == "tool_result" && compactableIDs[block.ToolUseID] {
                if !state.RegisteredTools[block.ToolUseID] {
                    state.RegisteredTools[block.ToolUseID] = true
                    groupIDs = append(groupIDs, block.ToolUseID)
                }
            }
        }
        if len(groupIDs) > 0 {
            registerToolMessage(state, groupIDs)
        }
    }

    // 3. 获取待删除的工具结果
    toolsToDelete := getToolResultsToDelete(state)

    if len(toolsToDelete) > 0 {
        // 4. 创建缓存编辑块
        cacheEdits := createCacheEditsBlock(state, toolsToDelete)
        pendingCacheEdits = cacheEdits

        log.Debug("Cached MC deleting %d tool(s): %v", len(toolsToDelete), toolsToDelete)
    }

    // 注意：不修改 messages，直接返回
    return &MicrocompactResult{Messages: messages}
}
```

### 压缩结果结构

```go
package compact

type MicrocompactResult struct {
    Messages              []types.Message
    CompactionInfo       *CompactionInfo // 包含 pendingCacheEdits 等
}

type CompactionInfo struct {
    PendingCacheEdits    *CacheEditsBlock
    DeletedToolIDs       []string
    TriggerReason        string // "time_based" | "count_based"
}
```

---

## 四、Context Collapse (上下文折叠)

### 设计目标

Context Collapse 的核心理念是：**不删除消息，而是将消息折叠成摘要**。

### 核心架构

```
┌─────────────────────────────────────────────────────────────────────┐
│  传统方式                                                            │
│  messages[] = [M1, M2, M3, M4, M5, M6, M7, M8, M9, M10]          │
│                                                                     │
│  折叠方式                                                            │
│  messages[] = [Summary(M1-M8), M9, M10]                            │
│                ↑                                                    │
│                └── 消息被移出主数组，存入独立 store                   │
└─────────────────────────────────────────────────────────────────────┘
```

### 关键特性

1. **独立存储**: 折叠消息不在主 messages 数组中
2. **按需投影**: 通过 projectView() 动态构建视图
3. **可恢复**: 折叠信息持久化到会话文件
4. **细粒度**: 可以折叠任意范围的消息

### Go 实现

```go
package contextcollapse

import "github.com/anthropics/claude-code/src/types"

type CollapseStore struct {
    Commits   []CollapseCommit
    Snapshot  *CollapseSnapshot
}

type CollapseCommit struct {
    Type      string    // "commit" | "partial"
    MessageIDs []string
    Summary   string
    AnchorID  string   // 锚点消息 ID
    Timestamp int64
}

type CollapseSnapshot struct {
    LastAnchorID  string
    TotalTokens   int
}

// ApplyCollapsesIfNeeded 检查是否需要折叠
func ApplyCollapsesIfNeeded(
    messages []types.Message,
    ctx *types.ToolUseContext,
    querySource string,
) *CollapseResult {
    if !isContextCollapseEnabled() {
        return &CollapseResult{Messages: messages}
    }

    // 计算当前 token 使用量
    tokenCount := tokenCountWithEstimation(messages)
    threshold := getCollapseThreshold(ctx.Options.MainLoopModel)

    // 检查是否需要压缩
    if tokenCount < threshold {
        return &CollapseResult{Messages: messages}
    }

    // 执行折叠
    return executeCollapse(messages, ctx)
}

type CollapseResult struct {
    Messages         []types.Message
    Committed        int
    BoundaryMessage  *types.Message
}

// RecoverFromOverflow 从 413 错误中恢复
func RecoverFromOverflow(
    messages []types.Message,
    querySource string,
) *types.Message {
    store := getCollapseStore()

    // 排空所有已暂存的折叠
    var merged []types.Message
    committed := 0

    for _, commit := range store.Commits {
        // 将折叠的消息合并回主数组
        foldedMsgs := store.GetMessagesForCommit(commit.ID)
        merged = append(merged, foldedMsgs...)
        committed++
    }

    // 清空折叠 store
    store.Reset()

    return &types.Message{
        Type: "system",
        Content: fmt.Sprintf("Earlier conversation collapsed: %d messages restored", committed),
    }
}
```

### 与 Autocompact 的关系

```go
package compact

// 当 Context Collapse 启用时，Autocompact 被抑制
func ShouldAutoCompact(messages []types.Message, model string, querySource string) bool {
    if feature.Enabled("CONTEXT_COLLAPSE") {
        if contextcollapse.IsContextCollapseEnabled() {
            return false  // Collapse 已处理，不需要 proactive autocompact
        }
    }
    // ... 其他检查
}
```

---

## 五、Autocompact (自动压缩)

### 设计目标

在达到上下文窗口限制之前主动触发压缩。用户无感知，系统自动完成。

### 阈值层级

```
┌─────────────────────────────────────────────────────────────────────┐
│  上下文窗口使用率                                                     │
├─────────────────────────────────────────────────────────────────────┤
│  0% ──────────────────────────────────────────────────────── 100%   │
│  │       │              │              │              │            │
│  │       │              │              │              │            │
│  │       │      ↑       │      ↑       │      ↑       │            │
│  │       │   WARNING   │   AUTOCOMPACT │   ERROR      │  BLOCKING  │
│  │       │   (83%)     │    (93%)      │   (83%)      │   (98%)    │
│  └───────┴──────────────┴──────────────┴──────────────┴────────────┘
└─────────────────────────────────────────────────────────────────────┘
```

### 阈值计算

```go
package compact

const (
    // 保留给输出的 token 数（基于 p99.99 数据）
    MaxOutputTokensForSummary = 20000

    // 缓冲区大小
    AutocompactBufferTokens        = 13000
    WarningThresholdBufferTokens   = 20000
    ErrorThresholdBufferTokens    = 20000
    ManualCompactBufferTokens     = 3000

    // 断路器限制
    MaxConsecutiveFailures = 3
)

// GetEffectiveContextWindowSize 计算有效上下文窗口
// = 原始窗口 - 摘要预留
func GetEffectiveContextWindowSize(model string) int {
    reserved := min(GetMaxOutputTokensForModel(model), MaxOutputTokensForSummary)
    contextWindow := GetContextWindowForModel(model)

    // 环境变量覆盖
    if envVal := os.Getenv("CLAUDE_CODE_AUTO_COMPACT_WINDOW"); envVal != "" {
        if parsed, err := strconv.Atoi(envVal); err == nil && parsed > 0 {
            contextWindow = min(contextWindow, parsed)
        }
    }

    return contextWindow - reserved
}

// GetAutoCompactThreshold 获取自动压缩阈值
func GetAutoCompactThreshold(model string) int {
    effectiveWindow := GetEffectiveContextWindowSize(model)
    threshold := effectiveWindow - AutocompactBufferTokens

    // 测试覆盖
    if envVal := os.Getenv("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"); envVal != "" {
        if parsed, err := strconv.ParseFloat(envVal, 64); err == nil {
            pctThreshold := int(float64(effectiveWindow) * (parsed / 100))
            threshold = min(pctThreshold, threshold)
        }
    }

    return threshold
}

// TokenWarningState 计算 token 警告状态
type TokenWarningState struct {
    PercentLeft                int
    IsAboveWarningThreshold    bool
    IsAboveErrorThreshold      bool
    IsAboveAutoCompactThreshold bool
    IsAtBlockingLimit          bool
}

func CalculateTokenWarningState(tokenUsage int, model string) *TokenWarningState {
    threshold := GetAutoCompactThreshold(model)

    percentLeft := max(0, round(float64(threshold-tokenUsage)/float64(threshold)*100))

    warningThreshold := threshold - WarningThresholdBufferTokens
    errorThreshold := threshold - ErrorThresholdBufferTokens

    return &TokenWarningState{
        PercentLeft:                percentLeft,
        IsAboveWarningThreshold:    tokenUsage >= warningThreshold,
        IsAboveErrorThreshold:      tokenUsage >= errorThreshold,
        IsAboveAutoCompactThreshold: tokenUsage >= threshold,
        IsAtBlockingLimit:          tokenUsage >= (threshold - ManualCompactBufferTokens),
    }
}
```

### 压缩决策流程

```go
package compact

// ShouldAutoCompact 决定是否应该触发自动压缩
func ShouldAutoCompact(
    messages []types.Message,
    model string,
    querySource string,
    snipTokensFreed int,
) (bool, error) {
    // 1. 排除特定查询源
    if querySource == "session_memory" || querySource == "compact" {
        return false, nil
    }

    // 2. 检查是否启用
    if !IsAutoCompactEnabled() {
        return false, nil
    }

    // 3. Reactive-only 模式下跳过 proactive
    if feature.Enabled("REACTIVE_COMPACT") {
        if growthbook.GetBool("tengu_cobalt_raccoon", false) {
            return false, nil
        }
    }

    // 4. Context Collapse 启用时跳过
    if feature.Enabled("CONTEXT_COLLAPSE") {
        if contextcollapse.IsContextCollapseEnabled() {
            return false, nil
        }
    }

    // 5. 计算 token 并比较
    tokenCount := tokenCountWithEstimation(messages) - snipTokensFreed
    threshold := GetAutoCompactThreshold(model)

    return tokenCount >= threshold, nil
}

// AutoCompactIfNeeded 执行自动压缩
func AutoCompactIfNeeded(
    messages []types.Message,
    ctx *types.ToolUseContext,
    params *CacheSafeParams,
    querySource string,
    tracking *AutoCompactTrackingState,
    snipTokensFreed int,
) (*AutoCompactResult, error) {
    // 1. 检查是否禁用
    if os.Getenv("DISABLE_COMPACT") == "true" {
        return &AutoCompactResult{WasCompacted: false}, nil
    }

    // 2. 断路器检查
    if tracking != nil && tracking.ConsecutiveFailures >= MaxConsecutiveFailures {
        log.Warn("Autocompact circuit breaker tripped")
        return &AutoCompactResult{WasCompacted: false}, nil
    }

    // 3. 决定是否压缩
    shouldCompact, err := ShouldAutoCompact(messages, ctx.Options.MainLoopModel, querySource, snipTokensFreed)
    if err != nil {
        return nil, err
    }
    if !shouldCompact {
        return &AutoCompactResult{WasCompacted: false}, nil
    }

    // 4. 先尝试 Session Memory 压缩（更轻量）
    if result := trySessionMemoryCompaction(messages, ctx.AgentID, getAutoCompactThreshold(ctx.Options.MainLoopModel)); result != nil {
        notifyCompaction(querySource, ctx.AgentID)
        return &AutoCompactResult{WasCompacted: true, CompactionResult: result}, nil
    }

    // 5. 执行完整压缩
    result, err := CompactConversation(messages, ctx, params, true, nil, true, buildRecompactionInfo(tracking))
    if err != nil {
        // 增加失败计数
        return &AutoCompactResult{
            WasCompacted: false,
            ConsecutiveFailures: (tracking?.ConsecutiveFailures ?? 0) + 1,
        }, nil
    }

    return &AutoCompactResult{
        WasCompacted: true,
        CompactionResult: &result,
        ConsecutiveFailures: 0,  // 成功后重置
    }, nil
}

type AutoCompactResult struct {
    WasCompacted         bool
    CompactionResult     *CompactionResult
    ConsecutiveFailures  int
}

type AutoCompactTrackingState struct {
    Compacted             bool
    TurnCounter           int
    TurnID                string
    ConsecutiveFailures   int
}
```

---

## 六、Full Compact (完整压缩)

### 设计目标

当其他压缩机制不足以解决问题时，执行完整压缩：调用模型生成对话摘要。

### 完整流程

```
┌─────────────────────────────────────────────────────────────────────┐
│  compactConversation()                                              │
├─────────────────────────────────────────────────────────────────────┤
│  1. 预处理                                                          │
│     ├─► stripImagesFromMessages()   // 移除图片，避免压缩请求超限     │
│     └─► stripReinjectedAttachments() // 移除重复附件                 │
│                                                                     │
│  2. 调用模型                                                        │
│     ├─► 构建压缩提示                                                 │
│     └─► streamCompactSummary()       // 流式获取摘要                 │
│          └─► 失败? → truncateHeadForPTLRetry() 兜底                │
│                                                                     │
│  3. 后处理                                                          │
│     ├─► buildPostCompactMessages()   // 构建消息                    │
│     ├─► 创建文件/技能/计划附件                                      │
│     └─► runPostCompactCleanup()      // 清理                        │
└─────────────────────────────────────────────────────────────────────┘
```

### Go 实现

```go
package compact

type CompactionResult struct {
    BoundaryMarker       *types.Message
    SummaryMessages      []types.Message
    Attachments         []types.Message
    HookResults          []types.Message
    MessagesToKeep      []types.Message
    UserDisplayMessage   string
    PreCompactTokenCount int
    PostCompactTokenCount int
    TruePostCompactTokenCount int
    CompactionUsage      *TokenUsage
}

const (
    PostCompactMaxFilesToRestore = 5
    PostCompactTokenBudget = 50000
    PostCompactMaxTokensPerFile = 5000
    PostCompactMaxTokensPerSkill = 5000
    PostCompactSkillsTokenBudget = 25000
)

// CompactConversation 执行完整对话压缩
func CompactConversation(
    messages []types.Message,
    ctx *types.ToolUseContext,
    params *CacheSafeParams,
    suppressFollowUpQuestions bool,
    customInstructions string,
    isAutoCompact bool,
    recompactionInfo *RecompactionInfo,
) (*CompactionResult, error) {
    // 1. 验证
    if len(messages) == 0 {
        return nil, errors.New("not enough messages to compact")
    }

    preCompactTokenCount := tokenCountWithEstimation(messages)

    // 2. 执行 Pre-Compact Hooks
    hookResult, err := executePreCompactHooks(ctx, isAutoCompact, customInstructions)
    if err != nil {
        return nil, err
    }
    customInstructions = mergeInstructions(customInstructions, hookResult.NewInstructions)

    // 3. 预处理消息
    messages = stripImagesFromMessages(messages)
    messages = stripReinjectedAttachments(messages)

    // 4. 构建压缩提示
    prompt := GetCompactPrompt(customInstructions)
    summaryRequest := &types.Message{
        Type: "user",
        Content: prompt,
    }

    // 5. 流式调用模型获取摘要（带重试）
    var summaryResponse *types.Message
    messagesToSummarize := messages

    for attempt := 0; attempt <= MaxPTLRetries; attempt++ {
        summaryResponse, err = StreamCompactSummary(
            messagesToSummarize,
            summaryRequest,
            ctx,
            preCompactTokenCount,
            params,
        )
        if err != nil {
            return nil, err
        }

        summaryText := extractText(summaryResponse)

        // 检查是否是 prompt-too-long 错误
        if !isPromptTooLongError(summaryText) {
            break  // 成功
        }

        // 压缩请求本身超限，尝试截断
        truncated := TruncateHeadForPTLRetry(messagesToSummarize, summaryResponse)
        if truncated == nil {
            log.Error("Compact failed: prompt too long after retries")
            return nil, errors.New("conversation too long")
        }

        messagesToSummarize = truncated
        params.ForkContextMessages = truncated  // 同步更新
    }

    // 6. 提取摘要
    summary := extractText(summaryResponse)
    if summary == "" {
        return nil, errors.New("failed to generate summary")
    }

    // 7. 清理文件状态
    ctx.ReadFileState.Clear()

    // 8. 生成后压缩附件
    attachments := generatePostCompactAttachments(ctx)

    // 9. 构建结果
    result := &CompactionResult{
        BoundaryMarker:       createBoundaryMarker(summary),
        SummaryMessages:      []types.Message{createSummaryMessage(summary)},
        Attachments:         attachments,
        PreCompactTokenCount: preCompactTokenCount,
        PostCompactTokenCount: tokenCountWithEstimation(compactMessages),
    }

    // 10. 执行清理
    runPostCompactCleanup(querySource)

    return result, nil
}

// stripImagesFromMessages 移除消息中的图片
// 图片对生成摘要无帮助，且可能导致压缩请求本身超限
func StripImagesFromMessages(messages []types.Message) []types.Message {
    result := make([]types.Message, len(messages))

    for i, msg := range messages {
        if msg.Type != "user" {
            result[i] = msg
            continue
        }

        newContent := make([]ContentBlock, 0)
        for _, block := range msg.Message.Content {
            switch block.Type {
            case "image", "document":
                // 替换为占位符
                newContent = append(newContent, ContentBlock{
                    Type: "text",
                    Text: "[" + strings.ToLower(block.Type) + "]",
                })
            case "tool_result":
                // 清理 tool_result 中的媒体
                cleaned := stripMediaFromToolResult(block)
                newContent = append(newContent, cleaned...)
            default:
                newContent = append(newContent, block)
            }
        }

        result[i] = msg
        result[i].Message.Content = newContent
    }

    return result
}

// TruncateHeadForPTLRetry 兜底机制
// 当压缩请求本身也超限时，从最旧的 API Round 开始删除
func TruncateHeadForPTLRetry(
    messages []types.Message,
    ptlResponse *types.Message,
) []types.Message {
    groups := GroupMessagesByApiRound(messages)
    if len(groups) < 2 {
        return nil
    }

    tokenGap := extractPromptTooLongGap(ptlResponse)
    var dropCount int

    if tokenGap > 0 {
        // 按 token 计算需要删除的组数
        acc := 0
        for i, g := range groups {
            acc += roughTokenCountEstimationForMessages(g)
            if acc >= tokenGap {
                dropCount = i + 1
                break
            }
        }
    } else {
        // 无法解析，删除 20%
        dropCount = max(1, len(groups)/5)
    }

    // 至少保留一个组
    dropCount = min(dropCount, len(groups)-1)
    if dropCount < 1 {
        return nil
    }

    result := flattenGroups(groups[dropCount:])

    // 确保以 user 消息开始
    if len(result) > 0 && result[0].Type == "assistant" {
        result = append([]types.Message{
            {Type: "user", Content: "[earlier conversation truncated for compaction retry]"},
        }, result...)
    }

    return result
}
```

---

## 七、Reactive Compact (响应式压缩)

### 设计目标

在 API 返回 413 (prompt-too-long) 错误后尝试恢复。这是最后的兜底机制。

### 触发条件

```go
package compact

// IsWithheldPromptTooLong 检查是否收到被 withhold 的 413 错误
func IsWithheldPromptTooLong(msg *types.Message) bool {
    return msg.Type == "assistant" &&
        msg.APIError == "max_tokens" &&
        isPromptTooLongMessage(msg)
}

func IsWithheldMediaSizeError(msg *types.Message) bool {
    // 检查是否是媒体大小错误
    return msg.Type == "assistant" &&
        containsMediaSizeError(msg.Content)
}
```

### 恢复流程

```go
package compact

// TryReactiveCompact 尝试从 413 错误中恢复
func TryReactiveCompact(req *ReactiveCompactRequest) (*CompactionResult, error) {
    // 1. 检查是否已尝试过
    if req.HasAttempted {
        return nil, errors.New("reactive compact already attempted")
    }

    // 2. 检查是否中止
    if req.Aborted {
        return nil, errors.New("request aborted")
    }

    // 3. 尝试完整压缩
    compacted, err := compactConversationWithRetry(req.Messages, req.Params)
    if err == nil {
        return compacted, nil
    }

    // 4. 媒体恢复：尝试剥离媒体后重试
    if isMediaError(err) {
        stripped := stripMediaFromMessages(req.Messages)
        if len(stripped) < len(req.Messages) {
            req.Messages = stripped
            return TryReactiveCompact(req)  // 递归重试
        }
    }

    // 5. 放弃
    return nil, err
}

// ReactiveCompactRequest 响应式压缩请求
type ReactiveCompactRequest struct {
    HasAttempted bool
    QuerySource string
    Aborted     bool
    Messages    []types.Message
    Params      *CacheSafeParams
}
```

### 错误处理集成

```go
package query

// HandlePromptTooLong 处理 prompt-too-long 错误
func (q *QueryLoop) HandlePromptTooLong(lastMsg *types.Message) *QueryState {
    // 1. 首先尝试 Context Collapse 排空
    if feature.Enabled("CONTEXT_COLLAPSE") && state.Transition != "collapse_drain_retry" {
        drained := contextcollapse.RecoverFromOverflow(q.messages, q.querySource)
        if drained.Committed > 0 {
            return &QueryState{
                Messages: drained.Messages,
                Transition: &Transition{Reason: "collapse_drain_retry"},
            }
        }
    }

    // 2. 尝试 Reactive Compact
    if reactive := tryReactiveCompact(q.messages); reactive != nil {
        return &QueryState{
            Messages: buildPostCompactMessages(reactive),
            Transition: &Transition{Reason: "reactive_compact_retry"},
        }
    }

    // 3. 放弃：返回错误
    return &QueryState{
        Error: lastMsg,
    }
}
```

---

## 八、错误恢复总览

```
┌─────────────────────────────────────────────────────────────────────┐
│  API 调用                                                            │
├─────────────────────────────────────────────────────────────────────┤
│                                                                     │
│  成功 ───────────────► 继续正常流程                                   │
│                                                                     │
│  失败 (413 PTL) ──────┐                                            │
│                        │                                            │
│         ┌────────────┴────────────┐                                │
│         │                         │                                │
│         ▼                         ▼                                │
│  ┌─────────────┐          ┌──────────────┐                         │
│  │ Collapse    │          │ Reactive     │                         │
│  │ 排空        │          │ Compact      │                         │
│  │ (如有)      │          │              │                         │
│  └──────┬──────┘          └──────┬───────┘                         │
│         │                        │                                  │
│         ▼                        ▼                                  │
│  成功? ────┐              媒体恢复? ───┐                           │
│            │                         │                              │
│     ┌─────┴─────┐              ┌──────┴──────┐                     │
│     ▼           ▼              ▼              ▼                     │
│  重试 API   表面错误      重试           表面错误                  │
│                                                                     │
└─────────────────────────────────────────────────────────────────────┘
```

---

## 九、会话内存压缩 (Session Memory Compact)

### 设计目标

比完整压缩更轻量，专门针对 Session Memory 功能的压缩需求。

```go
package compact

// TrySessionMemoryCompaction 尝试会话内存压缩
// 优先级高于完整压缩
func TrySessionMemoryCompaction(
    messages []types.Message,
    agentID string,
    threshold int,
) *CompactionResult {
    if !shouldUseSessionMemoryCompaction(messages, threshold) {
        return nil
    }

    // 1. 计算要保留的消息数量
    keepIndex := calculateMessagesToKeepIndex(messages, threshold)

    // 2. 生成轻量摘要
    summary := generateLightweightSummary(messages[:keepIndex])

    // 3. 构建结果
    return &CompactionResult{
        BoundaryMarker:  createBoundaryMarker(summary),
        SummaryMessages: []types.Message{createSummaryMessage(summary)},
        MessagesToKeep: messages[keepIndex:],
    }
}
```

---

## 十、完整执行流程

```go
package query

// QueryLoop 完整的查询循环，包含所有压缩阶段
func (q *QueryLoop) Run() {
    for {
        // ┌─────────────────────────────────────────────────────────┐
        // │ 阶段 1: Snip Compact                                  │
        // └─────────────────────────────────────────────────────────┘
        snipResult := snip.SnipCompactIfNeeded(q.messages)
        q.messages = snipResult.Messages

        // ┌─────────────────────────────────────────────────────────┐
        // │ 阶段 2: Microcompact                                   │
        // └─────────────────────────────────────────────────────────┘
        microResult, err := microcompact.MicrocompactMessages(
            q.messages,
            q.toolUseContext,
            q.querySource,
        )
        if err != nil {
            log.Error("Microcompact failed: %v", err)
        }
        q.messages = microResult.Messages

        // ┌─────────────────────────────────────────────────────────┐
        // │ 阶段 3: Context Collapse (如果启用)                     │
        // └─────────────────────────────────────────────────────────┘
        if feature.Enabled("CONTEXT_COLLAPSE") {
            collapseResult := contextcollapse.ApplyCollapsesIfNeeded(
                q.messages,
                q.toolUseContext,
                q.querySource,
            )
            q.messages = collapseResult.Messages
        }

        // ┌─────────────────────────────────────────────────────────┐
        // │ 阶段 4: Autocompact                                   │
        // └─────────────────────────────────────────────────────────┘
        autoResult, err := compact.AutoCompactIfNeeded(
            q.messages,
            q.toolUseContext,
            q.params,
            q.querySource,
            q.tracking,
            snipResult.TokensFreed,
        )
        if err != nil {
            log.Error("Autocompact failed: %v", err)
        }
        if autoResult.WasCompacted {
            q.messages = buildPostCompactMessages(autoResult.CompactionResult)
            q.tracking = &AutoCompactTrackingState{Compact: true}
        }

        // ┌─────────────────────────────────────────────────────────┐
        // │ 阶段 5: API 调用                                       │
        // └─────────────────────────────────────────────────────────┘
        response, err := q.callModel(q.messages)

        // ┌─────────────────────────────────────────────────────────┐
        // │ 阶段 6: 错误处理 (Reactive Compact 兜底)              │
        // └─────────────────────────────────────────────────────────┘
        if isPromptTooLongError(err) {
            // 响应式压缩兜底
            state := q.handlePromptTooLong(response)
            if state.Error != nil {
                return  // 放弃
            }
            q.messages = state.Messages
            continue  // 重试
        }

        // 处理响应...
    }
}
```

---

## 总结

Claude Code 的上下文压缩系统是一个精心设计的多层防御系统：

| 阶段 | 机制 | 方向 | 模型调用 | 触发条件 |
|------|------|------|---------|---------|
| 1 | Snip | 删除旧 round | 否 | 每轮 |
| 2 | Microcompact | 清理旧工具结果 | 否 | 定时/计数 |
| 3 | Context Collapse | 折叠到摘要 | 可选 | 达到阈值 |
| 4 | Autocompact | 完整摘要 | 是 | ~93% 阈值 |
| 5 | API | - | - | - |
| 6 (兜底) | Reactive | 摘要+媒体恢复 | 是 | 413 错误 |

这套系统在保证用户体验的同时，最大限度地利用了有限的上下文窗口。
