package ipc

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

func TestLifecycleMethodWhitelist(t *testing.T) {
	allowed := []string{MethodManifest, MethodHealth, MethodInvoke, MethodShutdown}
	for _, m := range allowed {
		if !IsLifecycleMethod(m) {
			t.Fatalf("expected %q to be allowed lifecycle method", m)
		}
		if _, err := NewRequest(1, m, nil); err != nil {
			t.Fatalf("NewRequest(%q) unexpected error: %v", m, err)
		}
	}

	forbidden := []string{"", "ping", "init", "reload", "list_tools", "MANIFEST"}
	for _, m := range forbidden {
		if IsLifecycleMethod(m) {
			t.Fatalf("expected %q to be rejected", m)
		}
		if _, err := NewRequest(1, m, nil); err == nil {
			t.Fatalf("expected NewRequest(%q) to fail", m)
		}
	}
}

func TestNDJSONSingleLineFramingAndDecode(t *testing.T) {
	res := InvokeResult{
		Output: "line1\nline2\r\n中文内容 with \"quotes\" & <tags>",
	}
	resp, err := NewResponse(uint64(42), res)
	if err != nil {
		t.Fatalf("NewResponse error: %v", err)
	}
	frame, err := EncodeNDJSON(resp)
	if err != nil {
		t.Fatalf("EncodeNDJSON error: %v", err)
	}
	if frame[len(frame)-1] != '\n' {
		t.Fatalf("expected trailing newline")
	}
	// Must contain exactly one newline at the end.
	if bytes.Count(frame, []byte{'\n'}) != 1 {
		t.Fatalf("NDJSON frame contained multiple newlines: %q", string(frame))
	}

	decoded, err := DecodeResponse(frame)
	if err != nil {
		t.Fatalf("DecodeResponse error: %v", err)
	}
	key1, ok1 := NormalizeID(uint64(42))
	key2, ok2 := NormalizeID(decoded.ID)
	if !ok1 || !ok2 || key1 != key2 {
		t.Fatalf("ID normalization mismatch: %q vs %q", key1, key2)
	}

	var got InvokeResult
	if err := json.Unmarshal(decoded.Result, &got); err != nil {
		t.Fatalf("unmarshal InvokeResult: %v", err)
	}
	if got.Output != res.Output {
		t.Fatalf("output mismatch: got %q want %q", got.Output, res.Output)
	}
}

func TestDecodeRejectsDirtyFrames(t *testing.T) {
	dirty := [][]byte{
		[]byte(""),
		[]byte("plain stdout debug print"),
		[]byte("[1, 2, 3]"),
		[]byte(`{"hello":"world"}`),
		[]byte(`{"jsonrpc":"1.0","id":1,"result":{}}`),
		[]byte(`{"jsonrpc":"2.0","result":{}}`),
		[]byte(`{"jsonrpc":"2.0","id":1}`),
	}
	for _, d := range dirty {
		if _, err := DecodeResponse(d); err == nil {
			t.Fatalf("expected DecodeResponse to reject dirty frame %q", string(d))
		}
	}
}

func TestHealthResultMigrationErrorOptionalField(t *testing.T) {
	legacy := HealthResult{Status: HealthStatusOK}
	raw, err := json.Marshal(legacy)
	if err != nil {
		t.Fatalf("marshal legacy health: %v", err)
	}
	if bytes.Contains(raw, []byte("migration_error")) {
		t.Fatalf("expected omitempty on empty migration_error, got %s", string(raw))
	}
	withErr := HealthResult{Status: HealthStatusOK, MigrationError: "migrate failed"}
	raw, err = json.Marshal(withErr)
	if err != nil {
		t.Fatalf("marshal health with migration_error: %v", err)
	}
	var round HealthResult
	if err := json.Unmarshal(raw, &round); err != nil || round.Status != HealthStatusOK || round.MigrationError != "migrate failed" {
		t.Fatalf("health migration_error round-trip failed: got=%+v err=%v raw=%s", round, err, string(raw))
	}
}

func TestBackwardCompatibleOptionalExtensionsAndReservedActions(t *testing.T) {
	// 1. Legacy manifest & invoke JSON without roles/ui_schema/ephemeral must decode cleanly
	// and omit zero-valued extension fields when re-encoded.
	legacyManifestJSON := `{"name":"legacy_tool","version":"0.9.1","description":"old","tools":[]}`
	var legacyManifest ManifestResult
	if err := json.Unmarshal([]byte(legacyManifestJSON), &legacyManifest); err != nil {
		t.Fatalf("unmarshal legacy manifest: %v", err)
	}
	if legacyManifest.HasRole(RoleContext) || len(legacyManifest.UISchema) != 0 {
		t.Fatalf("unexpected extension values on legacy manifest: %+v", legacyManifest)
	}
	reEncodedManifest, err := json.Marshal(legacyManifest)
	if err != nil {
		t.Fatalf("marshal legacy manifest: %v", err)
	}
	if bytes.Contains(reEncodedManifest, []byte("roles")) || bytes.Contains(reEncodedManifest, []byte("ui_schema")) {
		t.Fatalf("expected omitempty on roles/ui_schema, got %s", string(reEncodedManifest))
	}

	reEncodedInvoke, err := json.Marshal(InvokeResult{Output: "plain"})
	if err != nil {
		t.Fatalf("marshal legacy InvokeResult: %v", err)
	}
	if bytes.Contains(reEncodedInvoke, []byte("ephemeral")) {
		t.Fatalf("expected omitempty on ephemeral=false, got %s", string(reEncodedInvoke))
	}

	// 2. Extended manifest (Roles + UISchema raw passthrough) & ephemeral InvokeResult round-trip.
	rawUI := json.RawMessage(`{"title":"Custom Engine","fields":[{"key":"window","type":"number","default":4}]}`)
	extManifest := ManifestResult{
		Name:        "custom_ctx",
		Version:     "1.0.0",
		Description: "generic context plugin",
		Roles:       []string{RoleContext},
		UISchema:    rawUI,
		Tools: []ToolSpec{{
			Name:        "custom_lookup",
			Description: "plugin tool",
		}},
	}
	b, err := json.Marshal(extManifest)
	if err != nil {
		t.Fatalf("marshal extended manifest: %v", err)
	}
	var gotManifest ManifestResult
	if err := json.Unmarshal(b, &gotManifest); err != nil {
		t.Fatalf("unmarshal extended manifest: %v", err)
	}
	if !gotManifest.HasRole(RoleContext) || gotManifest.HasRole("unknown") {
		t.Fatalf("unexpected HasRole evaluation for %+v", gotManifest.Roles)
	}
	if string(gotManifest.UISchema) != string(rawUI) {
		t.Fatalf("UISchema raw passthrough mismatch: got %s want %s", string(gotManifest.UISchema), string(rawUI))
	}

	ephBytes, err := json.Marshal(InvokeResult{Output: "scratchpad", Ephemeral: true})
	if err != nil {
		t.Fatalf("marshal ephemeral InvokeResult: %v", err)
	}
	var gotEph InvokeResult
	if err := json.Unmarshal(ephBytes, &gotEph); err != nil {
		t.Fatalf("unmarshal ephemeral InvokeResult: %v", err)
	}
	if !gotEph.Ephemeral || gotEph.Output != "scratchpad" {
		t.Fatalf("unexpected ephemeral InvokeResult: %+v", gotEph)
	}

	// 3. Reserved actions must route over MethodInvoke (NOT as new lifecycle methods).
	reserved := []string{
		ActionUpdateConfig,
		ActionContextAssemble,
		ActionContextCommit,
		ActionContextOverflow,
		ActionRecordTurn,
		ActionSessionDelete,
	}
	for _, act := range reserved {
		if !IsReservedAction(act) {
			t.Fatalf("expected %q to be recognized as reserved action", act)
		}
		if IsLifecycleMethod(act) {
			t.Fatalf("reserved action %q must NOT be added as a top-level lifecycle method", act)
		}
	}
	if IsContextAction(ActionUpdateConfig) {
		t.Fatalf("ActionUpdateConfig should not be classified as a context action")
	}
	for _, ctxAct := range []string{ActionContextAssemble, ActionContextCommit, ActionContextOverflow} {
		if !IsContextAction(ctxAct) {
			t.Fatalf("expected %q to be classified as a context action", ctxAct)
		}
	}
}

func TestPermissionPolicyAndApprovalExtensionsCompatibility(t *testing.T) {
	// Legacy InvokeParams / InvokeResult / ToolSpec must omit unset optional permission/approval fields.
	legacyToolBytes, err := json.Marshal(ToolSpec{Name: "ping", Description: "legacy"})
	if err != nil {
		t.Fatalf("marshal legacy ToolSpec: %v", err)
	}
	if bytes.Contains(legacyToolBytes, []byte("risk_level")) {
		t.Fatalf("expected omitempty on risk_level, got %s", string(legacyToolBytes))
	}

	legacyParamsBytes, err := json.Marshal(InvokeParams{Action: "ping", Payload: json.RawMessage(`{}`)})
	if err != nil {
		t.Fatalf("marshal legacy InvokeParams: %v", err)
	}
	if bytes.Contains(legacyParamsBytes, []byte("policy")) || bytes.Contains(legacyParamsBytes, []byte("approval_grant")) {
		t.Fatalf("expected omitempty on policy/approval_grant, got %s", string(legacyParamsBytes))
	}

	barePolicyBytes, err := json.Marshal(PermissionSnapshot{WriteLevel: 2})
	if err != nil {
		t.Fatalf("marshal bare PermissionSnapshot: %v", err)
	}
	if bytes.Contains(barePolicyBytes, []byte("read_only_paths")) || bytes.Contains(barePolicyBytes, []byte("denied_paths")) {
		t.Fatalf("expected omitempty on empty denied_paths/read_only_paths, got %s", string(barePolicyBytes))
	}

	legacyResBytes, err := json.Marshal(InvokeResult{Output: "ok"})
	if err != nil {
		t.Fatalf("marshal legacy InvokeResult: %v", err)
	}
	if bytes.Contains(legacyResBytes, []byte("approval_request")) {
		t.Fatalf("expected omitempty on approval_request, got %s", string(legacyResBytes))
	}

	// Extended RoleTools + RiskLevel + Policy + ApprovalGrant + ApprovalRequest round-trip.
	m := ManifestResult{
		Name:        "ca-workspace",
		Version:     "1.0.0",
		Description: "workspace tools",
		Roles:       []string{RoleTools},
		Tools: []ToolSpec{{
			Name:        "fs_write",
			Description: "write file",
			RiskLevel:   RiskWrite,
		}},
	}
	mb, err := json.Marshal(m)
	if err != nil {
		t.Fatalf("marshal RoleTools manifest: %v", err)
	}
	var gm ManifestResult
	if err := json.Unmarshal(mb, &gm); err != nil {
		t.Fatalf("unmarshal RoleTools manifest: %v", err)
	}
	if !gm.HasRole(RoleTools) || len(gm.Tools) != 1 || gm.Tools[0].RiskLevel != RiskWrite {
		t.Fatalf("unexpected decoded RoleTools manifest: %+v", gm)
	}

	p := InvokeParams{
		Action:    "fs_write",
		ContextID: "s1",
		Policy: &PermissionSnapshot{
			WriteLevel:    3,
			TempDir:       "/tmp/ca/s1",
			WorkspaceDir:  "/work/proj",
			DeniedPaths:   []string{"/work/models"},
			ReadOnlyPaths: []string{"/work/builtin_plugins", "/work/builtin_web"},
			SessionGrants: []string{"write_extra:/etc/hosts"},
		},
		ApprovalGrant: &ApprovalGrant{
			RequestID: "req-1",
			Scope:     ApprovalScopeOnce,
			Approved:  true,
		},
	}
	pb, err := json.Marshal(p)
	if err != nil {
		t.Fatalf("marshal extended InvokeParams: %v", err)
	}
	var gp InvokeParams
	if err := json.Unmarshal(pb, &gp); err != nil {
		t.Fatalf("unmarshal extended InvokeParams: %v", err)
	}
	if gp.Policy == nil || gp.Policy.WriteLevel != 3 || gp.Policy.TempDir != "/tmp/ca/s1" ||
		len(gp.Policy.DeniedPaths) != 1 || len(gp.Policy.ReadOnlyPaths) != 2 || len(gp.Policy.SessionGrants) != 1 ||
		gp.ApprovalGrant == nil || gp.ApprovalGrant.RequestID != "req-1" || !gp.ApprovalGrant.Approved {
		t.Fatalf("unexpected decoded InvokeParams: %+v", gp)
	}

	ir := InvokeResult{
		Output: "approval needed",
		ApprovalRequest: &ApprovalRequest{
			Action:   "exec",
			Target:   "rm -rf /tmp/foo",
			Reason:   "destructive command",
			ScopeKey: "exec:rm",
			IsShell:  true,
		},
	}
	ib, err := json.Marshal(ir)
	if err != nil {
		t.Fatalf("marshal ApprovalRequest InvokeResult: %v", err)
	}
	var gir InvokeResult
	if err := json.Unmarshal(ib, &gir); err != nil {
		t.Fatalf("unmarshal ApprovalRequest InvokeResult: %v", err)
	}
	if gir.ApprovalRequest == nil || !gir.ApprovalRequest.IsShell || gir.ApprovalRequest.Target != "rm -rf /tmp/foo" {
		t.Fatalf("unexpected decoded ApprovalRequest: %+v", gir)
	}

	// PrefixEpoch on ContextAssembleResult and InvokeResult must omit when 0 and round-trip when > 0.
	legacyAsmJSON := `{"messages":[{"role":"user","content":"hi"}]}`
	var legacyAsm ContextAssembleResult
	if err := json.Unmarshal([]byte(legacyAsmJSON), &legacyAsm); err != nil {
		t.Fatalf("unmarshal legacy ContextAssembleResult: %v", err)
	}
	if legacyAsm.PrefixEpoch != 0 {
		t.Fatalf("expected default PrefixEpoch 0 when omitted, got %d", legacyAsm.PrefixEpoch)
	}
	reAsm, err := json.Marshal(legacyAsm)
	if err != nil {
		t.Fatalf("marshal legacy ContextAssembleResult: %v", err)
	}
	if bytes.Contains(reAsm, []byte("prefix_epoch")) {
		t.Fatalf("expected omitempty on PrefixEpoch=0, got %s", string(reAsm))
	}

	epochAsm := ContextAssembleResult{
		Messages:    json.RawMessage(`[{"role":"system","content":"rebuilt"}]`),
		PrefixEpoch: 3,
	}
	eb, err := json.Marshal(epochAsm)
	if err != nil {
		t.Fatalf("marshal ContextAssembleResult with PrefixEpoch: %v", err)
	}
	var gotAsm ContextAssembleResult
	if err := json.Unmarshal(eb, &gotAsm); err != nil || gotAsm.PrefixEpoch != 3 {
		t.Fatalf("round-trip ContextAssembleResult PrefixEpoch failed: got=%+v err=%v", gotAsm, err)
	}
}

func TestSubagentDirectiveBackwardCompatibilityAndRoundTrip(t *testing.T) {
	legacyResBytes, err := json.Marshal(InvokeResult{Output: "ok"})
	if err != nil {
		t.Fatalf("marshal legacy InvokeResult: %v", err)
	}
	if bytes.Contains(legacyResBytes, []byte("subagent_directive")) {
		t.Fatalf("expected omitempty on nil subagent_directive, got %s", string(legacyResBytes))
	}

	dirRes := InvokeResult{
		Output: "directive",
		SubagentDirective: &SubagentDirective{
			Action:            SubagentActionSpawn,
			SubagentID:        "sub_1",
			Task:              "inspect repository",
			SystemPrompt:      "be concise",
			WriteLevel:        2,
			Model:             "carbon",
			TimeoutSec:        120,
			MaxTurns:          10,
			MaxConcurrent:     4,
			WaitSec:           5,
			Message:           "check diff",
			Subtools:          []string{"read_file", "grep_search"},
			WorkflowID:        "wf_1",
			WorkflowStep:      1,
			WorkflowStepTitle: "inspect",
			Gates:             []string{SubagentToolGateWorkflow},
			Subworkspace:      "docs",
			TargetSubagentID:  "sub_2",
		},
		SubagentWorkflow: &SubagentWorkflowDecision{
			Decision:     "continue",
			Task:         "next step",
			StepIndex:    2,
			StepTitle:    "patch",
			SystemPrompt: "step prompt",
			WriteLevel:   2,
			Subworkspace: "docs/drafts",
			Subtools:     []string{"write_file"},
			MaxTurns:     8,
			Result:       "done",
			Reason:       "ok",
		},
		Mounts: []MountSection{{
			ID:           "mount_1",
			Title:        "Mounted Things",
			Instructions: "use the matching tool",
			Items:        []MountItem{{Name: "thing-a", Description: "desc", Meta: "read_only"}},
		}},
	}
	b, err := json.Marshal(dirRes)
	if strings.Contains(string(b), "worktree_isolation") {
		t.Fatalf("SubagentDirective JSON must not expose retired worktree_isolation field: %s", string(b))
	}
	if err != nil {
		t.Fatalf("marshal SubagentDirective InvokeResult: %v", err)
	}
	var got InvokeResult
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatalf("unmarshal SubagentDirective InvokeResult: %v", err)
	}
	if got.SubagentDirective == nil ||
		got.SubagentDirective.Action != SubagentActionSpawn ||
		got.SubagentDirective.SubagentID != "sub_1" ||
		got.SubagentDirective.Task != "inspect repository" ||
		got.SubagentDirective.SystemPrompt != "be concise" ||
		got.SubagentDirective.WriteLevel != 2 ||
		got.SubagentDirective.Model != "carbon" ||
		got.SubagentDirective.TimeoutSec != 120 ||
		got.SubagentDirective.MaxTurns != 10 ||
		got.SubagentDirective.MaxConcurrent != 4 ||
		got.SubagentDirective.WaitSec != 5 ||
		got.SubagentDirective.Message != "check diff" ||
		len(got.SubagentDirective.Subtools) != 2 ||
		got.SubagentDirective.WorkflowID != "wf_1" ||
		got.SubagentDirective.WorkflowStep != 1 ||
		got.SubagentDirective.WorkflowStepTitle != "inspect" ||
		len(got.SubagentDirective.Gates) != 1 || got.SubagentDirective.Gates[0] != SubagentToolGateWorkflow ||
		got.SubagentDirective.Subworkspace != "docs" ||
		got.SubagentDirective.TargetSubagentID != "sub_2" {
		t.Fatalf("SubagentDirective round-trip mismatch: %+v", got.SubagentDirective)
	}
	if got.SubagentWorkflow == nil || got.SubagentWorkflow.Decision != "continue" ||
		got.SubagentWorkflow.Task != "next step" || got.SubagentWorkflow.StepIndex != 2 ||
		got.SubagentWorkflow.WriteLevel != 2 || got.SubagentWorkflow.Subworkspace != "docs/drafts" || len(got.SubagentWorkflow.Subtools) != 1 ||
		got.SubagentWorkflow.MaxTurns != 8 || got.SubagentWorkflow.Reason != "ok" {
		t.Fatalf("SubagentWorkflow round-trip mismatch: %+v", got.SubagentWorkflow)
	}
	if len(got.Mounts) != 1 || got.Mounts[0].ID != "mount_1" || len(got.Mounts[0].Items) != 1 ||
		got.Mounts[0].Items[0].Name != "thing-a" || got.Mounts[0].Items[0].Meta != "read_only" {
		t.Fatalf("Mounts round-trip mismatch: %+v", got.Mounts)
	}

	if !IsReservedAction(ActionHookExecute) || !IsReservedAction(ActionSubagentEvent) || !IsReservedAction(ActionMountsDescribe) {
		t.Fatalf("expected ActionHookExecute, ActionSubagentEvent and ActionMountsDescribe in IsReservedAction")
	}
	if IsReservedAction("submit_workflow_step") {
		t.Fatalf("ordinary tool action must not be reserved")
	}
	if bytes.Contains(legacyResBytes, []byte("ask_user_request")) {
		t.Fatalf("expected omitempty on nil ask_user_request, got %s", string(legacyResBytes))
	}
	askRes := InvokeResult{
		Output: "ask user",
		ApprovalRequest: &ApprovalRequest{
			Action:      "edit",
			Target:      "/tmp/demo.go",
			PreviewDiff: "--- a/demo.go\n+++ b/demo.go\n@@ -1 +1 @@\n-old\n+new\n",
		},
		AskUserRequest: &AskUserRequest{
			Title:       "Confirm target",
			Description: "Choose runtime flavor",
			Questions: []AskUserField{
				{Name: "flavor", Label: "Flavor", Type: "select", Required: true, Options: []string{"fast", "safe"}},
				{Name: "notes", Label: "Notes", Type: "textarea"},
			},
		},
	}
	ab, err := json.Marshal(askRes)
	if err != nil {
		t.Fatalf("marshal ask/diff InvokeResult: %v", err)
	}
	var gotAsk InvokeResult
	if err := json.Unmarshal(ab, &gotAsk); err != nil || gotAsk.ApprovalRequest == nil || gotAsk.ApprovalRequest.PreviewDiff == "" || gotAsk.AskUserRequest == nil || len(gotAsk.AskUserRequest.Questions) != 2 {
		t.Fatalf("ask/diff round-trip failed: %+v err=%v", gotAsk, err)
	}
	swParams := InvokeParams{
		Action: "list_skills",
		Switches: &CapabilitySwitches{
			Skills: map[string]CapabilitySwitch{"lint": {Enabled: true, Config: json.RawMessage(`{"strict":true}`)}},
			MCPs:   map[string]CapabilitySwitch{"docs": {Enabled: false}},
			Hooks:  map[string]CapabilitySwitch{"guard": {Enabled: true}},
		},
	}
	sb, err := json.Marshal(swParams)
	if err != nil {
		t.Fatalf("marshal CapabilitySwitches: %v", err)
	}
	var gotSW InvokeParams
	if err := json.Unmarshal(sb, &gotSW); err != nil || gotSW.Switches == nil || !gotSW.Switches.Skills["lint"].Enabled || gotSW.Switches.MCPs["docs"].Enabled {
		t.Fatalf("CapabilitySwitches round-trip mismatch: %+v err=%v", gotSW, err)
	}
}

func TestBackgroundDirectiveBackwardCompatibilityAndRoundTrip(t *testing.T) {
	legacyResBytes, err := json.Marshal(InvokeResult{Output: "ok"})
	if err != nil {
		t.Fatalf("marshal legacy InvokeResult: %v", err)
	}
	if bytes.Contains(legacyResBytes, []byte("background_directive")) {
		t.Fatalf("expected omitempty on nil background_directive, got %s", string(legacyResBytes))
	}

	dirRes := InvokeResult{
		Output: "background directive",
		BackgroundDirective: &BackgroundDirective{
			Action:      BackgroundActionStart,
			Command:     "go test ./...",
			Shell:       "powershell",
			CWD:         `C:\work\proj`,
			Description: "运行测试",
			JobID:       "job-1",
			Offset:      42,
			MaxBytes:    8192,
			WaitSec:     5,
		},
	}
	b, err := json.Marshal(dirRes)
	if err != nil {
		t.Fatalf("marshal BackgroundDirective InvokeResult: %v", err)
	}
	var got InvokeResult
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatalf("unmarshal BackgroundDirective InvokeResult: %v", err)
	}
	if got.BackgroundDirective == nil ||
		got.BackgroundDirective.Action != BackgroundActionStart ||
		got.BackgroundDirective.Command != "go test ./..." ||
		got.BackgroundDirective.Shell != "powershell" ||
		got.BackgroundDirective.CWD != `C:\work\proj` ||
		got.BackgroundDirective.Description != "运行测试" ||
		got.BackgroundDirective.JobID != "job-1" ||
		got.BackgroundDirective.Offset != 42 ||
		got.BackgroundDirective.MaxBytes != 8192 ||
		got.BackgroundDirective.WaitSec != 5 {
		t.Fatalf("BackgroundDirective round-trip mismatch: %+v", got.BackgroundDirective)
	}

	// The new directive must not be treated as a reserved invoke action.
	for _, action := range []string{BackgroundActionStart, BackgroundActionOutput, BackgroundActionStop, BackgroundActionList} {
		if IsReservedAction(action) {
			t.Fatalf("background action %q must not be a reserved invoke action", action)
		}
	}
}

func TestReservedActionRoleMapAndContextConfigOverrideWireShape(t *testing.T) {
	if !IsReservedAction(ActionRecordTurn) {
		t.Fatalf("expected %q to be a reserved action", ActionRecordTurn)
	}

	roleCases := []struct {
		action string
		role   string
	}{
		{ActionContextAssemble, RoleContext},
		{ActionContextCommit, RoleContext},
		{ActionContextOverflow, RoleContext},
		{ActionContextDelete, RoleContext},
		{ActionContextCompact, RoleContext},
		{ActionHookExecute, RoleHook},
		{ActionMountsDescribe, RoleMount},
		{ActionPresetList, RolePreset},
		{ActionPresetGet, RolePreset},
		{ActionPresetCreate, RolePreset},
		{ActionPresetUpdate, RolePreset},
		{ActionPresetDelete, RolePreset},
		{ActionSubagentEvent, RoleSubagent},
		{ActionRecordTurn, RoleRecorder},
		{ActionSessionDelete, RoleSessionStore},
		// Any plugin may handle config updates and ordinary tool actions.
		{ActionUpdateConfig, ""},
		{"ordinary_tool", ""},
	}
	for _, tc := range roleCases {
		if got := RoleForReservedAction(tc.action); got != tc.role {
			t.Fatalf("RoleForReservedAction(%q) = %q, want %q", tc.action, got, tc.role)
		}
	}

	// Shared per-session context config override keeps its canonical wire JSON keys.
	maxTurns := 12
	maxChars := 4096
	sumChars := 180
	keepTurns := 3
	mode := "rolling"
	raw, err := json.Marshal(ContextConfigOverride{
		SummaryTargetChars: &sumChars,
		KeepRecentTurns:    &keepTurns,
		WindowMode:         &mode,
		MaxRecentTurns:     &maxTurns,
		MaxContextChars:    &maxChars,
	})
	if err != nil {
		t.Fatalf("marshal ContextConfigOverride: %v", err)
	}
	for _, key := range []string{"summary_target_chars", "keep_recent_turns", "window_mode", "max_recent_turns", "max_context_chars"} {
		if !bytes.Contains(raw, []byte(`"`+key+`"`)) {
			t.Fatalf("ContextConfigOverride JSON missing canonical key %q: %s", key, string(raw))
		}
	}
	var got ContextConfigOverride
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatalf("unmarshal ContextConfigOverride: %v", err)
	}
	if got.SummaryTargetChars == nil || *got.SummaryTargetChars != sumChars ||
		got.KeepRecentTurns == nil || *got.KeepRecentTurns != keepTurns ||
		got.WindowMode == nil || *got.WindowMode != mode ||
		got.MaxRecentTurns == nil || *got.MaxRecentTurns != maxTurns ||
		got.MaxContextChars == nil || *got.MaxContextChars != maxChars {
		t.Fatalf("ContextConfigOverride round-trip mismatch: %+v", got)
	}
	empty, err := json.Marshal(ContextConfigOverride{})
	if err != nil {
		t.Fatalf("marshal empty ContextConfigOverride: %v", err)
	}
	if string(empty) != "{}" {
		t.Fatalf("empty ContextConfigOverride should marshal to {}, got %s", string(empty))
	}
}
