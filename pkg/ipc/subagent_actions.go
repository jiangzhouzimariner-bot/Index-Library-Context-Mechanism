package ipc

// Extended declarative subagent directive actions exposed through the external
// DispatchSubagentCommand lifecycle surface (CLI/HTTP orchestrators).
// These complement the core SubagentAction* constants in protocol.go without
// changing the frozen JSON-RPC lifecycle contract.
const (
	SubagentActionContinue  = "continue"
	SubagentActionDelete    = "delete"
	SubagentActionArtifacts = "artifacts"
	SubagentActionContext   = "context"
	SubagentActionUsage     = "usage"
)
