package contextindex

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"craftany/pkg/ipc"
)

func invokeCardStatus(t *testing.T, e *Engine, params ipc.InvokeParams) contextCardStatus {
	t.Helper()
	params.Action = "context_card_status"
	res := e.Invoke(context.Background(), params)
	if res.IsError {
		t.Fatalf("context_card_status error: %s", res.Output)
	}
	var st contextCardStatus
	if err := json.Unmarshal([]byte(res.Output), &st); err != nil {
		t.Fatalf("decode context_card_status: %v (%s)", err, res.Output)
	}
	return st
}

func TestManifestDeclaresContextCardSlotContribution(t *testing.T) {
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", t.TempDir())
	e := NewEngine()
	m := e.Manifest()

	var ui struct {
		Contributes []struct {
			Slot    string `json:"slot"`
			ID      string `json:"id"`
			Title   string `json:"title"`
			Surface string `json:"surface"`
			Order   int    `json:"order"`
		} `json:"contributes"`
	}
	if err := json.Unmarshal(m.UISchema, &ui); err != nil {
		t.Fatalf("unmarshal ui_schema: %v", err)
	}
	if len(ui.Contributes) != 1 {
		t.Fatalf("expected 1 ui_schema contribution, got %+v", ui.Contributes)
	}
	c := ui.Contributes[0]
	if c.Slot != "session-data.context" || c.Surface != "context_card" || c.ID != "context-card" {
		t.Fatalf("unexpected context card contribution: %+v", c)
	}
}

func TestContextCardStatusColdStartDoesNotCreateSessionDir(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", root)
	e := NewEngine()

	st := invokeCardStatus(t, e, ipc.InvokeParams{
		ContextID:               "cold-sess",
		ActiveModelContextLimit: 128000,
		PromptFootprint: &ipc.PromptFootprint{
			SystemPromptChars:     100,
			SystemPromptEstTokens: 40,
			ToolsChars:            400,
			ToolsEstTokens:        100,
			ToolCount:             5,
		},
	})

	if _, err := os.Stat(filepath.Join(root, sessionDirName("cold-sess"))); !os.IsNotExist(err) {
		t.Fatalf("cold-start status must not create session directory on disk, stat err=%v", err)
	}
	if st.WindowMode != WindowModeFrozen || st.SummaryTargetChars != 200 || st.KeepRecentTurns != 4 {
		t.Fatalf("unexpected default index config: %+v", st)
	}
	if st.CompressTriggerTurns != 8 || st.TurnsUntilRotation != 8 || st.CompressedTurns != 0 {
		t.Fatalf("unexpected frozen countdown/progress: %+v", st)
	}
	if st.ContextLimit != 128000 || st.ToolCount != 5 {
		t.Fatalf("expected context limit and tool count propagated, got %+v", st)
	}
	if st.Segments.System.EstTokens <= 40 || st.Segments.Tools.EstTokens != 100 {
		t.Fatalf("expected kernel system + opening rule and tools tokens, got %+v", st.Segments)
	}
	if st.Segments.Library.EstTokens != 0 || st.Segments.TurnIndex.EstTokens != 0 || st.Segments.Raw.EstTokens != 0 {
		t.Fatalf("expected zero dynamic segments on cold start, got %+v", st.Segments)
	}
}

func TestContextCardStatusFrozenRotationCountdownAndSegments(t *testing.T) {
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", t.TempDir())
	e := NewEngine()
	cid := "frozen-status"

	for i := 1; i <= 7; i++ {
		commitCompleteTurn(t, e, cid, fmtMsg(i), fmtReply(i))
	}

	pre := invokeCardStatus(t, e, ipc.InvokeParams{
		ContextID:               cid,
		ActiveModelContextLimit: 64000,
		PromptFootprint: &ipc.PromptFootprint{
			SystemPromptChars:     200,
			SystemPromptEstTokens: 60,
			ToolsChars:            600,
			ToolsEstTokens:        150,
			ToolCount:             6,
			LastPromptTokens:      1200,
			LastCachedTokens:      800,
		},
	})
	if pre.TurnsUntilRotation != 1 || pre.CompressedTurns != 0 || pre.RawTurns != 7 {
		t.Fatalf("at turn 7 with n=4 expected until=1 compressed=0 raw=7, got %+v", pre)
	}
	if pre.Segments.Raw.EstTokens <= 0 || pre.Segments.TurnIndex.EstTokens != 0 || pre.Segments.Library.EstTokens != 0 {
		t.Fatalf("unexpected pre-rotation segments: %+v", pre.Segments)
	}
	if pre.LastPromptTokens != 1200 || pre.LastCachedTokens != 800 {
		t.Fatalf("expected usage forwarded from PromptFootprint, got %+v", pre)
	}

	// Turn 8 completes 2*n -> rotates oldest 4 into L1 summaries, leaving 4 raw turns.
	commitCompleteTurn(t, e, cid, fmtMsg(8), fmtReply(8))
	post := invokeCardStatus(t, e, ipc.InvokeParams{ContextID: cid})
	if post.TurnsUntilRotation != 4 || post.CompressedTurns != 4 || post.TurnIndexTurns != 4 || post.RawTurns != 4 {
		t.Fatalf("at turn 8 expected until=4 compressed=4 l1=4 raw=4, got %+v", post)
	}
	if post.Segments.TurnIndex.EstTokens <= 0 || post.Segments.Raw.EstTokens <= 0 {
		t.Fatalf("expected positive L1 and raw segment tokens after rotation, got %+v", post.Segments)
	}

	// Overflow merges L1 summaries into L2 Library.
	_, _ = invokeOverflow(t, e, cid, 999999, 1000)
	afterLib := invokeCardStatus(t, e, ipc.InvokeParams{ContextID: cid})
	if !afterLib.HasLibrary || afterLib.LibraryTurns < 4 || afterLib.Segments.Library.EstTokens <= 0 {
		t.Fatalf("expected populated library segment after overflow, got %+v", afterLib)
	}
}

func TestContextCardStatusRollingModeWithBoundPreset(t *testing.T) {
	t.Setenv("CRAFTANY_CONTEXT_INDEX_DIR", t.TempDir())
	e := NewEngine()
	cid := "rolling-status"

	presetRaw := json.RawMessage(`{"policy":{"context":{"mode":"index","index":{"window_mode":"rolling","keep_recent_turns":3,"summary_target_chars":140}}}}`)
	for i := 1; i <= 3; i++ {
		commitMsgsWithPreset(t, e, cid, presetRaw, fmtMsg(i), fmtReply(i))
	}

	st := invokeCardStatus(t, e, ipc.InvokeParams{
		ContextID:   cid,
		BoundPreset: presetRaw,
	})
	if st.WindowMode != WindowModeRolling || st.SummaryTargetChars != 140 || st.KeepRecentTurns != 3 {
		t.Fatalf("expected preset overrides applied, got %+v", st)
	}
	if st.CompressTriggerTurns != 3 || st.TurnsUntilRotation != 1 {
		t.Fatalf("expected rolling trigger=3 until=1 at 3 completed turns, got %+v", st)
	}
}

func fmtMsg(i int) string   { return "user turn " + string(rune('0'+i)) }
func fmtReply(i int) string { return "assistant reply " + string(rune('0'+i)) }

func commitMsgsWithPreset(t *testing.T, e *Engine, cid string, boundPreset json.RawMessage, u, a string) {
	t.Helper()
	var env struct {
		Policy struct {
			Context struct {
				Index ipc.ContextConfigOverride `json:"index"`
			} `json:"context"`
		} `json:"policy"`
	}
	_ = json.Unmarshal(boundPreset, &env)
	ov := env.Policy.Context.Index
	res := e.Invoke(context.Background(), ipc.InvokeParams{
		Action:    ipc.ActionContextCommit,
		ContextID: cid,
		Payload: mustMarshal(t, commitPayload{
			ContextID: cid,
			Messages: []Message{
				{Role: "user", Content: u},
				{Role: "assistant", Content: a},
			},
			ContextConfig: &ov,
		}),
	})
	if res.IsError {
		t.Fatalf("commit with preset error: %s", res.Output)
	}
}
