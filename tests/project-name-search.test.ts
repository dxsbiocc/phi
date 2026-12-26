import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { filterPaletteCommands } from '../src/renderer/src/features/session-search/lib/commandRegistry'
import { filterMatchedProjects } from '../src/renderer/src/features/session-search/lib/projectSearch'
import type { Project } from '../src/renderer/src/types'

function makeProject(overrides: Partial<Project> & { id: string; name: string }): Project {
  return {
    location: {
      kind: 'local',
      path: `/workspace/${overrides.name}`,
      realPath: `/workspace/${overrides.name}`
    },
    workingDirectory: `/workspace/${overrides.name}`,
    permissionMode: 'auto',
    createdAt: '2026-12-01T00:00:00.000Z',
    ...overrides
  }
}

describe('filterMatchedProjects', () => {
  const projects: Project[] = [
    makeProject({ id: 'p-csk', name: 'CSK' }),
    makeProject({ id: 'p-csk-ext', name: 'CSK-analysis' }),
    makeProject({ id: 'p-sub', name: 'bio-csk-v2' }),
    makeProject({ id: 'p-mid', name: 'myCSKproject' }),
    makeProject({ id: 'p-acronym', name: 'Cancer Stem Kit' }),
    makeProject({
      id: 'p-remote',
      name: 'a-7-7',
      location: {
        kind: 'ssh',
        hostProfileId: 'gpu',
        remoteRoot: '/data/a-7-7',
        canonicalRoot: '/data/a-7-7'
      },
      remoteHostAlias: 'GPU'
    }),
    makeProject({ id: 'p-cn', name: '阿尔茨海默多组学' }),
    makeProject({ id: 'p-nfkc', name: 'Proﬁle-37℃-CSK' })
  ]

  it('returns empty list for blank or whitespace queries and zero limit', () => {
    assert.deepEqual(filterMatchedProjects(projects, ''), [])
    assert.deepEqual(filterMatchedProjects(projects, '   \t\n '), [])
    assert.deepEqual(filterMatchedProjects(projects, 'csk', 0), [])
    assert.deepEqual(filterMatchedProjects([], 'csk'), [])
  })

  it('ranks exact > prefix > word-boundary > substring > initial-subsequence matches with accurate highlights', () => {
    const hits = filterMatchedProjects(projects, 'csk')
    assert.deepEqual(
      hits.map((h) => h.project.id),
      ['p-csk', 'p-csk-ext', 'p-sub', 'p-nfkc', 'p-mid', 'p-acronym']
    )

    assert.deepEqual(hits[0].nameHighlights, [{ start: 0, end: 3 }])
    assert.deepEqual(hits[1].nameHighlights, [{ start: 0, end: 3 }])
    assert.deepEqual(hits[2].nameHighlights, [{ start: 4, end: 7 }])

    // NFKC length shift: `ﬁ` (1 char -> "fi") and `℃` (1 char -> "°c") precede "CSK"
    const nfkcHit = hits.find((h) => h.project.id === 'p-nfkc')!
    assert.equal(nfkcHit.nameHighlights.length, 1)
    assert.equal(
      nfkcHit.project.name.slice(nfkcHit.nameHighlights[0].start, nfkcHit.nameHighlights[0].end),
      'CSK'
    )

    // Initial-letter acronym highlights: C, S, K in "Cancer Stem Kit"
    const acronymHit = hits.find((h) => h.project.id === 'p-acronym')!
    assert.deepEqual(acronymHit.nameHighlights, [
      { start: 0, end: 1 },
      { start: 7, end: 8 },
      { start: 12, end: 13 }
    ])
  })

  it('supports CJK project names, multi-term AND, quoted phrases, and overlapping highlight merges', () => {
    const cjkHits = filterMatchedProjects(projects, '多组学')
    assert.deepEqual(
      cjkHits.map((h) => h.project.id),
      ['p-cn']
    )
    assert.equal(
      cjkHits[0].project.name.slice(
        cjkHits[0].nameHighlights[0].start,
        cjkHits[0].nameHighlights[0].end
      ),
      '多组学'
    )

    const multiTermHits = filterMatchedProjects(projects, 'cancer kit')
    assert.deepEqual(
      multiTermHits.map((h) => h.project.id),
      ['p-acronym']
    )

    const phraseHits = filterMatchedProjects(projects, '"stem kit"')
    assert.deepEqual(
      phraseHits.map((h) => h.project.id),
      ['p-acronym']
    )

    // Duplicate quoted phrases must not double-score or emit duplicate ranges
    const dupPhraseHits = filterMatchedProjects(projects, '"stem kit" "stem kit"')
    assert.equal(dupPhraseHits[0].score, phraseHits[0].score)
    assert.deepEqual(dupPhraseHits[0].nameHighlights, phraseHits[0].nameHighlights)

    const overlapHits = filterMatchedProjects(projects, 'csk sk-a')
    assert.deepEqual(
      overlapHits.map((h) => h.project.id),
      ['p-csk-ext']
    )
    assert.deepEqual(overlapHits[0].nameHighlights, [{ start: 0, end: 5 }])
  })

  it('handles structured query modifiers, quoted project: filters, and control characters cleanly', () => {
    assert.deepEqual(
      filterMatchedProjects(projects, 'project:a-7-7').map((h) => h.project.id),
      ['p-remote']
    )
    assert.deepEqual(
      filterMatchedProjects(projects, 'project:"stem kit"').map((h) => h.project.id),
      ['p-acronym']
    )
    assert.deepEqual(filterMatchedProjects(projects, 'project:'), [])
    assert.deepEqual(
      filterMatchedProjects(projects, 'in:title CSK').map((h) => h.project.id),
      ['p-csk', 'p-csk-ext', 'p-sub', 'p-nfkc', 'p-mid', 'p-acronym']
    )
    assert.deepEqual(filterMatchedProjects(projects, 'role:user CSK'), [])
    assert.deepEqual(
      filterMatchedProjects(projects, 'csk\u0007').map((h) => h.project.id),
      ['p-csk', 'p-csk-ext', 'p-sub', 'p-nfkc', 'p-mid', 'p-acronym']
    )
  })

  it('respects result limit, preserves original order on equal scores, and handles cached array updates safely', () => {
    const tiedProjects = [
      makeProject({ id: 'p-1', name: 'a-5-3' }),
      makeProject({ id: 'p-2', name: 'a-5-10' }),
      makeProject({ id: 'p-3', name: 'a-5-1' })
    ]
    const all = filterMatchedProjects(tiedProjects, 'a-5')
    assert.deepEqual(
      all.map((h) => h.project.id),
      ['p-1', 'p-2', 'p-3']
    )
    const limited = filterMatchedProjects(tiedProjects, 'a-5', 2)
    assert.deepEqual(
      limited.map((h) => h.project.id),
      ['p-1', 'p-2']
    )

    // In-place rename on same array reference must invalidate compiled entry transparently
    tiedProjects[0] = makeProject({ id: 'p-1', name: 'renamed-alpha' })
    assert.deepEqual(
      filterMatchedProjects(tiedProjects, 'renamed').map((h) => h.project.id),
      ['p-1']
    )
    assert.deepEqual(
      filterMatchedProjects(tiedProjects, 'a-5').map((h) => h.project.id),
      ['p-2', 'p-3']
    )
  })

  it('inverted bigram/exact index + early-exit Top-K matches unlimited ranking identically on large project sets', () => {
    const large: Project[] = Array.from({ length: 120 }, (_, i) =>
      makeProject({
        id: `p-${i}`,
        name:
          i === 119
            ? 'c'
            : i === 118
              ? 'csk'
              : i % 4 === 0
                ? `Cancer-Stem-Kit-v${i}`
                : i % 4 === 1
                  ? `a-${i % 10}-${i}`
                  : i % 4 === 2
                    ? `阿尔茨海默多组学-${i}`
                    : `bio-csk-pipeline-${i}`
      })
    )

    for (const q of ['c', 'csk', 'a-7', '多组学', '"stem kit"', 'cancer kit', 'nonexistent']) {
      const unlimited = filterMatchedProjects(large, q)
      const top8 = filterMatchedProjects(large, q, 8)
      assert.deepEqual(
        top8.map((h) => [h.project.id, h.score, h.nameHighlights]),
        unlimited.slice(0, 8).map((h) => [h.project.id, h.score, h.nameHighlights]),
        `Mismatch for query "${q}"`
      )
    }
    // Exact match placed at the very end (index 119 / 118) must still rank #1 despite early exit
    assert.equal(filterMatchedProjects(large, 'c', 8)[0].project.id, 'p-119')
    assert.equal(filterMatchedProjects(large, 'csk', 8)[0].project.id, 'p-118')
  })

  it('filterPaletteCommands deduplicates terms and sorts/merges reversed highlight ranges', () => {
    const cmds = [
      { id: 'lang', label: '切换语言', keywords: ['language'], run: () => {} },
      { id: 'cfg', label: '打开设置', keywords: ['settings'], run: () => {} }
    ]
    const reversed = filterPaletteCommands(cmds, '语言 切换')
    assert.equal(reversed.length, 1)
    assert.deepEqual(reversed[0].labelHighlights, [{ start: 0, end: 4 }])

    const single = filterPaletteCommands(cmds, '设置')
    const duplicated = filterPaletteCommands(cmds, '设置 设置')
    assert.equal(duplicated[0].score, single[0].score)
    assert.deepEqual(duplicated[0].labelHighlights, single[0].labelHighlights)
  })
})
