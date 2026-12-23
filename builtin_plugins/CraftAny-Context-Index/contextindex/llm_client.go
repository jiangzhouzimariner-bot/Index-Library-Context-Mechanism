package contextindex

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"sort"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	envLLMProxyURL   = "CRAFTANY_LLM_PROXY_URL"
	envLLMProxyToken = "CRAFTANY_LLM_PROXY_TOKEN"

	proxyHTTPTimeout = 12 * time.Second
)

type llmProxyClient struct {
	httpClient *http.Client
}

func newLLMProxyClient() *llmProxyClient {
	return &llmProxyClient{
		httpClient: &http.Client{Timeout: proxyHTTPTimeout},
	}
}

type chatCompletionReq struct {
	Model    string        `json:"model"`
	Messages []chatMsgWire `json:"messages"`
	Stream   bool          `json:"stream"`
	// Strictly NO Tools field here: summarization & library compaction must never supply tools.
}

type chatToolCallFunctionWire struct {
	Name      string `json:"name,omitempty"`
	Arguments string `json:"arguments,omitempty"`
}

type chatToolCallWire struct {
	ID       string                   `json:"id,omitempty"`
	Type     string                   `json:"type,omitempty"`
	Function chatToolCallFunctionWire `json:"function"`
}

type chatMsgWire struct {
	Role       string             `json:"role"`
	Content    string             `json:"content"`
	ToolCalls  []chatToolCallWire `json:"tool_calls,omitempty"`
	ToolCallID string             `json:"tool_call_id,omitempty"`
	Name       string             `json:"name,omitempty"`
}

type chatCompletionResp struct {
	Choices []struct {
		Message struct {
			Role    string `json:"role"`
			Content string `json:"content"`
		} `json:"message"`
	} `json:"choices"`
	Error *struct {
		Message string `json:"message"`
	} `json:"error,omitempty"`
}

type proxyModelContextKey struct{}

// withProxyModel carries the effective model alias for one context invoke through
// the proxy client without racing concurrent sessions. An empty alias keeps the
// historical "default" request model resolved by the proxy from X-CraftAny-Session-ID.
func withProxyModel(ctx context.Context, model string) context.Context {
	model = strings.TrimSpace(model)
	if model == "" {
		return ctx
	}
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, proxyModelContextKey{}, model)
}

func proxyRequestModel(ctx context.Context) string {
	if ctx != nil {
		if model, ok := ctx.Value(proxyModelContextKey{}).(string); ok && strings.TrimSpace(model) != "" {
			return strings.TrimSpace(model)
		}
	}
	return "default"
}

func (c *llmProxyClient) call(ctx context.Context, sessionID, sysPrompt, userPrompt string) (string, error) {
	return c.callMessages(ctx, sessionID, []chatMsgWire{
		{Role: "system", Content: sysPrompt},
		{Role: "user", Content: userPrompt},
	})
}

// callMessages sends a complete chat message list to the CraftAny plugin LLM
// proxy. The request intentionally omits the top-level "tools" field: helper
// models summarize the model-visible prefix but must never call tools.
func (c *llmProxyClient) callMessages(ctx context.Context, sessionID string, messages []chatMsgWire) (string, error) {
	baseURL := strings.TrimRight(strings.TrimSpace(os.Getenv(envLLMProxyURL)), "/")
	token := strings.TrimSpace(os.Getenv(envLLMProxyToken))
	if baseURL == "" || token == "" {
		return "", errors.New("llm proxy env not configured")
	}
	if len(messages) == 0 {
		return "", errors.New("llm proxy request requires at least one message")
	}

	reqBody := chatCompletionReq{
		Model:    proxyRequestModel(ctx),
		Messages: messages,
		Stream:   false,
	}
	rawBody, err := json.Marshal(reqBody)
	if err != nil {
		return "", err
	}

	callCtx, cancel := context.WithTimeout(ctx, proxyHTTPTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(callCtx, http.MethodPost, baseURL+"/chat/completions", bytes.NewReader(rawBody))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	if strings.TrimSpace(sessionID) != "" {
		req.Header.Set("X-CraftAny-Session-ID", strings.TrimSpace(sessionID))
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, 4*1024*1024))
	if err != nil {
		return "", err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("llm proxy HTTP %d: %s", resp.StatusCode, trimToRunes(string(respBytes), 240))
	}

	var parsed chatCompletionResp
	if err := json.Unmarshal(respBytes, &parsed); err != nil {
		return "", fmt.Errorf("decode llm proxy response: %w", err)
	}
	if parsed.Error != nil && parsed.Error.Message != "" {
		return "", errors.New(parsed.Error.Message)
	}
	if len(parsed.Choices) == 0 {
		return "", errors.New("llm proxy returned empty choices")
	}
	out := strings.TrimSpace(parsed.Choices[0].Message.Content)
	if out == "" {
		return "", errors.New("llm proxy returned empty content")
	}
	return out, nil
}

// formatRecallPrefix builds the mechanical, Go-hardcoded turn recall prefix
// e.g. "[回读: Turn 3, Turn 12] ". Returns "" when recalledTurns is empty.
func formatRecallPrefix(recalledTurns []int) string {
	if len(recalledTurns) == 0 {
		return ""
	}
	uniq := dedupSortInts(recalledTurns)
	parts := make([]string, len(uniq))
	for i, tid := range uniq {
		parts[i] = fmt.Sprintf("Turn %d", tid)
	}
	return "[回读: " + strings.Join(parts, ", ") + "] "
}

func dedupSortInts(in []int) []int {
	if len(in) == 0 {
		return nil
	}
	seen := make(map[int]struct{}, len(in))
	out := make([]int, 0, len(in))
	for _, v := range in {
		if v <= 0 {
			continue
		}
		if _, ok := seen[v]; ok {
			continue
		}
		seen[v] = struct{}{}
		out = append(out, v)
	}
	sort.Ints(out)
	return out
}

func summarizeMessageTextAndAttachments(m Message, maxTextRunes int) string {
	var parts []string
	if strings.TrimSpace(m.Content) != "" {
		parts = append(parts, trimHeadTailRunes(m.Content, maxTextRunes))
	}
	for _, p := range m.Parts {
		pt := strings.ToLower(strings.TrimSpace(p.Type))
		switch pt {
		case "", "text":
			if strings.TrimSpace(m.Content) == "" && strings.TrimSpace(p.Text) != "" {
				parts = append(parts, trimHeadTailRunes(p.Text, maxTextRunes))
			}
		case "thinking":
		default:
			label := p.Filename
			if label == "" {
				label = pt
			}
			if p.MimeType != "" {
				parts = append(parts, fmt.Sprintf("[附件: %s (%s)]", label, p.MimeType))
			} else {
				parts = append(parts, fmt.Sprintf("[附件: %s]", label))
			}
		}
	}
	return strings.Join(parts, " ")
}

func formatTurnTranscript(tr *turnRecord, maxInputRunes int) string {
	var b strings.Builder
	fmt.Fprintf(&b, "=== Turn %d ===\n", tr.TurnID)
	for _, sm := range tr.Messages {
		m := sm.Msg
		role := strings.ToLower(strings.TrimSpace(m.Role))
		switch role {
		case "user":
			fmt.Fprintf(&b, "[User] %s\n", summarizeMessageTextAndAttachments(m, 1600))
		case "assistant":
			if len(m.ToolCalls) > 0 {
				var names []string
				for _, tc := range m.ToolCalls {
					names = append(names, fmt.Sprintf("%s(%s)", tc.Name, trimToRunes(string(tc.Arguments), 200)))
				}
				fmt.Fprintf(&b, "[Assistant ToolCalls] %s\n", strings.Join(names, "; "))
			}
			if strings.TrimSpace(m.Content) != "" {
				fmt.Fprintf(&b, "[Assistant] %s\n", trimHeadTailRunes(m.Content, 1600))
			}
		case "tool":
			tag := "ToolResult"
			if m.Ephemeral {
				tag = "ToolResult(ephemeral)"
			}
			fmt.Fprintf(&b, "[%s %s] %s\n", tag, m.ToolName, summarizeMessageTextAndAttachments(m, 2400))
		default:
			fmt.Fprintf(&b, "[%s] %s\n", m.Role, summarizeMessageTextAndAttachments(m, 800))
		}
	}
	return trimHeadTailRunes(strings.TrimSpace(b.String()), maxInputRunes)
}

// turnSummaryContext carries the complete model-visible prefix for one turn:
// optional host system prompt and tool definitions, plus the assembled context
// messages (fixed opening, L2 library, L1 summaries, hot raw turns with the
// target turn's full ephemeral tool outputs, and any recall evidence).
type turnSummaryContext struct {
	SystemPrompt string
	ToolsText    string
	Messages     []Message
}

func messageToWire(m Message) chatMsgWire {
	content := m.Content
	if strings.TrimSpace(content) == "" && len(m.Parts) > 0 {
		content = summarizeMessageTextAndAttachments(m, 0)
	}
	wire := chatMsgWire{
		Role:       strings.ToLower(strings.TrimSpace(m.Role)),
		Content:    content,
		ToolCallID: m.ToolCallID,
		Name:       m.ToolName,
	}
	if len(m.ToolCalls) > 0 {
		wire.ToolCalls = make([]chatToolCallWire, 0, len(m.ToolCalls))
		for _, tc := range m.ToolCalls {
			args := strings.TrimSpace(string(tc.Arguments))
			if args == "" {
				args = "{}"
			}
			wire.ToolCalls = append(wire.ToolCalls, chatToolCallWire{
				ID:   tc.ID,
				Type: "function",
				Function: chatToolCallFunctionWire{
					Name:      tc.Name,
					Arguments: args,
				},
			})
		}
	}
	return wire
}

func buildSummaryInstruction(turnID, targetChars int) string {
	return fmt.Sprintf(
		"以上是 Turn %d 运行时的完整模型可见上下文前缀（包含系统提示、工具定义、已有二级记忆库/一级摘要、热窗口原文、该轮临时工具输出及回读结果），"+
			"请为最后一轮 Turn %d 生成不可变的一级单轮摘要（目标不超过 %d 字）。\n"+
			"硬性要求：\n"+
			"1. 必须精确保留硬锚点（完整文件路径、核心函数/类名/符号名、报错码或错误原句、最终拍板的结论与改动结果），严禁丢失硬事实，也不要编造不存在的内容；\n"+
			"2. 优先依据最后一轮的真实用户目标、瞬态读取证据、工具执行与最终结论提炼；历史摘要与热窗口轮次只作为背景，不要把历史内容误写成本轮新结论；\n"+
			"3. 直接输出摘要正文，不要自行编造 `[回读: ...]` 前缀，也不要调用任何工具。",
		turnID, turnID, targetChars,
	)
}

func buildSummaryWireMessages(ctx turnSummaryContext, turnID, targetChars int) []chatMsgWire {
	messages := make([]chatMsgWire, 0, len(ctx.Messages)+4)
	if strings.TrimSpace(ctx.SystemPrompt) != "" {
		messages = append(messages, chatMsgWire{Role: "system", Content: ctx.SystemPrompt})
	}
	if strings.TrimSpace(ctx.ToolsText) != "" {
		messages = append(messages, chatMsgWire{
			Role:    "system",
			Content: "[模型可见工具定义]\n" + strings.TrimSpace(ctx.ToolsText),
		})
	}
	for _, m := range ctx.Messages {
		messages = append(messages, messageToWire(m))
	}
	messages = append(messages, chatMsgWire{
		Role:    "user",
		Content: buildSummaryInstruction(turnID, targetChars),
	})
	return messages
}

func (c *llmProxyClient) summarizeTurnWithContext(ctx context.Context, sessionID string, tr *turnRecord, targetChars int, recalledTurns []int, modelCtx turnSummaryContext) (string, bool) {
	if targetChars <= 0 {
		targetChars = defaultSummaryTargetChars
	}
	sysPrompt := fmt.Sprintf(
		"你是 CraftAny 上下文索引引擎的单轮摘要生成器。请将给定单轮完整交互（含用户目标、瞬态读取证据、工具执行与最终结论）提炼为约 %d 字的高密度中文单轮摘要。"+
			"硬性要求：必须精确保留所有硬锚点（完整文件路径、核心函数/类名/符号名、报错码或错误原句、最终拍板的结论与改动结果），严禁丢失硬事实，也不要编造不存在的内容。",
		targetChars,
	)

	var messages []chatMsgWire
	if len(modelCtx.Messages) > 0 {
		messages = buildSummaryWireMessages(modelCtx, tr.TurnID, targetChars)
	} else {
		transcript := formatTurnTranscript(tr, 24000)
		userPrompt := fmt.Sprintf(
			"请总结以下 Turn %d 的完整记录（目标字数约 %d 字；直接输出摘要正文，不要自行编造 `[回读: ...]` 前缀）：\n\n%s",
			tr.TurnID, targetChars, transcript,
		)
		messages = []chatMsgWire{
			{Role: "system", Content: sysPrompt},
			{Role: "user", Content: userPrompt},
		}
	}

	body, err := c.callMessages(ctx, sessionID, messages)
	degraded := false
	if err != nil {
		degraded = true
		body = buildDegradedTurnSummary(tr, targetChars)
	}
	body = stripLeadingRecallTag(strings.TrimSpace(body))
	prefix := formatRecallPrefix(recalledTurns)
	if targetChars <= 0 {
		targetChars = defaultSummaryTargetChars
	}
	avail := targetChars - utf8.RuneCountInString(prefix)
	if avail < 1 {
		avail = 1
	}
	body = trimToRunes(body, avail)
	return prefix + body, degraded
}

func (c *llmProxyClient) summarizeTurn(ctx context.Context, sessionID string, tr *turnRecord, targetChars int, recalledTurns []int) (string, bool) {
	return c.summarizeTurnWithContext(ctx, sessionID, tr, targetChars, recalledTurns, turnSummaryContext{})
}

// buildDegradedTurnSummary guarantees safe lossless-anchor fallback when the LLM proxy is
// unreachable or misconfigured, never stalling or failing user conversation.
func buildDegradedTurnSummary(tr *turnRecord, targetChars int) string {
	if targetChars <= 0 {
		targetChars = defaultSummaryTargetChars
	}
	outTarget := targetChars
	if targetChars < 80 {
		targetChars = 80
	}
	var userText, finalAssistant string
	var toolsUsed []string
	var errSnippets []string
	toolSeen := make(map[string]struct{})

	for _, sm := range tr.Messages {
		m := sm.Msg
		switch strings.ToLower(strings.TrimSpace(m.Role)) {
		case "user":
			if userText == "" {
				if txt := strings.TrimSpace(summarizeMessageTextAndAttachments(m, 400)); txt != "" {
					userText = txt
				}
			}
		case "assistant":
			for _, tc := range m.ToolCalls {
				if tc.Name != "" {
					if _, ok := toolSeen[tc.Name]; !ok {
						toolSeen[tc.Name] = struct{}{}
						toolsUsed = append(toolsUsed, tc.Name)
					}
				}
			}
			if len(m.ToolCalls) == 0 && strings.TrimSpace(m.Content) != "" {
				finalAssistant = strings.TrimSpace(m.Content)
			}
		case "tool":
			lower := strings.ToLower(m.Content)
			if strings.Contains(lower, "error") || strings.Contains(lower, "failed") || strings.Contains(lower, "denied") {
				errSnippets = append(errSnippets, trimToRunes(strings.TrimSpace(m.Content), 100))
			}
		}
	}
	for _, r := range tr.ToolRecords {
		if r.ToolName != "" {
			if _, ok := toolSeen[r.ToolName]; !ok {
				toolSeen[r.ToolName] = struct{}{}
				toolsUsed = append(toolsUsed, r.ToolName)
			}
		}
		if r.IsError && len(errSnippets) == 0 {
			errSnippets = append(errSnippets, trimToRunes(strings.TrimSpace(r.Output), 100))
		}
	}

	var parts []string
	if userText != "" {
		parts = append(parts, "请求:"+trimToRunes(oneLine(userText), targetChars/2))
	}
	if len(toolsUsed) > 0 {
		parts = append(parts, "工具:["+strings.Join(toolsUsed, ",")+"]")
	}
	if len(errSnippets) > 0 {
		parts = append(parts, "异常:"+oneLine(errSnippets[0]))
	}
	if finalAssistant != "" {
		parts = append(parts, "结论:"+trimToRunes(oneLine(finalAssistant), targetChars/2))
	}
	if len(parts) == 0 {
		return fmt.Sprintf("Turn %d 交互记录", tr.TurnID)
	}
	return trimToRunes(strings.Join(parts, " | "), outTarget)
}

func formatLibraryWeightsHeader(turnIDs []int, recallCounts map[int]int) string {
	type pair struct {
		turnID int
		count  int
	}
	var nonZero []pair
	for _, tid := range turnIDs {
		if c := recallCounts[tid]; c > 0 {
			nonZero = append(nonZero, pair{turnID: tid, count: c})
		}
	}
	if len(nonZero) == 0 {
		return "[库内回读权重: 暂无历史回读记录]"
	}
	sort.Slice(nonZero, func(i, j int) bool {
		if nonZero[i].count != nonZero[j].count {
			return nonZero[i].count > nonZero[j].count
		}
		return nonZero[i].turnID < nonZero[j].turnID
	})
	parts := make([]string, len(nonZero))
	for i, p := range nonZero {
		parts[i] = fmt.Sprintf("Turn %d (被回读 %d次)", p.turnID, p.count)
	}
	return "[库内回读权重: " + strings.Join(parts, ", ") + "]"
}

func (c *llmProxyClient) compactLibrary(
	ctx context.Context,
	sessionID string,
	oldLib *libraryRecord,
	summaries []*turnSummaryRecord,
	recallCounts map[int]int,
) (string, []int, bool) {
	allTurnIDsSet := make(map[int]struct{})
	if oldLib != nil {
		for _, tid := range oldLib.TurnIDs {
			if tid > 0 {
				allTurnIDsSet[tid] = struct{}{}
			}
		}
	}
	for _, sr := range summaries {
		if sr != nil && sr.TurnID > 0 {
			allTurnIDsSet[sr.TurnID] = struct{}{}
		}
	}
	allTurnIDs := make([]int, 0, len(allTurnIDsSet))
	for tid := range allTurnIDsSet {
		allTurnIDs = append(allTurnIDs, tid)
	}
	sort.Ints(allTurnIDs)

	weightsHeader := formatLibraryWeightsHeader(allTurnIDs, recallCounts)

	// Prioritize high-recall-weight and newer summaries at the head; the head+tail trim
	// below also preserves the newest tail so compaction never drops fresh history.
	ordered := make([]*turnSummaryRecord, 0, len(summaries))
	for _, sr := range summaries {
		if sr != nil {
			ordered = append(ordered, sr)
		}
	}
	sort.SliceStable(ordered, func(i, j int) bool {
		ci, cj := recallCounts[ordered[i].TurnID], recallCounts[ordered[j].TurnID]
		if ci != cj {
			return ci > cj
		}
		return ordered[i].TurnID > ordered[j].TurnID
	})

	var corpus strings.Builder
	corpus.WriteString(weightsHeader)
	corpus.WriteString("\n\n")
	if oldLib != nil && strings.TrimSpace(oldLib.Name) != "" {
		fmt.Fprintf(&corpus, "[已有旧库大摘要 (%s, 需同级合并)]\n%s\n\n", oldLib.LibraryID, oldLib.Name)
	}
	corpus.WriteString("[待合并散落一级单轮摘要]\n")
	for _, sr := range ordered {
		fmt.Fprintf(&corpus, "- Turn %d: %s\n", sr.TurnID, sr.Summary)
	}

	sysPrompt := "你是 CraftAny 索引库二级记忆压缩器（库名即高密度大摘要）。请严格结合语料最开头的 `[库内回读权重]` 与全部摘要内容进行加权提炼：\n" +
		"1. 被回读次数越多（高权重）的轮次代表核心锚点，其关键路径、符号名、结论与报错细节必须优先保真保留；\n" +
		"2. 零回读的探索性过程细节大幅折叠精简；\n" +
		"3. 若提供旧库大摘要，须将旧库内容与新增摘要同级融合成一条连贯的高密度大摘要（库名），方便后续直接按主题定位并通过 open_library 展开核实；\n" +
		"4. 只输出最终高密度大摘要文本本身，不要输出动态数字计数标签。"

	out, err := c.call(ctx, sessionID, sysPrompt, trimHeadTailRunes(corpus.String(), 28000))
	if err != nil {
		return buildDegradedLibraryName(oldLib, summaries, recallCounts), allTurnIDs, true
	}
	return oneLinePreserveNewlines(strings.TrimSpace(out), 800), allTurnIDs, false
}

func buildDegradedLibraryName(oldLib *libraryRecord, summaries []*turnSummaryRecord, recallCounts map[int]int) string {
	type scored struct {
		turnID int
		text   string
		score  int
	}
	var items []scored
	for _, sr := range summaries {
		if sr == nil {
			continue
		}
		items = append(items, scored{
			turnID: sr.TurnID,
			text:   sr.Summary,
			score:  recallCounts[sr.TurnID],
		})
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].score != items[j].score {
			return items[i].score > items[j].score
		}
		return items[i].turnID < items[j].turnID
	})

	var parts []string
	if oldLib != nil && strings.TrimSpace(oldLib.Name) != "" {
		parts = append(parts, trimToRunes(oldLib.Name, 320))
	}
	limit := 5
	if len(items) < limit {
		limit = len(items)
	}
	for i := 0; i < limit; i++ {
		parts = append(parts, fmt.Sprintf("Turn %d:%s", items[i].turnID, trimToRunes(oneLine(items[i].text), 110)))
	}
	if len(parts) == 0 {
		return "历史交互与工具执行索引库"
	}
	return trimToRunes(strings.Join(parts, "；"), 750)
}

func (c *llmProxyClient) summarizeInterruptedTurnWithContext(ctx context.Context, sessionID string, tr *turnRecord, maxOutRunes int, modelCtx turnSummaryContext) (string, bool) {
	if maxOutRunes <= 0 {
		maxOutRunes = 300
	}
	sysPrompt := fmt.Sprintf(
		"你是 CraftAny 单轮中断恢复摘要器。当前单轮执行因上下文体积超限触发强制腾空，请保留用户原始目标、已完成步骤的关键锚点（文件路径、函数名、报错码）与下一步续跑起点，精炼成不超过 %d 字的中断进度摘要。",
		maxOutRunes,
	)
	var messages []chatMsgWire
	if len(modelCtx.Messages) > 0 {
		messages = buildSummaryWireMessages(modelCtx, tr.TurnID, maxOutRunes)
		messages[len(messages)-1].Content = fmt.Sprintf(
			"以上是 Turn %d 中断时的完整模型可见上下文前缀，请生成不超过 %d 字的单轮中断进度摘要（直接输出摘要正文，不要调用工具）。",
			tr.TurnID, maxOutRunes,
		)
	} else {
		transcript := formatTurnTranscript(tr, 24000)
		userPrompt := fmt.Sprintf("请为当前未完成的 Turn %d 生成单轮中断进度摘要：\n\n%s", tr.TurnID, transcript)
		messages = []chatMsgWire{
			{Role: "system", Content: sysPrompt},
			{Role: "user", Content: userPrompt},
		}
	}

	out, err := c.callMessages(ctx, sessionID, messages)
	if err != nil {
		return trimToRunes(buildDegradedTurnSummary(tr, maxOutRunes), maxOutRunes), true
	}
	return trimToRunes(strings.TrimSpace(out), maxOutRunes), false
}

func (c *llmProxyClient) summarizeInterruptedTurn(ctx context.Context, sessionID string, tr *turnRecord, maxOutRunes int) (string, bool) {
	return c.summarizeInterruptedTurnWithContext(ctx, sessionID, tr, maxOutRunes, turnSummaryContext{})
}

func stripLeadingRecallTag(s string) string {
	trimmed := strings.TrimSpace(s)
	if strings.HasPrefix(trimmed, "[回读:") || strings.HasPrefix(trimmed, "[回读：") {
		if idx := strings.IndexByte(trimmed, ']'); idx >= 0 && idx < len(trimmed)-1 {
			return strings.TrimSpace(trimmed[idx+1:])
		}
	}
	return trimmed
}

func trimToRunes(s string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	runes := []rune(s)
	if maxRunes <= 3 {
		return string(runes[:maxRunes])
	}
	return string(runes[:maxRunes-3]) + "..."
}

// trimHeadTailRunes preserves both the beginning and the end of long text within a
// rune budget, so final assistant conclusions / newest tool steps in a long turn
// transcript (and newest summaries in library compaction) are never truncated away.
func trimHeadTailRunes(s string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	runes := []rune(s)
	const marker = "\n...[middle omitted]...\n"
	markerRunes := utf8.RuneCountInString(marker)
	if maxRunes <= markerRunes+2 {
		return string(runes[:maxRunes])
	}
	keep := maxRunes - markerRunes
	head := keep * 2 / 5
	tail := keep - head
	if head < 1 {
		head = 1
	}
	if tail < 1 {
		tail = 1
	}
	return string(runes[:head]) + marker + string(runes[len(runes)-tail:])
}

func oneLine(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

func oneLinePreserveNewlines(s string, maxRunes int) string {
	return trimToRunes(strings.TrimSpace(s), maxRunes)
}
