/**
 * Configuration form for the `index-library-context-mechanism` namespace, rendered both on the
 * dsh Plugins page (`plugins.bundle.config`) and as a Settings section
 * (`settings.section`).
 */

import { useCallback } from 'react'
import type { ChangeEvent, ReactElement } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { SettingsForm, SettingsValueField, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { IndexContextFormFace } from './config-form.ts'

/** Props the renderer binds for the index-library-context-mechanism configuration page. */
export type ConfigPageProps = InjectFace<IndexContextFormFace> & {
  /** Present on the Plugins page; omitted by the Settings section entry. */
  readonly view?: 'summary' | 'page'
}

const STYLES = `
.ic-cfg-title { margin: 8px 0 4px; font-size: 18px; line-height: 28px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.ic-cfg-field { display: flex; flex-direction: column; gap: 6px; padding: 12px 0; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.ic-cfg-field:first-child { border-top: none; padding-top: 0; }
.ic-cfg-head { display: flex; align-items: center; gap: 8px; }
.ic-cfg-label { flex: 1; min-width: 0; font-size: 13px; font-weight: 500; line-height: 1.5; color: var(--dsw-alias-label-primary); }
.ic-cfg-badge { display: inline-flex; align-items: center; padding: 1px 8px; border-radius: 999px; background: var(--dsw-alias-bg-module-platform); font-size: 11px; font-weight: 500; line-height: 17px; white-space: nowrap; color: var(--dsw-alias-label-secondary); }
.ic-cfg-reset { border: none; background: none; padding: 0; font: inherit; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary); cursor: pointer; }
@media (hover: hover) { .ic-cfg-reset:hover:not(:disabled) { color: var(--dsw-alias-label-primary); } }
.ic-cfg-reset:disabled { cursor: default; }
.ic-cfg-select { box-sizing: border-box; height: 34px; padding: 0 12px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-3); font: inherit; font-size: 13px; line-height: 1.5; color: var(--dsw-alias-label-primary); }
.ic-cfg-select:focus-visible { outline: none; border-color: var(--dsw-alias-state-business-primary); }
.ic-cfg-select:disabled { color: var(--dsw-alias-label-tertiary); cursor: default; }
.ic-cfg-select[aria-invalid='true'] { border-color: var(--dsw-alias-state-error-primary); }
.ic-cfg-switch { display: flex; }
.ic-cfg-hint { margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }
`

/**
 * Render the index-library-context-mechanism configuration page, or its one-liner on the summary view.
 * @param props - the view asked for, the form snapshot, and its actions.
 * @returns the one-liner, or the settings form.
 */
export function ConfigPage(props: ConfigPageProps): ReactElement {
  const { edit, resetField } = props
  const state = props.useIndexContextForm(snapshot => snapshot)
  const editMode = useCallback((event: ChangeEvent<HTMLSelectElement>): void => {
    edit('mode', event.target.value)
  }, [edit])
  const resetMode = useCallback((): void => { resetField('mode') }, [resetField])
  const editHotWindow = useCallback((text: string): void => { edit('hotWindowTurns', text) }, [edit])
  const resetHotWindow = useCallback((): void => { resetField('hotWindowTurns') }, [resetField])
  const editMaxChars = useCallback((text: string): void => { edit('indexMaxChars', text) }, [edit])
  const resetMaxChars = useCallback((): void => { resetField('indexMaxChars') }, [resetField])
  const toggleStrictGrounding = useCallback((next: boolean): void => {
    edit('strictGrounding', next ? 'true' : 'false')
  }, [edit])
  const resetStrictGrounding = useCallback((): void => { resetField('strictGrounding') }, [resetField])
  const editMaxSessions = useCallback((text: string): void => { edit('maxSessions', text) }, [edit])
  const resetMaxSessions = useCallback((): void => { resetField('maxSessions') }, [resetField])
  const editSummaryProvider = useCallback((text: string): void => { edit('turnSummaryProvider', text) }, [edit])
  const resetSummaryProvider = useCallback((): void => { resetField('turnSummaryProvider') }, [resetField])
  const editSummaryModel = useCallback((text: string): void => { edit('turnSummaryModel', text) }, [edit])
  const resetSummaryModel = useCallback((): void => { resetField('turnSummaryModel') }, [resetField])
  const editLibrarySummaryProvider = useCallback((text: string): void => { edit('librarySummaryProvider', text) }, [edit])
  const resetLibrarySummaryProvider = useCallback((): void => { resetField('librarySummaryProvider') }, [resetField])
  const editLibrarySummaryModel = useCallback((text: string): void => { edit('librarySummaryModel', text) }, [edit])
  const resetLibrarySummaryModel = useCallback((): void => { resetField('librarySummaryModel') }, [resetField])
  const toggleFallbackOutput = useCallback((next: boolean): void => {
    edit('fallbackOutputEnabled', next ? 'true' : 'false')
  }, [edit])
  const resetFallbackOutput = useCallback((): void => { resetField('fallbackOutputEnabled') }, [resetField])
  const editFallbackMaxBytes = useCallback((text: string): void => { edit('fallbackOutputMaxBytes', text) }, [edit])
  const resetFallbackMaxBytes = useCallback((): void => { resetField('fallbackOutputMaxBytes') }, [resetField])
  const editFallbackDirectory = useCallback((text: string): void => { edit('fallbackSpillDirectory', text) }, [edit])
  const resetFallbackDirectory = useCallback((): void => { resetField('fallbackSpillDirectory') }, [resetField])
  if (props.view === 'summary') return <>索引与压缩配置</>
  const disabled = !state.writable
  return (
    <>
      <style>{STYLES}</style>
      {props.view === undefined && <h2 className="ic-cfg-title">索引库配置</h2>}
      <SettingsForm
        labels={{ unavailable: '配置不可用', readOnly: '配置只读', saveFailed: '保存失败', save: '保存', saving: '保存中…' }}
        state={state}
        onSave={props.save}
        onDiscard={props.discard}
      >
        <div className="ic-cfg-field">
          <div className="ic-cfg-head">
            <label className="ic-cfg-label" htmlFor="index-library-context-mechanism-mode">窗口模式</label>
            {state.mode.overridden && (
              <>
                <span className="ic-cfg-badge">已覆盖</span>
                <button type="button" className="ic-cfg-reset" disabled={disabled} onClick={resetMode}>恢复</button>
              </>
            )}
          </div>
          <select
            id="index-library-context-mechanism-mode"
            className="ic-cfg-select"
            value={state.mode.text}
            disabled={disabled}
            onChange={editMode}
          >
            <option value="freeze">轮换预备压缩</option>
            <option value="rolling">逐轮滚动</option>
          </select>
          <p className="ic-cfg-hint">轮换预备压缩：满 2n 轮时一次压缩最早 n 轮，缓存更稳；逐轮滚动每轮压缩一轮。</p>
        </div>

        <SettingsValueField
          id="index-library-context-mechanism-hot-window"
          label="轮换预备压缩轮数（n）"
          hint="每批将最早 n 轮预备压缩为不可变摘要，热窗口最多保留 2n 轮；逐轮滚动模式下热窗口保留 n 轮。"
          numeric
          overriddenLabel="已覆盖"
          resetLabel="恢复"
          invalidLabel="格式无效"
          disabled={disabled}
          {...state.hotWindowTurns}
          onEdit={editHotWindow}
          onReset={resetHotWindow}
        />

        <SettingsValueField
          id="index-library-context-mechanism-max-chars"
          label="摘要字数上限"
          hint="单条轮摘要（Tier-1）与库索引摘要（Tier-2）的字符上限。"
          numeric
          overriddenLabel="已覆盖"
          resetLabel="恢复"
          invalidLabel="格式无效"
          disabled={disabled}
          {...state.indexMaxChars}
          onEdit={editMaxChars}
          onReset={resetMaxChars}
        />

        <div className="ic-cfg-field">
          <div className="ic-cfg-head">
            <span className="ic-cfg-label">严格引用</span>
            {state.strictGrounding.overridden && (
              <>
                <span className="ic-cfg-badge">已覆盖</span>
                <button type="button" className="ic-cfg-reset" disabled={disabled} onClick={resetStrictGrounding}>恢复</button>
              </>
            )}
          </div>
          <div className="ic-cfg-switch">
            <Switch
              checked={state.strictGrounding.text !== 'false'}
              onChange={toggleStrictGrounding}
              label="严格引用"
              disabled={disabled}
            />
          </div>
          <p className="ic-cfg-hint">只按索引与回读作答，不猜测。</p>
        </div>

        <SettingsValueField
          id="index-library-context-mechanism-max-sessions"
          label="会话缓存上限"
          hint="内存中保留的会话状态数，超出时最旧的落盘。"
          numeric
          overriddenLabel="已覆盖"
          resetLabel="恢复"
          invalidLabel="格式无效"
          disabled={disabled}
          {...state.maxSessions}
          onEdit={editMaxSessions}
          onReset={resetMaxSessions}
        />

        <SettingsValueField
          id="index-library-context-mechanism-turn-summary-provider"
          label="轮次摘要模型 · 提供方"
          placeholder="跟随会话"
          hint="每轮结束后写 Tier-1 轮次摘要（传入该轮完整模型上下文）使用的模型；留空跟随当前会话。"
          overriddenLabel="已覆盖"
          resetLabel="恢复"
          invalidLabel="格式无效"
          disabled={disabled}
          {...state.turnSummaryProvider}
          onEdit={editSummaryProvider}
          onReset={resetSummaryProvider}
        />

        <SettingsValueField
          id="index-library-context-mechanism-turn-summary-model"
          label="轮次摘要模型 · 模型"
          placeholder="跟随会话"
          hint="留空跟随当前会话。"
          overriddenLabel="已覆盖"
          resetLabel="恢复"
          invalidLabel="格式无效"
          disabled={disabled}
          {...state.turnSummaryModel}
          onEdit={editSummaryModel}
          onReset={resetSummaryModel}
        />

        <SettingsValueField
          id="index-library-context-mechanism-summary-provider"
          label="库索引摘要模型 · 提供方"
          placeholder="跟随会话"
          hint="压缩时写库索引使用的模型；留空跟随当前会话。"
          overriddenLabel="已覆盖"
          resetLabel="恢复"
          invalidLabel="格式无效"
          disabled={disabled}
          {...state.librarySummaryProvider}
          onEdit={editLibrarySummaryProvider}
          onReset={resetLibrarySummaryProvider}
        />

        <SettingsValueField
          id="index-library-context-mechanism-summary-model"
          label="库索引摘要模型 · 模型"
          placeholder="跟随会话"
          hint="留空跟随当前会话。"
          overriddenLabel="已覆盖"
          resetLabel="恢复"
          invalidLabel="格式无效"
          disabled={disabled}
          {...state.librarySummaryModel}
          onEdit={editLibrarySummaryModel}
          onReset={resetLibrarySummaryModel}
        />

        <div className="ic-cfg-field">
          <div className="ic-cfg-head">
            <span className="ic-cfg-label">非原生工具输出兜底</span>
            {state.fallbackOutputEnabled.overridden && (
              <>
                <span className="ic-cfg-badge">已覆盖</span>
                <button type="button" className="ic-cfg-reset" disabled={disabled} onClick={resetFallbackOutput}>恢复</button>
              </>
            )}
          </div>
          <div className="ic-cfg-switch">
            <Switch
              checked={state.fallbackOutputEnabled.text !== 'false'}
              onChange={toggleFallbackOutput}
              label="非原生工具输出兜底"
              disabled={disabled}
            />
          </div>
          <p className="ic-cfg-hint">DSH 内置 bash、read、web_fetch 等原样放行；仅对没有原生截断或 spill 能力的自定义 / MCP 工具生效。</p>
        </div>

        <SettingsValueField
          id="index-library-context-mechanism-fallback-max-bytes"
          label="兜底阈值（UTF-8 字节）"
          hint="非原生工具文本输出超过此值时写入 spill 文件，占位只带文件路径与首尾预览，由 DSH 原生 read 按 offset/limit 回读。默认 65536（64 KiB）。"
          numeric
          overriddenLabel="已覆盖"
          resetLabel="恢复"
          invalidLabel="格式无效"
          disabled={disabled}
          {...state.fallbackOutputMaxBytes}
          onEdit={editFallbackMaxBytes}
          onReset={resetFallbackMaxBytes}
        />

        <SettingsValueField
          id="index-library-context-mechanism-fallback-directory"
          label="兜底 spill 目录"
          placeholder="跟随 DSH_HOME"
          hint="仅在未挂载 DSH 原生 spillStore 时使用；留空为 $DSH_HOME/plugins/index-library-context-mechanism/spills。"
          overriddenLabel="已覆盖"
          resetLabel="恢复"
          invalidLabel="格式无效"
          disabled={disabled}
          {...state.fallbackSpillDirectory}
          onEdit={editFallbackDirectory}
          onReset={resetFallbackDirectory}
        />
      </SettingsForm>
    </>
  )
}
