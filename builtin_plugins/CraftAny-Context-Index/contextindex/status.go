package contextindex

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"craftany/pkg/ipc"
)

type contextCardSegment struct {
	Chars     int `json:"chars"`
	EstTokens int `json:"est_tokens"`
	Count     int `json:"count,omitempty"`
}

type contextCardStatus struct {
	SessionID            string           `json:"session_id"`
	WindowMode           string           `json:"window_mode"`
	SummaryTargetChars   int              `json:"summary_target_chars"`
	SummaryModel         string           `json:"summary_model,omitempty"`
	KeepRecentTurns      int              `json:"keep_recent_turns"`
	CompressTriggerTurns int              `json:"compress_trigger_turns"`
	TurnsUntilRotation   int              `json:"turns_until_rotation"`
	CompressedTurns      int              `json:"compressed_turns"`
	LibraryTurns         int              `json:"library_turns"`
	TurnIndexTurns       int              `json:"turn_index_turns"`
	RawTurns             int              `json:"raw_turns"`
	TotalTurns           int              `json:"total_turns"`
	IndexedUptoTurn      int              `json:"indexed_upto_turn"`
	LibraryUptoTurn      int              `json:"library_upto_turn"`
	PrefixEpoch          int              `json:"prefix_epoch"`
	ContextLimit         int              `json:"context_limit"`
	LastPromptTokens     int              `json:"last_prompt_tokens"`
	LastCachedTokens     int              `json:"last_cached_tokens"`
	ToolCount            int              `json:"tool_count"`
	HasLibrary           bool             `json:"has_library"`
	CanCompact           bool             `json:"can_compact"`
	Segments             contextCardZones `json:"segments"`
}

type contextCardZones struct {
	System    contextCardSegment `json:"system"`
	Tools     contextCardSegment `json:"tools"`
	Library   contextCardSegment `json:"library"`
	TurnIndex contextCardSegment `json:"turn_index"`
	Raw       contextCardSegment `json:"raw"`
}

func estimateIndexTokens(text string) int {
	if text == "" {
		return 0
	}
	ascii := 0
	nonASCII := 0
	for _, r := range text {
		if r < 128 {
			ascii++
		} else {
			nonASCII++
		}
	}
	tokens := (ascii+3)/4 + (nonASCII*6+4)/5
	if tokens < 1 {
		return 1
	}
	return tokens
}

func estimateIndexMessageCost(m Message) (chars int, tokens int) {
	if m.Content != "" {
		chars += utf8.RuneCountInString(m.Content)
		tokens += estimateIndexTokens(m.Content)
	}
	if m.ToolName != "" {
		chars += utf8.RuneCountInString(m.ToolName)
		tokens += estimateIndexTokens(m.ToolName)
	}
	for _, p := range m.Parts {
		switch {
		case p.Text != "":
			chars += utf8.RuneCountInString(p.Text)
			tokens += estimateIndexTokens(p.Text)
		case p.URL != "":
			chars += utf8.RuneCountInString(p.URL)
			tokens += estimateIndexTokens(p.URL)
		case p.Filename != "":
			chars += utf8.RuneCountInString(p.Filename)
			tokens += estimateIndexTokens(p.Filename)
		case p.Data != "":
			tokens += 256
		}
	}
	for _, tc := range m.ToolCalls {
		if tc.Name != "" {
			chars += utf8.RuneCountInString(tc.Name)
			tokens += estimateIndexTokens(tc.Name)
		}
		if len(tc.Arguments) > 0 {
			argStr := string(tc.Arguments)
			chars += utf8.RuneCountInString(argStr)
			tokens += estimateIndexTokens(argStr)
		}
	}
	return chars, tokens
}

func extractPresetContextOverride(raw json.RawMessage) *ipc.ContextConfigOverride {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	var env struct {
		Policy struct {
			Context struct {
				Mode  string `json:"mode"`
				Index struct {
					SummaryTargetChars *int    `json:"summary_target_chars"`
					KeepRecentTurns    *int    `json:"keep_recent_turns"`
					WindowMode         *string `json:"window_mode"`
				} `json:"index"`
			} `json:"context"`
		} `json:"policy"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		return nil
	}
	ov := &ipc.ContextConfigOverride{
		SummaryTargetChars: env.Policy.Context.Index.SummaryTargetChars,
		KeepRecentTurns:    env.Policy.Context.Index.KeepRecentTurns,
		WindowMode:         env.Policy.Context.Index.WindowMode,
	}
	if ov.SummaryTargetChars == nil && ov.KeepRecentTurns == nil && ov.WindowMode == nil {
		return nil
	}
	return ov
}

func (e *Engine) lookupExistingSession(contextID string) (*sessionEntry, bool, func(), error) {
	e.waitForMigration()
	cid := normalizeContextID(contextID)
	e.mu.Lock()
	if e.tombstonedLocked(cid) {
		e.mu.Unlock()
		return nil, false, func() {}, nil
	}
	if se, ok := e.sessions[cid]; ok && se != nil && !se.deleted {
		e.useSeq++
		se.lastUsed = e.useSeq
		se.refs++
		e.mu.Unlock()
		released := false
		release := func() {
			if released {
				return
			}
			released = true
			e.releaseSession(se)
		}
		return se, true, release, nil
	}
	root := e.storeRoot
	e.mu.Unlock()

	if strings.TrimSpace(root) == "" {
		return nil, false, func() {}, nil
	}
	sessDir := filepath.Join(root, sessionDirName(cid))
	if _, err := os.Stat(sessDir); err != nil {
		if os.IsNotExist(err) {
			return nil, false, func() {}, nil
		}
		return nil, false, func() {}, err
	}
	se, release, err := e.acquireSession(cid)
	if err != nil {
		if strings.Contains(err.Error(), "was deleted") {
			return nil, false, func() {}, nil
		}
		return nil, false, func() {}, err
	}
	return se, true, release, nil
}

func (e *Engine) handleContextCardStatus(_ context.Context, params ipc.InvokeParams) ipc.InvokeResult {
	cid := strings.TrimSpace(params.ContextID)
	if cid == "" && len(params.Payload) > 0 && string(params.Payload) != "null" {
		var p struct {
			ContextID string `json:"context_id"`
			SessionID string `json:"session_id"`
		}
		_ = json.Unmarshal(params.Payload, &p)
		cid = strings.TrimSpace(p.ContextID)
		if cid == "" {
			cid = strings.TrimSpace(p.SessionID)
		}
	}
	if cid == "" {
		cid = "default"
	}

	cfg, cfgErr := e.effectiveConfigForSession(extractPresetContextOverride(params.BoundPreset), params)
	if cfgErr != nil {
		return ipc.InvokeResult{Output: cfgErr.Error(), IsError: true}
	}
	n := cfg.KeepRecentTurns
	if n <= 0 {
		n = defaultKeepRecentTurns
	}

	var assembled []Message
	var state persistedSessionState
	var hasLibrary bool
	var turnIDs []int
	var rawCompleted []int
	canCompact := false

	se, exists, release, err := e.lookupExistingSession(cid)
	if err != nil {
		return ipc.InvokeResult{Output: err.Error(), IsError: true}
	}
	if exists && se != nil {
		se.opMu.Lock()
		st := se.store
		assembled = buildAssembledMessagesLocked(st)
		state = st.state
		hasLibrary = st.library != nil
		turnIDs = st.sortedTurnIDs()
		rawCompleted, _ = collectRawTurnsStatus(st, turnIDs)
		canCompact = len(rawCompleted) > 0 || state.IndexedUptoTurn > state.LibraryUptoTurn
		se.opMu.Unlock()
		if release != nil {
			release()
		}
	} else {
		if release != nil {
			release()
		}
		assembled = []Message{{Role: "system", Content: FixedOpeningPrompt}}
	}

	openingChars, openingTokens := 0, 0
	libChars, libTokens := 0, 0
	turnIdxChars, turnIdxTokens, turnIdxCount := 0, 0, 0
	rawChars, rawTokens := 0, 0

	for _, m := range assembled {
		mc, mt := estimateIndexMessageCost(m)
		switch {
		case m.Role == "system" && m.Content == FixedOpeningPrompt:
			openingChars += mc
			openingTokens += mt
		case m.Role == "system" && strings.HasPrefix(m.Content, "[二级记忆库]"):
			libChars += mc
			libTokens += mt
		case m.Role == "system" && strings.HasPrefix(m.Content, "[一级摘要 | Turn "):
			turnIdxChars += mc
			turnIdxTokens += mt
			turnIdxCount++
		default:
			rawChars += mc
			rawTokens += mt
		}
	}

	compressedTurns := 0
	libraryTurns := 0
	for _, tid := range turnIDs {
		if tid <= state.IndexedUptoTurn {
			compressedTurns++
		}
		if tid <= state.LibraryUptoTurn {
			libraryTurns++
		}
	}
	if compressedTurns == 0 && state.IndexedUptoTurn > 0 {
		compressedTurns = state.IndexedUptoTurn
	}
	if libraryTurns == 0 && state.LibraryUptoTurn > 0 {
		libraryTurns = state.LibraryUptoTurn
	}

	triggerTurns := 2 * n
	untilRotation := triggerTurns - len(rawCompleted)
	if cfg.WindowMode == WindowModeRolling {
		triggerTurns = n
		untilRotation = (n + 1) - len(rawCompleted)
	}
	if untilRotation < 0 {
		untilRotation = 0
	}

	var sysChars, sysTokens, toolsChars, toolsTokens, toolCount, lastPrompt, lastCached int
	if params.PromptFootprint != nil {
		sysChars = params.PromptFootprint.SystemPromptChars
		sysTokens = params.PromptFootprint.SystemPromptEstTokens
		toolsChars = params.PromptFootprint.ToolsChars
		toolsTokens = params.PromptFootprint.ToolsEstTokens
		toolCount = params.PromptFootprint.ToolCount
		lastPrompt = params.PromptFootprint.LastPromptTokens
		lastCached = params.PromptFootprint.LastCachedTokens
	}

	out := contextCardStatus{
		SessionID:            cid,
		WindowMode:           cfg.WindowMode,
		SummaryTargetChars:   cfg.SummaryTargetChars,
		SummaryModel:         cfg.SummaryModel,
		KeepRecentTurns:      n,
		CompressTriggerTurns: triggerTurns,
		TurnsUntilRotation:   untilRotation,
		CompressedTurns:      compressedTurns,
		LibraryTurns:         libraryTurns,
		TurnIndexTurns:       turnIdxCount,
		RawTurns:             len(rawCompleted),
		TotalTurns:           len(turnIDs),
		IndexedUptoTurn:      state.IndexedUptoTurn,
		LibraryUptoTurn:      state.LibraryUptoTurn,
		PrefixEpoch:          state.PrefixEpoch,
		ContextLimit:         params.ActiveModelContextLimit,
		LastPromptTokens:     lastPrompt,
		LastCachedTokens:     lastCached,
		ToolCount:            toolCount,
		HasLibrary:           hasLibrary,
		CanCompact:           canCompact,
		Segments: contextCardZones{
			System: contextCardSegment{
				Chars:     sysChars + openingChars,
				EstTokens: sysTokens + openingTokens,
			},
			Tools: contextCardSegment{
				Chars:     toolsChars,
				EstTokens: toolsTokens,
				Count:     toolCount,
			},
			Library: contextCardSegment{
				Chars:     libChars,
				EstTokens: libTokens,
				Count:     libraryTurns,
			},
			TurnIndex: contextCardSegment{
				Chars:     turnIdxChars,
				EstTokens: turnIdxTokens,
				Count:     turnIdxCount,
			},
			Raw: contextCardSegment{
				Chars:     rawChars,
				EstTokens: rawTokens,
				Count:     len(rawCompleted),
			},
		},
	}

	b, err := json.Marshal(out)
	if err != nil {
		return ipc.InvokeResult{Output: err.Error(), IsError: true}
	}
	return ipc.InvokeResult{Output: string(b)}
}
