// Package contextindex implements CraftAny's official decoupled two-tier lossless
// context index engine (CraftAny-Context-Index), enforcing strict KV-cache prefix stability,
// frozen vs rolling windows, recall-weighted library compaction, universal ephemeral handling,
// and lossless disk persistence using only Go stdlib and pkg/ipc.
package contextindex

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"craftany/pkg/ipc"
)

const (
	// PluginName is the official CraftAny Context Index identifier.
	PluginName    = "CraftAny-Context-Index"
	PluginVersion = "1.0.0"

	// Exact verbatim anti-hallucination rule injected at the top of assembled context.
	AntiHallucinationRule = "遇到任何上下文中未明确出现、已折叠进索引库或存在疑问的历史细节、结论与状态，必须优先调用索引库检索工具核实，严禁猜测、编造或顺嘴硬圆。"
	FixedOpeningPrompt    = "[CraftAny 上下文索引引擎]\n本会话采用两级历史索引（二级记忆库 + 一级单轮摘要）与热窗口原文协作。\n" + AntiHallucinationRule

	defaultSummaryTargetChars = 200
	defaultKeepRecentTurns    = 4
	defaultWindowMode         = WindowModeFrozen

	WindowModeFrozen  = "frozen"
	WindowModeRolling = "rolling"

	// Canonical ranges aligned with pkg/presetconf.preset validation and the
	// native preset context settings UI.
	minSummaryTargetChars = 1
	maxSummaryTargetChars = 8000
	minKeepRecentTurns    = 1
	maxKeepRecentTurns    = 500
	maxSummaryModelLen    = 200

	// Tool output bounds for model-facing index inspection tools.
	maxToolOutputBytes         = 32 * 1024
	defaultOpenLibraryLimit    = 50
	maxOpenLibraryLimit        = 200
	defaultTurnRawMsgLimit     = 20
	maxTurnRawMsgLimit         = 100
	defaultTurnRawToolRecLimit = 100

	defaultMaxCachedSessions = 32
)

// summaryInvokeBudget caps all synchronous proxy summarization/compaction work for a
// single context invoke so legacy/missing-summary loops degrade to local fallback
// summaries well before the kernel's invoke timeout can force-kill the plugin.
var summaryInvokeBudget = 20 * time.Second

func withSummaryBudget(ctx context.Context) (context.Context, context.CancelFunc) {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithTimeout(ctx, summaryInvokeBudget)
}

type configSnapshot struct {
	SummaryTargetChars int    `json:"summary_target_chars"`
	KeepRecentTurns    int    `json:"keep_recent_turns"`
	WindowMode         string `json:"window_mode"`
	SummaryModel       string `json:"summary_model,omitempty"`
}

type runtimeConfig struct {
	mu                 sync.RWMutex
	summaryTargetChars int
	keepRecentTurns    int
	windowMode         string
	summaryModel       string
}

func newRuntimeConfig() *runtimeConfig {
	return &runtimeConfig{
		summaryTargetChars: defaultSummaryTargetChars,
		keepRecentTurns:    defaultKeepRecentTurns,
		windowMode:         defaultWindowMode,
	}
}

func (c *runtimeConfig) snapshot() configSnapshot {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return configSnapshot{
		SummaryTargetChars: c.summaryTargetChars,
		KeepRecentTurns:    c.keepRecentTurns,
		WindowMode:         c.windowMode,
		SummaryModel:       c.summaryModel,
	}
}

type configUpdatePayload struct {
	SummaryTargetChars *int    `json:"summary_target_chars,omitempty"`
	KeepRecentTurns    *int    `json:"keep_recent_turns,omitempty"`
	WindowMode         *string `json:"window_mode,omitempty"`
	SummaryModel       *string `json:"summary_model,omitempty"`
}

func normalizeSummaryModel(raw string) string {
	return strings.TrimSpace(raw)
}

func validateIndexConfigUpdate(upd configUpdatePayload) (string, error) {
	if upd.SummaryTargetChars != nil && (*upd.SummaryTargetChars < minSummaryTargetChars || *upd.SummaryTargetChars > maxSummaryTargetChars) {
		return "", fmt.Errorf("summary_target_chars must be between %d and %d (got %d)",
			minSummaryTargetChars, maxSummaryTargetChars, *upd.SummaryTargetChars)
	}
	if upd.KeepRecentTurns != nil && (*upd.KeepRecentTurns < minKeepRecentTurns || *upd.KeepRecentTurns > maxKeepRecentTurns) {
		return "", fmt.Errorf("keep_recent_turns must be between %d and %d (got %d)",
			minKeepRecentTurns, maxKeepRecentTurns, *upd.KeepRecentTurns)
	}
	if upd.SummaryModel != nil {
		model := normalizeSummaryModel(*upd.SummaryModel)
		if utf8.RuneCountInString(model) > maxSummaryModelLen {
			return "", fmt.Errorf("summary_model must be at most %d characters (got %d)",
				maxSummaryModelLen, utf8.RuneCountInString(model))
		}
	}
	var normMode string
	if upd.WindowMode != nil {
		normMode = strings.ToLower(strings.TrimSpace(*upd.WindowMode))
		if normMode != WindowModeFrozen && normMode != WindowModeRolling {
			return "", fmt.Errorf("window_mode must be %q or %q (got %q)", WindowModeFrozen, WindowModeRolling, *upd.WindowMode)
		}
	}
	return normMode, nil
}

func (c *runtimeConfig) applyUpdate(raw json.RawMessage) (configSnapshot, error) {
	var upd configUpdatePayload
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &upd); err != nil {
			return configSnapshot{}, fmt.Errorf("invalid config payload: %w", err)
		}
	}
	normMode, err := validateIndexConfigUpdate(upd)
	if err != nil {
		return configSnapshot{}, err
	}

	c.mu.Lock()
	defer c.mu.Unlock()
	if upd.SummaryTargetChars != nil {
		c.summaryTargetChars = *upd.SummaryTargetChars
	}
	if upd.KeepRecentTurns != nil {
		c.keepRecentTurns = *upd.KeepRecentTurns
	}
	if upd.WindowMode != nil {
		c.windowMode = normMode
	}
	if upd.SummaryModel != nil {
		c.summaryModel = normalizeSummaryModel(*upd.SummaryModel)
	}
	return configSnapshot{
		SummaryTargetChars: c.summaryTargetChars,
		KeepRecentTurns:    c.keepRecentTurns,
		WindowMode:         c.windowMode,
		SummaryModel:       c.summaryModel,
	}, nil
}

func (e *Engine) effectiveConfigForSession(override *ipc.ContextConfigOverride, params ipc.InvokeParams) (configSnapshot, error) {
	bundleRaw := params.PresetBundleConfig(PluginName)
	sessionScoped := override != nil || len(bundleRaw) > 0 ||
		strings.TrimSpace(params.SessionPresetID) != "" ||
		(len(params.BoundPreset) > 0 && strings.TrimSpace(string(params.BoundPreset)) != "null")
	var cfgSnap configSnapshot
	if sessionScoped {
		// Preset-bound sessions never inherit machine-global plugin configuration.
		cfgSnap = configSnapshot{
			SummaryTargetChars: defaultSummaryTargetChars,
			KeepRecentTurns:    defaultKeepRecentTurns,
			WindowMode:         defaultWindowMode,
		}
	} else {
		cfgSnap = e.cfg.snapshot()
	}
	if len(bundleRaw) > 0 {
		var upd configUpdatePayload
		if err := json.Unmarshal(bundleRaw, &upd); err != nil {
			return configSnapshot{}, fmt.Errorf("invalid preset context index config: %w", err)
		}
		mode, err := validateIndexConfigUpdate(upd)
		if err != nil {
			return configSnapshot{}, fmt.Errorf("invalid preset context index config: %w", err)
		}
		if upd.SummaryTargetChars != nil {
			cfgSnap.SummaryTargetChars = *upd.SummaryTargetChars
		}
		if upd.KeepRecentTurns != nil {
			cfgSnap.KeepRecentTurns = *upd.KeepRecentTurns
		}
		if upd.WindowMode != nil {
			cfgSnap.WindowMode = mode
		}
		if upd.SummaryModel != nil {
			cfgSnap.SummaryModel = normalizeSummaryModel(*upd.SummaryModel)
		}
	}
	if override != nil {
		upd := configUpdatePayload{
			SummaryTargetChars: override.SummaryTargetChars,
			KeepRecentTurns:    override.KeepRecentTurns,
			WindowMode:         override.WindowMode,
			SummaryModel:       override.SummaryModel,
		}
		mode, err := validateIndexConfigUpdate(upd)
		if err != nil {
			return configSnapshot{}, fmt.Errorf("invalid context_config override: %w", err)
		}
		if upd.SummaryTargetChars != nil {
			cfgSnap.SummaryTargetChars = *upd.SummaryTargetChars
		}
		if upd.KeepRecentTurns != nil {
			cfgSnap.KeepRecentTurns = *upd.KeepRecentTurns
		}
		if upd.WindowMode != nil {
			cfgSnap.WindowMode = mode
		}
		if upd.SummaryModel != nil {
			cfgSnap.SummaryModel = normalizeSummaryModel(*upd.SummaryModel)
		}
	}
	return cfgSnap, nil
}

type commitPayload struct {
	ContextID     string                     `json:"context_id"`
	Messages      []Message                  `json:"messages,omitempty"`
	ToolCall      *ToolCallRecord            `json:"tool_call,omitempty"`
	ContextConfig *ipc.ContextConfigOverride `json:"context_config,omitempty"`
}

type assemblePayload struct {
	ContextID     string                     `json:"context_id"`
	ContextConfig *ipc.ContextConfigOverride `json:"context_config,omitempty"`
}

type overflowPayload struct {
	ContextID     string                     `json:"context_id"`
	CurrentBytes  int                        `json:"current_bytes"`
	LimitBytes    int                        `json:"limit_bytes"`
	ContextConfig *ipc.ContextConfigOverride `json:"context_config,omitempty"`
}

type compactPayload struct {
	ContextID     string                     `json:"context_id"`
	SessionID     string                     `json:"session_id,omitempty"`
	ContextConfig *ipc.ContextConfigOverride `json:"context_config,omitempty"`
}

type sessionEntry struct {
	opMu          sync.Mutex // serializes operations & disk persistence within a single session without blocking sibling sessions
	store         *sessionStore
	refs          int
	deleted       bool
	drained       chan struct{}
	drainedClosed bool
	lastUsed      uint64
}

// Engine implements CraftAny-Context-Index over the standard 4-method stdio IPC protocol.
type Engine struct {
	cfg          *runtimeConfig
	proxy        *llmProxyClient
	storeRoot    string
	migrationErr error

	mu                sync.Mutex
	sessions          map[string]*sessionEntry
	tombstones        map[string]struct{}
	useSeq            uint64
	maxCachedSessions int
	writeMu           sync.Mutex

	migrationMu      sync.RWMutex
	migrationRunning bool
	migrationFiles   int
	migrationDone    chan struct{}
	lastPersistErr   string
}

// startupMigrationWait bounds how long NewEngine blocks for a quick legacy
// migration before returning so manifest/health handshakes never time out.
var startupMigrationWait = 200 * time.Millisecond

// NewEngine constructs an initialized CraftAny-Context-Index Engine.
func NewEngine() *Engine {
	root, explicit := defaultStoreRootTarget()
	e := &Engine{
		cfg:               newRuntimeConfig(),
		proxy:             newLLMProxyClient(),
		storeRoot:         root,
		sessions:          make(map[string]*sessionEntry),
		tombstones:        make(map[string]struct{}),
		maxCachedSessions: defaultMaxCachedSessions,
		migrationDone:     make(chan struct{}),
	}
	if explicit {
		close(e.migrationDone)
		e.cleanupOrphanSubagentStores()
		return e
	}
	e.migrationMu.Lock()
	e.migrationRunning = true
	e.migrationMu.Unlock()
	go func() {
		defer close(e.migrationDone)
		err := migrateLegacyStoreRootDetailedProgress(root, func(files int) {
			e.migrationMu.Lock()
			e.migrationFiles = files
			e.migrationMu.Unlock()
		})
		e.migrationMu.Lock()
		e.migrationErr = err
		e.migrationRunning = false
		e.migrationMu.Unlock()
		if err != nil {
			logMigrationFailure(err)
		}
		e.cleanupOrphanSubagentStores()
	}()
	// Small stores finish well within this brief bounded wait (preserving
	// synchronous semantics for callers/tests); large stores continue in the
	// background while manifest/health stay responsive.
	select {
	case <-e.migrationDone:
	case <-time.After(startupMigrationWait):
	}
	return e
}

func (e *Engine) waitForMigration() {
	if e == nil || e.migrationDone == nil {
		return
	}
	<-e.migrationDone
}

// MigrationError reports a non-fatal legacy store migration failure, if any.
// When non-nil the legacy source directory is intentionally preserved.
func (e *Engine) MigrationError() error {
	if e == nil {
		return nil
	}
	e.migrationMu.RLock()
	defer e.migrationMu.RUnlock()
	return e.migrationErr
}

type engineHealthResult = ipc.HealthResult

func (e *Engine) healthResult() engineHealthResult {
	h := engineHealthResult{Status: ipc.HealthStatusOK}
	if e == nil {
		return h
	}
	e.migrationMu.RLock()
	err := e.migrationErr
	running := e.migrationRunning
	files := e.migrationFiles
	e.migrationMu.RUnlock()
	if err != nil {
		h.MigrationError = err.Error()
	}
	if running {
		h.Warnings = append(h.Warnings, fmt.Sprintf("legacy store migration in progress (%d files processed)", files))
	}
	e.migrationMu.RLock()
	persistErr := e.lastPersistErr
	e.migrationMu.RUnlock()
	if persistErr != "" {
		h.Warnings = append(h.Warnings, "persistence degraded: "+persistErr)
	}
	return h
}

func (e *Engine) notePersistenceError(err error) {
	if e == nil || err == nil {
		return
	}
	e.migrationMu.Lock()
	e.lastPersistErr = err.Error()
	e.migrationMu.Unlock()
}

func normalizeContextID(contextID string) string {
	cid := strings.TrimSpace(contextID)
	if cid == "" {
		cid = "default"
	}
	return cid
}

func sessionContextOwned(candidate, parent string) bool {
	c := strings.TrimSpace(candidate)
	p := strings.TrimSpace(parent)
	if c == "" || p == "" {
		return false
	}
	return c == p || strings.HasPrefix(c, "subagent:"+p+":")
}

func (e *Engine) tombstonedLocked(cid string) bool {
	if _, ok := e.tombstones[cid]; ok {
		return true
	}
	for parent := range e.tombstones {
		if strings.HasPrefix(cid, "subagent:"+parent+":") {
			return true
		}
	}
	return false
}

func (e *Engine) getOrCreateSessionEntryLocked(cid string, ref bool) (*sessionEntry, error) {
	if e.tombstonedLocked(cid) {
		return nil, fmt.Errorf("context %q was deleted", cid)
	}
	if se, ok := e.sessions[cid]; ok && se != nil {
		e.useSeq++
		se.lastUsed = e.useSeq
		if ref {
			se.refs++
		}
		return se, nil
	}
	st, err := loadOrInitSessionStore(e.storeRoot, cid)
	if err != nil {
		return nil, err
	}
	e.useSeq++
	se := &sessionEntry{store: st, drained: make(chan struct{}), lastUsed: e.useSeq}
	if ref {
		se.refs = 1
	}
	e.sessions[cid] = se
	return se, nil
}

// acquireSession pins a session entry for the duration of one IPC operation and
// returns a release callback. Deletion sets a tombstone before waiting for refs to
// drain, so late in-flight operations can never recreate a deleted session's files.
func (e *Engine) acquireSession(contextID string) (*sessionEntry, func(), error) {
	e.waitForMigration()
	cid := normalizeContextID(contextID)
	e.mu.Lock()
	se, err := e.getOrCreateSessionEntryLocked(cid, true)
	e.mu.Unlock()
	if err != nil {
		return nil, nil, err
	}
	released := false
	release := func() {
		if released {
			return
		}
		released = true
		e.releaseSession(se)
	}
	return se, release, nil
}

func (e *Engine) closeDrainedLocked(se *sessionEntry) {
	if se == nil || se.drainedClosed {
		return
	}
	if se.drained != nil {
		close(se.drained)
	}
	se.drainedClosed = true
}

func (e *Engine) releaseSession(se *sessionEntry) {
	if se == nil {
		return
	}
	e.mu.Lock()
	if se.refs > 0 {
		se.refs--
	}
	if se.refs == 0 && se.deleted {
		e.closeDrainedLocked(se)
	}
	e.evictIdleSessionsLocked()
	e.mu.Unlock()
}

// evictIdleSessionsLocked bounds in-memory session caching; evicted sessions are
// reloaded lazily from disk on next access (all state is persisted by each handler).
func (e *Engine) evictIdleSessionsLocked() {
	limit := e.maxCachedSessions
	if limit <= 0 {
		limit = defaultMaxCachedSessions
	}
	for len(e.sessions) > limit {
		var victimKey string
		for key, se := range e.sessions {
			if se == nil {
				victimKey = key
				break
			}
			if se.deleted || se.refs > 0 {
				continue
			}
			if victimKey == "" {
				victimKey = key
				continue
			}
			cur := e.sessions[victimKey]
			if cur == nil || se.lastUsed < cur.lastUsed {
				victimKey = key
			}
		}
		if victimKey == "" {
			break
		}
		delete(e.sessions, victimKey)
	}
}

// getSession returns the cached/loaded session entry without pinning a reference.
// It is kept for tests and read-only helpers; IPC handlers use acquireSession.
func (e *Engine) getSession(contextID string) (*sessionEntry, error) {
	e.waitForMigration()
	cid := normalizeContextID(contextID)
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.getOrCreateSessionEntryLocked(cid, false)
}

// Manifest returns CraftAny-Context-Index's RoleContext+RoleTools manifest, L1 ui_schema,
// and exact verbatim permanent index retrieval tools.
func (e *Engine) Manifest() ipc.ManifestResult {
	uiSchema, _ := json.Marshal(map[string]any{
		"title": "索引库式上下文",
		"contributes": []map[string]any{
			{
				"slot":    "session-data.context",
				"id":      "context-card",
				"title":   "上下文",
				"surface": "context_card",
				"order":   10,
			},
		},
		// Context strategy values are preset-scoped (policy.context.index) and the
		// inspector panel mount was removed; this plugin exposes only the context card.
	})

	return ipc.ManifestResult{
		Name:                PluginName,
		Version:             PluginVersion,
		Description:         "以无损索引库保存历史摘要与原文，按需回读核对，兼顾上下文长度与缓存命中。",
		Roles:               []string{ipc.RoleContext, ipc.RoleTools},
		ContextModes:        []string{"index"},
		ContextCapabilities: []string{"compact"},
		UISchema:            uiSchema,
		Tools:               permanentIndexTools(),
	}
}

// permanentIndexTools defines the exact permanent tools pinned in native ToolSpecs.
// Names, descriptions, and parameters match the canonical specification character-for-character.
func permanentIndexTools() []ipc.ToolSpec {
	return []ipc.ToolSpec{
		{
			Name:        "open_library",
			RiskLevel:   ipc.RiskRead,
			Description: "展开并查阅指定记忆库内的全部单轮摘要及回读权重。重要规则：每当遇到上下文中未明示、已折叠或任何不确定的历史背景、架构决策、代码路径、配置细节或先前约定时，必须优先调用本工具翻阅自己索引库中的相关内容核实，严禁凭借模糊印象猜测或脑补。",
			InputSchema: json.RawMessage(`{
  "type": "object",
  "properties": {
    "library_id": {
      "type": "string",
      "description": "要展开查阅的库 ID（对应上下文中展示的库列表）"
    },
    "offset": {
      "type": "integer",
      "minimum": 0,
      "description": "可选：从第 offset 条摘要开始分页读取（默认 0）"
    },
    "limit": {
      "type": "integer",
      "minimum": 1,
      "maximum": 200,
      "description": "可选：单次最多返回的摘要条数（默认 50，最大 200；输出总量受 32KB 预算约束，可能被截断）"
    }
  },
  "required": ["library_id"]
}`),
		},
		{
			Name:        "get_turn_raw",
			RiskLevel:   ipc.RiskRead,
			Description: "按轮次 ID 读取底层无损保存的完整历史对话原文与工具调用记录。重要规则：当索引摘要信息不足，或遇到任何不确定的具体实现细节、原话、报错日志与参数时，必须优先调用本工具核对原文证据，严禁猜测或编造。读取内容仅在当前轮次有效。",
			InputSchema: json.RawMessage(`{
  "type": "object",
  "properties": {
    "turn_id": {
      "type": "integer",
      "description": "需要回读完整原文的历史轮次编号"
    },
    "offset": {
      "type": "integer",
      "minimum": 0,
      "description": "可选：从第 offset 条消息开始分页读取（默认 0）"
    },
    "limit": {
      "type": "integer",
      "minimum": 1,
      "maximum": 100,
      "description": "可选：单次最多返回的消息条数（默认 20，最大 100；输出总量受 32KB 预算约束，可能被截断）"
    },
    "max_chars": {
      "type": "integer",
      "minimum": 512,
      "maximum": 32768,
      "description": "可选：本次输出的字符预算上限（默认/最大 32768）"
    }
  },
  "required": ["turn_id"]
}`),
		},
	}
}

func summaryModelFromParams(params ipc.InvokeParams) string {
	if raw := params.PresetBundleConfig(PluginName); len(raw) > 0 {
		var upd configUpdatePayload
		if json.Unmarshal(raw, &upd) == nil && upd.SummaryModel != nil {
			return normalizeSummaryModel(*upd.SummaryModel)
		}
	}
	if len(params.Payload) > 0 && string(params.Payload) != "null" {
		var p struct {
			ContextConfig *ipc.ContextConfigOverride `json:"context_config"`
		}
		if json.Unmarshal(params.Payload, &p) == nil && p.ContextConfig != nil && p.ContextConfig.SummaryModel != nil {
			return normalizeSummaryModel(*p.ContextConfig.SummaryModel)
		}
	}
	return ""
}

func (e *Engine) effectiveProxyModel(params ipc.InvokeParams) string {
	// Dedicated helper-model selection takes precedence over the session's
	// active/subagent model. The proxy resolves the alias to its provider.
	if model := summaryModelFromParams(params); model != "" {
		return model
	}
	bundleRaw := params.PresetBundleConfig(PluginName)
	sessionScoped := len(bundleRaw) > 0 ||
		strings.TrimSpace(params.SessionPresetID) != "" ||
		(len(params.BoundPreset) > 0 && strings.TrimSpace(string(params.BoundPreset)) != "null")
	if !sessionScoped && e != nil && e.cfg != nil {
		if model := normalizeSummaryModel(e.cfg.snapshot().SummaryModel); model != "" {
			return model
		}
	}
	cid := strings.TrimSpace(params.ContextID)
	if cid == "" && len(params.Payload) > 0 {
		var p struct {
			ContextID string `json:"context_id"`
			SessionID string `json:"session_id"`
		}
		if json.Unmarshal(params.Payload, &p) == nil {
			cid = strings.TrimSpace(p.ContextID)
			if cid == "" {
				cid = strings.TrimSpace(p.SessionID)
			}
		}
	}
	var doc struct {
		Policy struct {
			Model struct {
				MainModel     string `json:"main_model"`
				SubagentModel string `json:"subagent_model"`
			} `json:"model"`
		} `json:"policy"`
	}
	boundParsed := false
	if len(params.BoundPreset) > 0 && strings.TrimSpace(string(params.BoundPreset)) != "null" {
		boundParsed = json.Unmarshal(params.BoundPreset, &doc) == nil
	}
	if boundParsed && strings.HasPrefix(cid, "subagent:") && strings.TrimSpace(doc.Policy.Model.SubagentModel) != "" {
		return strings.TrimSpace(doc.Policy.Model.SubagentModel)
	}
	if model := strings.TrimSpace(params.ActiveModelAlias); model != "" {
		return model
	}
	if boundParsed {
		return strings.TrimSpace(doc.Policy.Model.MainModel)
	}
	return ""
}

// Invoke routes __ca_update_config, reserved __ca_context_* actions, open_library, and get_turn_raw.
func (e *Engine) Invoke(ctx context.Context, params ipc.InvokeParams) ipc.InvokeResult {
	if ctx == nil {
		ctx = context.Background()
	}
	if model := e.effectiveProxyModel(params); model != "" {
		ctx = withProxyModel(ctx, model)
	}
	switch params.Action {
	case ipc.ActionUpdateConfig:
		updated, err := e.cfg.applyUpdate(params.Payload)
		if err != nil {
			return ipc.InvokeResult{Output: err.Error(), IsError: true}
		}
		b, _ := json.Marshal(updated)
		return ipc.InvokeResult{Output: string(b)}

	case ipc.ActionContextCommit:
		return e.handleCommit(ctx, params)

	case ipc.ActionContextAssemble:
		return e.handleAssemble(ctx, params)

	case ipc.ActionContextOverflow:
		return e.handleOverflow(ctx, params)

	case ipc.ActionContextCompact, "compact_context":
		return e.handleCompact(ctx, params)

	case ipc.ActionContextDelete, ipc.ActionSessionDelete:
		return e.handleDelete(params)

	case "open_library":
		return e.toolOpenLibrary(params)

	case "context_card_status":
		return e.handleContextCardStatus(ctx, params)
	case "get_turn_raw":
		return e.toolGetTurnRaw(params)

	default:
		return ipc.InvokeResult{
			Output:  fmt.Sprintf("unsupported action %q", params.Action),
			IsError: true,
		}
	}
}

func resolveSessionID(primary, fallback string) string {
	cid := strings.TrimSpace(primary)
	if cid == "" {
		cid = strings.TrimSpace(fallback)
	}
	if cid == "" {
		cid = "default"
	}
	return cid
}

type deletePayload struct {
	ContextID string `json:"context_id"`
	SessionID string `json:"session_id"`
}

// handleDelete drops every in-memory and on-disk trace of a session/context when
// the kernel deletes it. Both __ca_context_delete and __ca_session_delete are
// accepted so data migrated to plugin-data is always purged completely,
// regardless of the session's current context route. Deleting a parent also removes
// its subagent:<parent>:* stores (discovered from cached entries and persisted
// state.json context_id values), even after a restart.
func (e *Engine) handleDelete(params ipc.InvokeParams) ipc.InvokeResult {
	var dp deletePayload
	if len(params.Payload) > 0 && string(params.Payload) != "null" {
		if err := json.Unmarshal(params.Payload, &dp); err != nil {
			return ipc.InvokeResult{Output: fmt.Sprintf("invalid delete payload: %v", err), IsError: true}
		}
	}
	cid := strings.TrimSpace(dp.ContextID)
	if cid == "" {
		cid = strings.TrimSpace(dp.SessionID)
	}
	if cid == "" {
		cid = strings.TrimSpace(params.ContextID)
	}
	if cid == "" {
		return ipc.InvokeResult{Output: `{"deleted":false}`}
	}
	e.waitForMigration()

	e.mu.Lock()
	if e.tombstones == nil {
		e.tombstones = make(map[string]struct{})
	}
	e.tombstones[cid] = struct{}{}
	existed := false
	var waitEntries []*sessionEntry
	for key, se := range e.sessions {
		if !sessionContextOwned(key, cid) {
			continue
		}
		existed = true
		delete(e.sessions, key)
		if se != nil {
			se.deleted = true
			if se.refs == 0 {
				e.closeDrainedLocked(se)
			}
			if !se.drainedClosed {
				waitEntries = append(waitEntries, se)
			}
		}
	}
	e.mu.Unlock()

	// Wait for in-flight operations on this session/children to finish before
	// removing directories, so they can never write files back afterwards.
	for _, se := range waitEntries {
		<-se.drained
	}

	roots := []string{e.storeRoot}
	for _, legacy := range legacyContextStoreRoots(e.storeRoot) {
		same, _, _ := absPathsEqualOrNested(legacy, e.storeRoot)
		if !same {
			roots = append(roots, legacy)
		}
	}
	for _, root := range roots {
		if strings.TrimSpace(root) == "" {
			continue
		}
		entries, err := os.ReadDir(root)
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			if !strings.Contains(strings.ToLower(err.Error()), "not a directory") {
				return ipc.InvokeResult{Output: fmt.Sprintf("scan context storage %q: %v", root, err), IsError: true}
			}
			continue
		}
		for _, de := range entries {
			if !de.IsDir() {
				continue
			}
			dir := filepath.Join(root, de.Name())
			sessID := readStoredContextID(dir)
			if de.Name() != sessionDirName(cid) && !sessionContextOwned(sessID, cid) {
				continue
			}
			existed = true
			if err := os.RemoveAll(dir); err != nil {
				return ipc.InvokeResult{Output: fmt.Sprintf("delete context storage %q: %v", dir, err), IsError: true}
			}
		}
	}
	return ipc.InvokeResult{Output: fmt.Sprintf(`{"deleted":%t}`, existed)}
}

func readStoredContextID(sessDir string) string {
	raw, err := os.ReadFile(stateFilePath(sessDir))
	if err != nil {
		return ""
	}
	var ps persistedSessionState
	if json.Unmarshal(raw, &ps) != nil {
		return strings.TrimSpace(ps.ContextID)
	}
	return strings.TrimSpace(ps.ContextID)
}

// cleanupOrphanSubagentStores removes persisted subagent:<parent>:* stores whose
// parent context store no longer exists (for example after a crash or parent
// deletion from an older build). Parented stores are kept until parent deletion so
// the restart-then-delete path can purge them deterministically.
func (e *Engine) cleanupOrphanSubagentStores() {
	root := strings.TrimSpace(e.storeRoot)
	if root == "" {
		return
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, de := range entries {
		if !de.IsDir() {
			continue
		}
		dir := filepath.Join(root, de.Name())
		cid := readStoredContextID(dir)
		if !strings.HasPrefix(cid, "subagent:") {
			continue
		}
		rest := strings.TrimPrefix(cid, "subagent:")
		idx := strings.LastIndex(rest, ":")
		if idx <= 0 {
			continue
		}
		parent := rest[:idx]
		if strings.TrimSpace(parent) == "" {
			continue
		}
		parentDir := filepath.Join(root, sessionDirName(parent))
		if st, statErr := os.Stat(parentDir); statErr != nil || !st.IsDir() {
			_ = os.RemoveAll(dir)
		}
	}
}

func (e *Engine) handleCommit(ctx context.Context, params ipc.InvokeParams) ipc.InvokeResult {
	var cp commitPayload
	if len(params.Payload) > 0 && string(params.Payload) != "null" {
		if err := json.Unmarshal(params.Payload, &cp); err != nil {
			return ipc.InvokeResult{Output: fmt.Sprintf("invalid context_commit payload: %v", err), IsError: true}
		}
	}
	cid := resolveSessionID(cp.ContextID, params.ContextID)
	se, release, err := e.acquireSession(cid)
	if err != nil {
		return ipc.InvokeResult{Output: err.Error(), IsError: true}
	}
	defer release()

	cfgSnap, cfgErr := e.effectiveConfigForSession(cp.ContextConfig, params)
	if cfgErr != nil {
		return ipc.InvokeResult{Output: cfgErr.Error(), IsError: true}
	}

	se.opMu.Lock()
	defer se.opMu.Unlock()
	st := se.store
	rememberPromptEnvelopeLocked(st, params)

	dirtyTurns := make(map[int]struct{})
	var turnsToSummarize []int
	recallSnapshotByTurn := make(map[int][]int)

	if cp.ToolCall != nil {
		if st.state.CurrentTurnID == 0 {
			st.state.CurrentTurnID = 1
			st.turns[1] = &turnRecord{TurnID: 1}
		}
		cur := st.turns[st.state.CurrentTurnID]
		if cur == nil {
			cur = &turnRecord{TurnID: st.state.CurrentTurnID}
			st.turns[st.state.CurrentTurnID] = cur
		}
		trCopy := *cp.ToolCall
		if len(cp.ToolCall.Arguments) > 0 {
			trCopy.Arguments = append(json.RawMessage(nil), cp.ToolCall.Arguments...)
		}
		cur.ToolRecords = append(cur.ToolRecords, trCopy)
		dirtyTurns[cur.TurnID] = struct{}{}

		// Mechanical interception if a caller commits get_turn_raw metadata directly via RecordToolCall.
		if strings.EqualFold(strings.TrimSpace(cp.ToolCall.ToolName), "get_turn_raw") && !cp.ToolCall.IsError {
			var gArgs struct {
				TurnID int `json:"turn_id"`
			}
			if json.Unmarshal(cp.ToolCall.Arguments, &gArgs) == nil && gArgs.TurnID > 0 && gArgs.TurnID < cur.TurnID {
				st.state.RecalledInCurrent = dedupSortInts(append(st.state.RecalledInCurrent, gArgs.TurnID))
			}
		}
	}

	for _, rawMsg := range cp.Messages {
		m := cloneMessage(rawMsg)
		role := strings.ToLower(strings.TrimSpace(m.Role))

		if role == "user" || st.state.CurrentTurnID == 0 {
			// If previous turn was never closed cleanly before next user message, finalize & summarize it now.
			if prevID := st.state.CurrentTurnID; prevID > 0 {
				if prev := st.turns[prevID]; prev != nil && !prev.Completed {
					prev.Completed = true
					dirtyTurns[prevID] = struct{}{}
					if _, hasSum := st.summaries[prevID]; !hasSum {
						turnsToSummarize = append(turnsToSummarize, prevID)
						recallSnapshotByTurn[prevID] = append([]int(nil), st.state.RecalledInCurrent...)
						st.state.RecalledInCurrent = nil
					}
				}
			}

			st.state.CurrentTurnID++
			newID := st.state.CurrentTurnID
			st.turns[newID] = &turnRecord{TurnID: newID}
			st.state.RecalledInCurrent = nil
		}

		cur := st.turns[st.state.CurrentTurnID]
		if cur == nil {
			cur = &turnRecord{TurnID: st.state.CurrentTurnID}
			st.turns[st.state.CurrentTurnID] = cur
		}
		st.state.NextMsgSeq++
		cur.Messages = append(cur.Messages, storedMessage{
			Seq: st.state.NextMsgSeq,
			Msg: m,
		})
		dirtyTurns[cur.TurnID] = struct{}{}

		// At turn end (assistant final reply without tool_calls), while ephemeral read results
		// are still intact inside cur.Messages, silently generate and persist the immutable L1 summary.
		if role == "assistant" && len(m.ToolCalls) == 0 {
			cur.Completed = true
			if _, hasSum := st.summaries[cur.TurnID]; !hasSum {
				turnsToSummarize = append(turnsToSummarize, cur.TurnID)
				recallSnapshotByTurn[cur.TurnID] = append([]int(nil), st.state.RecalledInCurrent...)
				st.state.RecalledInCurrent = nil
			}
		}
	}

	for tid := range dirtyTurns {
		if err := st.saveTurn(st.turns[tid]); err != nil {
			return ipc.InvokeResult{Output: err.Error(), IsError: true}
		}
	}

	summaryCtx, cancelSummary := withSummaryBudget(ctx)
	defer cancelSummary()
	for _, tid := range dedupSortInts(turnsToSummarize) {
		if st.summaries[tid] != nil {
			continue
		}
		tr := st.turns[tid]
		if tr == nil {
			continue
		}
		recalls := recallSnapshotByTurn[tid]
		sumText, degraded := e.proxy.summarizeTurnWithContext(
			summaryCtx, cid, tr, cfgSnap.SummaryTargetChars, recalls,
			buildTurnSummaryContextLocked(st, tid, params),
		)
		if err := st.saveImmutableSummary(&turnSummaryRecord{
			TurnID:        tid,
			RecalledTurns: dedupSortInts(recalls),
			Summary:       sumText,
			CreatedAt:     time.Now().UTC().Format(time.RFC3339),
			Degraded:      degraded,
		}); err != nil {
			e.notePersistenceError(err)
			// Persist raw turn/seq state without advancing summary watermarks or window
			// policy so the turn stays visible and recoverable on retry/restart.
			_ = st.saveState()
			return ipc.InvokeResult{Output: fmt.Sprintf("persist immutable summary for turn %d: %v", tid, err), IsError: true}
		}
	}

	if len(turnsToSummarize) > 0 || len(cp.Messages) > 0 {
		if err := e.applyWindowPolicyLocked(summaryCtx, cid, st, cfgSnap, params); err != nil {
			return ipc.InvokeResult{Output: err.Error(), IsError: true}
		}
	}

	if err := st.saveState(); err != nil {
		return ipc.InvokeResult{Output: err.Error(), IsError: true}
	}
	return ipc.InvokeResult{Output: `{"ok":true}`}
}

func (e *Engine) ensureSummaryLocked(ctx context.Context, cid string, st *sessionStore, turnID, targetChars int, params ipc.InvokeParams) error {
	if st.summaries[turnID] != nil {
		return nil
	}
	tr := st.turns[turnID]
	if tr == nil {
		return nil
	}
	var recalls []int
	if turnID == st.state.CurrentTurnID {
		recalls = append([]int(nil), st.state.RecalledInCurrent...)
	}
	sumText, degraded := e.proxy.summarizeTurnWithContext(
		ctx, cid, tr, targetChars, recalls,
		buildTurnSummaryContextLocked(st, turnID, params),
	)
	if err := st.saveImmutableSummary(&turnSummaryRecord{
		TurnID:        turnID,
		RecalledTurns: dedupSortInts(recalls),
		Summary:       sumText,
		CreatedAt:     time.Now().UTC().Format(time.RFC3339),
		Degraded:      degraded,
	}); err != nil {
		e.notePersistenceError(err)
		return fmt.Errorf("persist immutable summary for turn %d: %w", turnID, err)
	}
	return nil
}

func (e *Engine) handleAssemble(ctx context.Context, params ipc.InvokeParams) ipc.InvokeResult {
	var ap assemblePayload
	if len(params.Payload) > 0 && string(params.Payload) != "null" {
		if err := json.Unmarshal(params.Payload, &ap); err != nil {
			return ipc.InvokeResult{Output: fmt.Sprintf("invalid context_assemble payload: %v", err), IsError: true}
		}
	}
	cid := resolveSessionID(ap.ContextID, params.ContextID)
	se, release, err := e.acquireSession(cid)
	if err != nil {
		return ipc.InvokeResult{Output: err.Error(), IsError: true}
	}
	defer release()

	cfgSnap, cfgErr := e.effectiveConfigForSession(ap.ContextConfig, params)
	if cfgErr != nil {
		return ipc.InvokeResult{Output: cfgErr.Error(), IsError: true}
	}

	se.opMu.Lock()
	defer se.opMu.Unlock()
	st := se.store
	rememberPromptEnvelopeLocked(st, params)

	summaryCtx, cancelSummary := withSummaryBudget(ctx)
	defer cancelSummary()
	beforeState, _ := json.Marshal(st.state)
	if err := e.applyWindowPolicyLocked(summaryCtx, cid, st, cfgSnap, params); err != nil {
		return ipc.InvokeResult{Output: err.Error(), IsError: true}
	}
	assembled := buildAssembledMessagesLocked(st)
	afterState, _ := json.Marshal(st.state)
	if string(beforeState) != string(afterState) {
		if err := st.saveState(); err != nil {
			return ipc.InvokeResult{Output: err.Error(), IsError: true}
		}
	}
	return encodeAssembleResult(assembled, st.state.PrefixEpoch)
}

func (e *Engine) applyWindowPolicyLocked(ctx context.Context, cid string, st *sessionStore, cfg configSnapshot, params ipc.InvokeParams) error {
	turnIDs := st.sortedTurnIDs()
	if len(turnIDs) == 0 {
		if cfg.WindowMode == WindowModeRolling && st.state.LastAssembledMode != WindowModeRolling {
			st.state.LastAssembledMode = WindowModeRolling
		}
		return nil
	}

	n := cfg.KeepRecentTurns
	if n < 1 {
		n = defaultKeepRecentTurns
	}

	if st.state.VisibleRawFromTurn <= st.state.IndexedUptoTurn {
		st.state.VisibleRawFromTurn = st.state.IndexedUptoTurn + 1
	}

	rawCompleted, hasActive := collectRawTurnsStatus(st, turnIDs)

	if cfg.WindowMode == WindowModeRolling {
		// Rolling mode: strict n-turn raw window, sliding turn-by-turn, incrementing prefix_epoch every turn.
		maxCompletedRaw := n
		if hasActive {
			maxCompletedRaw = n - 1
			if maxCompletedRaw < 0 {
				maxCompletedRaw = 0
			}
		}
		for len(rawCompleted) > maxCompletedRaw {
			foldID := rawCompleted[0]
			if err := e.ensureSummaryLocked(ctx, cid, st, foldID, cfg.SummaryTargetChars, params); err != nil {
				return err
			}
			st.state.IndexedUptoTurn = foldID
			st.state.VisibleRawFromTurn = foldID + 1
			rawCompleted = rawCompleted[1:]
		}
		if st.state.CurrentTurnID > 0 &&
			(st.state.LastRollingTurnID != st.state.CurrentTurnID || st.state.LastAssembledMode != WindowModeRolling) {
			st.state.PrefixEpoch++
			st.state.LastRollingTurnID = st.state.CurrentTurnID
		}
		st.state.LastAssembledMode = WindowModeRolling
		return nil
	}

	// Frozen mode (default): rotation triggers ONLY when len(completedRawTurns) >= 2*n
	// (strictly NEVER >= 2*n-1): when triggered after the 2n-th turn completes, promote oldest
	// n completed turns to immutable L1 summaries, leaving strictly n turns in raw hot window
	// (so steady-state historical raw turns stay at most 2n - 1), WITHIN prefix_epoch update below.
	triggerCount := 2 * n
	folded := false
	for len(rawCompleted) >= triggerCount {
		batch := rawCompleted[:n]
		// Persist every summary in the batch before advancing any watermark past it.
		for _, foldID := range batch {
			if err := e.ensureSummaryLocked(ctx, cid, st, foldID, cfg.SummaryTargetChars, params); err != nil {
				return err
			}
		}
		for _, foldID := range batch {
			if foldID > st.state.IndexedUptoTurn {
				st.state.IndexedUptoTurn = foldID
			}
			st.state.VisibleRawFromTurn = foldID + 1
			folded = true
		}
		rawCompleted = rawCompleted[n:]
	}
	if folded {
		// Rotation replaces raw turns with immutable summaries: the assembled
		// prefix changed and the kernel must invalidate its frozen prefix cache.
		st.state.PrefixEpoch++
	}
	st.state.LastAssembledMode = WindowModeFrozen
	return nil
}

func collectRawTurnsStatus(st *sessionStore, turnIDs []int) (rawCompleted []int, hasActive bool) {
	for _, tid := range turnIDs {
		if tid < st.state.VisibleRawFromTurn {
			continue
		}
		tr := st.turns[tid]
		if tr == nil {
			continue
		}
		if tr.Completed {
			rawCompleted = append(rawCompleted, tid)
		} else {
			hasActive = true
		}
	}
	return rawCompleted, hasActive
}

func (e *Engine) handleOverflow(ctx context.Context, params ipc.InvokeParams) ipc.InvokeResult {
	var op overflowPayload
	if len(params.Payload) > 0 && string(params.Payload) != "null" {
		if err := json.Unmarshal(params.Payload, &op); err != nil {
			return ipc.InvokeResult{Output: fmt.Sprintf("invalid context_overflow payload: %v", err), IsError: true}
		}
	}
	cid := resolveSessionID(op.ContextID, params.ContextID)
	se, release, err := e.acquireSession(cid)
	if err != nil {
		return ipc.InvokeResult{Output: err.Error(), IsError: true}
	}
	defer release()

	cfgSnap, cfgErr := e.effectiveConfigForSession(op.ContextConfig, params)
	if cfgErr != nil {
		return ipc.InvokeResult{Output: cfgErr.Error(), IsError: true}
	}

	se.opMu.Lock()
	defer se.opMu.Unlock()
	st := se.store
	rememberPromptEnvelopeLocked(st, params)
	summaryCtx, cancelSummary := withSummaryBudget(ctx)
	defer cancelSummary()

	// Step 1: Compact all existing scattered L1 summaries (plus any existing L2 library at the same level)
	// weighted by recall_count into one L2 library, incrementing prefix_epoch.
	if st.state.IndexedUptoTurn > st.state.LibraryUptoTurn {
		var scattered []*turnSummaryRecord
		for tid := st.state.LibraryUptoTurn + 1; tid <= st.state.IndexedUptoTurn; tid++ {
			if st.summaries[tid] == nil {
				if err := e.ensureSummaryLocked(summaryCtx, cid, st, tid, cfgSnap.SummaryTargetChars, params); err != nil {
					return ipc.InvokeResult{Output: err.Error(), IsError: true}
				}
			}
			if sr := st.summaries[tid]; sr != nil {
				scattered = append(scattered, sr)
			}
		}
		if len(scattered) > 0 {
			newName, mergedTurnIDs, degraded := e.proxy.compactLibrary(summaryCtx, cid, st.library, scattered, st.recallCounts)
			st.state.LibraryMergeSeq++
			lib := &libraryRecord{
				LibraryID:  fmt.Sprintf("lib_%d", st.state.LibraryMergeSeq),
				Name:       newName,
				TurnIDs:    mergedTurnIDs,
				MergeCount: st.state.LibraryMergeSeq,
				Degraded:   degraded,
				CreatedAt:  time.Now().UTC().Format(time.RFC3339),
			}
			if sErr := st.saveLibrary(lib); sErr != nil {
				return ipc.InvokeResult{Output: sErr.Error(), IsError: true}
			}
			st.state.LibraryUptoTurn = st.state.IndexedUptoTurn
		}
	}

	// Step 2: Convert all loaded historical raw turns in the hot window into L1 turn summaries.
	// Summaries must be durable before watermarks move past the turns they cover.
	turnIDs := st.sortedTurnIDs()
	convertedHistory := 0
	newIndexed := st.state.IndexedUptoTurn
	newVisible := st.state.VisibleRawFromTurn
	for _, tid := range turnIDs {
		if tid < st.state.VisibleRawFromTurn {
			continue
		}
		tr := st.turns[tid]
		if tr == nil || !tr.Completed {
			continue
		}
		if err := e.ensureSummaryLocked(summaryCtx, cid, st, tid, cfgSnap.SummaryTargetChars, params); err != nil {
			return ipc.InvokeResult{Output: err.Error(), IsError: true}
		}
		if tid > newIndexed {
			newIndexed = tid
		}
		newVisible = tid + 1
		convertedHistory++
	}
	if convertedHistory > 0 {
		st.state.IndexedUptoTurn = newIndexed
		st.state.VisibleRawFromTurn = newVisible
	}

	// Always advance prefix_epoch on overflow compaction rebuild.
	st.state.PrefixEpoch++

	assembled := buildAssembledMessagesLocked(st)

	// Step 3: Ultimate single-turn overflow guard.
	// If cleared window + current incomplete turn still exceeds LimitBytes (or upstream reported overflow
	// with zero historical turns cleared), archive active turn progress losslessly and emit interrupted summary.
	afterBytes := estimateMessagesBytes(assembled)
	curTurn := st.turns[st.state.CurrentTurnID]
	unarchivedActive := 0
	if curTurn != nil {
		start := curTurn.InterruptedArchiveEnd
		if start < 0 || start > len(curTurn.Messages) {
			start = 0
		}
		unarchivedActive = len(curTurn.Messages) - start
	}
	// Upstream overflow (LimitBytes<=0 is the normal production path) must trigger
	// the single-turn archive whenever an incomplete active turn still has any
	// unarchived progress, including a single active message and after Step 2
	// converted completed history.
	needSingleTurnFallback := curTurn != nil && !curTurn.Completed && unarchivedActive > 0 &&
		((op.LimitBytes > 0 && afterBytes > op.LimitBytes) || op.LimitBytes <= 0)

	if needSingleTurnFallback {
		maxSumRunes := cfgSnap.SummaryTargetChars
		if op.LimitBytes > 0 && op.LimitBytes/4 < maxSumRunes {
			maxSumRunes = op.LimitBytes / 4
		}
		if maxSumRunes < 80 {
			maxSumRunes = 80
		}
		interSum, _ := e.proxy.summarizeInterruptedTurnWithContext(
			summaryCtx, cid, curTurn, maxSumRunes,
			buildTurnSummaryContextLocked(st, curTurn.TurnID, params),
		)
		oldArchiveEnd, oldSummary := curTurn.InterruptedArchiveEnd, curTurn.InterruptedSummary
		curTurn.InterruptedArchiveEnd = len(curTurn.Messages)
		curTurn.InterruptedSummary = interSum
		if sErr := st.saveTurn(curTurn); sErr != nil {
			curTurn.InterruptedArchiveEnd = oldArchiveEnd
			curTurn.InterruptedSummary = oldSummary
			return ipc.InvokeResult{Output: fmt.Sprintf("persist interrupted turn archive: %v", sErr), IsError: true}
		}
		assembled = buildAssembledMessagesLocked(st)
	}

	if err := st.saveState(); err != nil {
		return ipc.InvokeResult{Output: err.Error(), IsError: true}
	}
	return encodeAssembleResult(assembled, st.state.PrefixEpoch)
}

// handleCompact performs a manually triggered compaction of one session context.
// It converts all completed raw turns in the hot window into immutable L1
// summaries, then merges every scattered L1 summary into the single L2 library
// (same-level merge, never L3). Any incomplete active turn stays raw so the
// user can keep working; prefix_epoch advances when the assembled prefix changes.
func (e *Engine) handleCompact(ctx context.Context, params ipc.InvokeParams) ipc.InvokeResult {
	var cp compactPayload
	if len(params.Payload) > 0 && string(params.Payload) != "null" {
		if err := json.Unmarshal(params.Payload, &cp); err != nil {
			return ipc.InvokeResult{Output: fmt.Sprintf("invalid context_compact payload: %v", err), IsError: true}
		}
	}
	cid := strings.TrimSpace(cp.ContextID)
	if cid == "" {
		cid = strings.TrimSpace(cp.SessionID)
	}
	if cid == "" {
		cid = strings.TrimSpace(params.ContextID)
	}
	if cid == "" {
		return ipc.InvokeResult{Output: `{"compacted":false,"dropped_units":0,"reason":"unknown context"}`}
	}

	se, exists, release, err := e.lookupExistingSession(cid)
	if err != nil {
		return ipc.InvokeResult{Output: err.Error(), IsError: true}
	}
	if !exists || se == nil {
		return ipc.InvokeResult{Output: `{"compacted":false,"dropped_units":0,"reason":"unknown context"}`}
	}
	defer release()

	cfgSnap, cfgErr := e.effectiveConfigForSession(cp.ContextConfig, params)
	if cfgErr != nil {
		return ipc.InvokeResult{Output: cfgErr.Error(), IsError: true}
	}

	se.opMu.Lock()
	defer se.opMu.Unlock()
	st := se.store
	envelopeChanged := rememberPromptEnvelopeLocked(st, params)
	summaryCtx, cancelSummary := withSummaryBudget(ctx)
	defer cancelSummary()

	// Step 1: Convert every completed raw turn still in the hot window into an
	// immutable L1 summary. Incomplete active turns stay raw.
	maxCompleted := 0
	for _, tid := range st.sortedTurnIDs() {
		tr := st.turns[tid]
		if tr == nil || !tr.Completed {
			continue
		}
		if st.summaries[tid] == nil {
			if sErr := e.ensureSummaryLocked(summaryCtx, cid, st, tid, cfgSnap.SummaryTargetChars, params); sErr != nil {
				return ipc.InvokeResult{Output: sErr.Error(), IsError: true}
			}
		}
		if tid > maxCompleted {
			maxCompleted = tid
		}
	}

	changed := false
	if maxCompleted > 0 {
		if maxCompleted > st.state.IndexedUptoTurn {
			st.state.IndexedUptoTurn = maxCompleted
			changed = true
		}
		nextVisible := maxCompleted + 1
		if nextVisible > st.state.VisibleRawFromTurn {
			st.state.VisibleRawFromTurn = nextVisible
			changed = true
		}
	}

	// Step 2: Merge all scattered L1 summaries into the single L2 library at the
	// same level, weighted by independent recall counts.
	if st.state.IndexedUptoTurn > st.state.LibraryUptoTurn {
		var scattered []*turnSummaryRecord
		for tid := st.state.LibraryUptoTurn + 1; tid <= st.state.IndexedUptoTurn; tid++ {
			if sr := st.summaries[tid]; sr != nil {
				scattered = append(scattered, sr)
			}
		}
		if len(scattered) > 0 {
			newName, mergedTurnIDs, degraded := e.proxy.compactLibrary(summaryCtx, cid, st.library, scattered, st.recallCounts)
			st.state.LibraryMergeSeq++
			lib := &libraryRecord{
				LibraryID:  fmt.Sprintf("lib_%d", st.state.LibraryMergeSeq),
				Name:       newName,
				TurnIDs:    mergedTurnIDs,
				MergeCount: st.state.LibraryMergeSeq,
				Degraded:   degraded,
				CreatedAt:  time.Now().UTC().Format(time.RFC3339),
			}
			if sErr := st.saveLibrary(lib); sErr != nil {
				return ipc.InvokeResult{Output: sErr.Error(), IsError: true}
			}
			st.state.LibraryUptoTurn = st.state.IndexedUptoTurn
			changed = true
		}
	}

	if changed {
		st.state.PrefixEpoch++
		if sErr := st.saveState(); sErr != nil {
			return ipc.InvokeResult{Output: sErr.Error(), IsError: true}
		}
	} else if envelopeChanged {
		if sErr := st.saveState(); sErr != nil {
			return ipc.InvokeResult{Output: sErr.Error(), IsError: true}
		}
	}
	return encodeAssembleResult(buildAssembledMessagesLocked(st), st.state.PrefixEpoch)
}

// buildAssembledMessagesLocked strictly enforces the 4-zone cache-stable prefix layout:
//  1. Fixed opening + verbatim anti-hallucination rule (zero dynamic counts)
//  2. L2 Library (only library_id + dense summary name; zero dynamic recall weights)
//  3. Strictly append-only L1 turn summaries (one immutable message per turn; zero dynamic numbers)
//  4. Hot raw turns (active turn preserves ephemeral bodies; completed raw turns collapse ephemeral cross-turn)
func buildAssembledMessagesLocked(st *sessionStore) []Message {
	out := make([]Message, 0, 16)

	// Zone 1: Fixed Opening + Verbatim Anti-Hallucination Rule
	out = append(out, Message{
		Role:    "system",
		Content: FixedOpeningPrompt,
	})

	// Zone 2: L2 Library (library_id + high-density library name ONLY, zero dynamic weights)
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

	// Zone 4: Hot Raw Turns (turns >= VisibleRawFromTurn)
	turnIDs := st.sortedTurnIDs()
	for _, tid := range turnIDs {
		if tid < st.state.VisibleRawFromTurn {
			continue
		}
		tr := st.turns[tid]
		if tr == nil || len(tr.Messages) == 0 {
			continue
		}
		isCurrentActiveTurn := tr.TurnID == st.state.CurrentTurnID && !tr.Completed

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
			if !isCurrentActiveTurn && strings.EqualFold(cp.Role, "tool") && cp.Ephemeral {
				cp.Content = fmt.Sprintf("[ephemeral tool output collapsed cross-turn | tool=%s | call_id=%s | original_bytes=%d]",
					cp.ToolName, cp.ToolCallID, len(cp.Content))
				cp.Parts = nil
			}
			out = append(out, cp)
		}
	}

	return out
}

func (e *Engine) toolOpenLibrary(params ipc.InvokeParams) ipc.InvokeResult {
	var args struct {
		LibraryID string `json:"library_id"`
		Offset    int    `json:"offset"`
		Limit     int    `json:"limit"`
	}
	if len(params.Payload) > 0 && strings.TrimSpace(string(params.Payload)) != "null" {
		if err := json.Unmarshal(params.Payload, &args); err != nil {
			return ipc.InvokeResult{
				Output:    fmt.Sprintf("invalid open_library arguments: %v", err),
				IsError:   true,
				Ephemeral: true,
			}
		}
	}
	libID := strings.TrimSpace(args.LibraryID)
	if libID == "" {
		return ipc.InvokeResult{
			Output:    "open_library error: library_id is required",
			IsError:   true,
			Ephemeral: true,
		}
	}
	offset := args.Offset
	if offset < 0 {
		offset = 0
	}
	limit := args.Limit
	if limit <= 0 {
		limit = defaultOpenLibraryLimit
	}
	if limit > maxOpenLibraryLimit {
		limit = maxOpenLibraryLimit
	}

	cid := resolveSessionID(params.ContextID, "")
	se, release, err := e.acquireSession(cid)
	if err != nil {
		return ipc.InvokeResult{Output: err.Error(), IsError: true, Ephemeral: true}
	}
	defer release()

	se.opMu.Lock()
	defer se.opMu.Unlock()
	st := se.store

	if st.library == nil {
		return ipc.InvokeResult{
			Output:    fmt.Sprintf("library %q not found: no L2 library exists in this session yet", libID),
			IsError:   true,
			Ephemeral: true,
		}
	}
	if !strings.EqualFold(st.library.LibraryID, libID) {
		return ipc.InvokeResult{
			Output:    fmt.Sprintf("library %q not found (active library_id is %q)", libID, st.library.LibraryID),
			IsError:   true,
			Ephemeral: true,
		}
	}

	type turnItem struct {
		TurnID      int    `json:"turn_id"`
		RecallCount int    `json:"recall_count"`
		Summary     string `json:"summary"`
	}
	sortedIDs := dedupSortInts(st.library.TurnIDs)
	totalTurns := len(sortedIDs)
	if offset > totalTurns {
		offset = totalTurns
	}
	end := offset + limit
	if end > totalTurns {
		end = totalTurns
	}

	budget := maxToolOutputBytes - 512 // reserve envelope/header budget
	items := make([]turnItem, 0, end-offset)
	truncatedItems := false
	for idx, tid := range sortedIDs[offset:end] {
		sumText := ""
		if sr := st.summaries[tid]; sr != nil {
			sumText = sr.Summary
		} else if tr := st.turns[tid]; tr != nil {
			sumText = buildDegradedTurnSummary(tr, defaultSummaryTargetChars)
		}
		item := turnItem{
			TurnID:      tid,
			RecallCount: st.recallCounts[tid],
			Summary:     sumText,
		}
		raw, _ := json.Marshal(item)
		remainingItems := (end - offset) - idx
		if remainingItems < 1 {
			remainingItems = 1
		}
		// Honor pagination limit even for huge summaries by sharing the remaining
		// byte budget across the still-requested entries and truncating previews.
		perItem := budget
		if remainingItems > 1 {
			perItem = budget / remainingItems
			if perItem < 512 {
				perItem = budget
			}
		}
		if len(raw) > perItem {
			overhead := len(raw) - len(sumText)
			availBytes := perItem - overhead - 32
			if availBytes < 32 {
				availBytes = 32
			}
			runes := utf8.RuneCountInString(sumText)
			targetRunes := 0
			if runes > 0 && len(sumText) > 0 {
				targetRunes = availBytes * runes / len(sumText)
			}
			if targetRunes < 1 {
				targetRunes = 1
			}
			if targetRunes < runes {
				item.Summary = trimHeadTailRunes(sumText, targetRunes)
				raw, _ = json.Marshal(item)
			}
		}
		if len(raw) > perItem && len(items) == 0 {
			// Single pathological entry: guarantee bounded output for the first page.
			overhead := len(raw) - len(item.Summary)
			availBytes := budget - overhead - 32
			if availBytes < 32 {
				availBytes = 32
			}
			runes := utf8.RuneCountInString(item.Summary)
			targetRunes := 1
			if runes > 0 && len(item.Summary) > 0 {
				targetRunes = availBytes * runes / len(item.Summary)
				if targetRunes < 1 {
					targetRunes = 1
				}
			}
			item.Summary = trimHeadTailRunes(item.Summary, targetRunes)
			raw, _ = json.Marshal(item)
		}
		if len(raw) > budget {
			if len(items) > 0 {
				truncatedItems = true
				break
			}
			if len(raw) > perItem && utf8.RuneCountInString(item.Summary) > 1 {
				truncatedItems = true
			}
		}
		if len(raw) > budget && len(items) > 0 {
			truncatedItems = true
			break
		}
		items = append(items, item)
		budget -= len(raw)
		if budget < 256 {
			truncatedItems = true
			break
		}
	}
	nextOffset := offset + len(items)
	hasMore := nextOffset < totalTurns
	truncated := truncatedItems || hasMore
	outBytes, _ := json.Marshal(map[string]any{
		"library_id":   st.library.LibraryID,
		"library_name": st.library.Name,
		"turns":        items,
		"total_turns":  totalTurns,
		"offset":       offset,
		"limit":        limit,
		"next_offset":  nextOffset,
		"truncated":    truncated,
	})
	return ipc.InvokeResult{
		Output:    string(outBytes),
		Ephemeral: true,
	}
}

// shrinkMessageToBudget trims content / inline media bytes on a clone so one message
// can be represented within maxBytes without corrupting UTF-8. Returns whether it changed.
func shrinkMessageToBudget(m *Message, maxBytes int) bool {
	if maxBytes < 128 {
		maxBytes = 128
	}
	raw, _ := json.Marshal(m)
	if len(raw) <= maxBytes {
		return false
	}
	changed := false
	for pi := range m.Parts {
		if len(m.Parts[pi].Data) > 0 {
			p := m.Parts[pi]
			m.Parts[pi] = ContentPart{
				Type:     "text",
				Text:     fmt.Sprintf("[media attachment %s (%s) omitted from bounded tool output]", p.Filename, p.MimeType),
				Filename: p.Filename,
			}
			changed = true
		}
	}
	raw, _ = json.Marshal(m)
	if len(raw) <= maxBytes {
		return changed
	}
	// Trim large text parts first, then content, using rune-safe head+tail trimming.
	for pi := range m.Parts {
		if strings.TrimSpace(m.Parts[pi].Text) == "" {
			continue
		}
		raw, _ = json.Marshal(m)
		if len(raw) <= maxBytes {
			return true
		}
		excess := len(raw) - maxBytes
		cur := utf8.RuneCountInString(m.Parts[pi].Text)
		target := cur - (excess+2)/3
		if target < 1 {
			target = 1
		}
		if target >= cur {
			target = cur - 1
		}
		m.Parts[pi].Text = trimHeadTailRunes(m.Parts[pi].Text, target)
		changed = true
	}
	raw, _ = json.Marshal(m)
	if len(raw) <= maxBytes {
		return changed
	}
	excess := len(raw) - maxBytes
	cur := utf8.RuneCountInString(m.Content)
	if cur > 1 {
		target := cur - (excess+2)/3
		if target < 1 {
			target = 1
		}
		if target >= cur {
			target = cur - 1
		}
		m.Content = trimHeadTailRunes(m.Content, target)
		changed = true
	}
	// Last-resort: drop oversized raw tool-call arguments into a safe placeholder.
	raw, _ = json.Marshal(m)
	for ci := range m.ToolCalls {
		if len(raw) <= maxBytes {
			break
		}
		if len(m.ToolCalls[ci].Arguments) > 64 {
			m.ToolCalls[ci].Arguments = json.RawMessage(`{"truncated":true}`)
			changed = true
			raw, _ = json.Marshal(m)
		}
	}
	return changed
}

func (e *Engine) toolGetTurnRaw(params ipc.InvokeParams) ipc.InvokeResult {
	var args struct {
		TurnID   json.RawMessage `json:"turn_id"`
		Offset   int             `json:"offset"`
		Limit    int             `json:"limit"`
		MaxChars int             `json:"max_chars"`
	}
	if len(params.Payload) > 0 && strings.TrimSpace(string(params.Payload)) != "null" {
		if err := json.Unmarshal(params.Payload, &args); err != nil {
			return ipc.InvokeResult{
				Output:    fmt.Sprintf("invalid get_turn_raw arguments: %v", err),
				IsError:   true,
				Ephemeral: true,
			}
		}
	}
	turnID, err := parsePositiveIntJSON(args.TurnID)
	if err != nil {
		return ipc.InvokeResult{
			Output:    "get_turn_raw error: turn_id must be a positive integer",
			IsError:   true,
			Ephemeral: true,
		}
	}
	offset := args.Offset
	if offset < 0 {
		offset = 0
	}
	limit := args.Limit
	if limit <= 0 {
		limit = defaultTurnRawMsgLimit
	}
	if limit > maxTurnRawMsgLimit {
		limit = maxTurnRawMsgLimit
	}
	budget := maxToolOutputBytes
	if args.MaxChars > 0 && args.MaxChars < budget {
		budget = args.MaxChars
	}
	if budget < 512 {
		budget = 512
	}

	cid := resolveSessionID(params.ContextID, "")
	se, release, err := e.acquireSession(cid)
	if err != nil {
		return ipc.InvokeResult{Output: err.Error(), IsError: true, Ephemeral: true}
	}
	defer release()

	se.opMu.Lock()
	defer se.opMu.Unlock()
	st := se.store

	tr := st.turns[turnID]
	if tr == nil {
		return ipc.InvokeResult{
			Output:    fmt.Sprintf("turn %d not found in lossless history", turnID),
			IsError:   true,
			Ephemeral: true,
		}
	}

	// Strictly immutable old L1 summaries: ONLY increment independent recall_counts.json metadata
	// and record turn_id in current turn's recalled_in_current list for the NEXT turn summary's mechanical prefix.
	st.recallCounts[turnID]++
	if err := st.saveRecallCounts(); err != nil {
		return ipc.InvokeResult{Output: err.Error(), IsError: true, Ephemeral: true}
	}

	if turnID < st.state.CurrentTurnID || tr.Completed {
		st.state.RecalledInCurrent = dedupSortInts(append(st.state.RecalledInCurrent, turnID))
		if err := st.saveState(); err != nil {
			return ipc.InvokeResult{Output: err.Error(), IsError: true, Ephemeral: true}
		}
	}

	totalMessages := len(tr.Messages)
	if offset > totalMessages {
		offset = totalMessages
	}
	end := offset + limit
	if end > totalMessages {
		end = totalMessages
	}
	msgBudget := budget * 3 / 4
	toolBudget := budget - msgBudget

	rawMsgs := make([]Message, 0, end-offset)
	contentTruncated := false
	msgBudgetLeft := msgBudget
	for i := offset; i < end; i++ {
		msg := cloneMessage(tr.Messages[i].Msg)
		raw, _ := json.Marshal(msg)
		remainingMsgs := end - i
		if remainingMsgs < 1 {
			remainingMsgs = 1
		}
		perMsg := msgBudgetLeft
		if remainingMsgs > 1 {
			perMsg = msgBudgetLeft / remainingMsgs
			if perMsg < 512 {
				perMsg = msgBudgetLeft
			}
		}
		if len(raw) > perMsg {
			for pass := 0; pass < 4 && len(raw) > perMsg; pass++ {
				if !shrinkMessageToBudget(&msg, perMsg-32) {
					break
				}
				contentTruncated = true
				raw, _ = json.Marshal(msg)
			}
		}
		if len(raw) > perMsg && len(rawMsgs) == 0 {
			// Guarantee bounded output for the first requested message of a page.
			overhead := len(raw) - len(msg.Content)
			avail := perMsg - overhead - 64
			if avail < 64 {
				avail = 64
			}
			msg.Content = trimHeadTailRunes(msg.Content, avail)
			msg.Parts = nil
			contentTruncated = true
			raw, _ = json.Marshal(msg)
		}
		if len(raw) > msgBudgetLeft {
			if len(rawMsgs) == 0 {
				msg.Content = trimHeadTailRunes(msg.Content, 32)
				msg.Parts = nil
				contentTruncated = true
				raw, _ = json.Marshal(msg)
			}
		}
		if len(raw) > msgBudgetLeft && len(rawMsgs) > 0 {
			contentTruncated = true
			break
		}
		rawMsgs = append(rawMsgs, msg)
		msgBudgetLeft -= len(raw)
		if msgBudgetLeft < 64 {
			if i+1 < end {
				contentTruncated = true
			}
			break
		}
	}
	nextMsgOffset := offset + len(rawMsgs)
	messagesTruncated := contentTruncated || nextMsgOffset < totalMessages

	toolRecords := make([]ToolCallRecord, 0, len(tr.ToolRecords))
	toolTruncated := false
	toolBudgetLeft := toolBudget
	toolLimit := defaultTurnRawToolRecLimit
	for i, rec := range tr.ToolRecords {
		if i >= toolLimit {
			toolTruncated = true
			break
		}
		cp := rec
		cp.Arguments = append(json.RawMessage(nil), rec.Arguments...)
		raw, _ := json.Marshal(cp)
		if len(raw) > toolBudgetLeft {
			if len(toolRecords) == 0 && toolBudgetLeft > 256 {
				// Trim the huge output field for the first record instead of returning nothing.
				excess := len(raw) - toolBudgetLeft
				cur := utf8.RuneCountInString(cp.Output)
				target := cur - excess
				if target < 1 {
					target = 1
				}
				cp.Output = trimHeadTailRunes(cp.Output, target)
				raw, _ = json.Marshal(cp)
				toolRecords = append(toolRecords, cp)
				toolBudgetLeft -= len(raw)
				toolTruncated = true
				break
			}
			toolTruncated = true
			break
		}
		toolRecords = append(toolRecords, cp)
		toolBudgetLeft -= len(raw)
		if toolBudgetLeft < 128 {
			if i+1 < len(tr.ToolRecords) {
				toolTruncated = true
			}
			break
		}
	}

	truncated := messagesTruncated || toolTruncated
	outBytes, _ := json.Marshal(map[string]any{
		"turn_id":                tr.TurnID,
		"completed":              tr.Completed,
		"recall_count":           st.recallCounts[turnID],
		"messages":               rawMsgs,
		"tool_records":           toolRecords,
		"total_messages":         totalMessages,
		"offset":                 offset,
		"limit":                  limit,
		"next_offset":            nextMsgOffset,
		"total_tool_records":     len(tr.ToolRecords),
		"content_truncated":      contentTruncated,
		"tool_records_truncated": toolTruncated,
		"truncated":              truncated,
	})
	return ipc.InvokeResult{
		Output:    string(outBytes),
		Ephemeral: true,
	}
}

func parsePositiveIntJSON(raw json.RawMessage) (int, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return 0, fmt.Errorf("missing integer")
	}
	var n int
	if err := json.Unmarshal([]byte(trimmed), &n); err == nil && n > 0 {
		return n, nil
	}
	var s string
	if err := json.Unmarshal([]byte(trimmed), &s); err == nil {
		parsed, pErr := strconv.Atoi(strings.TrimSpace(s))
		if pErr == nil && parsed > 0 {
			return parsed, nil
		}
	}
	return 0, fmt.Errorf("invalid positive integer")
}

func encodeAssembleResult(msgs []Message, epoch int) ipc.InvokeResult {
	rawMsgs, err := json.Marshal(msgs)
	if err != nil {
		return ipc.InvokeResult{Output: fmt.Sprintf("marshal assembled messages: %v", err), IsError: true}
	}
	outBytes, err := json.Marshal(ipc.ContextAssembleResult{
		Messages:    rawMsgs,
		PrefixEpoch: epoch,
	})
	if err != nil {
		return ipc.InvokeResult{Output: fmt.Sprintf("marshal assemble envelope: %v", err), IsError: true}
	}
	return ipc.InvokeResult{
		Output:      string(outBytes),
		PrefixEpoch: epoch,
	}
}

func estimateMessagesBytes(msgs []Message) int {
	total := 0
	for _, m := range msgs {
		total += len(m.Role) + len(m.Content) + len(m.ToolName) + len(m.ToolCallID)
		for _, p := range m.Parts {
			total += len(p.Type) + len(p.Text) + len(p.MimeType) + len(p.Data) + len(p.URL) + len(p.AttachmentID) + len(p.Filename)
		}
		for _, tc := range m.ToolCalls {
			total += len(tc.ID) + len(tc.Name) + len(tc.Arguments)
		}
	}
	return total
}

// RunStdio serves the 4-method pkg/ipc JSON-RPC 2.0 loop over stdin/stdout until EOF or shutdown.
func RunStdio(ctx context.Context) {
	eng := NewEngine()
	var invokeWG sync.WaitGroup
	defer invokeWG.Wait()
	reader := bufio.NewReaderSize(os.Stdin, 64*1024)

	fmt.Fprintf(os.Stderr, "[%s v%s] started (pid=%d)\n", PluginName, PluginVersion, os.Getpid())

	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 {
			if shouldExit := eng.handleNDJSONLine(ctx, &invokeWG, line); shouldExit {
				fmt.Fprintf(os.Stderr, "[%s] graceful shutdown complete\n", PluginName)
				return
			}
		}
		if err != nil {
			return
		}
	}
}

func (e *Engine) handleNDJSONLine(ctx context.Context, wg *sync.WaitGroup, line []byte) bool {
	req, err := ipc.DecodeRequest(line)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[%s] ignored invalid frame: %v\n", PluginName, err)
		return false
	}

	switch req.Method {
	case ipc.MethodManifest:
		e.writeResponse(req.ID, e.Manifest())
	case ipc.MethodHealth:
		e.writeResponse(req.ID, e.healthResult())
	case ipc.MethodInvoke:
		var params ipc.InvokeParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			e.writeError(req.ID, ipc.CodeInvalidParams, err.Error())
			return false
		}
		ipc.GoInvoke(wg, ctx, req.ID, params, e.Invoke, e.writeResponse)
	case ipc.MethodShutdown:
		e.writeResponse(req.ID, ipc.ShutdownResult{OK: true})
		return true
	default:
		e.writeError(req.ID, ipc.CodeMethodNotFound, "unsupported lifecycle method: "+req.Method)
	}
	return false
}

func (e *Engine) writeResponse(id any, result any) {
	resp, err := ipc.NewResponse(id, result)
	if err != nil {
		e.writeError(id, ipc.CodeInternalError, err.Error())
		return
	}
	b, err := ipc.EncodeNDJSON(resp)
	if err != nil {
		e.writeError(id, ipc.CodeInternalError, err.Error())
		return
	}
	e.writeMu.Lock()
	_, _ = os.Stdout.Write(b)
	e.writeMu.Unlock()
}

func (e *Engine) writeError(id any, code int, msg string) {
	b, _ := ipc.EncodeNDJSON(ipc.NewErrorResponse(id, code, msg))
	e.writeMu.Lock()
	_, _ = os.Stdout.Write(b)
	e.writeMu.Unlock()
}
