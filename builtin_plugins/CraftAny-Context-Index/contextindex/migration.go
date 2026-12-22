package contextindex

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"time"
)

// fallbackPluginDataDir derives the kernel's <dataRoot>/plugin-data/<plugin-id>
// location from CA_PLUGIN_DIR without writing inside the plugin package dir.
func fallbackPluginDataDir(plugDir, pluginName string) string {
	clean := filepath.Clean(plugDir)
	id := filepath.Base(clean)
	parent := filepath.Dir(clean)
	root := filepath.Dir(parent)
	if strings.EqualFold(id, "plugins") || strings.EqualFold(id, "builtin_plugins") {
		// Flat executable layout: CA_PLUGIN_DIR is the shared plugins root.
		root = parent
		id = pluginName
	}
	return filepath.Join(root, "plugin-data", id)
}

// legacyContextStoreRoots returns every historic store location that may exist
// after upgrades. Besides <CA_PLUGIN_DIR>/store (the old in-package layout),
// the plugin used to ship in <dataRoot>/plugins/<plugin-id>/ and stored data
// next to its binary. Modern upgrades run from builtin_plugins/ and keep
// runtime data in <dataRoot>/plugin-data/<plugin-id>, so that older external
// package location must also be migrated.
func legacyContextStoreRoots(target string) []string {
	var candidates []string
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		candidates = append(candidates, filepath.Clean(p))
	}
	if plugDir := strings.TrimSpace(os.Getenv("CA_PLUGIN_DIR")); plugDir != "" {
		clean := filepath.Clean(plugDir)
		add(filepath.Join(clean, "store"))
		base := filepath.Base(clean)
		parent := filepath.Dir(clean)
		if strings.EqualFold(base, "plugins") || strings.EqualFold(base, "builtin_plugins") {
			// Flat executable layout: CA_PLUGIN_DIR is the shared plugins root.
			add(filepath.Join(parent, "plugins", PluginName, "store"))
		} else {
			// Per-plugin package dir: historical external packages lived in
			// <root>/plugins/<id>/ alongside the built-in package tree.
			add(filepath.Join(parent, "plugins", PluginName, "store"))
		}
	}
	if dataDir := strings.TrimSpace(os.Getenv("CRAFTANY_DATA_DIR")); dataDir != "" {
		add(filepath.Join(filepath.Clean(dataDir), "plugins", PluginName, "store"))
	}
	if cleanTarget := strings.TrimSpace(target); cleanTarget != "" {
		// <dataRoot>/plugin-data/<plugin-id> -> <dataRoot>/plugins/<plugin-id>/store
		dataRoot := filepath.Dir(filepath.Dir(filepath.Clean(cleanTarget)))
		if !strings.EqualFold(filepath.Base(filepath.Dir(filepath.Clean(cleanTarget))), "plugin-data") {
			// Fallback layout may place plugin-data directly under the app root.
			dataRoot = filepath.Dir(filepath.Clean(cleanTarget))
		}
		add(filepath.Join(dataRoot, "plugins", PluginName, "store"))
	}
	seen := make(map[string]struct{}, len(candidates))
	out := make([]string, 0, len(candidates))
	for _, c := range candidates {
		key := strings.ToLower(filepath.Clean(c))
		if _, ok := seen[key]; ok {
			continue
		}
		// Never treat the migration target itself (or anything inside it) as legacy.
		if strings.TrimSpace(target) != "" {
			if same, nested, _ := absPathsEqualOrNested(c, target); same || nested {
				continue
			}
		}
		seen[key] = struct{}{}
		out = append(out, c)
	}
	return out
}

func logMigrationFailure(err error) {
	if err == nil {
		return
	}
	fmt.Fprintf(os.Stderr, "[%s] legacy store migration incomplete (legacy data preserved): %v\n", PluginName, err)
}

// migrateLegacyStoreRoot keeps the historic void signature; migration failures
// are observable through resolveDefaultStoreRootDetailed / Engine.MigrationError
// and are logged to stderr.
func migrateLegacyStoreRoot(target string) {
	if err := migrateLegacyStoreRootDetailed(target); err != nil {
		logMigrationFailure(err)
	}
}

func migrateLegacyStoreRootDetailed(target string) error {
	return migrateLegacyStoreRootDetailedProgress(target, nil)
}

func migrateLegacyStoreRootDetailedProgress(target string, onProgress func(files int)) error {
	roots := legacyContextStoreRoots(target)
	if len(roots) == 0 {
		return nil
	}
	processed := 0
	var errs []error
	for _, legacy := range roots {
		if err := migrateContextStoreDirProgress(legacy, target, func() {
			processed++
			if onProgress != nil {
				onProgress(processed)
			}
		}); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func absPathsEqualOrNested(legacy, target string) (same bool, targetInsideLegacy bool, err error) {
	absLegacy, lErr := filepath.Abs(legacy)
	absTarget, tErr := filepath.Abs(target)
	if lErr != nil || tErr != nil {
		return false, false, nil
	}
	if strings.EqualFold(filepath.Clean(absTarget), filepath.Clean(absLegacy)) {
		return true, false, nil
	}
	rel, rErr := filepath.Rel(absLegacy, absTarget)
	if rErr == nil && rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator)) && !filepath.IsAbs(rel) {
		return false, true, nil
	}
	return false, false, nil
}

func migrateContextStoreDirProgress(legacy, target string, onFile func()) error {
	same, nested, _ := absPathsEqualOrNested(legacy, target)
	if same {
		return nil
	}
	if nested {
		return fmt.Errorf("plugin data dir %q is inside legacy store %q; refusing migration", target, legacy)
	}
	info, err := os.Stat(legacy)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("stat legacy store %q: %w", legacy, err)
	}
	if !info.IsDir() {
		return fmt.Errorf("legacy store %q is not a directory", legacy)
	}
	if err := os.MkdirAll(target, 0o755); err != nil {
		return fmt.Errorf("create plugin data dir %q: %w", target, err)
	}

	var errs []error
	walkErr := filepath.WalkDir(legacy, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			errs = append(errs, fmt.Errorf("walk %q: %w", path, walkErr))
			return nil
		}
		rel, relErr := filepath.Rel(legacy, path)
		if relErr != nil {
			errs = append(errs, fmt.Errorf("relative path for %q: %w", path, relErr))
			return nil
		}
		if rel == "." {
			return nil
		}
		dst := filepath.Join(target, rel)
		if d.IsDir() {
			if mkErr := os.MkdirAll(dst, 0o755); mkErr != nil {
				errs = append(errs, fmt.Errorf("create dir %q: %w", dst, mkErr))
			}
			return nil
		}
		if migErr := migrateContextFile(rel, path, dst, d); migErr != nil {
			errs = append(errs, fmt.Errorf("%s: %w", filepath.ToSlash(rel), migErr))
		}
		if onFile != nil {
			onFile()
		}
		return nil
	})
	if walkErr != nil {
		errs = append(errs, walkErr)
	}
	if len(errs) > 0 {
		return errors.Join(errs...)
	}
	if err := os.RemoveAll(legacy); err != nil {
		return fmt.Errorf("remove legacy store %q: %w", legacy, err)
	}
	return nil
}

func writeBytesAtomic(targetPath string, data []byte, mode fs.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(targetPath), 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(targetPath), ".tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
	}
	if mode != 0 {
		_ = tmp.Chmod(mode.Perm())
	}
	if _, err := tmp.Write(data); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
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

func verifyFileBytes(path string, want []byte) error {
	got, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("verify %q: %w", path, err)
	}
	if !bytes.Equal(got, want) {
		return fmt.Errorf("verify %q: content mismatch after write", path)
	}
	return nil
}

func migrateContextFile(rel, srcPath, dstPath string, d fs.DirEntry) error {
	raw, err := os.ReadFile(srcPath)
	if err != nil {
		return fmt.Errorf("read legacy file: %w", err)
	}
	mode := fs.FileMode(0o644)
	var srcMod time.Time
	if info, infoErr := d.Info(); infoErr == nil {
		if perm := info.Mode().Perm(); perm != 0 {
			mode = perm
		}
		srcMod = info.ModTime()
	}

	dstInfo, statErr := os.Stat(dstPath)
	if errors.Is(statErr, os.ErrNotExist) {
		if err := writeBytesAtomic(dstPath, raw, mode); err != nil {
			return err
		}
		return verifyFileBytes(dstPath, raw)
	}
	if statErr != nil {
		return fmt.Errorf("stat target: %w", statErr)
	}
	if dstInfo.IsDir() {
		return fmt.Errorf("target path %q is a directory", dstPath)
	}
	dstRaw, err := os.ReadFile(dstPath)
	if err != nil {
		return fmt.Errorf("read target: %w", err)
	}
	if bytes.Equal(dstRaw, raw) {
		return nil
	}
	return mergeContextFile(rel, dstPath, dstRaw, raw, mode, srcMod, dstInfo.ModTime())
}

func hashShort(raw []byte) string {
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:8])
}

// preserveContextConflict stores the losing/conflicting legacy payload under a
// conflicts/ subdirectory next to the destination (never overwriting the target
// and never altering loader-visible file names).
func preserveContextConflict(dstPath string, raw []byte, mode fs.FileMode) error {
	conflictPath := filepath.Join(filepath.Dir(dstPath), "conflicts", filepath.Base(dstPath)+"."+hashShort(raw)+".legacy-conflict")
	if existing, err := os.ReadFile(conflictPath); err == nil && bytes.Equal(existing, raw) {
		return nil
	}
	if err := writeBytesAtomic(conflictPath, raw, mode); err != nil {
		return fmt.Errorf("preserve legacy conflict: %w", err)
	}
	return verifyFileBytes(conflictPath, raw)
}

func marshalIndented(v any) ([]byte, error) {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(data, '\n'), nil
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func maxUint64(a, b uint64) uint64 {
	if a > b {
		return a
	}
	return b
}

func mergeContextFile(rel, dstPath string, dstRaw, srcRaw []byte, mode fs.FileMode, srcMod, dstMod time.Time) error {
	cleanRel := filepath.ToSlash(rel)
	parts := strings.Split(cleanRel, "/")
	base := filepath.Base(cleanRel)
	parent := ""
	if len(parts) >= 2 {
		parent = parts[len(parts)-2]
	}
	lowerBase := strings.ToLower(base)
	isJSON := strings.HasSuffix(lowerBase, ".json")

	switch {
	case isJSON && strings.EqualFold(base, "state.json"):
		return mergeContextStateFile(dstPath, dstRaw, srcRaw, mode, srcMod, dstMod)
	case isJSON && strings.EqualFold(base, "recall_counts.json"):
		return mergeContextRecallCountsFile(dstPath, dstRaw, srcRaw, mode)
	case isJSON && strings.EqualFold(base, "library.json"):
		return mergeContextLibraryFile(dstPath, dstRaw, srcRaw, mode, srcMod, dstMod)
	case isJSON && strings.EqualFold(parent, "turns") && strings.HasPrefix(lowerBase, "turn_"):
		return mergeContextTurnFile(dstPath, dstRaw, srcRaw, mode, srcMod, dstMod)
	case isJSON && strings.EqualFold(parent, "summaries") && strings.HasPrefix(lowerBase, "turn_"):
		return mergeContextSummaryFile(dstPath, dstRaw, srcRaw, mode, srcMod)
	case isJSON:
		return mergeContextGenericJSONFile(dstPath, dstRaw, srcRaw, mode)
	default:
		// Non-JSON file conflict: keep target, preserve legacy payload.
		return preserveContextConflict(dstPath, srcRaw, mode)
	}
}

func mergeContextStateFile(dstPath string, dstRaw, srcRaw []byte, mode fs.FileMode, srcMod, dstMod time.Time) error {
	var dst, src persistedSessionState
	dstErr := json.Unmarshal(dstRaw, &dst)
	srcErr := json.Unmarshal(srcRaw, &src)
	if dstErr != nil {
		if srcErr != nil {
			return preserveContextConflict(dstPath, srcRaw, mode)
		}
		// Corrupt destination: preserve it and atomically replace it with the validated legacy payload.
		if err := preserveContextConflict(dstPath, dstRaw, mode); err != nil {
			return err
		}
		if err := writeBytesAtomic(dstPath, srcRaw, mode); err != nil {
			return err
		}
		return verifyFileBytes(dstPath, srcRaw)
	}
	if srcErr != nil {
		return preserveContextConflict(dstPath, srcRaw, mode)
	}

	sourceNewer := srcMod.After(dstMod)
	merged := dst
	other := src
	if sourceNewer {
		merged = src
		other = dst
	}
	if strings.TrimSpace(merged.ContextID) == "" {
		merged.ContextID = other.ContextID
	}
	if strings.TrimSpace(merged.LastAssembledMode) == "" {
		merged.LastAssembledMode = other.LastAssembledMode
	}
	if len(merged.RecalledInCurrent) == 0 && len(other.RecalledInCurrent) > 0 {
		merged.RecalledInCurrent = append([]int(nil), other.RecalledInCurrent...)
	}
	// Monotonic progress counters never regress and merge both sides.
	merged.NextMsgSeq = maxUint64(dst.NextMsgSeq, src.NextMsgSeq)
	merged.CurrentTurnID = maxInt(dst.CurrentTurnID, src.CurrentTurnID)
	merged.VisibleRawFromTurn = maxInt(dst.VisibleRawFromTurn, src.VisibleRawFromTurn)
	merged.IndexedUptoTurn = maxInt(dst.IndexedUptoTurn, src.IndexedUptoTurn)
	merged.LibraryUptoTurn = maxInt(dst.LibraryUptoTurn, src.LibraryUptoTurn)
	merged.LibraryMergeSeq = maxInt(dst.LibraryMergeSeq, src.LibraryMergeSeq)
	merged.PrefixEpoch = maxInt(dst.PrefixEpoch, src.PrefixEpoch)
	merged.LastRollingTurnID = maxInt(dst.LastRollingTurnID, src.LastRollingTurnID)
	if strings.TrimSpace(merged.ContextID) == "" {
		merged.ContextID = dst.ContextID
	}
	if reflect.DeepEqual(merged, dst) {
		// Still verify counters did not lose source progress.
		if merged.NextMsgSeq < src.NextMsgSeq || merged.CurrentTurnID < src.CurrentTurnID ||
			merged.IndexedUptoTurn < src.IndexedUptoTurn || merged.LibraryUptoTurn < src.LibraryUptoTurn ||
			merged.LibraryMergeSeq < src.LibraryMergeSeq || merged.PrefixEpoch < src.PrefixEpoch {
			return fmt.Errorf("merged state lost source progress")
		}
		return nil
	}
	data, err := marshalIndented(merged)
	if err != nil {
		return err
	}
	if err := writeBytesAtomic(dstPath, data, mode); err != nil {
		return err
	}
	return verifyFileBytes(dstPath, data)
}

func mergeContextRecallCountsFile(dstPath string, dstRaw, srcRaw []byte, mode fs.FileMode) error {
	var dst, src map[int]int
	dstErr := json.Unmarshal(dstRaw, &dst)
	srcErr := json.Unmarshal(srcRaw, &src)
	if dstErr != nil {
		if srcErr != nil {
			return preserveContextConflict(dstPath, srcRaw, mode)
		}
		if err := preserveContextConflict(dstPath, dstRaw, mode); err != nil {
			return err
		}
		if err := writeBytesAtomic(dstPath, srcRaw, mode); err != nil {
			return err
		}
		return verifyFileBytes(dstPath, srcRaw)
	}
	if srcErr != nil {
		return preserveContextConflict(dstPath, srcRaw, mode)
	}
	if dst == nil {
		dst = make(map[int]int)
	}
	merged := make(map[int]int, len(dst)+len(src))
	for k, v := range dst {
		merged[k] = v
	}
	for k, v := range src {
		if v > merged[k] {
			merged[k] = v
		}
	}
	if reflect.DeepEqual(merged, dst) {
		return nil
	}
	data, err := marshalIndented(merged)
	if err != nil {
		return err
	}
	if err := writeBytesAtomic(dstPath, data, mode); err != nil {
		return err
	}
	return verifyFileBytes(dstPath, data)
}

func mergeContextLibraryFile(dstPath string, dstRaw, srcRaw []byte, mode fs.FileMode, srcMod, dstMod time.Time) error {
	var dst, src libraryRecord
	dstErr := json.Unmarshal(dstRaw, &dst)
	srcErr := json.Unmarshal(srcRaw, &src)
	dstValid := dstErr == nil && dst.LibraryID != ""
	srcValid := srcErr == nil && src.LibraryID != ""
	if !dstValid {
		if !srcValid {
			return preserveContextConflict(dstPath, srcRaw, mode)
		}
		if err := preserveContextConflict(dstPath, dstRaw, mode); err != nil {
			return err
		}
		if err := writeBytesAtomic(dstPath, srcRaw, mode); err != nil {
			return err
		}
		return verifyFileBytes(dstPath, srcRaw)
	}
	if !srcValid {
		return preserveContextConflict(dstPath, srcRaw, mode)
	}
	if reflect.DeepEqual(dst, src) {
		return nil
	}
	sourceWins := false
	if dst.LibraryID == src.LibraryID {
		sourceWins = src.MergeCount > dst.MergeCount
		if src.MergeCount == dst.MergeCount {
			sourceWins = srcMod.After(dstMod)
		}
	} else {
		sourceWins = srcMod.After(dstMod)
	}
	if !sourceWins {
		return preserveContextConflict(dstPath, srcRaw, mode)
	}
	if err := preserveContextConflict(dstPath, dstRaw, mode); err != nil {
		return err
	}
	if err := writeBytesAtomic(dstPath, srcRaw, mode); err != nil {
		return err
	}
	return verifyFileBytes(dstPath, srcRaw)
}

func storedMessageEqual(a, b storedMessage) bool {
	ab, aErr := json.Marshal(a)
	bb, bErr := json.Marshal(b)
	if aErr != nil || bErr != nil {
		return reflect.DeepEqual(a, b)
	}
	return bytes.Equal(ab, bb)
}

func mergeContextTurnFile(dstPath string, dstRaw, srcRaw []byte, mode fs.FileMode, srcMod, dstMod time.Time) error {
	var dst, src turnRecord
	dstErr := json.Unmarshal(dstRaw, &dst)
	srcErr := json.Unmarshal(srcRaw, &src)
	if dstErr != nil {
		if srcErr != nil {
			return preserveContextConflict(dstPath, srcRaw, mode)
		}
		if err := preserveContextConflict(dstPath, dstRaw, mode); err != nil {
			return err
		}
		if err := writeBytesAtomic(dstPath, srcRaw, mode); err != nil {
			return err
		}
		return verifyFileBytes(dstPath, srcRaw)
	}
	if srcErr != nil {
		return preserveContextConflict(dstPath, srcRaw, mode)
	}
	if dst.TurnID <= 0 && src.TurnID <= 0 {
		return preserveContextConflict(dstPath, srcRaw, mode)
	}
	merged := dst
	if merged.TurnID <= 0 {
		merged.TurnID = src.TurnID
	}
	merged.Completed = dst.Completed || src.Completed
	if src.InterruptedArchiveEnd > merged.InterruptedArchiveEnd {
		merged.InterruptedArchiveEnd = src.InterruptedArchiveEnd
	}
	if strings.TrimSpace(merged.InterruptedSummary) == "" {
		merged.InterruptedSummary = src.InterruptedSummary
	}

	bySeq := make(map[uint64]storedMessage, len(dst.Messages))
	for _, sm := range dst.Messages {
		bySeq[sm.Seq] = sm
	}
	sourceNewer := srcMod.After(dstMod)
	var conflictRaw []byte
	for _, sm := range src.Messages {
		if existing, ok := bySeq[sm.Seq]; ok {
			if storedMessageEqual(existing, sm) {
				continue
			}
			if sourceNewer {
				if conflictRaw == nil {
					conflictRaw = dstRaw
				}
				bySeq[sm.Seq] = sm
			} else {
				if conflictRaw == nil {
					conflictRaw = srcRaw
				}
			}
			continue
		}
		bySeq[sm.Seq] = sm
	}
	if src.InterruptedSummary != "" && dst.InterruptedSummary != "" &&
		strings.TrimSpace(src.InterruptedSummary) != strings.TrimSpace(dst.InterruptedSummary) {
		if sourceNewer {
			if conflictRaw == nil {
				conflictRaw = dstRaw
			}
			merged.InterruptedSummary = src.InterruptedSummary
		} else if conflictRaw == nil {
			conflictRaw = srcRaw
		}
	}

	merged.Messages = make([]storedMessage, 0, len(bySeq))
	for _, sm := range bySeq {
		merged.Messages = append(merged.Messages, sm)
	}
	sort.Slice(merged.Messages, func(i, j int) bool { return merged.Messages[i].Seq < merged.Messages[j].Seq })

	mergedTools := append([]ToolCallRecord(nil), dst.ToolRecords...)
	for _, rec := range src.ToolRecords {
		exists := false
		for _, existing := range mergedTools {
			if reflect.DeepEqual(existing, rec) {
				exists = true
				break
			}
		}
		if !exists {
			mergedTools = append(mergedTools, rec)
		}
	}
	merged.ToolRecords = mergedTools

	if reflect.DeepEqual(merged, dst) {
		if conflictRaw != nil {
			return preserveContextConflict(dstPath, conflictRaw, mode)
		}
		return nil
	}
	data, err := marshalIndented(merged)
	if err != nil {
		return err
	}
	if conflictRaw != nil {
		if err := preserveContextConflict(dstPath, conflictRaw, mode); err != nil {
			return err
		}
	}
	if err := writeBytesAtomic(dstPath, data, mode); err != nil {
		return err
	}
	return verifyFileBytes(dstPath, data)
}

func mergeContextSummaryFile(dstPath string, dstRaw, srcRaw []byte, mode fs.FileMode, srcMod time.Time) error {
	var dst, src turnSummaryRecord
	dstErr := json.Unmarshal(dstRaw, &dst)
	srcErr := json.Unmarshal(srcRaw, &src)
	if dstErr == nil && srcErr == nil && reflect.DeepEqual(dst, src) {
		return nil
	}
	if dstErr != nil && srcErr == nil {
		// Corrupt destination: preserve it and restore the validated legacy summary.
		if err := preserveContextConflict(dstPath, dstRaw, mode); err != nil {
			return err
		}
		if err := writeBytesAtomic(dstPath, srcRaw, mode); err != nil {
			return err
		}
		return verifyFileBytes(dstPath, srcRaw)
	}
	// L1 summaries are immutable once persisted: keep the existing target and
	// preserve the conflicting legacy payload without overwriting it.
	if dstErr == nil && srcErr == nil {
		_ = srcMod
		return preserveContextConflict(dstPath, srcRaw, mode)
	}
	return preserveContextConflict(dstPath, srcRaw, mode)
}

func decodeJSONAny(raw []byte) (any, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, err
	}
	return v, nil
}

func mergeJSONValue(dst, src any) (merged any, changed bool, conflict bool) {
	switch dv := dst.(type) {
	case map[string]any:
		sv, ok := src.(map[string]any)
		if !ok {
			return dst, false, true
		}
		out := make(map[string]any, len(dv)+len(sv))
		for k, v := range dv {
			out[k] = v
		}
		for k, svVal := range sv {
			if existing, ok := out[k]; ok {
				m, ch, cf := mergeJSONValue(existing, svVal)
				if ch {
					out[k] = m
					changed = true
				}
				if cf {
					conflict = true
				}
				continue
			}
			out[k] = svVal
			changed = true
		}
		return out, changed, conflict
	case []any:
		sv, ok := src.([]any)
		if !ok {
			return dst, false, true
		}
		out := append([]any(nil), dv...)
		seen := make(map[string]struct{}, len(out))
		for _, item := range out {
			seen[canonicalJSONAny(item)] = struct{}{}
		}
		for _, item := range sv {
			key := canonicalJSONAny(item)
			if _, ok := seen[key]; !ok {
				out = append(out, item)
				seen[key] = struct{}{}
				changed = true
			}
		}
		return out, changed, false
	default:
		if reflect.DeepEqual(dst, src) {
			return dst, false, false
		}
		return dst, false, true
	}
}

func canonicalJSONAny(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return fmt.Sprintf("%#v", v)
	}
	return string(b)
}

func mergeContextGenericJSONFile(dstPath string, dstRaw, srcRaw []byte, mode fs.FileMode) error {
	dstVal, dstErr := decodeJSONAny(dstRaw)
	srcVal, srcErr := decodeJSONAny(srcRaw)
	if dstErr != nil {
		if srcErr != nil {
			return preserveContextConflict(dstPath, srcRaw, mode)
		}
		if err := preserveContextConflict(dstPath, dstRaw, mode); err != nil {
			return err
		}
		if err := writeBytesAtomic(dstPath, srcRaw, mode); err != nil {
			return err
		}
		return verifyFileBytes(dstPath, srcRaw)
	}
	if srcErr != nil {
		return preserveContextConflict(dstPath, srcRaw, mode)
	}
	mergedVal, changed, conflict := mergeJSONValue(dstVal, srcVal)
	if conflict {
		if err := preserveContextConflict(dstPath, srcRaw, mode); err != nil {
			return err
		}
	}
	if !changed {
		return nil
	}
	data, err := marshalIndented(mergedVal)
	if err != nil {
		return err
	}
	if err := writeBytesAtomic(dstPath, data, mode); err != nil {
		return err
	}
	return verifyFileBytes(dstPath, data)
}
