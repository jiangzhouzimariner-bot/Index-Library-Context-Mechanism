package contextindex

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"craftany/pkg/ipc"
)

func makeProxyResponding(t *testing.T, reply string) {
	t.Helper()
	srv, _, _ := startMockProxyServer(t, func(w http.ResponseWriter, call capturedProxyCall) {
		w.Header().Set("Content-Type", "application/json")
		resp, _ := json.Marshal(map[string]any{
			"choices": []map[string]any{{
				"message": map[string]any{"role": "assistant", "content": reply},
			}},
		})
		_, _ = w.Write(resp)
	})
	t.Setenv("CRAFTANY_LLM_PROXY_URL", srv.URL+"/v1")
	t.Setenv("CRAFTANY_LLM_PROXY_TOKEN", "proxy-test-token")
}

func TestConfigRangesPresetOverlayAndNoGlobalFallback(t *testing.T) {
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", t.TempDir())
	e := NewEngine()
	ctx := context.Background()

	// Valid preset-aligned boundaries.
	for _, payload := range []string{
		`{"summary_target_chars":1}`,
		`{"summary_target_chars":8000}`,
		`{"keep_recent_turns":1}`,
		`{"keep_recent_turns":500}`,
		`{"window_mode":"rolling"}`,
	} {
		if res := e.Invoke(ctx, ipc.InvokeParams{Action: ipc.ActionUpdateConfig, Payload: json.RawMessage(payload)}); res.IsError {
			t.Fatalf("valid config %s rejected: %s", payload, res.Output)
		}
	}
	for _, payload := range []string{
		`{"summary_target_chars":0}`,
		`{"summary_target_chars":8001}`,
		`{"keep_recent_turns":0}`,
		`{"keep_recent_turns":501}`,
		`{"window_mode":"bogus"}`,
	} {
		if res := e.Invoke(ctx, ipc.InvokeParams{Action: ipc.ActionUpdateConfig, Payload: json.RawMessage(payload)}); !res.IsError {
			t.Fatalf("invalid config %s accepted: %+v", payload, res)
		}
	}

	// Preset-scoped override accepts full preset range and rejects out-of-range explicitly.
	s5000, k300, wRolling := 5000, 300, WindowModeRolling
	cfg, err := e.effectiveConfigForSession(&ipc.ContextConfigOverride{
		SummaryTargetChars: &s5000,
		KeepRecentTurns:    &k300,
		WindowMode:         &wRolling,
	}, ipc.InvokeParams{SessionPresetID: "preset-x"})
	if err != nil || cfg.SummaryTargetChars != 5000 || cfg.KeepRecentTurns != 300 || cfg.WindowMode != WindowModeRolling {
		t.Fatalf("preset override range rejected: cfg=%+v err=%v", cfg, err)
	}
	badSum := 8001
	if _, err := e.effectiveConfigForSession(&ipc.ContextConfigOverride{SummaryTargetChars: &badSum}, ipc.InvokeParams{SessionPresetID: "preset-x"}); err == nil {
		t.Fatalf("out-of-range summary override must be rejected")
	}
	badKeep := 501
	if _, err := e.effectiveConfigForSession(&ipc.ContextConfigOverride{KeepRecentTurns: &badKeep}, ipc.InvokeParams{SessionPresetID: "preset-x"}); err == nil {
		t.Fatalf("out-of-range keep override must be rejected")
	}

	// Preset bundle config (plugin config stored in preset tools.bundles) overlays defaults.
	bundleParams := ipc.InvokeParams{
		SessionPresetID: "preset-x",
		Switches: &ipc.CapabilitySwitches{
			Bundles: map[string]ipc.CapabilitySwitch{
				PluginName: {Enabled: true, Config: json.RawMessage(`{"summary_target_chars":5000,"keep_recent_turns":300,"window_mode":"rolling"}`)},
			},
		},
	}
	cfg, err = e.effectiveConfigForSession(nil, bundleParams)
	if err != nil || cfg.SummaryTargetChars != 5000 || cfg.KeepRecentTurns != 300 || cfg.WindowMode != WindowModeRolling {
		t.Fatalf("preset bundle config not applied: cfg=%+v err=%v", cfg, err)
	}

	// Machine-global runtime config must not leak into preset-bound sessions.
	if res := e.Invoke(ctx, ipc.InvokeParams{Action: ipc.ActionUpdateConfig, Payload: json.RawMessage(`{"keep_recent_turns":1,"summary_target_chars":77,"window_mode":"rolling"}`)}); res.IsError {
		t.Fatalf("global update failed: %s", res.Output)
	}
	s150 := 150
	cfg, err = e.effectiveConfigForSession(&ipc.ContextConfigOverride{SummaryTargetChars: &s150}, ipc.InvokeParams{SessionPresetID: "preset-x"})
	if err != nil || cfg.SummaryTargetChars != 150 || cfg.KeepRecentTurns != defaultKeepRecentTurns || cfg.WindowMode != defaultWindowMode {
		t.Fatalf("preset-bound session fell back to global runtime config: cfg=%+v err=%v", cfg, err)
	}

	// Manifest mount must not expose global config fields.
	var ui struct {
		Fields []map[string]any `json:"fields"`
		Mounts []struct {
			Target string `json:"target"`
		} `json:"mounts"`
	}
	if err := json.Unmarshal(e.Manifest().UISchema, &ui); err != nil {
		t.Fatal(err)
	}
	if len(ui.Fields) != 0 || len(ui.Mounts) != 0 {
		t.Fatalf("unexpected settings mount schema: fields=%v mounts=%+v", ui.Fields, ui.Mounts)
	}
}

func TestOverflowLimitZeroConvertedHistorySingleActiveMessageFallback(t *testing.T) {
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", t.TempDir())
	t.Setenv("CRAFTANY_LLM_PROXY_URL", "") // degraded summaries are enough; no network
	e := NewEngine()
	const sid = "limit0-single-active"
	commitCompleteTurn(t, e, sid, "history q1", "history a1")
	commitCompleteTurn(t, e, sid, "history q2", "history a2")
	huge := strings.Repeat("HUGE_SINGLE_ACTIVE_", 600)
	commitMsgs(t, e, sid, Message{Role: "user", Content: huge})

	// limit_bytes=0 is the production upstream-overflow path; active turn has exactly one message.
	msgs, ep := invokeOverflow(t, e, sid, 0, 0)
	if ep != 1 {
		t.Fatalf("expected overflow epoch 1, got %d", ep)
	}
	sawInterrupted := false
	rawHugeLeaked := false
	for _, m := range msgs {
		if m.Role == "user" && strings.Contains(m.Content, "单轮超限继续") && strings.Contains(m.Content, sid[:0]) {
			sawInterrupted = true
		}
		if strings.Contains(m.Content, huge) {
			rawHugeLeaked = true
		}
	}
	if !sawInterrupted {
		t.Fatalf("single-message active turn must be archived by single-turn fallback: %+v", msgs)
	}
	if rawHugeLeaked {
		t.Fatalf("huge active message must be archived instead of resent raw")
	}
	// Raw history remains lossless on disk.
	raw := e.Invoke(context.Background(), ipc.InvokeParams{
		Action: "get_turn_raw", ContextID: sid, Payload: json.RawMessage(`{"turn_id":3}`),
	})
	if raw.IsError || !strings.Contains(raw.Output, huge) {
		t.Fatalf("single-turn fallback lost raw active message: err=%v", raw.IsError)
	}
}

func TestSummaryBudgetBoundsSlowProxyAndProducesDegradedSummaries(t *testing.T) {
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", t.TempDir())
	srv, _, _ := startMockProxyServer(t, func(w http.ResponseWriter, call capturedProxyCall) {
		time.Sleep(300 * time.Millisecond)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"late"}}]}`)
	})
	t.Setenv("CRAFTANY_LLM_PROXY_URL", srv.URL+"/v1")
	t.Setenv("CRAFTANY_LLM_PROXY_TOKEN", "proxy-test-token")
	oldBudget := summaryInvokeBudget
	summaryInvokeBudget = 80 * time.Millisecond
	defer func() { summaryInvokeBudget = oldBudget }()

	e := NewEngine()
	const sid = "slow-summary"
	start := time.Now()
	commitCompleteTurn(t, e, sid, "slow q", "slow a")
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("summary budget did not bound commit latency: %v", elapsed)
	}
	se, _ := e.getSession(sid)
	se.opMu.Lock()
	tr := se.store.turns[1]
	sum := se.store.summaries[1]
	se.opMu.Unlock()
	if tr == nil || sum == nil || !sum.Degraded {
		t.Fatalf("expected degraded durable summary after proxy budget expiry: turn=%+v summary=%+v", tr, sum)
	}
}

func TestDeleteParentRemovesRestartedSubagentStoreAndStartupOrphanCleanup(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", root)
	t.Setenv("CRAFTANY_LLM_PROXY_URL", "")
	e1 := NewEngine()
	const parent = "restart-parent"
	const child = "subagent:restart-parent:sub_1"
	commitCompleteTurn(t, e1, parent, "parent q", "parent a")
	commitMsgs(t, e1, child, Message{Role: "user", Content: "child q"}, Message{Role: "assistant", Content: "child a"})
	parentDir := filepath.Join(root, sessionDirName(parent))
	childDir := filepath.Join(root, sessionDirName(child))
	if _, err := os.Stat(childDir); err != nil {
		t.Fatalf("child store not created: %v", err)
	}

	// Simulated restart: new engine sees no in-memory subagent map, only persisted state.json.
	e2 := NewEngine()
	res := e2.Invoke(context.Background(), ipc.InvokeParams{
		Action:  ipc.ActionContextDelete,
		Payload: json.RawMessage(`{"context_id":"` + parent + `"}`),
	})
	if res.IsError || !strings.Contains(res.Output, `"deleted":true`) {
		t.Fatalf("restart parent delete failed: %+v", res)
	}
	if _, err := os.Stat(parentDir); !os.IsNotExist(err) {
		t.Fatalf("parent dir remained: %v", err)
	}
	if _, err := os.Stat(childDir); !os.IsNotExist(err) {
		t.Fatalf("restart parent delete left orphan child store: %v", err)
	}

	// Orphan child store (parent absent) is cleaned on startup.
	orphanID := "subagent:no-such-parent:sub_x"
	orphanDir := filepath.Join(root, sessionDirName(orphanID))
	if _, err := loadOrInitSessionStore(root, orphanID); err != nil {
		t.Fatal(err)
	}
	if err := writeJSONAtomic(stateFilePath(orphanDir), persistedSessionState{
		ContextID: orphanID, VisibleRawFromTurn: 1, NextMsgSeq: 1, CurrentTurnID: 1,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(orphanDir); err != nil {
		t.Fatalf("orphan dir setup failed: %v", err)
	}
	_ = NewEngine()
	if _, err := os.Stat(orphanDir); !os.IsNotExist(err) {
		t.Fatalf("orphan subagent store was not cleaned on startup: %v", err)
	}
}

func TestSessionCacheEvictionReloadsFromDisk(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", root)
	t.Setenv("CRAFTANY_LLM_PROXY_URL", "")
	e := NewEngine()
	e.maxCachedSessions = 2
	for i := 1; i <= 5; i++ {
		sid := fmt.Sprintf("evict-%d", i)
		commitCompleteTurn(t, e, sid, fmt.Sprintf("q%d", i), fmt.Sprintf("a%d", i))
	}
	e.mu.Lock()
	cached := len(e.sessions)
	e.mu.Unlock()
	if cached > 2 {
		t.Fatalf("session cache exceeded bound: %d", cached)
	}
	// Evicted session 1 still reloads losslessly from disk.
	raw := e.Invoke(context.Background(), ipc.InvokeParams{
		Action: "get_turn_raw", ContextID: "evict-1", Payload: json.RawMessage(`{"turn_id":1}`),
	})
	if raw.IsError || !strings.Contains(raw.Output, "q1") || !strings.Contains(raw.Output, "a1") {
		t.Fatalf("evicted session did not reload from disk: %+v", raw)
	}
}

func TestImmutableSummaryWriteFailurePropagatesAndKeepsRawVisible(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", root)
	makeProxyResponding(t, "summary text")
	e := NewEngine()
	const sid = "summary-fail"
	// Block summary turn 1 path with a non-empty directory before committing.
	se, _ := e.getSession(sid)
	blockPath := summaryFilePath(se.store.dir, 1)
	if err := os.MkdirAll(blockPath, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(blockPath, "block"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	res := e.Invoke(context.Background(), ipc.InvokeParams{
		Action:    ipc.ActionContextCommit,
		ContextID: sid,
		Payload: mustMarshal(t, commitPayload{
			ContextID: sid,
			Messages: []Message{
				{Role: "user", Content: "must stay visible"},
				{Role: "assistant", Content: "reply"},
			},
		}),
	})
	if !res.IsError || !strings.Contains(res.Output, "persist immutable summary") {
		t.Fatalf("summary write failure must propagate as error, got %+v", res)
	}
	se.opMu.Lock()
	indexed := se.store.state.IndexedUptoTurn
	visible := se.store.state.VisibleRawFromTurn
	se.opMu.Unlock()
	if indexed != 0 || visible != 1 {
		t.Fatalf("watermarks advanced despite missing durable summary: indexed=%d visible=%d", indexed, visible)
	}
	// Raw turn remains assembled while summary is missing.
	msgs, _ := invokeAssemble(t, e, sid)
	found := false
	for _, m := range msgs {
		if m.Content == "must stay visible" {
			found = true
		}
	}
	if !found {
		t.Fatalf("raw turn disappeared after failed summary write: %+v", msgs)
	}
	h := e.healthResult()
	hasPersistWarning := false
	for _, w := range h.Warnings {
		if strings.Contains(w, "persistence degraded") {
			hasPersistWarning = true
		}
	}
	if !hasPersistWarning {
		t.Fatalf("health result should surface degraded persistence, got %+v", h)
	}
}

func TestProxyModelAliasFromActiveModelAndPreset(t *testing.T) {
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", t.TempDir())
	var mu sync.Mutex
	var models []string
	var sessions []string
	srv, _, _ := startMockProxyServer(t, func(w http.ResponseWriter, call capturedProxyCall) {
		var body struct {
			Model string `json:"model"`
		}
		_ = json.Unmarshal([]byte(call.BodyText), &body)
		mu.Lock()
		models = append(models, body.Model)
		sessions = append(sessions, call.SessionHeader)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"sum"}}]}`)
	})
	t.Setenv("CRAFTANY_LLM_PROXY_URL", srv.URL+"/v1")
	t.Setenv("CRAFTANY_LLM_PROXY_TOKEN", "proxy-test-token")
	e := NewEngine()
	// Invoke via low-level helper to pass ActiveModelAlias / BoundPreset params.
	res := e.Invoke(context.Background(), ipc.InvokeParams{
		Action:           ipc.ActionContextCommit,
		ContextID:        "model-sess",
		ActiveModelAlias: "cheap-sub-model",
		Payload: mustMarshal(t, commitPayload{
			ContextID: "model-sess",
			Messages: []Message{
				{Role: "user", Content: "q"},
				{Role: "assistant", Content: "a"},
			},
		}),
	})
	if res.IsError {
		t.Fatalf("commit failed: %s", res.Output)
	}
	// BoundPreset subagent_model for subagent context IDs.
	preset := json.RawMessage(`{"policy":{"model":{"main_model":"main-m","subagent_model":"preset-sub-model"}}}`)
	res = e.Invoke(context.Background(), ipc.InvokeParams{
		Action:      ipc.ActionContextCommit,
		ContextID:   "subagent:parent-s:child-1",
		BoundPreset: preset,
		Payload: mustMarshal(t, commitPayload{
			ContextID: "subagent:parent-s:child-1",
			Messages: []Message{
				{Role: "user", Content: "q"},
				{Role: "assistant", Content: "a"},
			},
		}),
	})
	if res.IsError {
		t.Fatalf("subagent commit failed: %s", res.Output)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(models) != 2 || models[0] != "cheap-sub-model" || models[1] != "preset-sub-model" {
		t.Fatalf("expected proxy model aliases forwarded, got models=%v sessions=%v", models, sessions)
	}
	if len(sessions) != 2 || sessions[0] != "model-sess" || sessions[1] != "subagent:parent-s:child-1" {
		t.Fatalf("unexpected proxy session headers: %v", sessions)
	}
}

func TestToolOutputsAreBoundedWithPagination(t *testing.T) {
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", t.TempDir())
	t.Setenv("CRAFTANY_LLM_PROXY_URL", "")
	e := NewEngine()
	const sid = "bounded-tools"
	se, _ := e.getSession(sid)
	se.opMu.Lock()
	st := se.store
	ids := make([]int, 0, 100)
	for i := 1; i <= 100; i++ {
		ids = append(ids, i)
		st.summaries[i] = &turnSummaryRecord{TurnID: i, Summary: strings.Repeat("摘要内容", 2000)}
	}
	st.library = &libraryRecord{LibraryID: "lib_1", Name: "bounded library", TurnIDs: ids, MergeCount: 1}
	// Huge turn with many messages + inline media + many tool records.
	msgs := make([]storedMessage, 0, 60)
	for i := 0; i < 60; i++ {
		msgs = append(msgs, storedMessage{Seq: uint64(i + 1), Msg: Message{
			Role:    "tool",
			Content: strings.Repeat("RAW_LINE_", 500),
			Parts:   []ContentPart{{Type: "image", MimeType: "image/png", Data: strings.Repeat("QUJD", 4000), Filename: "big.png"}},
		}})
	}
	turn := &turnRecord{TurnID: 1, Completed: true, Messages: msgs}
	for i := 0; i < 200; i++ {
		turn.ToolRecords = append(turn.ToolRecords, ToolCallRecord{ToolName: "read_file", Output: strings.Repeat("TOOL_OUT_", 200)})
	}
	st.turns[1] = turn
	if err := st.saveTurn(turn); err != nil {
		t.Fatal(err)
	}
	se.opMu.Unlock()

	libRes := e.Invoke(context.Background(), ipc.InvokeParams{
		Action: "open_library", ContextID: sid, Payload: json.RawMessage(`{"library_id":"lib_1"}`),
	})
	if libRes.IsError {
		t.Fatalf("open_library failed: %s", libRes.Output)
	}
	if len(libRes.Output) > 36*1024 {
		t.Fatalf("open_library output unbounded: %d bytes", len(libRes.Output))
	}
	var libOut struct {
		Turns      []json.RawMessage `json:"turns"`
		TotalTurns int               `json:"total_turns"`
		Offset     int               `json:"offset"`
		NextOffset int               `json:"next_offset"`
		Truncated  bool              `json:"truncated"`
	}
	_ = json.Unmarshal([]byte(libRes.Output), &libOut)
	if libOut.TotalTurns != 100 || len(libOut.Turns) == 0 || len(libOut.Turns) > defaultOpenLibraryLimit || !libOut.Truncated || libOut.NextOffset <= 0 {
		t.Fatalf("open_library pagination metadata wrong: %+v", libOut)
	}
	libPage := e.Invoke(context.Background(), ipc.InvokeParams{
		Action: "open_library", ContextID: sid, Payload: json.RawMessage(`{"library_id":"lib_1","offset":50,"limit":2}`),
	})
	var libPageOut struct {
		Turns  []json.RawMessage `json:"turns"`
		Offset int               `json:"offset"`
		Limit  int               `json:"limit"`
	}
	_ = json.Unmarshal([]byte(libPage.Output), &libPageOut)
	if libPage.IsError || len(libPageOut.Turns) != 2 || libPageOut.Offset != 50 || libPageOut.Limit != 2 {
		t.Fatalf("open_library pagination failed: %+v out=%+v", libPage, libPageOut)
	}

	rawRes := e.Invoke(context.Background(), ipc.InvokeParams{
		Action: "get_turn_raw", ContextID: sid, Payload: json.RawMessage(`{"turn_id":1}`),
	})
	if rawRes.IsError {
		t.Fatalf("get_turn_raw failed: %s", rawRes.Output)
	}
	if len(rawRes.Output) > 36*1024 {
		t.Fatalf("get_turn_raw output unbounded: %d bytes", len(rawRes.Output))
	}
	var rawOut struct {
		Messages      []Message `json:"messages"`
		TotalMessages int       `json:"total_messages"`
		NextOffset    int       `json:"next_offset"`
		Truncated     bool      `json:"truncated"`
	}
	if err := json.Unmarshal([]byte(rawRes.Output), &rawOut); err != nil {
		t.Fatalf("decode bounded get_turn_raw: %v", err)
	}
	if rawOut.TotalMessages != 60 || len(rawOut.Messages) == 0 || len(rawOut.Messages) > defaultTurnRawMsgLimit || !rawOut.Truncated || rawOut.NextOffset <= 0 {
		t.Fatalf("get_turn_raw pagination metadata wrong: %+v", rawOut)
	}
	if !utf8.ValidString(rawRes.Output) {
		t.Fatalf("bounded get_turn_raw produced invalid UTF-8")
	}
	rawPage := e.Invoke(context.Background(), ipc.InvokeParams{
		Action: "get_turn_raw", ContextID: sid, Payload: json.RawMessage(`{"turn_id":1,"offset":10,"limit":3}`),
	})
	if rawPage.IsError {
		t.Fatalf("paged get_turn_raw failed: %s", rawPage.Output)
	}
	var pageOut struct {
		Messages []Message `json:"messages"`
		Offset   int       `json:"offset"`
		Limit    int       `json:"limit"`
	}
	_ = json.Unmarshal([]byte(rawPage.Output), &pageOut)
	if len(pageOut.Messages) != 3 || pageOut.Offset != 10 || pageOut.Limit != 3 {
		t.Fatalf("paged get_turn_raw wrong: len=%d offset=%d limit=%d", len(pageOut.Messages), pageOut.Offset, pageOut.Limit)
	}
}

func TestDeleteRacesWithConcurrentCommitViaTombstone(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", root)
	t.Setenv("CRAFTANY_LLM_PROXY_URL", "")
	e := NewEngine()
	const sid = "race-delete"
	commitCompleteTurn(t, e, sid, "seed q", "seed a")
	var wg sync.WaitGroup
	delResCh := make(chan ipc.InvokeResult, 1)
	wg.Add(1)
	go func() {
		defer wg.Done()
		delResCh <- e.Invoke(context.Background(), ipc.InvokeParams{
			Action:  ipc.ActionContextDelete,
			Payload: json.RawMessage(`{"context_id":"` + sid + `"}`),
		})
	}()
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_ = e.Invoke(context.Background(), ipc.InvokeParams{
				Action:    ipc.ActionContextCommit,
				ContextID: sid,
				Payload: mustMarshal(t, commitPayload{
					ContextID: sid,
					Messages:  []Message{{Role: "user", Content: fmt.Sprintf("late %d", i)}},
				}),
			})
		}(i)
	}
	wg.Wait()
	delRes := <-delResCh
	if delRes.IsError {
		t.Fatalf("concurrent delete failed: %s", delRes.Output)
	}
	dir := filepath.Join(root, sessionDirName(sid))
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("deleted session dir recreated by concurrent commit: %v", err)
	}
	// A post-delete commit is rejected by the tombstone and still creates no directory.
	late := e.Invoke(context.Background(), ipc.InvokeParams{
		Action:    ipc.ActionContextCommit,
		ContextID: sid,
		Payload: mustMarshal(t, commitPayload{
			ContextID: sid,
			Messages:  []Message{{Role: "user", Content: "after delete"}},
		}),
	})
	if !late.IsError {
		t.Fatalf("commit after delete should be rejected, got %+v", late)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("post-delete commit recreated session dir: %v", err)
	}
}

func TestSummaryPromptHeadTailAndClampedOutputs(t *testing.T) {
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", t.TempDir())
	var capturedPrompt string
	var mu sync.Mutex
	srv, _, _ := startMockProxyServer(t, func(w http.ResponseWriter, call capturedProxyCall) {
		mu.Lock()
		capturedPrompt = call.BodyText
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		resp, _ := json.Marshal(map[string]any{
			"choices": []map[string]any{{
				"message": map[string]any{"role": "assistant", "content": strings.Repeat("长摘要", 2000)},
			}},
		})
		_, _ = w.Write(resp)
	})
	t.Setenv("CRAFTANY_LLM_PROXY_URL", srv.URL+"/v1")
	t.Setenv("CRAFTANY_LLM_PROXY_TOKEN", "proxy-test-token")

	// Long transcript: final assistant conclusion must survive head+tail trimming.
	tr := &turnRecord{TurnID: 7, Completed: true}
	tr.Messages = append(tr.Messages, storedMessage{Seq: 1, Msg: Message{Role: "user", Content: "START_GOAL_MARKER " + strings.Repeat("u", 100)}})
	for i := 0; i < 80; i++ {
		tr.Messages = append(tr.Messages, storedMessage{Seq: uint64(i + 2), Msg: Message{
			Role: "tool", ToolName: "read_file", Content: fmt.Sprintf("mid-%d %s", i, strings.Repeat("M", 1200)),
		}})
	}
	tr.Messages = append(tr.Messages, storedMessage{Seq: 200, Msg: Message{Role: "assistant", Content: "FINAL_CONCLUSION_MARKER"}})
	transcript := formatTurnTranscript(tr, 2000)
	if utf8.RuneCountInString(transcript) > 2000 {
		t.Fatalf("transcript not bounded: %d runes", utf8.RuneCountInString(transcript))
	}
	if !strings.Contains(transcript, "START_GOAL_MARKER") || !strings.Contains(transcript, "FINAL_CONCLUSION_MARKER") {
		t.Fatalf("head+tail transcript lost head or final assistant conclusion: %q", transcript)
	}

	e := NewEngine()
	sum, degraded := e.proxy.summarizeTurn(context.Background(), "sess", tr, 100, []int{3, 5})
	if degraded {
		t.Fatalf("expected successful proxy summary")
	}
	if got := utf8.RuneCountInString(sum); got > 100 {
		t.Fatalf("generated summary not clamped to target_chars=100: got %d runes", got)
	}
	if !strings.HasPrefix(sum, "[回读: Turn 3, Turn 5] ") {
		t.Fatalf("recall prefix missing: %q", sum)
	}
	mu.Lock()
	promptBody := capturedPrompt
	mu.Unlock()
	if !strings.Contains(promptBody, "FINAL_CONCLUSION_MARKER") {
		t.Fatalf("summarizeTurn prompt did not include final assistant conclusion")
	}

	// compactLibrary must keep newest/weighted summaries under head+tail corpus budget
	// and clamp generated library name to 800 runes.
	oldBudget := summaryInvokeBudget
	summaryInvokeBudget = 2 * time.Second
	defer func() { summaryInvokeBudget = oldBudget }()
	var summaries []*turnSummaryRecord
	for i := 1; i <= 120; i++ {
		text := fmt.Sprintf("SUMMARY_%03d %s", i, strings.Repeat("库", 400))
		if i == 120 {
			text = "NEWEST_SUMMARY_MARKER"
		}
		summaries = append(summaries, &turnSummaryRecord{TurnID: i, Summary: text, CreatedAt: "2026-01-01T00:00:00Z"})
	}
	name, turnIDs, degraded := e.proxy.compactLibrary(context.Background(), "sess", &libraryRecord{LibraryID: "lib_0", Name: "old", TurnIDs: []int{1}}, summaries, map[int]int{50: 9})
	if degraded {
		t.Fatalf("compactLibrary unexpectedly degraded")
	}
	if len(turnIDs) < 120 {
		t.Fatalf("compactLibrary lost turn IDs: %d", len(turnIDs))
	}
	if got := utf8.RuneCountInString(name); got > 800 {
		t.Fatalf("library compaction name not clamped to 800 runes: got %d", got)
	}
	mu.Lock()
	promptBody = capturedPrompt
	mu.Unlock()
	if !strings.Contains(promptBody, "NEWEST_SUMMARY_MARKER") {
		t.Fatalf("compaction prompt dropped newest summary")
	}
	if !strings.Contains(promptBody, "Turn 50 (被回读 9次)") {
		t.Fatalf("compaction prompt missing recall weights header")
	}
}

func TestHealthReportsMigrationProgressWarnings(t *testing.T) {
	e := &Engine{migrationRunning: true, migrationFiles: 7}
	h := e.healthResult()
	if h.Status != ipc.HealthStatusOK {
		t.Fatalf("migration progress health must keep status ok, got %+v", h)
	}
	if len(h.Warnings) == 0 || !strings.Contains(h.Warnings[0], "migration in progress") || !strings.Contains(h.Warnings[0], "7 files") {
		t.Fatalf("expected migration progress warning, got %+v", h.Warnings)
	}
}
