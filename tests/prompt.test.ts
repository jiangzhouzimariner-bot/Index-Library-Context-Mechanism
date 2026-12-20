/**
 * Core prompt capability options: generic hosts keep the legacy archive
 * reader in the grounding rule by default, while a host that handles output
 * retention itself can omit that line.
 */
import { describe, expect, it } from 'vitest'
import { renderGroundingRule, renderIndexContextPrompt } from '../src/core/prompt.js'

describe('core prompt: optional archive reader', () => {
  it('mentions read_archived_output by default for generic hosts', () => {
    expect(renderGroundingRule()).toContain('read_archived_output')
    expect(renderIndexContextPrompt(200)).toContain('read_archived_output')
  })

  it('omits the legacy archive reader while retaining the two core retrieval tools', () => {
    const rule = renderGroundingRule({ archiveReader: false })
    expect(rule).not.toContain('read_archived_output')
    expect(rule).toContain('open_library')
    expect(rule).toContain('get_turn_raw')

    const prompt = renderIndexContextPrompt(200, true, { archiveReader: false })
    expect(prompt).not.toContain('read_archived_output')
    expect(prompt).toContain('Strict Grounding Rule')
    expect(prompt).toContain('Turn Index Contract')
    expect(renderIndexContextPrompt(200, false, { archiveReader: false })).not.toContain('Strict Grounding Rule')
  })

  it('omits the main-model turn-index contract when a summary model owns Tier-1 summaries', () => {
    const prompt = renderIndexContextPrompt(200, true, { archiveReader: false, turnIndexContract: false })
    expect(prompt).toContain('Strict Grounding Rule')
    expect(prompt).not.toContain('Turn Index Contract')
    expect(prompt).not.toContain('<turn_index>')
    expect(prompt).not.toContain('read_archived_output')
    expect(renderIndexContextPrompt(200, false, { archiveReader: false, turnIndexContract: false })).toBe('')
  })
})
