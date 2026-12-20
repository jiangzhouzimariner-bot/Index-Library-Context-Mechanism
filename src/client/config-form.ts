/**
 * Staged configuration form over the Host's `index-library-context-mechanism` settings
 * namespace. Shared by the Plugins page's `plugins.bundle.config` entry and
 * its injection face (`useIndexContextForm`).
 */

import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  SettingsFormModel, settingsTextField,
  type SettingsFieldSpec, type SettingsFieldState, type SettingsFormActions, type SettingsFormScope,
  type SettingsFormShell,
} from '@deepseek-ai/dsh-client-ui-primitives/client'

/** Namespace of the index-library-context-mechanism settings section. */
export const INDEX_LIBRARY_CONTEXT_MECHANISM_NAMESPACE = 'index-library-context-mechanism'

/** Volatile fields of the `index-library-context-mechanism` settings section. */
export interface IndexContextSettings {
  mode?: 'freeze' | 'rolling'
  hotWindowTurns?: number
  indexMaxChars?: number
  strictGrounding?: boolean
  maxSessions?: number
  turnSummaryProvider?: string
  turnSummaryModel?: string
  librarySummaryProvider?: string
  librarySummaryModel?: string
  fallbackOutputEnabled?: boolean
  fallbackOutputMaxBytes?: number
  fallbackSpillDirectory?: string
}

/** What the configuration page renders. */
export interface IndexContextFormState extends SettingsFormShell {
  mode: SettingsFieldState
  hotWindowTurns: SettingsFieldState
  indexMaxChars: SettingsFieldState
  strictGrounding: SettingsFieldState
  maxSessions: SettingsFieldState
  turnSummaryProvider: SettingsFieldState
  turnSummaryModel: SettingsFieldState
  librarySummaryProvider: SettingsFieldState
  librarySummaryModel: SettingsFieldState
  fallbackOutputEnabled: SettingsFieldState
  fallbackOutputMaxBytes: SettingsFieldState
  fallbackSpillDirectory: SettingsFieldState
}

/** The registration-side face the configuration page's slot entry injects. */
export interface IndexContextFormFace extends SettingsFormActions {
  hooks: {
    /** Page snapshot bound by the renderer as useIndexContextForm. */
    indexContextForm: SnapshotStore<IndexContextFormState>
  }
}

/** An integer field: empty clears, and only a safe integer in [minimum, maximum] is accepted. */
function integerField(field: string, minimum: number, maximum: number): SettingsFieldSpec {
  return {
    field,
    format: value => typeof value === 'number' ? String(value) : '',
    parse: (text) => {
      const trimmed = text.trim()
      if (trimmed === '') return { kind: 'clear' }
      if (!/^-?\d+$/.test(trimmed)) return undefined
      const value = Number(trimmed)
      return Number.isSafeInteger(value) && value >= minimum && value <= maximum
        ? { kind: 'set', value }
        : undefined
    },
  }
}

const MODE_FIELD: SettingsFieldSpec = {
  field: 'mode',
  format: value => value === 'rolling' ? 'rolling' : 'freeze',
  parse: (text) => {
    if (text === 'freeze' || text === 'rolling') return { kind: 'set', value: text }
    return undefined
  },
}

const STRICT_GROUNDING_FIELD: SettingsFieldSpec = {
  field: 'strictGrounding',
  format: value => typeof value === 'boolean' ? String(value) : 'true',
  parse: (text) => {
    if (text === 'true') return { kind: 'set', value: true }
    if (text === 'false') return { kind: 'set', value: false }
    return undefined
  },
}

const FALLBACK_OUTPUT_ENABLED_FIELD: SettingsFieldSpec = {
  field: 'fallbackOutputEnabled',
  format: value => typeof value === 'boolean' ? String(value) : 'true',
  parse: (text) => {
    if (text === 'true') return { kind: 'set', value: true }
    if (text === 'false') return { kind: 'set', value: false }
    return undefined
  },
}

/** Bridges the `index-library-context-mechanism` scope onto the configuration page's staged form. */
export class IndexContextFormController {
  private readonly form: SettingsFormModel<IndexContextSettings>
  private readonly store: SnapshotStore<IndexContextFormState>

  /** @param scope - the bound settings scope for the `index-library-context-mechanism` namespace. */
  constructor(scope: SettingsFormScope<IndexContextSettings>) {
    const specs: SettingsFieldSpec[] = [
      MODE_FIELD,
      integerField('hotWindowTurns', 1, 10000),
      integerField('indexMaxChars', 16, 100000),
      STRICT_GROUNDING_FIELD,
      integerField('maxSessions', 1, 100000),
      settingsTextField('turnSummaryProvider'),
      settingsTextField('turnSummaryModel'),
      settingsTextField('librarySummaryProvider'),
      settingsTextField('librarySummaryModel'),
      FALLBACK_OUTPUT_ENABLED_FIELD,
      integerField('fallbackOutputMaxBytes', 512, 16777216),
      settingsTextField('fallbackSpillDirectory'),
    ]
    this.form = new SettingsFormModel<IndexContextSettings>(scope, specs)
    this.store = this.form.bind(() => this.projection())
  }

  private projection(): IndexContextFormState {
    return {
      ...this.form.shell(),
      mode: this.form.field('mode'),
      hotWindowTurns: this.form.field('hotWindowTurns'),
      indexMaxChars: this.form.field('indexMaxChars'),
      strictGrounding: this.form.field('strictGrounding'),
      maxSessions: this.form.field('maxSessions'),
      turnSummaryProvider: this.form.field('turnSummaryProvider'),
      turnSummaryModel: this.form.field('turnSummaryModel'),
      librarySummaryProvider: this.form.field('librarySummaryProvider'),
      librarySummaryModel: this.form.field('librarySummaryModel'),
      fallbackOutputEnabled: this.form.field('fallbackOutputEnabled'),
      fallbackOutputMaxBytes: this.form.field('fallbackOutputMaxBytes'),
      fallbackSpillDirectory: this.form.field('fallbackSpillDirectory'),
    }
  }

  /**
   * Build the face the configuration page's slot registration injects.
   * @returns the page's snapshot and its form actions.
   */
  inject(): IndexContextFormFace {
    return { hooks: { indexContextForm: this.store }, ...this.form.actions() }
  }

  /** Release accepted-value subscriptions. */
  dispose(): void { this.form.dispose() }
}
