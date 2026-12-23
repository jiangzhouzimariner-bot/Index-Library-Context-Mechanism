package contextindex

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"craftany/pkg/ipc"
)

func decodeProxyMessages(t *testing.T, bodyText string) []chatMsgWire {
	t.Helper()
	var body struct {
		Messages []chatMsgWire `json:"messages"`
	}
	if err := json.Unmarshal([]byte(bodyText), &body); err != nil {
		t.Fatalf("decode proxy body: %v", err)
	}
	return body.Messages
}

func joinWireContents(msgs []chatMsgWire) string {
	var b strings.Builder
	for _, m := range msgs {
		b.WriteString(m.Content)
		b.WriteString("\n")
	}
	return b.String()
}

func TestTurnSummaryReceivesFullModelContextPrefix(t *testing.T) {
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", t.TempDir())

	var mu sync.Mutex
	var turnSummaryBodies []string
	srv, _, _ := startMockProxyServer(t, func(w http.ResponseWriter, call capturedProxyCall) {
		if !strings.Contains(call.BodyText, "库内回读权重") {
			mu.Lock()
			turnSummaryBodies = append(turnSummaryBodies, call.BodyText)
			mu.Unlock()
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"summary"}}]}`)
	})
	t.Setenv("CRAFTANY_LLM_PROXY_URL", srv.URL+"/v1")
	t.Setenv("CRAFTANY_LLM_PROXY_TOKEN", "proxy-test-token")

	e := NewEngine()
	const sid = "full-prefix-sess"

	// Seed a library + L1 summary using n=1 (2n=2) so later turns exercise all
	// four zones, then commit the target turn with ephemeral evidence.
	upd := e.Invoke(context.Background(), ipc.InvokeParams{
		Action:  ipc.ActionUpdateConfig,
		Payload: json.RawMessage(`{"keep_recent_turns":1}`),
	})
	if upd.IsError {
		t.Fatalf("config update failed: %s", upd.Output)
	}
	for i := 1; i <= 3; i++ {
		commitCompleteTurn(t, e, sid, fmt.Sprintf("history question %d", i), fmt.Sprintf("history answer %d", i))
	}
	// Overflow to create L2 library from L1 summaries while keeping Turn 4 active.
	commitMsgs(t, e, sid, Message{Role: "user", Content: "active question"})
	invokeOverflow(t, e, sid, 50000, 10000)

	hostSystem := "HOST_FROZEN_SYSTEM_PROMPT_FULL_TEXT"
	hostTools := json.RawMessage(`[{"name":"host_read_file","description":"read a file","input_schema":{"type":"object"}}]`)
	commitRes := e.Invoke(context.Background(), ipc.InvokeParams{
		Action:    ipc.ActionContextCommit,
		ContextID: sid,
		Payload: mustMarshal(t, commitPayload{
			ContextID: sid,
			Messages: []Message{
				{Role: "assistant", ToolCalls: []ToolCall{{ID: "tc-target", Name: "read_file", Arguments: json.RawMessage(`{"path":"a.go"}`)}}},
				{Role: "tool", ToolCallID: "tc-target", ToolName: "read_file", Content: "FULL_TARGET_EPHEMERAL_EVIDENCE", Ephemeral: true},
				{Role: "assistant", Content: "FINAL_TARGET_CONCLUSION"},
			},
		}),
		PromptFootprint: &ipc.PromptFootprint{
			SystemPrompt: hostSystem,
			Tools:        hostTools,
		},
	})
	if commitRes.IsError {
		t.Fatalf("target commit failed: %s", commitRes.Output)
	}

	mu.Lock()
	bodies := append([]string(nil), turnSummaryBodies...)
	mu.Unlock()
	if len(bodies) == 0 {
		t.Fatalf("expected target turn summary proxy call")
	}
	last := bodies[len(bodies)-1]
	msgs := decodeProxyMessages(t, last)
	if len(msgs) < 4 {
		t.Fatalf("expected full multi-message prefix, got %d messages", len(msgs))
	}
	if msgs[0].Role != "system" || msgs[0].Content != hostSystem {
		t.Fatalf("first message should be exact host system prompt, got %+v", msgs[0])
	}
	if msgs[1].Role != "system" || !strings.Contains(msgs[1].Content, "host_read_file") || !strings.Contains(msgs[1].Content, "read a file") {
		t.Fatalf("second message should carry full host tool definitions, got %+v", msgs[1])
	}
	all := joinWireContents(msgs)
	for _, marker := range []string{
		FixedOpeningPrompt,
		"FULL_TARGET_EPHEMERAL_EVIDENCE",
		"FINAL_TARGET_CONCLUSION",
		"active question",
	} {
		if !strings.Contains(all, marker) {
			t.Fatalf("full summary prefix missing marker %q", marker)
		}
	}
	if !strings.Contains(all, "[二级记忆库]") || !strings.Contains(all, "lib_1") {
		t.Fatalf("full summary prefix missing L2 library zone: %s", all)
	}
	if !strings.Contains(msgs[len(msgs)-1].Content, "Turn 4") {
		t.Fatalf("final message should be Turn 4 summary instruction, got %+v", msgs[len(msgs)-1])
	}
	if strings.Contains(last, `"tools":`) {
		t.Fatalf("summary request must not supply top-level tools field: %s", last)
	}
}

func TestTurnSummaryFallsBackToPresetPersonaAndManifestTools(t *testing.T) {
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", t.TempDir())
	var mu sync.Mutex
	var body string
	srv, _, _ := startMockProxyServer(t, func(w http.ResponseWriter, call capturedProxyCall) {
		mu.Lock()
		body = call.BodyText
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"summary"}}]}`)
	})
	t.Setenv("CRAFTANY_LLM_PROXY_URL", srv.URL+"/v1")
	t.Setenv("CRAFTANY_LLM_PROXY_TOKEN", "proxy-test-token")

	e := NewEngine()
	const sid = "preset-fallback-sess"
	preset := json.RawMessage(`{"persona":{"system_prompt":"PRESET_PERSONA_PROMPT","role_setting":"ROLE_SETTING_TEXT"},"policy":{"model":{"main_model":"main-m","thinking_language":"zh"}}}`)
	res := e.Invoke(context.Background(), ipc.InvokeParams{
		Action:      ipc.ActionContextCommit,
		ContextID:   sid,
		BoundPreset: preset,
		Payload: mustMarshal(t, commitPayload{
			ContextID: sid,
			Messages: []Message{
				{Role: "user", Content: "preset question"},
				{Role: "assistant", Content: "preset answer"},
			},
		}),
	})
	if res.IsError {
		t.Fatalf("commit failed: %s", res.Output)
	}
	mu.Lock()
	got := body
	mu.Unlock()
	msgs := decodeProxyMessages(t, got)
	all := joinWireContents(msgs)
	if !strings.Contains(all, "PRESET_PERSONA_PROMPT") || !strings.Contains(all, "ROLE_SETTING_TEXT") {
		t.Fatalf("expected preset persona fallback in system prompt, got %+v", msgs)
	}
	if !strings.Contains(all, "open_library") || !strings.Contains(all, "get_turn_raw") {
		t.Fatalf("expected manifest tool definitions fallback, got %+v", msgs)
	}
}

func TestSummaryModelDedicatedOverride(t *testing.T) {
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", t.TempDir())
	var mu sync.Mutex
	var models []string
	srv, _, _ := startMockProxyServer(t, func(w http.ResponseWriter, call capturedProxyCall) {
		var body struct {
			Model string `json:"model"`
		}
		_ = json.Unmarshal([]byte(call.BodyText), &body)
		mu.Lock()
		models = append(models, body.Model)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"sum"}}]}`)
	})
	t.Setenv("CRAFTANY_LLM_PROXY_URL", srv.URL+"/v1")
	t.Setenv("CRAFTANY_LLM_PROXY_TOKEN", "proxy-test-token")

	e := NewEngine()
	ctx := context.Background()

	// Global config: summary_model takes precedence over active model.
	if res := e.Invoke(ctx, ipc.InvokeParams{
		Action:  ipc.ActionUpdateConfig,
		Payload: json.RawMessage(`{"summary_model":"dedicated-summary-model"}`),
	}); res.IsError {
		t.Fatalf("summary_model update rejected: %s", res.Output)
	}
	if res := e.Invoke(ctx, ipc.InvokeParams{
		Action:           ipc.ActionContextCommit,
		ContextID:        "global-summary-model-sess",
		ActiveModelAlias: "session-main-model",
		Payload: mustMarshal(t, commitPayload{
			ContextID: "global-summary-model-sess",
			Messages: []Message{
				{Role: "user", Content: "q"},
				{Role: "assistant", Content: "a"},
			},
		}),
	}); res.IsError {
		t.Fatalf("commit failed: %s", res.Output)
	}

	// Preset bundle summary_model overrides global config and active model.
	preset := json.RawMessage(`{"persona":{"system_prompt":"p"},"policy":{"model":{"main_model":"main-m","subagent_model":"sub-m"}},"tools":{"bundles":{"CraftAny-Context-Index":{"enabled":true,"config":{"summary_model":"preset-summary-model"}}}}}`)
	if res := e.Invoke(ctx, ipc.InvokeParams{
		Action:           ipc.ActionContextCommit,
		ContextID:        "subagent:parent-s:child-1",
		ActiveModelAlias: "session-main-model",
		BoundPreset:      preset,
		Payload: mustMarshal(t, commitPayload{
			ContextID: "subagent:parent-s:child-1",
			Messages: []Message{
				{Role: "user", Content: "q"},
				{Role: "assistant", Content: "a"},
			},
		}),
	}); res.IsError {
		t.Fatalf("subagent commit failed: %s", res.Output)
	}

	mu.Lock()
	gotModels := append([]string(nil), models...)
	mu.Unlock()
	if len(gotModels) != 2 || gotModels[0] != "dedicated-summary-model" || gotModels[1] != "preset-summary-model" {
		t.Fatalf("expected dedicated summary_model overrides, got %v", gotModels)
	}

	// Invalid summary_model (too long) is rejected.
	longModel := strings.Repeat("m", maxSummaryModelLen+1)
	if res := e.Invoke(ctx, ipc.InvokeParams{
		Action:  ipc.ActionUpdateConfig,
		Payload: mustMarshal(t, configUpdatePayload{SummaryModel: &longModel}),
	}); !res.IsError {
		t.Fatalf("expected overlong summary_model rejection, got %+v", res)
	}
}

func TestManualCompactCapabilityAndAction(t *testing.T) {
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", t.TempDir())
	var mu sync.Mutex
	var libraryCalls int
	srv, _, _ := startMockProxyServer(t, func(w http.ResponseWriter, call capturedProxyCall) {
		if strings.Contains(call.BodyText, "库内回读权重") {
			mu.Lock()
			libraryCalls++
			mu.Unlock()
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"compacted library summary"}}]}`)
	})
	t.Setenv("CRAFTANY_LLM_PROXY_URL", srv.URL+"/v1")
	t.Setenv("CRAFTANY_LLM_PROXY_TOKEN", "proxy-test-token")

	e := NewEngine()
	m := e.Manifest()
	if !m.HasContextCapability("compact") {
		t.Fatalf("manifest must declare compact capability: %+v", m)
	}

	const sid = "compact-sess"
	// Unknown context must be a non-error no-op like the classic plugin.
	unknown := e.Invoke(context.Background(), ipc.InvokeParams{
		Action:    ipc.ActionContextCompact,
		ContextID: "does-not-exist",
	})
	if unknown.IsError || !strings.Contains(unknown.Output, `"compacted":false`) {
		t.Fatalf("unknown compact should be non-error compacted:false, got %+v", unknown)
	}

	// Three completed turns with default n=4: no automatic rotation yet.
	for i := 1; i <= 3; i++ {
		commitCompleteTurn(t, e, sid, fmt.Sprintf("U%d", i), fmt.Sprintf("A%d", i))
	}
	// Turn 4 is active (incomplete) and must remain raw after manual compact.
	commitMsgs(t, e, sid, Message{Role: "user", Content: "U4-active"})

	compactRes := e.Invoke(context.Background(), ipc.InvokeParams{
		Action:    ipc.ActionContextCompact,
		ContextID: sid,
	})
	if compactRes.IsError {
		t.Fatalf("compact error: %s", compactRes.Output)
	}
	var env struct {
		Messages    []Message `json:"messages"`
		PrefixEpoch int       `json:"prefix_epoch"`
	}
	if err := json.Unmarshal([]byte(compactRes.Output), &env); err != nil {
		t.Fatalf("decode compact result: %v (%s)", err, compactRes.Output)
	}
	if env.PrefixEpoch != 1 || compactRes.PrefixEpoch != 1 {
		t.Fatalf("expected compact prefix_epoch 1, got env=%d result=%d", env.PrefixEpoch, compactRes.PrefixEpoch)
	}
	z1, z2, l1, raw := countZones(env.Messages)
	if z1 != 1 || z2 != 1 || len(l1) != 0 || len(raw) != 1 || raw[0].Content != "U4-active" {
		t.Fatalf("expected library + active raw turn only after compact, got z1=%d z2=%d l1=%d raw=%+v", z1, z2, len(l1), raw)
	}
	if !strings.Contains(env.Messages[1].Content, "lib_1") {
		t.Fatalf("expected L2 library lib_1 after compact, got %+v", env.Messages)
	}
	mu.Lock()
	gotLibraryCalls := libraryCalls
	mu.Unlock()
	if gotLibraryCalls != 1 {
		t.Fatalf("expected one weighted library compaction call, got %d", gotLibraryCalls)
	}

	// Second compact with no new completed turns is a stable no-op.
	again := e.Invoke(context.Background(), ipc.InvokeParams{
		Action:    ipc.ActionContextCompact,
		ContextID: sid,
	})
	if again.IsError {
		t.Fatalf("second compact error: %s", again.Output)
	}
	var env2 struct {
		Messages    []Message `json:"messages"`
		PrefixEpoch int       `json:"prefix_epoch"`
	}
	if err := json.Unmarshal([]byte(again.Output), &env2); err != nil {
		t.Fatalf("decode second compact: %v", err)
	}
	if env2.PrefixEpoch != 1 || len(env2.Messages) != len(env.Messages) {
		t.Fatalf("second compact should not churn prefix: epoch=%d msgs=%d", env2.PrefixEpoch, len(env2.Messages))
	}

	// Raw history stays lossless after compaction.
	rawRes := e.Invoke(context.Background(), ipc.InvokeParams{
		Action:    "get_turn_raw",
		ContextID: sid,
		Payload:   json.RawMessage(`{"turn_id":2}`),
	})
	if rawRes.IsError || !strings.Contains(rawRes.Output, "U2") || !strings.Contains(rawRes.Output, "A2") {
		t.Fatalf("manual compact lost raw history: %+v", rawRes)
	}

	// Status reports compactable work after a new completed turn arrives.
	commitCompleteTurn(t, e, sid, "U5", "A5")
	st := invokeCardStatus(t, e, ipc.InvokeParams{ContextID: sid})
	if !st.CanCompact {
		t.Fatalf("expected can_compact after new completed turn, got %+v", st)
	}
}

func TestManualCompactContextOverrideSummaryModel(t *testing.T) {
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", t.TempDir())
	var gotModel atomic.Value
	srv, _, _ := startMockProxyServer(t, func(w http.ResponseWriter, call capturedProxyCall) {
		var body struct {
			Model string `json:"model"`
		}
		_ = json.Unmarshal([]byte(call.BodyText), &body)
		gotModel.Store(body.Model)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"sum"}}]}`)
	})
	t.Setenv("CRAFTANY_LLM_PROXY_URL", srv.URL+"/v1")
	t.Setenv("CRAFTANY_LLM_PROXY_TOKEN", "proxy-test-token")

	e := NewEngine()
	const sid = "compact-model-sess"
	commitCompleteTurn(t, e, sid, "U1", "A1")
	model := "compact-override-model"
	res := e.Invoke(context.Background(), ipc.InvokeParams{
		Action:    ipc.ActionContextCompact,
		ContextID: sid,
		Payload: mustMarshal(t, compactPayload{
			ContextID:     sid,
			ContextConfig: &ipc.ContextConfigOverride{SummaryModel: &model},
		}),
	})
	if res.IsError {
		t.Fatalf("compact with summary model failed: %s", res.Output)
	}
	if got, _ := gotModel.Load().(string); got != model {
		t.Fatalf("expected compact helper call model %q, got %q", model, got)
	}
}
