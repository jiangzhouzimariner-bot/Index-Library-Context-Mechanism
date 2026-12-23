// Package ipc defines the immutable JSON-RPC 2.0 over NDJSON stdio contract
// shared between the CraftAny microkernel base and external plugins.
package ipc

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
)

// JSONRPCVersion is the required JSON-RPC protocol version string.
const JSONRPCVersion = "2.0"

// Strictly fixed 4 plugin lifecycle methods. Adding or removing methods is prohibited.
const (
	MethodManifest = "manifest"
	MethodHealth   = "health"
	MethodInvoke   = "invoke"
	MethodShutdown = "shutdown"
)

// Built-in plugin role constants declared in ManifestResult.Roles.
const (
	RoleContext = "context"
	RoleTools   = "tools"
	RoleHook    = "hook"
	// RoleSubagent marks an orchestrator plugin whose tools are excluded from every spawned
	// subagent toolset (depth = 1) and which may expose child-facing tools via ManifestResult.SubagentTools.
	RoleSubagent = "subagent"
	// RoleRecorder marks a plugin that receives per-turn records from the kernel.
	// Recorder plugins may declare no tools and no other role.
	RoleRecorder = "recorder"
	// RoleMount marks a plugin that exposes dynamic runtime mount sections (for example
	// mounted skills or MCP servers) via ActionMountsDescribe. The kernel composes
	// prompt/tail sections generically and never knows the plugin's tool names.
	RoleMount = "mount"
	// RolePreset marks the plugin that owns preset storage, validation and CRUD actions.
	// The kernel resolves the active preset-role plugin dynamically and never embeds preset
	// storage or a plugin name.
	RolePreset = "preset"
	// RoleSessionStore marks a plugin that owns session-scoped runtime data (for example
	// traces/usage) and can purge one session through ActionSessionDelete.
	RoleSessionStore = "session_store"
)

// SubagentToolSpec describes a tool that a subagent-role plugin exposes ONLY to spawned child
// subagents (never to the parent session). Gate declares the kernel policy condition required
// before the tool is injected into a child turn; the kernel never knows tool names itself.
type SubagentToolSpec struct {
	ToolSpec
	Gate string `json:"gate,omitempty"`
}

// Canonical SubagentToolSpec.Gate values.
const (
	// SubagentToolGateAlways exposes the tool to every spawned subagent.
	SubagentToolGateAlways = ""
	// SubagentToolGateWorkflow exposes the tool only when the subagent is bound to a
	// plugin-owned workflow (SubagentDirective.WorkflowID is non-empty).
	SubagentToolGateWorkflow = "workflow"
	// SubagentToolGatePeer exposes the tool only when peer communication is enabled by preset policy.
	SubagentToolGatePeer = "peer"
)

// Optional RiskLevel values declared on ToolSpec for pre-flight base protection.
const (
	RiskRead     = "read"
	RiskWrite    = "write"
	RiskExec     = "exec"
	RiskExternal = "external"
)

// Canonical ApprovalGrant Scope values.
const (
	ApprovalScopeOnce    = "once"
	ApprovalScopeSession = "session"
)

// Reserved generic invoke actions routed through the standard MethodInvoke channel.
const (
	ActionUpdateConfig    = "__ca_update_config"
	ActionContextAssemble = "__ca_context_assemble"
	ActionContextCommit   = "__ca_context_commit"
	ActionContextOverflow = "__ca_context_overflow"
	ActionContextDelete   = "__ca_context_delete"
	ActionContextCompact  = "__ca_context_compact"
	ActionRecordTurn      = "__ca_record_turn"
	ActionHookExecute     = "__ca_hook_execute"
	ActionMountsDescribe  = "__ca_mounts_describe"
	ActionSubagentEvent   = "__ca_subagent_event"
	// ActionSessionDelete asks a RoleSessionStore plugin to drop all data keyed by one session.
	ActionSessionDelete = "__ca_session_delete"
	// Reserved preset-store actions routed through the standard MethodInvoke channel
	// to the active RolePreset plugin.
	ActionPresetList   = "__ca_preset_list"
	ActionPresetGet    = "__ca_preset_get"
	ActionPresetCreate = "__ca_preset_create"
	ActionPresetUpdate = "__ca_preset_update"
	ActionPresetDelete = "__ca_preset_delete"
)

// Preset kinds carried by PresetInvokePayload.Kind.
const (
	PresetKindMain = "main"
)

// SessionDeletePayload is the canonical payload for ActionSessionDelete.
type SessionDeletePayload struct {
	SessionID string `json:"session_id"`
}

// PresetInvokePayload is the generic request payload for reserved preset-store actions.
// Preset carries the raw client JSON so the preset-role plugin performs strict validation.
type PresetInvokePayload struct {
	Kind     string          `json:"kind,omitempty"`
	PresetID string          `json:"preset_id,omitempty"`
	Resolve  bool            `json:"resolve,omitempty"`
	Preset   json.RawMessage `json:"preset,omitempty"`
}

// Declarative background-job directive actions returned in InvokeResult.BackgroundDirective.
// The kernel owns the job registry and process lifecycle; tool plugins only validate
// inputs and express what the kernel should do.
const (
	BackgroundActionStart  = "start"
	BackgroundActionOutput = "output"
	BackgroundActionStop   = "stop"
	BackgroundActionList   = "list"
)

// Declarative subagent directive actions returned in InvokeResult.SubagentDirective.
const (
	SubagentActionSpawn        = "spawn"
	SubagentActionStatus       = "status"
	SubagentActionStop         = "stop"
	SubagentActionCancel       = "cancel"
	SubagentActionList         = "list"
	SubagentActionMessage      = "message"
	SubagentActionUpdate       = "update"
	SubagentActionSubmitStep   = "submit_step"
	SubagentActionReportParent = "report_parent"
	SubagentActionPeerMessage  = "peer_message"
)

// Standard JSON-RPC 2.0 error codes.
const (
	CodeParseError     = -32700
	CodeInvalidRequest = -32600
	CodeMethodNotFound = -32601
	CodeInvalidParams  = -32602
	CodeInternalError  = -32603
)

// IsLifecycleMethod reports whether method is one of the 4 allowed IPC methods.
func IsLifecycleMethod(method string) bool {
	switch method {
	case MethodManifest, MethodHealth, MethodInvoke, MethodShutdown:
		return true
	default:
		return false
	}
}

// IsContextAction reports whether action is one of the reserved context engine actions.
func IsContextAction(action string) bool {
	switch action {
	case ActionContextAssemble, ActionContextCommit, ActionContextOverflow, ActionContextDelete, ActionContextCompact:
		return true
	default:
		return false
	}
}

// IsPresetAction reports whether action is one of the reserved preset-store actions.
func IsPresetAction(action string) bool {
	switch action {
	case ActionPresetList, ActionPresetGet, ActionPresetCreate, ActionPresetUpdate, ActionPresetDelete:
		return true
	default:
		return false
	}
}

// IsReservedAction reports whether action is a microkernel-reserved invoke action.
func IsReservedAction(action string) bool {
	return action == ActionUpdateConfig ||
		IsContextAction(action) ||
		action == ActionHookExecute ||
		action == ActionMountsDescribe ||
		action == ActionSubagentEvent ||
		action == ActionRecordTurn ||
		action == ActionSessionDelete ||
		IsPresetAction(action)
}

// RoleForReservedAction returns the plugin role required to handle a reserved action.
// It returns "" for non-reserved actions and for ActionUpdateConfig, which any plugin may handle.
func RoleForReservedAction(action string) string {
	switch {
	case IsContextAction(action):
		return RoleContext
	case IsPresetAction(action):
		return RolePreset
	case action == ActionHookExecute:
		return RoleHook
	case action == ActionMountsDescribe:
		return RoleMount
	case action == ActionSubagentEvent:
		return RoleSubagent
	case action == ActionRecordTurn:
		return RoleRecorder
	case action == ActionSessionDelete:
		return RoleSessionStore
	default:
		return ""
	}
}

// Request represents a JSON-RPC 2.0 request frame.
type Request struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      any             `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

// Response represents a JSON-RPC 2.0 response frame.
type Response struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      any             `json:"id"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *RPCError       `json:"error,omitempty"`
}

// RPCError represents a JSON-RPC 2.0 error object.
type RPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    any    `json:"data,omitempty"`
}

func (e *RPCError) Error() string {
	if e == nil {
		return ""
	}
	return fmt.Sprintf("rpc error (%d): %s", e.Code, e.Message)
}

// ToolSpec describes a single capability/tool exposed by a plugin.
type ToolSpec struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	RiskLevel   string          `json:"risk_level,omitempty"`
	InputSchema json.RawMessage `json:"input_schema,omitempty"`
	// PathKeys lists argument field names that carry file or directory paths
	// (for example ["path"] or ["src","dst"]). The kernel uses this generic
	// manifest metadata for write-overlap claims and checkpoint tracking and
	// never hardcodes concrete tool argument schemas.
	PathKeys []string `json:"path_keys,omitempty"`
	// TimeoutArg optionally names the JSON argument that carries a model-chosen
	// per-call timeout in seconds. MaxTimeoutSec is the host safety ceiling for
	// that argument (0 means the kernel default safety ceiling).
	TimeoutArg    string `json:"timeout_arg,omitempty"`
	MaxTimeoutSec int    `json:"max_timeout_sec,omitempty"`
	// ApprovalActions maps approval action names to the scope-key prefixes that
	// this tool may request for that action. The kernel validates plugin
	// ApprovalRequests against this manifest metadata instead of hardcoding
	// plugin-specific action or scope names.
	ApprovalActions map[string][]string `json:"approval_actions,omitempty"`
}

// PermissionSnapshot captures the active unified permission state injected into every tool invoke.
type PermissionSnapshot struct {
	WriteLevel    int      `json:"write_level"`
	TempDir       string   `json:"temp_dir,omitempty"`
	WorkspaceDir  string   `json:"workspace_dir,omitempty"`
	DeniedPaths   []string `json:"denied_paths,omitempty"`
	ReadOnlyPaths []string `json:"read_only_paths,omitempty"`
	SessionGrants []string `json:"session_grants,omitempty"`
	// AllowAgentModelSecrets mirrors the active preset switch that permits the agent (CA)
	// to write provider credentials through the model-configuration plugin. Default false.
	AllowAgentModelSecrets bool `json:"allow_agent_model_secrets,omitempty"`
	// SandboxEnabled requests OS-level AppContainer isolation for shell processes.
	SandboxEnabled bool `json:"sandbox_enabled,omitempty"`
	// SandboxNetwork allows outbound network access inside the sandbox (default false).
	SandboxNetwork bool `json:"sandbox_network,omitempty"`
	// WriteRoots optionally narrows where writes are allowed (for example a subagent's
	// subworkspace + temp dir). Empty preserves normal 4-tier behavior; when non-empty,
	// writes outside every listed canonical root are denied even at tier 4.
	WriteRoots []string `json:"write_roots,omitempty"`
}

// ApprovalGrant represents an explicit user authorization attached when retrying a suspended invoke.
type ApprovalGrant struct {
	RequestID string `json:"request_id,omitempty"`
	Scope     string `json:"scope,omitempty"`
	Approved  bool   `json:"approved"`
	// ScopeMode records the user's chosen persistence scope for this approval:
	// "once" (仅本次) or "session" (本会话同类). It is consumed by the server /
	// harness and is not a substitute for Scope, which plugins compare against
	// their computed scope key.
	ScopeMode string `json:"scope_mode,omitempty"`
}

// ApprovalRequest is returned by a plugin (without performing side effects) when user confirmation is needed.
type ApprovalRequest struct {
	Action      string `json:"action,omitempty"`
	Title       string `json:"title,omitempty"`
	Target      string `json:"target,omitempty"`
	Reason      string `json:"reason,omitempty"`
	ScopeKey    string `json:"scope_key,omitempty"`
	IsShell     bool   `json:"is_shell,omitempty"`
	PreviewDiff string `json:"preview_diff,omitempty"`
	// ApprovalID is a server-issued opaque handle bound to the exact plugin,
	// action, scope and payload. Clients must return it in ApprovalGrant.RequestID
	// on the approved retry; client-forged grants without a pending server handle
	// are rejected. Plugins never generate this field.
	ApprovalID string `json:"approval_id,omitempty"`
}

// AskUserField defines a single interactive form input requested from the user.
type AskUserField struct {
	Name        string   `json:"name"`
	Label       string   `json:"label"`
	Type        string   `json:"type,omitempty"`
	Required    bool     `json:"required,omitempty"`
	Placeholder string   `json:"placeholder,omitempty"`
	Default     any      `json:"default,omitempty"`
	Options     []string `json:"options,omitempty"`
}

// AskUserRequest is returned declaratively when a tool prompts the user with an interactive form.
type AskUserRequest struct {
	Title       string         `json:"title,omitempty"`
	Description string         `json:"description,omitempty"`
	Questions   []AskUserField `json:"questions"`
}

// SubagentDirective is returned declaratively by a subagent plugin inside InvokeResult
// so the base Harness orchestrates isolated asynchronous child sessions without adding
// a fifth lifecycle method or bidirectional stdio callbacks.
//
// WorkflowID binds a child subagent to a plugin-owned multi-step workflow. The kernel
// treats the binding as opaque: it stores WorkflowID, forwards lifecycle events to the
// orchestrator plugin via ActionSubagentEvent, and applies the orchestrator's generic
// SubagentWorkflowDecision without knowing any plugin-specific semantics.
type SubagentDirective struct {
	Action            string   `json:"action"`
	SubagentID        string   `json:"subagent_id,omitempty"`
	Task              string   `json:"task,omitempty"`
	SystemPrompt      string   `json:"system_prompt,omitempty"`
	WriteLevel        int      `json:"write_level,omitempty"`
	Model             string   `json:"model,omitempty"`
	TimeoutSec        int      `json:"timeout_sec,omitempty"`
	MaxTurns          int      `json:"max_turns,omitempty"`
	MaxConcurrent     int      `json:"max_concurrent,omitempty"`
	WaitSec           int      `json:"wait_sec,omitempty"`
	Message           string   `json:"message,omitempty"`
	Subtools          []string `json:"subtools,omitempty"`
	WorkflowID        string   `json:"workflow_id,omitempty"`
	WorkflowStep      int      `json:"workflow_step,omitempty"`
	WorkflowStepTitle string   `json:"workflow_step_title,omitempty"`
	Gates             []string `json:"gates,omitempty"`
	WorkspaceDir      string   `json:"workspace_dir,omitempty"`
	Subworkspace      string   `json:"subworkspace,omitempty"`
	TargetSubagentID  string   `json:"target_subagent_id,omitempty"`
}

// SubagentEvent is the payload the kernel sends to an orchestrator plugin via
// ActionSubagentEvent when a workflow-bound child reaches a lifecycle event.
type SubagentEvent struct {
	Event      string `json:"event"` // step_submitted | blocked | error | canceled
	SubagentID string `json:"subagent_id,omitempty"`
	WorkflowID string `json:"workflow_id,omitempty"`
	StepIndex  int    `json:"step_index,omitempty"`
	StepTitle  string `json:"step_title,omitempty"`
	Summary    string `json:"summary,omitempty"`
	Error      string `json:"error,omitempty"`
}

// Canonical SubagentEvent.Event values.
const (
	SubagentEventStepSubmitted = "step_submitted"
	SubagentEventBlocked       = "blocked"
	SubagentEventError         = "error"
	SubagentEventCanceled      = "canceled"
	// SubagentEventUpdateRejected tells an orchestrator plugin that a hot update
	// directive it emitted (for example edit_workflow) was rejected by the kernel,
	// so it can roll back any state it mutated while building the directive.
	SubagentEventUpdateRejected = "update_rejected"
)

// SubagentWorkflowDecision is the generic response returned in InvokeResult.SubagentWorkflow
// by an orchestrator plugin handling ActionSubagentEvent.
type SubagentWorkflowDecision struct {
	Decision     string   `json:"decision"` // continue | complete | abort
	Task         string   `json:"task,omitempty"`
	StepIndex    int      `json:"step_index,omitempty"`
	StepTitle    string   `json:"step_title,omitempty"`
	SystemPrompt string   `json:"system_prompt,omitempty"`
	WriteLevel   int      `json:"write_level,omitempty"`
	Subworkspace string   `json:"subworkspace,omitempty"`
	Subtools     []string `json:"subtools,omitempty"`
	MaxTurns     int      `json:"max_turns,omitempty"`
	Result       string   `json:"result,omitempty"`
	Reason       string   `json:"reason,omitempty"`
}

// MountSection describes one generic runtime mount section returned by a mount-role
// plugin via ActionMountsDescribe. The kernel renders it into the frozen system prompt
// and ephemeral runtime tail without knowing what the section represents.
type MountSection struct {
	ID           string      `json:"id"`
	Title        string      `json:"title"`
	Instructions string      `json:"instructions,omitempty"`
	Items        []MountItem `json:"items,omitempty"`
}

// MountItem is one entry inside a MountSection.
type MountItem struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Meta        string `json:"meta,omitempty"`
}

// BackgroundDirective is returned in InvokeResult.BackgroundDirective by tools that
// delegate detached background job lifecycle operations to the kernel job manager.
// Jobs run in their own process group and are not tied to a turn or session stop.
type BackgroundDirective struct {
	Action      string `json:"action"`
	Command     string `json:"command,omitempty"`
	Shell       string `json:"shell,omitempty"`
	CWD         string `json:"cwd,omitempty"`
	Description string `json:"description,omitempty"`
	TimeoutSec  int    `json:"timeout_sec,omitempty"`
	JobID       string `json:"job_id,omitempty"`
	// Offset < 0 reads output produced since the previous incremental read;
	// >= 0 reads from that byte offset. Omitted means 0 (start of output).
	Offset   int64 `json:"offset,omitempty"`
	MaxBytes int   `json:"max_bytes,omitempty"`
	WaitSec  int   `json:"wait_sec,omitempty"`
}

// CapabilitySwitch holds an optional per-item enable toggle and config snippet from the active session preset.
type CapabilitySwitch struct {
	Enabled bool            `json:"enabled"`
	Config  json.RawMessage `json:"config,omitempty"`
}

// CapabilitySwitches propagates active preset switches for Bundles, Skills, MCPs, and Hooks cleanly per invoke.
type CapabilitySwitches struct {
	Bundles map[string]CapabilitySwitch `json:"bundles,omitempty"`
	Skills  map[string]CapabilitySwitch `json:"skills,omitempty"`
	MCPs    map[string]CapabilitySwitch `json:"mcps,omitempty"`
	Hooks   map[string]CapabilitySwitch `json:"hooks,omitempty"`
}

// Plugin origin/group metadata constants. Installation source (builtin_plugins/ vs plugins/)
// is authoritative; plugin display names are never used to infer trust or group membership.
const (
	OriginBuiltin  = "builtin"
	OriginExternal = "external"
	GroupAbility   = "ability"
)

// ManifestResult is the payload returned by the "manifest" lifecycle method.
type ManifestResult struct {
	Name        string          `json:"name"`
	Version     string          `json:"version"`
	Description string          `json:"description"`
	Tools       []ToolSpec      `json:"tools"`
	Roles       []string        `json:"roles,omitempty"`
	UISchema    json.RawMessage `json:"ui_schema,omitempty"`
	// Origin reports the installation source ("builtin" / "external") when annotated by the kernel.
	Origin string `json:"origin,omitempty"`
	// Group optionally reports the package aggregation group (for example "ability").
	Group string `json:"group,omitempty"`
	// SubagentTools are child-facing tools exposed only to spawned subagents (subagent-role plugins).
	SubagentTools []SubagentToolSpec `json:"subagent_tools,omitempty"`
	// ContextModes lists the context policy modes this context-role plugin can serve
	// (e.g. "classic", "index"). The kernel routes by capability, never by plugin name.
	ContextModes []string `json:"context_modes,omitempty"`
	// ContextCapabilities declares optional context-engine capabilities (e.g. "compact").
	// The kernel routes generic commands by capability, never by plugin name.
	ContextCapabilities []string `json:"context_capabilities,omitempty"`
}

// HasRole reports whether the manifest declares the given plugin role.
func (m ManifestResult) HasRole(role string) bool {
	target := strings.TrimSpace(role)
	if target == "" {
		return false
	}
	for _, r := range m.Roles {
		if strings.EqualFold(strings.TrimSpace(r), target) {
			return true
		}
	}
	return false
}

// HasContextMode reports whether the manifest declares support for the given context mode.
func (m ManifestResult) HasContextMode(mode string) bool {
	target := strings.TrimSpace(mode)
	if target == "" {
		return false
	}
	for _, c := range m.ContextModes {
		if strings.EqualFold(strings.TrimSpace(c), target) {
			return true
		}
	}
	return false
}

// HasContextCapability reports whether the manifest declares the given context capability.
func (m ManifestResult) HasContextCapability(capability string) bool {
	target := strings.TrimSpace(capability)
	if target == "" {
		return false
	}
	for _, c := range m.ContextCapabilities {
		if strings.EqualFold(strings.TrimSpace(c), target) {
			return true
		}
	}
	return false
}

// HealthResult is the payload returned by the "health" lifecycle method.
type HealthResult struct {
	Status string `json:"status"`
	// MigrationError is an optional non-fatal legacy-store migration failure report.
	MigrationError string `json:"migration_error,omitempty"`
	// Warnings reports non-fatal degraded conditions (for example skipped corrupt data files).
	Warnings []string `json:"warnings,omitempty"`
}

// HealthStatusOK is the canonical healthy status value.
const HealthStatusOK = "ok"

// InvokeParams is the input parameter structure for the "invoke" lifecycle method.
type InvokeParams struct {
	Action        string              `json:"action"`
	Payload       json.RawMessage     `json:"payload,omitempty"`
	ContextID     string              `json:"context_id,omitempty"`
	Policy        *PermissionSnapshot `json:"policy,omitempty"`
	ApprovalGrant *ApprovalGrant      `json:"approval_grant,omitempty"`
	Switches      *CapabilitySwitches `json:"switches,omitempty"`
	// ActiveModelAlias is the alias of the model currently serving the calling session.
	// Plugins that mutate model configuration must refuse to touch this alias.
	ActiveModelAlias string `json:"active_model_alias,omitempty"`
	// LoadedPlugins enumerates every loaded plugin (name / roles / context modes /
	// capabilities / active context flag) so plugin UIs never need hardcoded plugin names.
	LoadedPlugins []PluginInfo `json:"loaded_plugins,omitempty"`
	// SessionPresetID is the id of the preset bound to the calling session (empty when unbound).
	SessionPresetID string `json:"session_preset_id,omitempty"`
	// BoundPreset is the raw JSON of the session's bound preset, so a plugin UI can act on it
	// (for example switching policy.context.mode) without extra round trips.
	BoundPreset json.RawMessage `json:"bound_preset,omitempty"`
	// ActiveModelContextLimit is the configured context window of the session's active model (0 when unknown).
	ActiveModelContextLimit int `json:"active_model_context_limit,omitempty"`
	// PromptFootprint carries generic kernel-computed byte/char/estimated-token sizes
	// of the session's static prompt envelope (system prompt + tools) plus latest usage.
	PromptFootprint *PromptFootprint `json:"prompt_footprint,omitempty"`
}

// PresetBundleConfig returns the per-preset config stored for pluginName in the
// bound preset's tools.bundles map, if any. It is read-only and generic: plugins
// use it to overlay preset-scoped settings on top of process defaults.
func (p InvokeParams) PresetBundleConfig(pluginName string) json.RawMessage {
	pluginName = strings.TrimSpace(pluginName)
	if pluginName == "" {
		return nil
	}
	if p.Switches != nil && len(p.Switches.Bundles) > 0 {
		for k, v := range p.Switches.Bundles {
			if strings.EqualFold(strings.TrimSpace(k), pluginName) && len(v.Config) > 0 {
				return v.Config
			}
		}
	}
	if len(p.BoundPreset) == 0 {
		return nil
	}
	var doc struct {
		Tools struct {
			Bundles map[string]struct {
				Enabled bool            `json:"enabled"`
				Config  json.RawMessage `json:"config,omitempty"`
			} `json:"bundles,omitempty"`
		} `json:"tools"`
	}
	if err := json.Unmarshal(p.BoundPreset, &doc); err != nil {
		return nil
	}
	for k, v := range doc.Tools.Bundles {
		if strings.EqualFold(strings.TrimSpace(k), pluginName) && len(v.Config) > 0 {
			return v.Config
		}
	}
	return nil
}

// PromptFootprint reports generic static-envelope byte/char/estimated-token sizes
// observed by the kernel for a session (system prompt and tool schemas).
// The kernel never interprets plugin-internal context segments. Hosts may
// additionally populate SystemPrompt and Tools with the exact frozen text/JSON so
// context plugins can pass the full model-visible prefix to helper models.
type PromptFootprint struct {
	SystemPromptChars     int `json:"system_prompt_chars,omitempty"`
	SystemPromptBytes     int `json:"system_prompt_bytes,omitempty"`
	SystemPromptEstTokens int `json:"system_prompt_est_tokens,omitempty"`
	ToolsChars            int `json:"tools_chars,omitempty"`
	ToolsBytes            int `json:"tools_bytes,omitempty"`
	ToolsEstTokens        int `json:"tools_est_tokens,omitempty"`
	ToolCount             int `json:"tool_count,omitempty"`
	LastPromptTokens      int `json:"last_prompt_tokens,omitempty"`
	LastCachedTokens      int `json:"last_cached_tokens,omitempty"`
	// SystemPrompt optionally carries the exact frozen system prompt text.
	SystemPrompt string `json:"system_prompt,omitempty"`
	// Tools optionally carries the exact frozen tool definitions JSON array.
	Tools json.RawMessage `json:"tools,omitempty"`
}

// ModelSecret hands one provider credential to the kernel-managed encrypted secret table.
// The kernel stores it and strips this field before the result reaches any caller, so the
// value never appears in tool output, logs, traces, or persisted conversation state.
type ModelSecret struct {
	Ref   string `json:"ref"`
	Value string `json:"value,omitempty"`
	Clear bool   `json:"clear,omitempty"`
}

// PluginInfo is a generic description of one loaded plugin handed to plugin invokes.
// It lets any plugin UI enumerate loaded plugins (for example context engines and their
// capabilities) without the kernel naming any specific plugin.
type PluginInfo struct {
	Name                string   `json:"name"`
	Source              string   `json:"source,omitempty"`
	Origin              string   `json:"origin,omitempty"`
	Group               string   `json:"group,omitempty"`
	Roles               []string `json:"roles,omitempty"`
	ContextModes        []string `json:"context_modes,omitempty"`
	ContextCapabilities []string `json:"context_capabilities,omitempty"`
	ActiveContext       bool     `json:"active_context,omitempty"`
}

// InvokeResult is the response payload returned by the "invoke" lifecycle method.
type InvokeResult struct {
	Output            string             `json:"output"`
	IsError           bool               `json:"is_error,omitempty"`
	Ephemeral         bool               `json:"ephemeral,omitempty"`
	DiffAdded         int                `json:"diff_added,omitempty"`
	DiffDeleted       int                `json:"diff_deleted,omitempty"`
	ShellOnly         bool               `json:"shell_only,omitempty"`
	ApprovalRequest   *ApprovalRequest   `json:"approval_request,omitempty"`
	AskUserRequest    *AskUserRequest    `json:"ask_user_request,omitempty"`
	SubagentDirective *SubagentDirective `json:"subagent_directive,omitempty"`
	// BackgroundDirective delegates detached background job operations to the kernel job manager.
	BackgroundDirective *BackgroundDirective `json:"background_directive,omitempty"`
	// Mounts carries generic runtime mount sections from ActionMountsDescribe.
	Mounts []MountSection `json:"mounts,omitempty"`
	// SubagentWorkflow carries an orchestrator plugin's generic workflow decision
	// returned from ActionSubagentEvent.
	SubagentWorkflow *SubagentWorkflowDecision `json:"subagent_workflow,omitempty"`
	// ModelSecret is consumed and cleared by the kernel; it is never forwarded to callers.
	ModelSecret *ModelSecret `json:"model_secret,omitempty"`
	PrefixEpoch int          `json:"prefix_epoch,omitempty"`
}

// ContextAssembleResult is the canonical structured payload returned in InvokeResult.Output
// for ActionContextAssemble. PrefixEpoch is optional (defaults to 0 for legacy/3rd-party plugins)
// and monotonically advances whenever the context plugin rebuilds its resident prefix from scratch.
type ContextAssembleResult struct {
	Messages    json.RawMessage `json:"messages"`
	PrefixEpoch int             `json:"prefix_epoch,omitempty"`
}

// ContextConfigOverride is the canonical per-session context policy override carried in
// context action payloads. It lets the kernel vary policy per session without mutating
// global plugin configuration across concurrent sessions.
type ContextConfigOverride struct {
	SummaryTargetChars *int    `json:"summary_target_chars,omitempty"`
	KeepRecentTurns    *int    `json:"keep_recent_turns,omitempty"`
	WindowMode         *string `json:"window_mode,omitempty"`
	MaxRecentTurns     *int    `json:"max_recent_turns,omitempty"`
	MaxContextChars    *int    `json:"max_context_chars,omitempty"`
	// SummaryModel optionally selects a dedicated model alias for helper-model
	// summarization/compaction; empty keeps the session's active model.
	SummaryModel *string `json:"summary_model,omitempty"`
}

// ShutdownResult is the acknowledgement payload returned by the "shutdown" lifecycle method.
type ShutdownResult struct {
	OK bool `json:"ok"`
}

// NewRequest builds a validated JSON-RPC 2.0 Request for one of the 4 lifecycle methods.
func NewRequest(id any, method string, params any) (Request, error) {
	if !IsLifecycleMethod(method) {
		return Request{}, fmt.Errorf("ipc: unsupported lifecycle method %q", method)
	}
	var raw json.RawMessage
	if params != nil {
		b, err := json.Marshal(params)
		if err != nil {
			return Request{}, fmt.Errorf("ipc: marshal params: %w", err)
		}
		raw = b
	}
	return Request{
		JSONRPC: JSONRPCVersion,
		ID:      id,
		Method:  method,
		Params:  raw,
	}, nil
}

// NewResponse constructs a successful JSON-RPC 2.0 Response.
func NewResponse(id any, result any) (Response, error) {
	b, err := json.Marshal(result)
	if err != nil {
		return Response{}, fmt.Errorf("ipc: marshal result: %w", err)
	}
	return Response{
		JSONRPC: JSONRPCVersion,
		ID:      id,
		Result:  b,
	}, nil
}

// NewErrorResponse constructs a failed JSON-RPC 2.0 Response.
func NewErrorResponse(id any, code int, message string) Response {
	return Response{
		JSONRPC: JSONRPCVersion,
		ID:      id,
		Error: &RPCError{
			Code:    code,
			Message: message,
		},
	}
}

// EncodeNDJSON serializes msg as a single compact JSON line ending in '\n'.
// Note: json.Marshal automatically escapes string newlines as \n, guaranteeing single-line NDJSON.
func EncodeNDJSON(msg any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(msg); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// DecodeResponse parses and validates a single NDJSON response line.
func DecodeResponse(line []byte) (Response, error) {
	trimmed := bytes.TrimSpace(line)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return Response{}, errors.New("ipc: non-object frame")
	}
	var resp Response
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	if err := dec.Decode(&resp); err != nil {
		return Response{}, err
	}
	if resp.JSONRPC != JSONRPCVersion {
		return Response{}, fmt.Errorf("ipc: invalid jsonrpc version %q", resp.JSONRPC)
	}
	if resp.ID == nil {
		return Response{}, errors.New("ipc: response missing id")
	}
	if len(resp.Result) == 0 && resp.Error == nil {
		return Response{}, errors.New("ipc: response missing both result and error")
	}
	return resp, nil
}

// DecodeRequest parses and validates a single NDJSON request line.
func DecodeRequest(line []byte) (Request, error) {
	trimmed := bytes.TrimSpace(line)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return Request{}, errors.New("ipc: non-object frame")
	}
	var req Request
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	if err := dec.Decode(&req); err != nil {
		return Request{}, err
	}
	if req.JSONRPC != JSONRPCVersion {
		return Request{}, fmt.Errorf("ipc: invalid jsonrpc version %q", req.JSONRPC)
	}
	if req.Method == "" {
		return Request{}, errors.New("ipc: request missing method")
	}
	return req, nil
}

// NormalizeID converts a JSON-RPC ID (uint64, int, float64, json.Number, string) into
// a canonical string key for concurrent pending-request correlation.
func NormalizeID(id any) (string, bool) {
	switch v := id.(type) {
	case nil:
		return "", false
	case string:
		if v == "" {
			return "", false
		}
		return "s:" + v, true
	case json.Number:
		if i, err := v.Int64(); err == nil {
			return "n:" + strconv.FormatInt(i, 10), true
		}
		if u, err := strconv.ParseUint(v.String(), 10, 64); err == nil {
			return "n:" + strconv.FormatUint(u, 10), true
		}
		return "n:" + v.String(), true
	case uint64:
		return "n:" + strconv.FormatUint(v, 10), true
	case int64:
		return "n:" + strconv.FormatInt(v, 10), true
	case int:
		return "n:" + strconv.Itoa(v), true
	case float64:
		if v == float64(int64(v)) {
			return "n:" + strconv.FormatInt(int64(v), 10), true
		}
		return "n:" + strconv.FormatFloat(v, 'f', -1, 64), true
	default:
		return "", false
	}
}
