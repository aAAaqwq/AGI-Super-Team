import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parseSkillFrontmatter, summarizeSkill } from '@ast/contracts'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const manifest = JSON.parse(
  readFileSync(join(packageRoot, 'packages', 'contracts', 'generated', 'runtime-manifest.json'), 'utf8'),
) as { skills: Array<{ id: string; name: string; description: string }> }

describe('skill frontmatter parser', () => {
  it('parses plain, quoted, literal and folded descriptions', () => {
    expect(parseSkillFrontmatter('---\nname: plain\ndescription: plain description\n---\nbody')).toEqual({
      name: 'plain',
      description: 'plain description',
    })
    expect(parseSkillFrontmatter('---\nname: quoted\ndescription: "Quoted: with colon"\n---\n')).toEqual({
      name: 'quoted',
      description: 'Quoted: with colon',
    })
    expect(
      parseSkillFrontmatter('---\nname: literal\ndescription: |\n  line one\n  line two\n---\n'),
    ).toEqual({ name: 'literal', description: 'line one line two' })
    expect(
      parseSkillFrontmatter('---\nname: folded\ndescription: >-\n  first line\n  second line\n---\n'),
    ).toEqual({ name: 'folded', description: 'first line second line' })
    const bom = parseSkillFrontmatter('﻿---\nname: bom\ndescription: with bom\n---\n')
    expect(bom).toEqual({ name: 'bom', description: 'with bom' })
  })

  it('falls back to heading and first prose paragraph when frontmatter is absent or broken', () => {
    const noFrontmatter = summarizeSkill(
      '# Compliance Engine\n\nYour compliance officer. Guides audits end to end.\n\n---\n\n## Phase 1\n',
      'compliance-engine',
    )
    expect(noFrontmatter).toMatchObject({
      name: 'Compliance Engine',
      description: 'Your compliance officer. Guides audits end to end.',
      hasFrontmatter: false,
    })

    const broken = summarizeSkill(
      '---\nname: meeting-notes\ndescription: ">"\n---\n\n# Meeting Notes\n\nCapture decisions and action items.\n',
      'meeting-notes',
    )
    expect(broken.description).toBe('Capture decisions and action items.')
  })

  it('extracts non-empty names and descriptions for all 880 compiled canonical skills', () => {
    expect(manifest.skills).toHaveLength(880)
    for (const skill of manifest.skills) {
      expect(skill.name.trim().length, skill.id).toBeGreaterThan(0)
      expect(skill.description.trim().length, skill.id).toBeGreaterThan(1)
      expect(skill.description, skill.id).not.toMatch(/^[|>][+-]?$/)
    }
  })
})
