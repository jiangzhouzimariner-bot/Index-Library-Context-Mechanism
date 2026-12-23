package contextindex

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// ContentPart mirrors multimodal message parts carried across CraftAny IPC context actions.
type ContentPart struct {
	Type             string `json:"type"`
	Text             string `json:"text,omitempty"`
	MimeType         string `json:"mime_type,omitempty"`
	Data             string `json:"data,omitempty"`
	URL              string `json:"url,omitempty"`
	AttachmentID     string `json:"attachment_id,omitempty"`
	Filename         string `json:"filename,omitempty"`
	ThoughtSignature string `json:"thought_signature,omitempty"`
}

// ToolCall mirrors the OpenAI-style assistant tool invocation descriptor.
type ToolCall struct {
	ID               string          `json:"id"`
	Name             string          `json:"name"`
	Arguments        json.RawMessage `json:"arguments,omitempty"`
	ThoughtSignature string          `json:"thought_signature,omitempty"`
}

// Message mirrors a conversation or tool message carried across CraftAny IPC context actions.
type Message struct {
	Role               string        `json:"role"`
	Content            string        `json:"content"`
	Thinking           string        `json:"thinking,omitempty"`
	ThinkingSignature  string        `json:"thinking_signature,omitempty"`
	ThinkingDurationMs int64         `json:"thinking_duration_ms,omitempty"`
	Parts              []ContentPart `json:"parts,omitempty"`
	ToolCalls          []ToolCall    `json:"tool_calls,omitempty"`
	ToolCallID         string        `json:"tool_call_id,omitempty"`
	ToolName           string        `json:"tool_name,omitempty"`
	Ephemeral          bool          `json:"ephemeral,omitempty"`
	DiffAdded          int           `json:"diff_added,omitempty"`
	DiffDeleted        int           `json:"diff_deleted,omitempty"`
	ShellOnly          bool          `json:"shell_only,omitempty"`
	DurationMs         int64         `json:"duration_ms,omitempty"`
	IsError            bool          `json:"is_error,omitempty"`
	Wake               bool          `json:"wake,omitempty"`
}

// ToolCallRecord mirrors Harness tool execution records sent inside ActionContextCommit.
type ToolCallRecord struct {
	ContextID   string          `json:"context_id"`
	PluginName  string          `json:"plugin_name"`
	ToolName    string          `json:"tool_name"`
	Arguments   json.RawMessage `json:"arguments,omitempty"`
	Output      string          `json:"output"`
	IsError     bool            `json:"is_error"`
	Ephemeral   bool            `json:"ephemeral,omitempty"`
	DurationMs  int64           `json:"duration_ms"`
	DiffAdded   int             `json:"diff_added,omitempty"`
	DiffDeleted int             `json:"diff_deleted,omitempty"`
	ShellOnly   bool            `json:"shell_only,omitempty"`
}

type storedMessage struct {
	Seq uint64  `json:"seq"`
	Msg Message `json:"msg"`
}

type turnRecord struct {
	TurnID                int              `json:"turn_id"`
	Completed             bool             `json:"completed"`
	Messages              []storedMessage  `json:"messages"`
	ToolRecords           []ToolCallRecord `json:"tool_records,omitempty"`
	InterruptedArchiveEnd int              `json:"interrupted_archive_end,omitempty"`
	InterruptedSummary    string           `json:"interrupted_summary,omitempty"`
}

type turnSummaryRecord struct {
	TurnID        int    `json:"turn_id"`
	RecalledTurns []int  `json:"recalled_turns,omitempty"`
	Summary       string `json:"summary"`
	CreatedAt     string `json:"created_at"`
	Degraded      bool   `json:"degraded,omitempty"`
}

type libraryRecord struct {
	LibraryID  string `json:"library_id"`
	Name       string `json:"name"`
	TurnIDs    []int  `json:"turn_ids"`
	MergeCount int    `json:"merge_count"`
	Degraded   bool   `json:"degraded,omitempty"`
	CreatedAt  string `json:"created_at"`
}

type persistedSessionState struct {
	ContextID          string `json:"context_id"`
	NextMsgSeq         uint64 `json:"next_msg_seq"`
	CurrentTurnID      int    `json:"current_turn_id"`
	VisibleRawFromTurn int    `json:"visible_raw_from_turn"`
	IndexedUptoTurn    int    `json:"indexed_upto_turn"`
	LibraryUptoTurn    int    `json:"library_upto_turn"`
	LibraryMergeSeq    int    `json:"library_merge_seq"`
	PrefixEpoch        int    `json:"prefix_epoch"`
	LastAssembledMode  string `json:"last_assembled_mode,omitempty"`
	LastRollingTurnID  int    `json:"last_rolling_turn_id,omitempty"`
	RecalledInCurrent  []int  `json:"recalled_in_current,omitempty"`
	// HostSystemPrompt/HostToolsText cache the host-provided model envelope so
	// summaries generated after a restart can still receive the full prefix.
	HostSystemPrompt string `json:"host_system_prompt,omitempty"`
	HostToolsText    string `json:"host_tools_text,omitempty"`
}

type sessionStore struct {
	dir          string
	state        persistedSessionState
	turns        map[int]*turnRecord
	summaries    map[int]*turnSummaryRecord // strictly immutable once created
	recallCounts map[int]int                // independent mutable counter metadata
	library      *libraryRecord             // single L2 library (same-level merge only; never L3)
}

// resolveDefaultStoreRoot picks the plugin-owned runtime data directory. The kernel
// injects CA_PLUGIN_DATA_DIR (<dataRoot>/plugin-data/<plugin-id>/) so context store data
// never lives inside the plugin package directory. Explicit CRAFTANY_CONTEXT_INDEX_DIR
// still overrides for tests/ops. Legacy package-local store data is migrated
// idempotently (merged into the runtime location and removed only after verification).
func resolveDefaultStoreRoot() string {
	root, err := resolveDefaultStoreRootDetailed()
	if err != nil {
		logMigrationFailure(err)
	}
	return root
}

func defaultStoreRootTarget() (target string, explicitDir bool) {
	if env := strings.TrimSpace(os.Getenv("CRAFTANY_CONTEXT_INDEX_DIR")); env != "" {
		return filepath.Clean(env), true
	}
	if env := strings.TrimSpace(os.Getenv("CA_PLUGIN_DATA_DIR")); env != "" {
		target = filepath.Clean(env)
	} else if plugDir := strings.TrimSpace(os.Getenv("CA_PLUGIN_DIR")); plugDir != "" {
		target = fallbackPluginDataDir(plugDir, PluginName)
	} else {
		target = filepath.Join("plugin-data", PluginName)
	}
	return target, false
}

func resolveDefaultStoreRootDetailed() (string, error) {
	target, explicit := defaultStoreRootTarget()
	if explicit {
		return target, nil
	}
	if err := migrateLegacyStoreRootDetailed(target); err != nil {
		return target, err
	}
	return target, nil
}

func sessionDirName(contextID string) string {
	trimmed := strings.TrimSpace(contextID)
	if trimmed == "" {
		trimmed = "default"
	}
	var b strings.Builder
	for _, r := range trimmed {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_':
			b.WriteRune(r)
		default:
			b.WriteByte('_')
		}
	}
	prefix := b.String()
	if prefix == "" {
		prefix = "session"
	}
	if len(prefix) > 40 {
		prefix = prefix[:40]
	}
	sum := sha256.Sum256([]byte(trimmed))
	return prefix + "-" + hex.EncodeToString(sum[:6])
}

func ensureSessionDirs(sessDir string) error {
	for _, sub := range []string{
		sessDir,
		filepath.Join(sessDir, "turns"),
		filepath.Join(sessDir, "summaries"),
	} {
		if err := os.MkdirAll(sub, 0o755); err != nil {
			return err
		}
	}
	return nil
}

func turnFilePath(sessDir string, turnID int) string {
	return filepath.Join(sessDir, "turns", fmt.Sprintf("turn_%06d.json", turnID))
}

func summaryFilePath(sessDir string, turnID int) string {
	return filepath.Join(sessDir, "summaries", fmt.Sprintf("turn_%06d.json", turnID))
}

func stateFilePath(sessDir string) string {
	return filepath.Join(sessDir, "state.json")
}

func recallCountsFilePath(sessDir string) string {
	return filepath.Join(sessDir, "recall_counts.json")
}

func libraryFilePath(sessDir string) string {
	return filepath.Join(sessDir, "library.json")
}

func writeJSONAtomic(targetPath string, value any) error {
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')

	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, targetPath); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

func loadOrInitSessionStore(storeRoot, contextID string) (*sessionStore, error) {
	sessDir := filepath.Join(storeRoot, sessionDirName(contextID))
	if err := ensureSessionDirs(sessDir); err != nil {
		return nil, fmt.Errorf("init session storage %q: %w", sessDir, err)
	}

	st := &sessionStore{
		dir: sessDir,
		state: persistedSessionState{
			ContextID:          contextID,
			VisibleRawFromTurn: 1,
		},
		turns:        make(map[int]*turnRecord),
		summaries:    make(map[int]*turnSummaryRecord),
		recallCounts: make(map[int]int),
	}

	if raw, err := os.ReadFile(stateFilePath(sessDir)); err == nil {
		var ps persistedSessionState
		if uErr := json.Unmarshal(raw, &ps); uErr == nil {
			if ps.ContextID == "" {
				ps.ContextID = contextID
			}
			if ps.VisibleRawFromTurn <= 0 {
				ps.VisibleRawFromTurn = 1
			}
			st.state = ps
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}

	if raw, err := os.ReadFile(recallCountsFilePath(sessDir)); err == nil {
		var counts map[int]int
		if uErr := json.Unmarshal(raw, &counts); uErr == nil && counts != nil {
			st.recallCounts = counts
		}
	}

	if raw, err := os.ReadFile(libraryFilePath(sessDir)); err == nil {
		var lib libraryRecord
		if uErr := json.Unmarshal(raw, &lib); uErr == nil && lib.LibraryID != "" {
			st.library = &lib
		}
	}

	if entries, err := os.ReadDir(filepath.Join(sessDir, "turns")); err == nil {
		for _, de := range entries {
			if de.IsDir() || !strings.HasSuffix(de.Name(), ".json") || strings.HasPrefix(de.Name(), ".") {
				continue
			}
			raw, rErr := os.ReadFile(filepath.Join(sessDir, "turns", de.Name()))
			if rErr != nil {
				continue
			}
			var tr turnRecord
			if uErr := json.Unmarshal(raw, &tr); uErr == nil && tr.TurnID > 0 {
				st.turns[tr.TurnID] = &tr
				if tr.TurnID > st.state.CurrentTurnID {
					st.state.CurrentTurnID = tr.TurnID
				}
			}
		}
	}

	if entries, err := os.ReadDir(filepath.Join(sessDir, "summaries")); err == nil {
		for _, de := range entries {
			if de.IsDir() || !strings.HasSuffix(de.Name(), ".json") || strings.HasPrefix(de.Name(), ".") {
				continue
			}
			raw, rErr := os.ReadFile(filepath.Join(sessDir, "summaries", de.Name()))
			if rErr != nil {
				continue
			}
			var sr turnSummaryRecord
			if uErr := json.Unmarshal(raw, &sr); uErr == nil && sr.TurnID > 0 {
				st.summaries[sr.TurnID] = &sr
			}
		}
	}

	return st, nil
}

func (s *sessionStore) saveState() error {
	return writeJSONAtomic(stateFilePath(s.dir), s.state)
}

func (s *sessionStore) saveTurn(tr *turnRecord) error {
	if tr == nil || tr.TurnID <= 0 {
		return nil
	}
	return writeJSONAtomic(turnFilePath(s.dir, tr.TurnID), tr)
}

// saveImmutableSummary persists turn_id's L1 summary strictly once.
// If a summary file already exists on disk for turn_id, it is NEVER modified or overwritten.
func (s *sessionStore) saveImmutableSummary(rec *turnSummaryRecord) error {
	if rec == nil || rec.TurnID <= 0 {
		return nil
	}
	if existing, ok := s.summaries[rec.TurnID]; ok && existing != nil {
		return nil
	}
	path := summaryFilePath(s.dir, rec.TurnID)
	if st, err := os.Stat(path); err == nil {
		if st.IsDir() {
			return fmt.Errorf("immutable summary path for turn %d is a directory: %s", rec.TurnID, path)
		}
		raw, rErr := os.ReadFile(path)
		if rErr == nil {
			var loaded turnSummaryRecord
			if uErr := json.Unmarshal(raw, &loaded); uErr == nil && loaded.TurnID == rec.TurnID {
				s.summaries[rec.TurnID] = &loaded
				return nil
			}
		}
		return fmt.Errorf("immutable summary for turn %d already exists but is corrupt or unreadable: %s", rec.TurnID, path)
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("stat immutable summary for turn %d: %w", rec.TurnID, err)
	}
	if err := writeJSONAtomic(path, rec); err != nil {
		return err
	}
	s.summaries[rec.TurnID] = rec
	return nil
}

func (s *sessionStore) saveRecallCounts() error {
	return writeJSONAtomic(recallCountsFilePath(s.dir), s.recallCounts)
}

func (s *sessionStore) saveLibrary(lib *libraryRecord) error {
	if lib == nil {
		return nil
	}
	if err := writeJSONAtomic(libraryFilePath(s.dir), lib); err != nil {
		return err
	}
	s.library = lib
	return nil
}

func (s *sessionStore) sortedTurnIDs() []int {
	ids := make([]int, 0, len(s.turns))
	for id := range s.turns {
		ids = append(ids, id)
	}
	sort.Ints(ids)
	return ids
}

func cloneMessage(m Message) Message {
	cp := m
	if len(m.Parts) > 0 {
		cp.Parts = make([]ContentPart, len(m.Parts))
		copy(cp.Parts, m.Parts)
	}
	if len(m.ToolCalls) > 0 {
		cp.ToolCalls = make([]ToolCall, len(m.ToolCalls))
		for i, tc := range m.ToolCalls {
			cp.ToolCalls[i] = ToolCall{
				ID:               tc.ID,
				Name:             tc.Name,
				ThoughtSignature: tc.ThoughtSignature,
			}
			if len(tc.Arguments) > 0 {
				cp.ToolCalls[i].Arguments = append(json.RawMessage(nil), tc.Arguments...)
			}
		}
	}
	return cp
}
