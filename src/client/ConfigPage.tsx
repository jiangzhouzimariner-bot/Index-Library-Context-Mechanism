/**
 * Configuration page for the `plugins.bundle.config` slot (keyed by package
 * name `dsh-plugin-index-context`): the index and compaction settings of the
 * Host's `index-context` namespace.
 */

import { useCallback } from 'react'
import type { ChangeEvent, ReactElement } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { SettingsForm, SettingsValueField, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { IndexContextFormFace } from './config-form.ts'

/** Props the renderer binds for the index-context configuration page. */
export type ConfigPageProps = PropsRuntime<'plugins.bundle.config'> & InjectFace<IndexContextFormFace>

const STYLES = `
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
 * Render the index-context configuration page, or its one-liner on the summary view.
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
  const editSummaryProvider = useCallback((text: string): void => { edit('librarySummaryProvider', text) }, [edit])
  const resetSummaryProvider = useCallback((): void => { resetField('librarySummaryProvider') }, [resetField])
  const editSummaryModel = useCallback((text: string): void => { edit('librarySummaryModel', text) }, [edit])
  const resetSummaryModel = useCallback((): void => { resetField('librarySummaryModel') }, [resetField])
  if (props.view === 'summary') return <>索引与压缩配置</>
  const disabled = !state.writable
  return (
    <>
      <style>{STYLES}</style>
      <SettingsForm
        labels={{ unavailable: '配置不可用', readOnly: '配置只读', saveFailed: '保存失败', save: '保存', saving: '保存中…' }}
        state={state}
        onSave={props.save}
        onDiscard={props.discard}
      >
        <div className="ic-cfg-field">
          <div className="ic-cfg-head">
            <label className="ic-cfg-label" htmlFor="index-context-mode">窗口模式</label>
            {state.mode.overridden && (
              <>
                <span className="ic-cfg-badge">已覆盖</span>
                <button type="button" className="ic-cfg-reset" disabled={disabled} onClick={resetMode}>恢复</button>
              </>
            )}
          </div>
          <select
            id="index-context-mode"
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
          id="index-context-hot-window"
          label="热窗口轮数"
          hint="轮换预备压缩每次处理 n 轮，窗口最多 2n 轮。"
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
          id="index-context-max-chars"
          label="索引字数上限"
          hint="单条轮索引与库索引的字符上限。"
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
          id="index-context-max-sessions"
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
          id="index-context-summary-provider"
          label="库索引摘要模型 · 提供方"
          placeholder="跟随会话"
          hint="压缩时写库索引使用的模型；留空跟随当前会话。"
          overriddenLabel="已覆盖"
          resetLabel="恢复"
          invalidLabel="格式无效"
          disabled={disabled}
          {...state.librarySummaryProvider}
          onEdit={editSummaryProvider}
          onReset={resetSummaryProvider}
        />

        <SettingsValueField
          id="index-context-summary-model"
          label="库索引摘要模型 · 模型"
          placeholder="跟随会话"
          hint="留空跟随当前会话。"
          overriddenLabel="已覆盖"
          resetLabel="恢复"
          invalidLabel="格式无效"
          disabled={disabled}
          {...state.librarySummaryModel}
          onEdit={editSummaryModel}
          onReset={resetSummaryModel}
        />
      </SettingsForm>
    </>
  )
}
