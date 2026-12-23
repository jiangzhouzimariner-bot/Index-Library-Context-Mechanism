package contextindex

import (
	"encoding/json"
	"fmt"
	"strings"

	"craftany/pkg/ipc"
)

// extractPromptEnvelope recovers the host-side model-visible envelope that is
// not stored in the plugin's own context messages:
//   - exact frozen system prompt + tool definitions when the host provides them
//     through PromptFootprint (SystemPrompt / Tools);
//   - otherwise a best-effort fallback from the bound preset persona and the
//     plugin's own permanent tool declarations.
func extractPromptEnvelope(params ipc.InvokeParams) (systemPrompt, toolsText string) {
	if params.PromptFootprint != nil {
		systemPrompt = strings.TrimSpace(params.PromptFootprint.SystemPrompt)
		if len(params.PromptFootprint.Tools) > 0 && strings.TrimSpace(string(params.PromptFootprint.Tools)) != "null" {
			toolsText = strings.TrimSpace(string(params.PromptFootprint.Tools))
		}
	}
	if systemPrompt == "" && len(params.BoundPreset) > 0 && strings.TrimSpace(string(params.BoundPreset)) != "null" {
		var doc struct {
			Persona struct {
				SystemPrompt string `json:"system_prompt"`
				RoleSetting  string `json:"role_setting"`
			} `json:"persona"`
			Policy struct {
				Model struct {
					ThinkingLanguage string `json:"thinking_language"`
				} `json:"model"`
			} `json:"policy"`
		}
		if json.Unmarshal(params.BoundPreset, &doc) == nil {
			var parts []string
			if sp := strings.TrimSpace(doc.Persona.SystemPrompt); sp != "" {
				parts = append(parts, sp)
			}
			if rs := strings.TrimSpace(doc.Persona.RoleSetting); rs != "" {
				parts = append(parts, "[角色设定]\n"+rs)
			}
			if lang := strings.TrimSpace(doc.Policy.Model.ThinkingLanguage); lang != "" && !strings.EqualFold(lang, "auto") {
				parts = append(parts, "[思考语言约束]\n思考与推理过程优先使用 "+lang+"。")
			}
			systemPrompt = strings.Join(parts, "\n\n")
		}
	}
	if toolsText == "" {
		if raw, err := json.Marshal(permanentIndexTools()); err == nil {
			toolsText = string(raw)
		}
	}
	return systemPrompt, toolsText
}

// rememberPromptEnvelopeLocked persists the host envelope when a caller
// provides the exact system prompt / tool definitions, so pending summaries
// (for example after rotation or a restart) still receive the full prefix.
func rememberPromptEnvelopeLocked(st *sessionStore, params ipc.InvokeParams) bool {
	if st == nil || params.PromptFootprint == nil {
		return false
	}
	changed := false
	if sp := strings.TrimSpace(params.PromptFootprint.SystemPrompt); sp != "" && sp != st.state.HostSystemPrompt {
		st.state.HostSystemPrompt = sp
		changed = true
	}
	if len(params.PromptFootprint.Tools) > 0 {
		tools := strings.TrimSpace(string(params.PromptFootprint.Tools))
		if tools != "" && tools != "null" && tools != st.state.HostToolsText {
			st.state.HostToolsText = tools
			changed = true
		}
	}
	return changed
}

// extractPromptEnvelopeWithSessionState prefers the current invoke's exact
// envelope and falls back to the persisted host envelope from earlier invokes.
func extractPromptEnvelopeWithSessionState(st *sessionStore, params ipc.InvokeParams) (systemPrompt, toolsText string) {
	systemPrompt, toolsText = extractPromptEnvelope(params)
	if st == nil {
		return systemPrompt, toolsText
	}
	if strings.TrimSpace(systemPrompt) == "" {
		systemPrompt = strings.TrimSpace(st.state.HostSystemPrompt)
	}
	if strings.TrimSpace(toolsText) == "" {
		toolsText = strings.TrimSpace(st.state.HostToolsText)
	}
	return systemPrompt, toolsText
}

// buildTurnSummaryContextLocked assembles the complete model-visible prefix for
// targetTurnID at the moment it is summarized. The target turn's own messages
// are always emitted verbatim (including ephemeral tool outputs, recall results
// and attachment placeholders) even if the turn is already marked completed.
func buildTurnSummaryContextLocked(st *sessionStore, targetTurnID int, params ipc.InvokeParams) turnSummaryContext {
	if st == nil {
		return turnSummaryContext{}
	}
	systemPrompt, toolsText := extractPromptEnvelopeWithSessionState(st, params)
	return turnSummaryContext{
		SystemPrompt: systemPrompt,
		ToolsText:    toolsText,
		Messages:     buildModelPrefixMessagesLocked(st, targetTurnID),
	}
}

// buildModelPrefixMessagesLocked mirrors buildAssembledMessagesLocked's 4-zone
// layout, limited to context the model could see through targetTurnID, but keeps
// targetTurnID's ephemeral tool bodies intact for summarization.
func buildModelPrefixMessagesLocked(st *sessionStore, targetTurnID int) []Message {
	out := make([]Message, 0, 16)

	// Zone 1: Fixed Opening + Verbatim Anti-Hallucination Rule
	out = append(out, Message{Role: "system", Content: FixedOpeningPrompt})

	// Zone 2: L2 Library
	if st.library != nil && strings.TrimSpace(st.library.LibraryID) != "" {
		out = append(out, Message{
			Role: "system",
			Content: fmt.Sprintf(
				"[二级记忆库]\n- library_id: %s | 摘要: %s\n(如需查阅库内单轮摘要与原文线索，请调用 open_library 工具)",
				st.library.LibraryID,
				st.library.Name,
			),
		})
	}

	// Zone 3: Append-Only L1 Turn Summaries (strictly turns in (LibraryUptoTurn .. IndexedUptoTurn])
	if st.state.IndexedUptoTurn > st.state.LibraryUptoTurn {
		for tid := st.state.LibraryUptoTurn + 1; tid <= st.state.IndexedUptoTurn; tid++ {
			if tid == targetTurnID {
				continue
			}
			sr := st.summaries[tid]
			if sr == nil {
				continue
			}
			out = append(out, Message{
				Role:    "system",
				Content: fmt.Sprintf("[一级摘要 | Turn %d]\n%s", sr.TurnID, sr.Summary),
			})
		}
	}

	// Zone 4: Hot Raw Turns up to targetTurnID. Earlier completed raw turns use
	// the same cross-turn ephemeral collapse as the live model; the target turn
	// keeps full ephemeral/recall tool outputs.
	targetIncluded := false
	turnIDs := st.sortedTurnIDs()
	for _, tid := range turnIDs {
		if tid > targetTurnID {
			break
		}
		if tid < st.state.VisibleRawFromTurn {
			continue
		}
		tr := st.turns[tid]
		if tr == nil || len(tr.Messages) == 0 {
			continue
		}
		isTarget := tr.TurnID == targetTurnID
		isCurrentActiveTurn := tr.TurnID == st.state.CurrentTurnID && !tr.Completed
		if isTarget {
			targetIncluded = true
		}

		startIdx := 0
		if tr.InterruptedArchiveEnd > 0 && tr.InterruptedArchiveEnd <= len(tr.Messages) {
			out = append(out, Message{
				Role: "user",
				Content: fmt.Sprintf(
					"[单轮超限继续 | Turn %d]\n前置执行过程已无损归档（如需查证细节请调用 get_turn_raw(turn_id=%d)）。中断进度摘要：\n%s",
					tr.TurnID, tr.TurnID, tr.InterruptedSummary,
				),
			})
			startIdx = tr.InterruptedArchiveEnd
		}
		for idx := startIdx; idx < len(tr.Messages); idx++ {
			cp := cloneMessage(tr.Messages[idx].Msg)
			if !isTarget && !isCurrentActiveTurn && strings.EqualFold(cp.Role, "tool") && cp.Ephemeral {
				cp.Content = fmt.Sprintf("[ephemeral tool output collapsed cross-turn | tool=%s | call_id=%s | original_bytes=%d]",
					cp.ToolName, cp.ToolCallID, len(cp.Content))
				cp.Parts = nil
			}
			out = append(out, cp)
		}
	}

	// Fallback when the target turn has already been folded out of the hot raw
	// window (e.g. a missing summary recovered after rotation/overflow).
	if !targetIncluded {
		if tr := st.turns[targetTurnID]; tr != nil && len(tr.Messages) > 0 {
			// Keep all L1 summaries up to the target turn so historical context
			// is still visible to the helper model even after the raw turn left
			// the hot window.
			if st.state.IndexedUptoTurn >= targetTurnID {
				start := st.state.LibraryUptoTurn + 1
				if start < 1 {
					start = 1
				}
				for tid := start; tid < targetTurnID; tid++ {
					if tid > st.state.IndexedUptoTurn {
						break
					}
					sr := st.summaries[tid]
					if sr == nil {
						continue
					}
					out = append(out, Message{
						Role:    "system",
						Content: fmt.Sprintf("[一级摘要 | Turn %d]\n%s", sr.TurnID, sr.Summary),
					})
				}
			}
			startIdx := 0
			if tr.InterruptedArchiveEnd > 0 && tr.InterruptedArchiveEnd <= len(tr.Messages) {
				out = append(out, Message{
					Role: "user",
					Content: fmt.Sprintf(
						"[单轮超限继续 | Turn %d]\n前置执行过程已无损归档（如需查证细节请调用 get_turn_raw(turn_id=%d)）。中断进度摘要：\n%s",
						tr.TurnID, tr.TurnID, tr.InterruptedSummary,
					),
				})
				startIdx = tr.InterruptedArchiveEnd
			}
			for idx := startIdx; idx < len(tr.Messages); idx++ {
				out = append(out, cloneMessage(tr.Messages[idx].Msg))
			}
		}
	}

	return out
}
