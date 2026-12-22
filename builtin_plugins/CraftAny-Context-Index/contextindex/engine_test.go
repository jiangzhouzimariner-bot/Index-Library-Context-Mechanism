package contextindex

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"go/parser"
	"go/token"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"craftany/pkg/ipc"
)

func mustMarshal(t *testing.T, v any) json.RawMessage {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}
	return b
}

func invokeAssemble(t *testing.T, e *Engine, contextID string) ([]Message, int) {
	t.Helper()
	res := e.Invoke(context.Background(), ipc.InvokeParams{
		Action:    ipc.ActionContextAssemble,
		ContextID: contextID,
		Payload:   mustMarshal(t, assemblePayload{ContextID: contextID}),
	})
	if res.IsError {
		t.Fatalf("assemble error: %s", res.Output)
	}
	var env struct {
		Messages    []Message `json:"messages"`
		PrefixEpoch int       `json:"prefix_epoch"`
	}
	if err := json.Unmarshal([]byte(res.Output), &env); err != nil {
		t.Fatalf("decode assemble output: %v (%s)", err, res.Output)
	}
	return env.Messages, env.PrefixEpoch
}

func invokeOverflow(t *testing.T, e *Engine, contextID string, currentBytes, limitBytes int) ([]Message, int) {
	t.Helper()
	res := e.Invoke(context.Background(), ipc.InvokeParams{
		Action:    ipc.ActionContextOverflow,
		ContextID: contextID,
		Payload: mustMarshal(t, overflowPayload{
			ContextID:    contextID,
			CurrentBytes: currentBytes,
			LimitBytes:   limitBytes,
		}),
	})
	if res.IsError {
		t.Fatalf("overflow error: %s", res.Output)
	}
	var env struct {
		Messages    []Message `json:"messages"`
		PrefixEpoch int       `json:"prefix_epoch"`
	}
	if err := json.Unmarshal([]byte(res.Output), &env); err != nil {
		t.Fatalf("decode overflow output: %v (%s)", err, res.Output)
	}
	return env.Messages, env.PrefixEpoch
}

func commitMsgs(t *testing.T, e *Engine, contextID string, msgs ...Message) {
	t.Helper()
	res := e.Invoke(context.Background(), ipc.InvokeParams{
		Action:    ipc.ActionContextCommit,
		ContextID: contextID,
		Payload: mustMarshal(t, commitPayload{
			ContextID: contextID,
			Messages:  msgs,
		}),
	})
	if res.IsError {
		t.Fatalf("commit error: %s", res.Output)
	}
}

func commitCompleteTurn(t *testing.T, e *Engine, contextID, userText, assistantText string) {
	t.Helper()
	commitMsgs(t, e, contextID,
		Message{Role: "user", Content: userText},
		Message{Role: "assistant", Content: assistantText},
	)
}

type capturedProxyCall struct {
	AuthHeader    string
	SessionHeader string
	HasToolsField bool
	BodyText      string
}

func startMockProxyServer(t *testing.T, handler func(w http.ResponseWriter, call capturedProxyCall)) (*httptest.Server, *[]capturedProxyCall, *sync.Mutex) {
	t.Helper()
	var mu sync.Mutex
	var calls []capturedProxyCall

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var rawObj map[string]json.RawMessage
		_ = json.Unmarshal(raw, &rawObj)
		_, hasTools := rawObj["tools"]

		c := capturedProxyCall{
			AuthHeader:    r.Header.Get("Authorization"),
			SessionHeader: r.Header.Get("X-CraftAny-Session-ID"),
			HasToolsField: hasTools,
			BodyText:      string(raw),
		}
		mu.Lock()
		calls = append(calls, c)
		mu.Unlock()

		if c.AuthHeader != "Bearer proxy-test-token" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		handler(w, c)
	}))
	t.Cleanup(srv.Close)
	return srv, &calls, &mu
}

func countZones(msgs []Message) (zone1 int, zone2 int, l1IDs []string, rawMsgs []Message) {
	for i, m := range msgs {
		if i == 0 && strings.Contains(m.Content, AntiHallucinationRule) {
			zone1++
			continue
		}
		if m.Role == "system" && strings.HasPrefix(m.Content, "[二级记忆库]") {
			zone2++
			continue
		}
		if m.Role == "system" && strings.HasPrefix(m.Content, "[一级摘要 | ") {
			l1IDs = append(l1IDs, m.Content)
			continue
		}
		rawMsgs = append(rawMsgs, m)
	}
	return zone1, zone2, l1IDs, rawMsgs
}

func TestZeroInternalImportsManifestExactToolsAndAntiHallucinationRule(t *testing.T) {
	fset := token.NewFileSet()
	for _, dir := range []string{".", ".."} {
		entries, err := os.ReadDir(dir)
		if err != nil {
			t.Fatalf("readdir %s: %v", dir, err)
		}
		for _, de := range entries {
			if de.IsDir() || !strings.HasSuffix(de.Name(), ".go") {
				continue
			}
			f, err := parser.ParseFile(fset, filepath.Join(dir, de.Name()), nil, parser.ImportsOnly)
			if err != nil {
				t.Fatalf("parse %s: %v", de.Name(), err)
			}
			for _, imp := range f.Imports {
				if strings.Contains(imp.Path.Value, "internal/") {
					t.Fatalf("forbidden internal import %s in %s", imp.Path.Value, de.Name())
				}
			}
		}
	}

	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", t.TempDir())
	e := NewEngine()
	m := e.Manifest()

	if m.Name != "CraftAny-Context-Index" || !m.HasRole(ipc.RoleContext) || !m.HasRole(ipc.RoleTools) {
		t.Fatalf("unexpected manifest identity/roles: %+v", m)
	}

	// Settings mount is a library/turn inspector only: it must not advertise
	// plugin-global config fields (context strategy is preset-scoped).
	var ui struct {
		Title  string `json:"title"`
		Fields []struct {
			Key string `json:"key"`
		} `json:"fields"`
		Mounts []struct {
			Target string `json:"target"`
			Title  string `json:"title"`
		} `json:"mounts"`
	}
	if err := json.Unmarshal(m.UISchema, &ui); err != nil {
		t.Fatalf("unmarshal ui_schema: %v", err)
	}
	if len(ui.Fields) != 0 {
		t.Fatalf("settings mount must not advertise global config fields, got %+v", ui.Fields)
	}
	if len(ui.Mounts) != 0 {
		t.Fatalf("expected inspector settings mount removed, got %+v", ui.Mounts)
	}

	// Verify exact verbatim permanent tools definition.
	if len(m.Tools) != 2 {
		t.Fatalf("expected 2 permanent tools, got %d", len(m.Tools))
	}
	wantOpenDesc := "展开并查阅指定记忆库内的全部单轮摘要及回读权重。重要规则：每当遇到上下文中未明示、已折叠或任何不确定的历史背景、架构决策、代码路径、配置细节或先前约定时，必须优先调用本工具翻阅自己索引库中的相关内容核实，严禁凭借模糊印象猜测或脑补。"
	wantGetDesc := "按轮次 ID 读取底层无损保存的完整历史对话原文与工具调用记录。重要规则：当索引摘要信息不足，或遇到任何不确定的具体实现细节、原话、报错日志与参数时，必须优先调用本工具核对原文证据，严禁猜测或编造。读取内容仅在当前轮次有效。"
	if m.Tools[0].Name != "open_library" || m.Tools[0].Description != wantOpenDesc {
		t.Fatalf("open_library spec mismatch: %+v", m.Tools[0])
	}
	if m.Tools[1].Name != "get_turn_raw" || m.Tools[1].Description != wantGetDesc {
		t.Fatalf("get_turn_raw spec mismatch: %+v", m.Tools[1])
	}

	var openSchema, getSchema map[string]any
	_ = json.Unmarshal(m.Tools[0].InputSchema, &openSchema)
	_ = json.Unmarshal(m.Tools[1].InputSchema, &getSchema)
	if fmt.Sprint(openSchema["required"]) != "[library_id]" || fmt.Sprint(getSchema["required"]) != "[turn_id]" {
		t.Fatalf("unexpected tool parameter schemas: open=%v get=%v", openSchema, getSchema)
	}

	// Verify verbatim anti-hallucination rule injected cleanly in Assemble Zone 1.
	commitCompleteTurn(t, e, "s-rule", "hello", "world")
	msgs, _ := invokeAssemble(t, e, "s-rule")
	if len(msgs) == 0 || !strings.Contains(msgs[0].Content, AntiHallucinationRule) {
		t.Fatalf("missing verbatim anti-hallucination rule in assembled prompt: %+v", msgs)
	}
}

func TestFrozenMode2NBoundaryStrictPrefixImmutabilityAndZeroEpochIncrement(t *testing.T) {
	storeRoot := t.TempDir()
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", storeRoot)

	srv, calls, callsMu := startMockProxyServer(t, func(w http.ResponseWriter, call capturedProxyCall) {
		var body struct {
			Messages []chatMsgWire `json:"messages"`
		}
		_ = json.Unmarshal([]byte(call.BodyText), &body)
		turnLabel := "TURN"
		for _, m := range body.Messages {
			if strings.Contains(m.Content, "=== Turn ") {
				lines := strings.Split(m.Content, "\n")
				turnLabel = lines[0]
				break
			}
		}
		w.Header().Set("Content-Type", "application/json")
		resp, _ := json.Marshal(map[string]any{
			"choices": []map[string]any{{
				"message": map[string]any{"role": "assistant", "content": "摘要-" + turnLabel},
			}},
		})
		_, _ = w.Write(resp)
	})
	t.Setenv("CRAFTANY_LLM_PROXY_URL", srv.URL+"/v1")
	t.Setenv("CRAFTANY_LLM_PROXY_TOKEN", "proxy-test-token")

	e := NewEngine() // default n=4, frozen mode!
	const sid = "frozen-boundary-sess"

	// Turns 1..7: MUST NOT rotate after Turn 7 (stays 7 raw turns, 0 L1 summaries, epoch=0).
	for i := 1; i <= 7; i++ {
		commitCompleteTurn(t, e, sid, fmt.Sprintf("U%d", i), fmt.Sprintf("A%d", i))
	}
	msgs7, epoch7 := invokeAssemble(t, e, sid)
	z1, z2, l1After7, rawAfter7 := countZones(msgs7)
	if z1 != 1 || z2 != 0 || len(l1After7) != 0 || len(rawAfter7) != 14 || epoch7 != 0 {
		t.Fatalf("Turn 7 should NOT rotate (want 7 raw turns = 14 msgs, 0 L1, epoch 0): z1=%d z2=%d l1=%d rawMsgs=%d epoch=%d",
			z1, z2, len(l1After7), len(rawAfter7), epoch7)
	}

	// Turn 8 commit completes len(rawTurns) == 2*n (8): MUST rotate turns 1..4 to L1,
	// leaving strictly 4 raw turns (5..8 = 8 msgs). The assembled prefix changed,
	// so prefix_epoch must advance to 1.
	commitCompleteTurn(t, e, sid, "U8", "A8")
	msgs8, epoch8 := invokeAssemble(t, e, sid)
	_, _, l1After8, rawAfter8 := countZones(msgs8)
	if len(l1After8) != 4 || len(rawAfter8) != 8 || rawAfter8[0].Content != "U5" || rawAfter8[len(rawAfter8)-1].Content != "A8" {
		t.Fatalf("Turn 8 (2n) MUST rotate first 4 turns leaving strictly 4 raw turns [T5..T8]: l1=%d raw=%+v", len(l1After8), rawAfter8)
	}
	if epoch8 != 1 {
		t.Fatalf("frozen 2n rotation must increment prefix_epoch to 1, got %d", epoch8)
	}
	prefixAfter8, _ := json.Marshal(msgs8[:5]) // [Zone1, S1, S2, S3, S4]
	for _, s := range l1After8 {
		if strings.Contains(s, "已归档") || strings.Contains(s, "[weight") || strings.Contains(s, "被回读") {
			t.Fatalf("dynamic counter leaked into L1 zone: %q", s)
		}
	}

	// Turns 9..11: Append-only in raw window; prefix [Zone1, S1..S4, T5..T8] preserved byte-for-byte!
	for i := 9; i <= 11; i++ {
		commitCompleteTurn(t, e, sid, fmt.Sprintf("U%d", i), fmt.Sprintf("A%d", i))
	}
	msgs11, epoch11 := invokeAssemble(t, e, sid)
	_, _, l1After11, rawAfter11 := countZones(msgs11)
	if len(l1After11) != 4 || len(rawAfter11) != 14 || epoch11 != 1 {
		t.Fatalf("Turn 11 should stay at 4 L1 + 7 raw turns (14 msgs), got l1=%d raw=%d epoch=%d", len(l1After11), len(rawAfter11), epoch11)
	}
	gotPrefix11, _ := json.Marshal(msgs11[:5])
	if !bytes.Equal(prefixAfter8, gotPrefix11) {
		t.Fatalf("prefix mutated across turns 8..11:\nwant=%s\ngot =%s", prefixAfter8, gotPrefix11)
	}

	// Turn 12 completes -> rotates T5..T8, strictly appends S5..S8 after S1..S4 (preserving prefixAfter8 byte-for-byte!),
	// leaves strictly 4 raw turns [T9..T12], epoch advances to 2.
	commitCompleteTurn(t, e, sid, "U12", "A12")
	msgs12, epoch12 := invokeAssemble(t, e, sid)
	_, _, l1After12, rawAfter12 := countZones(msgs12)
	if len(l1After12) != 8 || len(rawAfter12) != 8 || rawAfter12[0].Content != "U9" || rawAfter12[len(rawAfter12)-1].Content != "A12" || epoch12 != 2 {
		t.Fatalf("Turn 12 rotation mismatch: l1=%d raw=%+v epoch=%d", len(l1After12), rawAfter12, epoch12)
	}
	gotPrefix12Head, _ := json.Marshal(msgs12[:5])
	if !bytes.Equal(prefixAfter8, gotPrefix12Head) {
		t.Fatalf("existing L1 prefix mutated on second rotation instead of strict append!")
	}

	// Verify ALL proxy summarization calls omitted "tools" and carried Auth + X-CraftAny-Session-ID.
	callsMu.Lock()
	defer callsMu.Unlock()
	if len(*calls) != 12 {
		t.Fatalf("expected 12 summary calls via proxy, got %d", len(*calls))
	}
	for i, c := range *calls {
		if c.HasToolsField {
			t.Fatalf("proxy call #%d illegally included tools field!", i)
		}
		if c.SessionHeader != sid {
			t.Fatalf("proxy call #%d missing X-CraftAny-Session-ID=%q, got %q", i, sid, c.SessionHeader)
		}
	}
}

func TestRollingModePerTurnPrefixEpochIncrement(t *testing.T) {
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", t.TempDir())
	e := NewEngine()

	upd := e.Invoke(context.Background(), ipc.InvokeParams{
		Action:  ipc.ActionUpdateConfig,
		Payload: json.RawMessage(`{"window_mode":"rolling","keep_recent_turns":2}`),
	})
	if upd.IsError {
		t.Fatalf("switch to rolling failed: %s", upd.Output)
	}

	const sid = "rolling-sess"
	commitMsgs(t, e, sid, Message{Role: "user", Content: "T1U"})
	_, ep1a := invokeAssemble(t, e, sid)
	_, ep1b := invokeAssemble(t, e, sid) // same active turn -> stays equal
	if ep1a != ep1b || ep1a < 1 {
		t.Fatalf("expected stable epoch >= 1 within Turn 1, got %d vs %d", ep1a, ep1b)
	}
	commitMsgs(t, e, sid, Message{Role: "assistant", Content: "T1A"})

	commitCompleteTurn(t, e, sid, "T2U", "T2A")
	_, ep2 := invokeAssemble(t, e, sid)
	commitCompleteTurn(t, e, sid, "T3U", "T3A")
	msgs3, ep3 := invokeAssemble(t, e, sid)

	if !(ep1a < ep2 && ep2 < ep3) {
		t.Fatalf("rolling mode must strictly increment prefix_epoch per turn: %d -> %d -> %d", ep1a, ep2, ep3)
	}
	_, _, l1, raw := countZones(msgs3)
	if len(l1) != 1 || len(raw) != 4 || raw[0].Content != "T2U" {
		t.Fatalf("rolling mode n=2 should keep 1 L1 + 2 raw turns [T2,T3]: l1=%d raw=%+v", len(l1), raw)
	}
}

func TestImmutableTurnSummariesRecallTagAndSilentRecallCountMetadata(t *testing.T) {
	storeRoot := t.TempDir()
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", storeRoot)

	var lastPrompt atomic.Value
	srv, _, _ := startMockProxyServer(t, func(w http.ResponseWriter, call capturedProxyCall) {
		lastPrompt.Store(call.BodyText)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"提炼结果-核对完成"}}]}`)
	})
	t.Setenv("CRAFTANY_LLM_PROXY_URL", srv.URL+"/v1")
	t.Setenv("CRAFTANY_LLM_PROXY_TOKEN", "proxy-test-token")

	e := NewEngine()
	const sid = "recall-sess"

	// Commit 4 turns with ephemeral tool outputs in Turn 3.
	commitCompleteTurn(t, e, sid, "ask 1", "ans 1")
	commitCompleteTurn(t, e, sid, "ask 2", "ans 2")
	commitMsgs(t, e, sid,
		Message{Role: "user", Content: "ask 3"},
		Message{Role: "assistant", ToolCalls: []ToolCall{{ID: "tc3", Name: "read_file"}}},
		Message{Role: "tool", ToolCallID: "tc3", ToolName: "read_file", Content: "EPHEMERAL_RAW_EVIDENCE_TURN3", Ephemeral: true},
		Message{Role: "assistant", Content: "ans 3 with evidence"},
	)
	commitCompleteTurn(t, e, sid, "ask 4", "ans 4")

	// Verify Turn 3 summary received ephemeral evidence and was written on disk; snapshot its exact bytes!
	se, _ := e.getSession(sid)
	sum3Path := summaryFilePath(se.store.dir, 3)
	beforeSum3Bytes, err := os.ReadFile(sum3Path)
	if err != nil {
		t.Fatalf("expected immutable Turn 3 summary written on commit: %v", err)
	}

	// Open Turn 5, call get_turn_raw(3) TWICE and get_turn_raw(1) ONCE!
	commitMsgs(t, e, sid, Message{Role: "user", Content: "verify historical details"})
	for _, tid := range []int{3, 3, 1} {
		rawRes := e.Invoke(context.Background(), ipc.InvokeParams{
			Action:    "get_turn_raw",
			ContextID: sid,
			Payload:   json.RawMessage(fmt.Sprintf(`{"turn_id":%d}`, tid)),
		})
		if rawRes.IsError || !rawRes.Ephemeral {
			t.Fatalf("expected get_turn_raw(%d) ephemeral success, got %+v", tid, rawRes)
		}
		if tid == 3 && !strings.Contains(rawRes.Output, "EPHEMERAL_RAW_EVIDENCE_TURN3") {
			t.Fatalf("expected lossless full ephemeral raw record returned by get_turn_raw(3): %s", rawRes.Output)
		}
	}

	// Strictly verify Turn 3 immutable summary on disk did NOT change a single byte!
	afterSum3Bytes, err := os.ReadFile(sum3Path)
	if err != nil || !bytes.Equal(beforeSum3Bytes, afterSum3Bytes) {
		t.Fatalf("Turn 3 immutable summary WAS MUTATED on recall!\nbefore=%s\nafter =%s", beforeSum3Bytes, afterSum3Bytes)
	}

	// Finish Turn 5 and verify mechanical Go-hardcoded "[回读: Turn 1, Turn 3] " prefix!
	commitMsgs(t, e, sid, Message{Role: "assistant", Content: "verified Turn 1 and Turn 3 cleanly"})
	sum5Raw, err := os.ReadFile(summaryFilePath(se.store.dir, 5))
	if err != nil {
		t.Fatalf("read Turn 5 summary: %v", err)
	}
	var sr5 turnSummaryRecord
	_ = json.Unmarshal(sum5Raw, &sr5)
	if !strings.HasPrefix(sr5.Summary, "[回读: Turn 1, Turn 3] ") {
		t.Fatalf("expected mechanical Go-hardcoded recall prefix, got %q", sr5.Summary)
	}
}

func TestOverflowCompactionWeightedSameLevelMergeRawToIndexAndSingleTurnFallback(t *testing.T) {
	storeRoot := t.TempDir()
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", storeRoot)

	var compactBodies []string
	var cMu sync.Mutex
	var libCounter atomic.Int32
	srv, _, _ := startMockProxyServer(t, func(w http.ResponseWriter, call capturedProxyCall) {
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(call.BodyText, "库内回读权重") {
			cMu.Lock()
			compactBodies = append(compactBodies, call.BodyText)
			cMu.Unlock()
			idx := libCounter.Add(1)
			resp, _ := json.Marshal(map[string]any{
				"choices": []map[string]any{{
					"message": map[string]any{"role": "assistant", "content": fmt.Sprintf("高密度记忆库摘要V%d", idx)},
				}},
			})
			_, _ = w.Write(resp)
			return
		}
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"精炼单轮摘要"}}]}`)
	})
	t.Setenv("CRAFTANY_LLM_PROXY_URL", srv.URL+"/v1")
	t.Setenv("CRAFTANY_LLM_PROXY_TOKEN", "proxy-test-token")

	e := NewEngine()
	_ = e.Invoke(context.Background(), ipc.InvokeParams{
		Action:  ipc.ActionUpdateConfig,
		Payload: json.RawMessage(`{"keep_recent_turns":2}`), // 2n = 4
	})
	const sid = "overflow-sess"

	// Commit Turns 1..5 -> rotates [1,2] to L1, leaving [3,4,5] raw.
	for i := 1; i <= 5; i++ {
		commitCompleteTurn(t, e, sid, fmt.Sprintf("Q%d", i), fmt.Sprintf("A%d", i))
	}
	// Recall Turn 2 three times and Turn 1 once in Turn 6.
	commitMsgs(t, e, sid, Message{Role: "user", Content: "Q6-active"})
	for _, tid := range []int{2, 2, 2, 1} {
		_ = e.Invoke(context.Background(), ipc.InvokeParams{
			Action:    "get_turn_raw",
			ContextID: sid,
			Payload:   json.RawMessage(fmt.Sprintf(`{"turn_id":%d}`, tid)),
		})
	}

	// 1st Overflow while Turn 6 is still incomplete!
	// Scattered L1 [1,2] -> weighted L2 lib_1; raw historical [3,4,5] -> L1 [S3,S4,S5]; epoch++.
	ov1Msgs, ep1 := invokeOverflow(t, e, sid, 50000, 10000)
	z1, z2, l1, raw1 := countZones(ov1Msgs)
	if z1 != 1 || z2 != 1 || len(l1) != 3 || len(raw1) != 1 || raw1[0].Content != "Q6-active" || ep1 != 2 {
		t.Fatalf("unexpected 1st overflow layout: z1=%d z2=%d l1=%d raw=%+v ep=%d", z1, z2, len(l1), raw1, ep1)
	}
	// Verify weighted compaction prompt received exact weights sorted by recall_count desc!
	cMu.Lock()
	if len(compactBodies) != 1 || !strings.Contains(compactBodies[0], "Turn 2 (被回读 3次), Turn 1 (被回读 1次)") {
		cMu.Unlock()
		t.Fatalf("expected weighted compaction prompt header, got %+v", compactBodies)
	}
	cMu.Unlock()

	// open_library(lib_1) -> Ephemeral: true, returns all turns [1,2] + weights!
	libOpenRes := e.Invoke(context.Background(), ipc.InvokeParams{
		Action:    "open_library",
		ContextID: sid,
		Payload:   json.RawMessage(`{"library_id":"lib_1"}`),
	})
	if libOpenRes.IsError || !libOpenRes.Ephemeral || !strings.Contains(libOpenRes.Output, `"recall_count":3`) {
		t.Fatalf("unexpected open_library(lib_1) result: %+v", libOpenRes)
	}

	// Close Turn 6, add Turns 7..8 -> trigger 2nd Overflow to verify SAME-LEVEL merge (lib_1 + [S3..S8] -> lib_2, zero L3!).
	commitMsgs(t, e, sid, Message{Role: "assistant", Content: "A6-done"})
	commitCompleteTurn(t, e, sid, "Q7", "A7")
	commitCompleteTurn(t, e, sid, "Q8", "A8")
	commitMsgs(t, e, sid, Message{Role: "user", Content: "Q9-active"})

	ov2Msgs, ep2 := invokeOverflow(t, e, sid, 50000, 10000)
	_, z2b, l1b, _ := countZones(ov2Msgs)
	if z2b != 1 || len(l1b) != 3 || ep2 != 3 {
		t.Fatalf("expected single same-level L2 library after 2nd overflow (no L3!): z2=%d l1=%d ep=%d", z2b, len(l1b), ep2)
	}
	cMu.Lock()
	hasMergedPrompt := len(compactBodies) == 2 && strings.Contains(compactBodies[1], "已有旧库大摘要 (lib_1") && strings.Contains(compactBodies[1], "高密度记忆库摘要V1")
	cMu.Unlock()
	if !hasMergedPrompt {
		t.Fatalf("expected 2nd compaction to merge old library lib_1 at same level: %+v", compactBodies)
	}

	lib2Res := e.Invoke(context.Background(), ipc.InvokeParams{
		Action:    "open_library",
		ContextID: sid,
		Payload:   json.RawMessage(`{"library_id":"lib_2"}`),
	})
	if lib2Res.IsError || !strings.Contains(lib2Res.Output, `"turn_id":1`) || !strings.Contains(lib2Res.Output, `"turn_id":5`) {
		t.Fatalf("expected lib_2 to contain merged turns 1..5, got %+v", lib2Res)
	}

	// Single-turn overflow fallback: Turn 9 gets a massive 8000-byte tool payload exceeding LimitBytes=2000!
	hugeOut := strings.Repeat("G", 8000)
	commitMsgs(t, e, sid,
		Message{Role: "assistant", ToolCalls: []ToolCall{{ID: "huge_tc", Name: "grep_search"}}},
		Message{Role: "tool", ToolCallID: "huge_tc", ToolName: "grep_search", Content: hugeOut},
	)
	ov3Msgs, ep3 := invokeOverflow(t, e, sid, 10000, 2000)
	if ep3 != 4 || estimateMessagesBytes(ov3Msgs) >= 2000 {
		t.Fatalf("single-turn overflow failed to clear active bloat under LimitBytes=2000: ep=%d bytes=%d", ep3, estimateMessagesBytes(ov3Msgs))
	}
	var sawInterrupted bool
	for _, m := range ov3Msgs {
		if m.Role == "user" && strings.Contains(m.Content, "单轮超限继续 | Turn 9") {
			sawInterrupted = true
		}
	}
	if !sawInterrupted {
		t.Fatalf("expected interrupted progress summary continuation frame in Turn 9: %+v", ov3Msgs)
	}
	// Full 8000-byte giant output must remain 100% lossless on disk via get_turn_raw(9)!
	raw9 := e.Invoke(context.Background(), ipc.InvokeParams{
		Action:    "get_turn_raw",
		ContextID: sid,
		Payload:   json.RawMessage(`{"turn_id":9}`),
	})
	if raw9.IsError || !strings.Contains(raw9.Output, hugeOut) {
		t.Fatalf("single-turn overflow lost raw content on disk: err=%v len=%d", raw9.IsError, len(raw9.Output))
	}
}

func TestUniversalEphemeralProtocolLosslessRestartRecoveryAndStdioE2E(t *testing.T) {
	storeRoot := t.TempDir()
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", storeRoot)
	t.Setenv("CRAFTANY_LLM_PROXY_URL", "") // verify safe degraded fallback when proxy env absent

	const sid = "restart-sess"
	e1 := NewEngine()
	// Active turn with external ephemeral tool output -> preserved verbatim during same turn!
	commitMsgs(t, e1, sid,
		Message{Role: "user", Content: "check archived log"},
		Message{Role: "assistant", ToolCalls: []ToolCall{{ID: "ar1", Name: "read_archived_output"}}},
		Message{Role: "tool", ToolCallID: "ar1", ToolName: "read_archived_output", Content: "FULL_EXTERNAL_EPHEMERAL_LOG_BODY", Ephemeral: true},
	)
	sameTurnMsgs, _ := invokeAssemble(t, e1, sid)
	var sawFull bool
	for _, m := range sameTurnMsgs {
		if m.Role == "tool" && strings.Contains(m.Content, "FULL_EXTERNAL_EPHEMERAL_LOG_BODY") {
			sawFull = true
		}
	}
	if !sawFull {
		t.Fatalf("expected ephemeral body preserved in same active turn: %+v", sameTurnMsgs)
	}

	// Close Turn 1 and start Turn 2 -> ephemeral collapsed cross-turn, degraded summary persisted cleanly!
	commitMsgs(t, e1, sid, Message{Role: "assistant", Content: "found bug in line 42"})
	commitCompleteTurn(t, e1, sid, "next q", "next a")

	nextTurnMsgs, _ := invokeAssemble(t, e1, sid)
	for _, m := range nextTurnMsgs {
		if strings.Contains(m.Content, "FULL_EXTERNAL_EPHEMERAL_LOG_BODY") {
			t.Fatalf("ephemeral body should have collapsed cross-turn: %+v", m)
		}
	}

	// Restart simulation: brand-new Engine reading same storeRoot must restore everything losslessly!
	e2 := NewEngine()
	restoredMsgs, _ := invokeAssemble(t, e2, sid)
	if len(restoredMsgs) != len(nextTurnMsgs) {
		t.Fatalf("restart recovery assembled length mismatch: got %d want %d", len(restoredMsgs), len(nextTurnMsgs))
	}
	raw1 := e2.Invoke(context.Background(), ipc.InvokeParams{
		Action:    "get_turn_raw",
		ContextID: sid,
		Payload:   json.RawMessage(`{"turn_id":1}`),
	})
	if raw1.IsError || !strings.Contains(raw1.Output, "FULL_EXTERNAL_EPHEMERAL_LOG_BODY") {
		t.Fatalf("expected lossless ephemeral raw recovery after restart, got %+v", raw1)
	}

	// Subprocess 4-method stdio IPC test building CraftAny-Context-Index.exe!
	binDir := t.TempDir()
	ext := ""
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	binPath := filepath.Join(binDir, "CraftAny-Context-Index"+ext)
	buildCmd := exec.Command("go", "build", "-o", binPath, "..")
	if raw, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("go build CraftAny-Context-Index: %v\n%s", err, string(raw))
	}

	proc := exec.Command(binPath)
	proc.Env = append(os.Environ(), "CRAFTANY_CONTEXT_INDEX_DIR="+t.TempDir())
	stdin, _ := proc.StdinPipe()
	stdout, _ := proc.StdoutPipe()
	if err := proc.Start(); err != nil {
		t.Fatalf("start binary: %v", err)
	}
	defer func() { _ = proc.Process.Kill(); _ = proc.Wait() }()

	br := bufio.NewReader(stdout)
	send := func(id int, method string, params any) ipc.Response {
		req, _ := ipc.NewRequest(id, method, params)
		b, _ := ipc.EncodeNDJSON(req)
		_, _ = stdin.Write(b)
		line, rErr := br.ReadBytes('\n')
		if rErr != nil {
			t.Fatalf("read stdio line (%s): %v", method, rErr)
		}
		resp, dErr := ipc.DecodeResponse(line)
		if dErr != nil {
			t.Fatalf("decode stdio resp (%s): %v", method, dErr)
		}
		return resp
	}

	mResp := send(1, ipc.MethodManifest, nil)
	var mf ipc.ManifestResult
	_ = json.Unmarshal(mResp.Result, &mf)
	if mf.Name != PluginName || !mf.HasRole(ipc.RoleContext) || !mf.HasRole(ipc.RoleTools) || len(mf.Tools) != 2 {
		t.Fatalf("unexpected stdio manifest: %+v", mf)
	}
	hResp := send(2, ipc.MethodHealth, nil)
	var hl ipc.HealthResult
	_ = json.Unmarshal(hResp.Result, &hl)
	if hl.Status != ipc.HealthStatusOK {
		t.Fatalf("unexpected stdio health: %+v", hl)
	}
	sResp := send(3, ipc.MethodShutdown, nil)
	var sh ipc.ShutdownResult
	_ = json.Unmarshal(sResp.Result, &sh)
	if !sh.OK {
		t.Fatalf("unexpected stdio shutdown: %+v", sh)
	}
	_ = stdin.Close()
	if err := proc.Wait(); err != nil {
		t.Fatalf("clean exit expected after shutdown: %v", err)
	}
}

func TestContextIndexPreservesMultimodalPartsAndThoughtSignatures(t *testing.T) {
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", t.TempDir())
	eng := NewEngine()
	const sid = "sess-mm"

	commitMsgs(t, eng, sid,
		Message{
			Role:    "user",
			Content: "see attached",
			Parts: []ContentPart{
				{Type: "image", MimeType: "image/png", Data: "PNGDATA", Filename: "bug.png"},
			},
		},
		Message{
			Role: "assistant",
			ToolCalls: []ToolCall{{
				ID:               "call_1",
				Name:             "read_file",
				Arguments:        json.RawMessage(`{"path":"a.go"}`),
				ThoughtSignature: "sig_abc",
			}},
		},
		Message{
			Role:       "tool",
			ToolCallID: "call_1",
			ToolName:   "read_file",
			Content:    "file body",
			Ephemeral:  true,
			Parts: []ContentPart{
				{Type: "image", MimeType: "image/png", Data: "EPHEMERAL_IMG"},
			},
		},
	)

	assembled, _ := invokeAssemble(t, eng, sid)
	var sawUserImage, sawSig, sawEphemeralToolImage bool
	for _, m := range assembled {
		if m.Role == "user" && len(m.Parts) == 1 && m.Parts[0].Data == "PNGDATA" {
			sawUserImage = true
		}
		if m.Role == "assistant" && len(m.ToolCalls) == 1 && m.ToolCalls[0].ThoughtSignature == "sig_abc" {
			sawSig = true
		}
		if m.Role == "tool" && len(m.Parts) == 1 && m.Parts[0].Data == "EPHEMERAL_IMG" {
			sawEphemeralToolImage = true
		}
	}
	if !sawUserImage || !sawSig || !sawEphemeralToolImage {
		t.Fatalf("active turn failed to preserve multimodal/signature fields: userImg=%v sig=%v toolImg=%v msgs=%+v",
			sawUserImage, sawSig, sawEphemeralToolImage, assembled)
	}

	// Finish Turn 1 & start Turn 2 -> ephemeral tool image should collapse cross-turn.
	commitMsgs(t, eng, sid, Message{Role: "assistant", Content: "fixed"}, Message{Role: "user", Content: "turn 2"})
	assembled2, _ := invokeAssemble(t, eng, sid)
	for _, m := range assembled2 {
		if m.Role == "tool" && len(m.Parts) > 0 {
			t.Fatalf("expected cross-turn ephemeral tool Parts cleared, got %+v", m)
		}
	}
}

func TestResolveDefaultStoreRootUsesPluginDataDirAndMigratesLegacy(t *testing.T) {
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", "")
	plugDir := t.TempDir()
	dataDir := filepath.Join(t.TempDir(), "plugin-data", PluginName)
	legacySessDir := filepath.Join(plugDir, "store", sessionDirName("legacy-ctx"))
	if err := os.MkdirAll(legacySessDir, 0o755); err != nil {
		t.Fatal(err)
	}
	legacyFile := filepath.Join(legacySessDir, "state.json")
	legacyBody := []byte(`{"context_id":"legacy-ctx","next_msg_seq":1}`)
	if err := os.WriteFile(legacyFile, legacyBody, 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CA_PLUGIN_DIR", plugDir)
	t.Setenv("CA_PLUGIN_DATA_DIR", dataDir)

	got := resolveDefaultStoreRoot()
	if got != filepath.Clean(dataDir) {
		t.Fatalf("resolveDefaultStoreRoot() = %q, want %q", got, dataDir)
	}
	migrated := filepath.Join(dataDir, sessionDirName("legacy-ctx"), "state.json")
	raw, err := os.ReadFile(migrated)
	if err != nil || string(raw) != string(legacyBody) {
		t.Fatalf("legacy context store wasn't migrated: err=%v body=%q", err, string(raw))
	}
}

func TestLegacyMigrationReplacesCorruptDestinationAndPreservesIt(t *testing.T) {
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", "")
	root := t.TempDir()
	plugDir := filepath.Join(root, "plugins", PluginName)
	legacyRoot := filepath.Join(plugDir, "store")
	dataDir := filepath.Join(root, "plugin-data", PluginName)
	t.Setenv("CA_PLUGIN_DIR", plugDir)
	t.Setenv("CA_PLUGIN_DATA_DIR", dataDir)

	const sid = "corrupt-ctx"
	legacySess := filepath.Join(legacyRoot, sessionDirName(sid))
	targetSess := filepath.Join(dataDir, sessionDirName(sid))
	corrupt := []byte(`{not valid json`)
	legacyState := []byte(`{"context_id":"corrupt-ctx","next_msg_seq":9}`)
	legacyRecall := []byte(`{"1":2}`)
	legacyTurn := []byte(`{"turn_id":1,"completed":true,"messages":[{"seq":1,"msg":{"role":"user","content":"legacy ok"}}]}`)
	legacySummary := []byte(`{"turn_id":1,"summary":"legacy summary","created_at":"2026-01-01T00:00:00Z"}`)
	legacyLibrary := []byte(`{"library_id":"lib1","name":"legacy","turn_ids":[1],"merge_count":3}`)
	legacyConfig := []byte(`{"legacy_key":true}`)
	sessionFiles := []struct {
		rel    string
		legacy []byte
	}{
		{"state.json", legacyState},
		{"recall_counts.json", legacyRecall},
		{"turns/turn_000001.json", legacyTurn},
		{"summaries/turn_000001.json", legacySummary},
		{"library.json", legacyLibrary},
	}
	for _, f := range sessionFiles {
		writeTestFile(t, filepath.Join(legacySess, filepath.FromSlash(f.rel)), f.legacy)
		writeTestFile(t, filepath.Join(targetSess, filepath.FromSlash(f.rel)), corrupt)
	}
	writeTestFile(t, filepath.Join(legacyRoot, "config.json"), legacyConfig)
	writeTestFile(t, filepath.Join(dataDir, "config.json"), corrupt)

	if got := resolveDefaultStoreRoot(); got != filepath.Clean(dataDir) {
		t.Fatalf("store root = %q, want %q", got, dataDir)
	}
	if _, err := os.Stat(legacyRoot); !os.IsNotExist(err) {
		t.Fatalf("legacy store must be removed after successful migration, stat err=%v", err)
	}
	for _, f := range sessionFiles {
		got, err := os.ReadFile(filepath.Join(targetSess, filepath.FromSlash(f.rel)))
		if err != nil || !bytes.Equal(got, f.legacy) {
			t.Fatalf("%s: corrupt destination was not replaced by legacy payload: got=%q err=%v want=%q", f.rel, got, err, f.legacy)
		}
	}
	if got, err := os.ReadFile(filepath.Join(dataDir, "config.json")); err != nil || !bytes.Equal(got, legacyConfig) {
		t.Fatalf("config.json: corrupt destination was not replaced by legacy payload: got=%q err=%v", got, err)
	}
	conflicts := []string{
		filepath.Join(targetSess, "conflicts", "state.json."+hashShort(corrupt)+".legacy-conflict"),
		filepath.Join(targetSess, "conflicts", "recall_counts.json."+hashShort(corrupt)+".legacy-conflict"),
		filepath.Join(targetSess, "turns", "conflicts", "turn_000001.json."+hashShort(corrupt)+".legacy-conflict"),
		filepath.Join(targetSess, "summaries", "conflicts", "turn_000001.json."+hashShort(corrupt)+".legacy-conflict"),
		filepath.Join(targetSess, "conflicts", "library.json."+hashShort(corrupt)+".legacy-conflict"),
		filepath.Join(dataDir, "conflicts", "config.json."+hashShort(corrupt)+".legacy-conflict"),
	}
	for _, p := range conflicts {
		got, err := os.ReadFile(p)
		if err != nil || !bytes.Equal(got, corrupt) {
			t.Fatalf("corrupt destination not preserved at %s: got=%q err=%v", p, got, err)
		}
	}
}

func writeTestFile(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", filepath.Dir(path), err)
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func writeTestJSON(t *testing.T, path string, v any) {
	t.Helper()
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		t.Fatalf("marshal %s: %v", path, err)
	}
	writeTestFile(t, path, append(data, '\n'))
}

func setTestModTime(t *testing.T, path string, ts time.Time) {
	t.Helper()
	if err := os.Chtimes(path, ts, ts); err != nil {
		t.Fatalf("chtimes %s: %v", path, err)
	}
}

func TestLegacyMigrationMergesNonEmptyStoreRemovesSourceAndIsIdempotent(t *testing.T) {
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", "")
	root := t.TempDir()
	plugDir := filepath.Join(root, "plugins", PluginName)
	legacyRoot := filepath.Join(plugDir, "store")
	dataDir := filepath.Join(root, "plugin-data", PluginName)
	t.Setenv("CA_PLUGIN_DIR", plugDir)
	t.Setenv("CA_PLUGIN_DATA_DIR", dataDir)

	const legacySID = "legacy-ctx"
	legacySess := filepath.Join(legacyRoot, sessionDirName(legacySID))
	targetSess := filepath.Join(dataDir, sessionDirName(legacySID))

	oldTS := time.Now().Add(-2 * time.Hour)
	newTS := time.Now().Add(-1 * time.Hour)

	// Legacy tree: state, two turns (one overlapping), summaries, recall counts, config.
	writeTestJSON(t, filepath.Join(legacySess, "state.json"), persistedSessionState{
		ContextID:          legacySID,
		NextMsgSeq:         3,
		CurrentTurnID:      2,
		VisibleRawFromTurn: 1,
		PrefixEpoch:        4,
	})
	writeTestJSON(t, filepath.Join(legacySess, "turns", "turn_000001.json"), turnRecord{
		TurnID:    1,
		Completed: true,
		Messages: []storedMessage{
			{Seq: 1, Msg: Message{Role: "user", Content: "legacy msg 1"}},
			{Seq: 2, Msg: Message{Role: "assistant", Content: "legacy conflicting msg 2"}},
		},
	})
	writeTestJSON(t, filepath.Join(legacySess, "turns", "turn_000003.json"), turnRecord{
		TurnID:    3,
		Completed: true,
		Messages:  []storedMessage{{Seq: 5, Msg: Message{Role: "user", Content: "legacy turn 3"}}},
	})
	writeTestJSON(t, filepath.Join(legacySess, "summaries", "turn_000001.json"), turnSummaryRecord{
		TurnID: 1, Summary: "legacy summary 1", CreatedAt: "2026-01-01T00:00:00Z",
	})
	writeTestJSON(t, filepath.Join(legacySess, "summaries", "turn_000002.json"), turnSummaryRecord{
		TurnID: 2, Summary: "legacy conflicting summary 2", CreatedAt: "2026-01-01T00:00:00Z",
	})
	writeTestJSON(t, filepath.Join(legacySess, "recall_counts.json"), map[int]int{1: 2, 3: 4})
	writeTestJSON(t, filepath.Join(legacyRoot, "config.json"), map[string]any{"legacy_only": true, "shared": "legacy"})

	// Pre-existing runtime data (non-empty target): other session, newer overlapping state,
	// turn with a conflicting seq, newer summary, other config keys.
	existingSess := filepath.Join(dataDir, sessionDirName("existing-ctx"))
	writeTestJSON(t, filepath.Join(existingSess, "state.json"), persistedSessionState{
		ContextID: "existing-ctx", NextMsgSeq: 1, VisibleRawFromTurn: 1,
	})
	writeTestJSON(t, filepath.Join(targetSess, "state.json"), persistedSessionState{
		ContextID:          legacySID,
		NextMsgSeq:         10,
		CurrentTurnID:      5,
		VisibleRawFromTurn: 2,
		PrefixEpoch:        1,
	})
	writeTestJSON(t, filepath.Join(targetSess, "turns", "turn_000001.json"), turnRecord{
		TurnID:    1,
		Completed: false,
		Messages:  []storedMessage{{Seq: 2, Msg: Message{Role: "assistant", Content: "target newer msg 2"}}},
	})
	writeTestJSON(t, filepath.Join(targetSess, "turns", "turn_000002.json"), turnRecord{
		TurnID:    2,
		Completed: true,
		Messages:  []storedMessage{{Seq: 7, Msg: Message{Role: "user", Content: "target turn 2"}}},
	})
	writeTestJSON(t, filepath.Join(targetSess, "summaries", "turn_000002.json"), turnSummaryRecord{
		TurnID: 2, Summary: "target newer summary 2", CreatedAt: "2026-01-02T00:00:00Z",
	})
	writeTestJSON(t, filepath.Join(targetSess, "recall_counts.json"), map[int]int{1: 5})
	writeTestJSON(t, filepath.Join(dataDir, "config.json"), map[string]any{"existing_only": true, "shared": "target"})

	for _, p := range []string{
		filepath.Join(legacySess, "state.json"),
		filepath.Join(legacySess, "turns", "turn_000001.json"),
		filepath.Join(legacySess, "summaries", "turn_000002.json"),
	} {
		setTestModTime(t, p, oldTS)
	}
	for _, p := range []string{
		filepath.Join(targetSess, "state.json"),
		filepath.Join(targetSess, "turns", "turn_000001.json"),
		filepath.Join(targetSess, "summaries", "turn_000002.json"),
	} {
		setTestModTime(t, p, newTS)
	}

	got := resolveDefaultStoreRoot()
	if got != filepath.Clean(dataDir) {
		t.Fatalf("store root = %q, want %q", got, dataDir)
	}
	if _, err := os.Stat(legacyRoot); !os.IsNotExist(err) {
		t.Fatalf("legacy store must be removed after verified migration, stat err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(plugDir, "store")); !os.IsNotExist(err) {
		t.Fatalf("no store directory may remain in plugin package dir, stat err=%v", err)
	}

	// Target state must keep newer progress and merge monotonic counters.
	var st persistedSessionState
	raw, err := os.ReadFile(filepath.Join(targetSess, "state.json"))
	if err != nil {
		t.Fatalf("read merged state: %v", err)
	}
	if err := json.Unmarshal(raw, &st); err != nil {
		t.Fatalf("decode merged state: %v", err)
	}
	if st.NextMsgSeq != 10 || st.CurrentTurnID != 5 || st.PrefixEpoch != 4 || st.VisibleRawFromTurn != 2 {
		t.Fatalf("unexpected merged state: %+v", st)
	}

	// Turn 1 merges both messages, preserving the newer target seq-2 message.
	var turn1 turnRecord
	raw, err = os.ReadFile(filepath.Join(targetSess, "turns", "turn_000001.json"))
	if err != nil {
		t.Fatalf("read merged turn1: %v", err)
	}
	if err := json.Unmarshal(raw, &turn1); err != nil {
		t.Fatalf("decode merged turn1: %v", err)
	}
	if len(turn1.Messages) != 2 || turn1.Messages[0].Msg.Content != "legacy msg 1" || turn1.Messages[1].Msg.Content != "target newer msg 2" {
		t.Fatalf("unexpected merged turn1 messages: %+v", turn1.Messages)
	}
	if !turn1.Completed {
		t.Fatalf("completed flag should merge to true: %+v", turn1)
	}
	for _, name := range []string{"turn_000002.json", "turn_000003.json"} {
		if _, err := os.Stat(filepath.Join(targetSess, "turns", name)); err != nil {
			t.Fatalf("expected turn %s after migration: %v", name, err)
		}
	}

	// Conflicting summary keeps target content and preserves legacy payload elsewhere.
	raw, err = os.ReadFile(filepath.Join(targetSess, "summaries", "turn_000002.json"))
	if err != nil || !strings.Contains(string(raw), "target newer summary 2") {
		t.Fatalf("target newer summary was overwritten: err=%v body=%s", err, raw)
	}
	conflictDir := filepath.Join(targetSess, "summaries", "conflicts")
	conflictEntries, err := os.ReadDir(conflictDir)
	if err != nil || len(conflictEntries) == 0 {
		t.Fatalf("expected legacy conflicting summary backup, err=%v entries=%d", err, len(conflictEntries))
	}
	foundLegacySummary := false
	for _, de := range conflictEntries {
		b, rErr := os.ReadFile(filepath.Join(conflictDir, de.Name()))
		if rErr == nil && strings.Contains(string(b), "legacy conflicting summary 2") {
			foundLegacySummary = true
		}
	}
	if !foundLegacySummary {
		t.Fatalf("legacy conflicting summary data was not preserved")
	}
	if _, err := os.Stat(filepath.Join(targetSess, "summaries", "turn_000001.json")); err != nil {
		t.Fatalf("legacy summary turn 1 wasn't migrated: %v", err)
	}

	// Recall counts merge with max per turn.
	var counts map[int]int
	raw, err = os.ReadFile(filepath.Join(targetSess, "recall_counts.json"))
	if err != nil || json.Unmarshal(raw, &counts) != nil {
		t.Fatalf("read merged recall counts: err=%v raw=%s", err, raw)
	}
	if counts[1] != 5 || counts[3] != 4 {
		t.Fatalf("unexpected merged recall counts: %+v", counts)
	}

	// Root config records merge keys; conflict keeps target value and preserves source.
	var cfg map[string]any
	raw, err = os.ReadFile(filepath.Join(dataDir, "config.json"))
	if err != nil || json.Unmarshal(raw, &cfg) != nil {
		t.Fatalf("read merged config: err=%v raw=%s", err, raw)
	}
	if cfg["existing_only"] != true || cfg["legacy_only"] != true || cfg["shared"] != "target" {
		t.Fatalf("unexpected merged config: %+v", cfg)
	}
	if _, err := os.Stat(filepath.Join(existingSess, "state.json")); err != nil {
		t.Fatalf("pre-existing session must stay intact: %v", err)
	}

	// Second migration call is a clean idempotent no-op.
	before, _ := os.ReadFile(filepath.Join(targetSess, "turns", "turn_000001.json"))
	if err := migrateLegacyStoreRootDetailed(dataDir); err != nil {
		t.Fatalf("idempotent migration failed: %v", err)
	}
	after, _ := os.ReadFile(filepath.Join(targetSess, "turns", "turn_000001.json"))
	if !bytes.Equal(before, after) {
		t.Fatalf("idempotent migration rewrote target data")
	}

	// Engine loads migrated session and both delete actions purge memory + disk.
	eng := NewEngine()
	if eng.MigrationError() != nil {
		t.Fatalf("unexpected migration error: %v", eng.MigrationError())
	}
	raw3 := eng.Invoke(context.Background(), ipc.InvokeParams{
		Action: "get_turn_raw", ContextID: legacySID, Payload: json.RawMessage(`{"turn_id":3}`),
	})
	if raw3.IsError || !strings.Contains(raw3.Output, "legacy turn 3") {
		t.Fatalf("migrated turn3 not readable: %+v", raw3)
	}
	del := eng.Invoke(context.Background(), ipc.InvokeParams{
		Action:  ipc.ActionSessionDelete,
		Payload: json.RawMessage(`{"session_id":"` + legacySID + `"}`),
	})
	if del.IsError || !strings.Contains(del.Output, `"deleted":true`) {
		t.Fatalf("ActionSessionDelete failed: %+v", del)
	}
	if _, err := os.Stat(targetSess); !os.IsNotExist(err) {
		t.Fatalf("deleted session dir still exists: %v", err)
	}
	if _, stillCached := eng.sessions[legacySID]; stillCached {
		t.Fatalf("deleted session remained in memory")
	}
	delAgain := eng.Invoke(context.Background(), ipc.InvokeParams{
		Action:  ipc.ActionContextDelete,
		Payload: json.RawMessage(`{"context_id":"` + legacySID + `"}`),
	})
	if delAgain.IsError || !strings.Contains(delAgain.Output, `"deleted":false`) {
		t.Fatalf("second delete should be idempotent no-op: %+v", delAgain)
	}
	// Context-id payload deletion for another session.
	commitCompleteTurn(t, eng, "delete-via-context-id", "hello", "world")
	delOther := eng.Invoke(context.Background(), ipc.InvokeParams{
		Action:    ipc.ActionContextDelete,
		ContextID: "delete-via-context-id",
		Payload:   json.RawMessage(`{"context_id":"delete-via-context-id"}`),
	})
	if delOther.IsError || !strings.Contains(delOther.Output, `"deleted":true`) {
		t.Fatalf("ActionContextDelete failed: %+v", delOther)
	}
	if _, err := os.Stat(filepath.Join(dataDir, sessionDirName("delete-via-context-id"))); !os.IsNotExist(err) {
		t.Fatalf("ActionContextDelete left session dir behind: %v", err)
	}
}

func TestLegacyMigrationFailureIsNonFatalAndPreservesSource(t *testing.T) {
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", "")
	root := t.TempDir()
	plugDir := filepath.Join(root, "plugins", PluginName)
	legacyFile := filepath.Join(plugDir, "store", sessionDirName("keep-ctx"), "state.json")
	legacyBody := []byte(`{"context_id":"keep-ctx","next_msg_seq":7}`)
	writeTestFile(t, legacyFile, legacyBody)

	// A regular file at the target path blocks directory creation and migration.
	blockedTarget := filepath.Join(root, "plugin-data", PluginName)
	if err := os.MkdirAll(filepath.Dir(blockedTarget), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(blockedTarget, []byte("not a directory"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CA_PLUGIN_DIR", plugDir)
	t.Setenv("CA_PLUGIN_DATA_DIR", blockedTarget)

	eng := NewEngine()
	if eng.MigrationError() == nil {
		t.Fatalf("expected observable non-fatal migration error")
	}
	if eng.storeRoot != filepath.Clean(blockedTarget) {
		t.Fatalf("store root = %q, want %q", eng.storeRoot, blockedTarget)
	}
	h := eng.healthResult()
	if h.Status != ipc.HealthStatusOK || h.MigrationError == "" {
		t.Fatalf("health result should stay ok with observable migration error, got %+v", h)
	}
	raw, err := os.ReadFile(legacyFile)
	if err != nil || !bytes.Equal(raw, legacyBody) {
		t.Fatalf("legacy source must be preserved on failed migration: err=%v body=%q", err, raw)
	}
}

func TestStoreRootFallbackUsesPluginDataSiblingNotPluginPackageDir(t *testing.T) {
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", "")
	root := t.TempDir()
	plugDir := filepath.Join(root, "plugins", PluginName)
	legacyFile := filepath.Join(plugDir, "store", sessionDirName("fallback-ctx"), "state.json")
	writeTestFile(t, legacyFile, []byte(`{"context_id":"fallback-ctx"}`))
	t.Setenv("CA_PLUGIN_DIR", plugDir)
	t.Setenv("CA_PLUGIN_DATA_DIR", "")

	got := resolveDefaultStoreRoot()
	want := filepath.Join(root, "plugin-data", PluginName)
	if got != want {
		t.Fatalf("fallback store root = %q, want %q", got, want)
	}
	if _, err := os.Stat(filepath.Join(want, sessionDirName("fallback-ctx"), "state.json")); err != nil {
		t.Fatalf("fallback target missing migrated state: %v", err)
	}
	if _, err := os.Stat(filepath.Join(plugDir, "store")); !os.IsNotExist(err) {
		t.Fatalf("legacy store in plugin package dir must be removed after migration: %v", err)
	}
}

func TestLegacyMigrationFindsOldExternalPackageStoreAfterBuiltinUpgrade(t *testing.T) {
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", "")
	root := t.TempDir()
	appDir := filepath.Join(root, "app")
	dataDir := filepath.Join(root, "data")
	dataRoot := filepath.Join(dataDir, "CraftAny")
	builtinPlugDir := filepath.Join(appDir, "builtin_plugins", PluginName)
	legacyRoot := filepath.Join(dataRoot, "plugins", PluginName, "store")
	target := filepath.Join(dataRoot, "plugin-data", PluginName)

	const sid = "upgraded-ctx"
	legacyFile := filepath.Join(legacyRoot, sessionDirName(sid), "state.json")
	legacyBody := []byte(`{"context_id":"upgraded-ctx","next_msg_seq":4}`)
	writeTestFile(t, legacyFile, legacyBody)

	t.Setenv("CA_PLUGIN_DIR", builtinPlugDir)
	t.Setenv("CA_PLUGIN_DATA_DIR", target)
	t.Setenv("CRAFTANY_DATA_DIR", dataRoot)

	if got := resolveDefaultStoreRoot(); got != filepath.Clean(target) {
		t.Fatalf("store root = %q, want %q", got, target)
	}
	raw, err := os.ReadFile(filepath.Join(target, sessionDirName(sid), "state.json"))
	if err != nil || !bytes.Equal(raw, legacyBody) {
		t.Fatalf("old external package store was not migrated: err=%v body=%q", err, raw)
	}
	if _, err := os.Stat(legacyRoot); !os.IsNotExist(err) {
		t.Fatalf("old external package store must be removed after verified migration: %v", err)
	}
}
