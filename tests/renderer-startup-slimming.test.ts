import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import semver from 'semver'

import {
  MAX_UI_BLOCKS,
  MAX_UI_METRICS,
  MAX_UI_STEPS,
  MAX_UI_TABLE_COLUMNS,
  MAX_UI_TABLE_ROWS,
  MAX_UI_TEXT_LENGTH,
  uiBlocksDetailsSchema
} from '../src/shared/uiBlockTypes'
import {
  parseUiBlocksDetails,
  uiBlocksItemFromToolEvent,
  unavailableUiBlocksItemFromToolEvent
} from '../src/renderer/src/features/chat/lib/uiBlocks'
import { isSemanticUpgrade } from '../src/renderer/src/features/phi-plugin/lib/phiPlugins'
import { compareSemver, gtSemver, validSemver } from '../src/renderer/src/lib/semverCompare'

class CustomRow {
  a = 'value'
}

function assertUiBlocksParity(label: string, input: unknown): void {
  const expected = uiBlocksDetailsSchema.safeParse(input)
  const actual = parseUiBlocksDetails(input)
  assert.equal(
    actual !== null,
    expected.success,
    `parity mismatch for "${label}": expected success=${expected.success}, got ${actual !== null}`
  )
  if (expected.success) {
    assert.deepEqual(actual, expected.data, `parsed data mismatch for "${label}"`)
  }
}

test('parseUiBlocksDetails matches uiBlocksDetailsSchema across valid and boundary inputs', () => {
  const maxText = 'x'.repeat(MAX_UI_TEXT_LENGTH)
  const maxKey = 'k'.repeat(64)
  const validCases: Array<[string, unknown]> = [
    [
      'minimal metrics',
      { kind: 'ui_blocks', blocks: [{ type: 'metrics', items: [{ label: 'a', value: 1 }] }] }
    ],
    [
      'metrics with all optional fields and edge values',
      {
        kind: 'ui_blocks',
        blocks: [
          {
            type: 'metrics',
            title: '',
            items: [
              { label: maxText, value: '', unit: '', status: 'ok', hint: maxText },
              { label: 'neg-zero', value: -0, status: 'warn' },
              { label: 'float', value: 98.4, unit: '%', status: 'error' },
              { label: 'neutral', value: maxText, status: 'neutral' }
            ]
          }
        ]
      }
    ],
    [
      'explicit undefined optional fields',
      {
        kind: 'ui_blocks',
        blocks: [
          {
            type: 'metrics',
            title: undefined,
            items: [{ label: 'a', value: 1, unit: undefined, status: undefined, hint: undefined }]
          },
          {
            type: 'table',
            title: undefined,
            columns: [{ key: 'a', label: 'A', align: undefined }],
            rows: []
          },
          {
            type: 'steps',
            title: undefined,
            items: [{ label: 's', status: 'done', detail: undefined }]
          }
        ]
      }
    ],
    [
      'table with null cells, omitted cells, null-prototype row, and prototype key names',
      {
        kind: 'ui_blocks',
        blocks: [
          {
            type: 'table',
            title: 'DE results',
            columns: [
              { key: maxKey, label: 'Max key', align: 'left' },
              { key: 'toString', label: 'Proto key', align: 'center' },
              { key: '__proto__', label: 'Dunder proto', align: 'right' }
            ],
            rows: [
              { [maxKey]: maxText, toString: -0 },
              { [maxKey]: null },
              Object.assign(Object.create(null), { toString: 'ok' }),
              JSON.parse('{"__proto__":"ignored-by-zod-record"}'),
              JSON.parse('{"__proto__":null}')
            ]
          }
        ]
      }
    ],
    [
      'null prototype root details',
      Object.assign(Object.create(null), {
        kind: 'ui_blocks',
        blocks: [{ type: 'steps', items: [{ label: 'step', status: 'pending' }] }]
      })
    ],
    [
      'steps covering every valid status and HTML-like strings',
      {
        kind: 'ui_blocks',
        blocks: [
          {
            type: 'steps',
            title: '<b>not html</b>',
            items: [
              { label: 'done', status: 'done', detail: '<script>alert(1)</script>' },
              { label: 'running', status: 'running', detail: '' },
              { label: 'pending', status: 'pending' },
              { label: 'failed', status: 'failed', detail: maxText }
            ]
          }
        ]
      }
    ],
    [
      'exact maximum counts for blocks, metrics, columns, rows, and steps',
      {
        kind: 'ui_blocks',
        blocks: [
          {
            type: 'metrics',
            items: Array.from({ length: MAX_UI_METRICS }, (_, index) => ({
              label: `m${index}`,
              value: index
            }))
          },
          {
            type: 'table',
            columns: Array.from({ length: MAX_UI_TABLE_COLUMNS }, (_, index) => ({
              key: `c${index}`,
              label: `C${index}`
            })),
            rows: Array.from({ length: MAX_UI_TABLE_ROWS }, (_, index) => ({
              c0: index
            }))
          },
          {
            type: 'steps',
            items: Array.from({ length: MAX_UI_STEPS }, (_, index) => ({
              label: `s${index}`,
              status: 'done'
            }))
          },
          { type: 'metrics', items: [{ label: 'b4', value: 4 }] },
          { type: 'metrics', items: [{ label: 'b5', value: 5 }] },
          { type: 'metrics', items: [{ label: 'b6', value: 6 }] }
        ]
      }
    ]
  ]

  assert.equal(MAX_UI_BLOCKS, 6)
  for (const [label, input] of validCases) {
    assertUiBlocksParity(label, input)
  }

  // Cloned output must never alias caller-owned arrays or nested objects.
  const source = {
    kind: 'ui_blocks' as const,
    blocks: [
      {
        type: 'table' as const,
        columns: [{ key: 'gene', label: 'Gene' }],
        rows: [{ gene: 'TP53' }]
      }
    ]
  }
  const cloned = parseUiBlocksDetails(source)
  assert.ok(cloned)
  assert.notEqual(cloned.blocks, source.blocks)
  assert.notEqual(cloned.blocks[0], source.blocks[0])
  assert.equal(cloned.blocks[0].type, 'table')
  assert.notEqual(cloned.blocks[0].columns, source.blocks[0].columns)
  assert.notEqual(cloned.blocks[0].columns[0], source.blocks[0].columns[0])
  assert.notEqual(cloned.blocks[0].rows, source.blocks[0].rows)
  assert.notEqual(cloned.blocks[0].rows[0], source.blocks[0].rows[0])
})

test('parseUiBlocksDetails matches uiBlocksDetailsSchema across invalid and adversarial inputs', () => {
  const overText = 'x'.repeat(MAX_UI_TEXT_LENGTH + 1)
  const overKey = 'k'.repeat(65)
  const validBlock = { type: 'metrics', items: [{ label: 'a', value: 1 }] }
  const invalidCases: Array<[string, unknown]> = [
    ['null', null],
    ['undefined', undefined],
    ['primitive', 'ui_blocks'],
    ['array', []],
    ['wrong kind', { kind: 'other', blocks: [validBlock] }],
    ['extra root key', { kind: 'ui_blocks', blocks: [validBlock], extra: true }],
    ['extra undefined root key', { kind: 'ui_blocks', blocks: [validBlock], extra: undefined }],
    [
      'inherited extra root key',
      Object.assign(Object.create({ extra: 1 }), { kind: 'ui_blocks', blocks: [validBlock] })
    ],
    ['empty blocks', { kind: 'ui_blocks', blocks: [] }],
    [
      'blocks over limit',
      {
        kind: 'ui_blocks',
        blocks: Array.from({ length: MAX_UI_BLOCKS + 1 }, () => validBlock)
      }
    ],
    ['unknown block type', { kind: 'ui_blocks', blocks: [{ type: 'chart', data: [] }] }],
    ['null block', { kind: 'ui_blocks', blocks: [null] }],
    ['metrics empty items', { kind: 'ui_blocks', blocks: [{ type: 'metrics', items: [] }] }],
    [
      'metrics items over limit',
      {
        kind: 'ui_blocks',
        blocks: [
          {
            type: 'metrics',
            items: Array.from({ length: MAX_UI_METRICS + 1 }, (_, i) => ({
              label: `m${i}`,
              value: i
            }))
          }
        ]
      }
    ],
    [
      'metrics extra block key',
      { kind: 'ui_blocks', blocks: [{ type: 'metrics', items: [{ label: 'a', value: 1 }], x: 1 }] }
    ],
    [
      'metrics extra item key',
      {
        kind: 'ui_blocks',
        blocks: [{ type: 'metrics', items: [{ label: 'a', value: 1, extra: undefined }] }]
      }
    ],
    [
      'metrics empty label',
      { kind: 'ui_blocks', blocks: [{ type: 'metrics', items: [{ label: '', value: 1 }] }] }
    ],
    [
      'metrics overlong label',
      { kind: 'ui_blocks', blocks: [{ type: 'metrics', items: [{ label: overText, value: 1 }] }] }
    ],
    [
      'metrics overlong title',
      {
        kind: 'ui_blocks',
        blocks: [{ type: 'metrics', title: overText, items: [{ label: 'a', value: 1 }] }]
      }
    ],
    [
      'metrics NaN value',
      { kind: 'ui_blocks', blocks: [{ type: 'metrics', items: [{ label: 'a', value: NaN }] }] }
    ],
    [
      'metrics Infinity value',
      { kind: 'ui_blocks', blocks: [{ type: 'metrics', items: [{ label: 'a', value: Infinity }] }] }
    ],
    [
      'metrics -Infinity value',
      {
        kind: 'ui_blocks',
        blocks: [{ type: 'metrics', items: [{ label: 'a', value: -Infinity }] }]
      }
    ],
    [
      'metrics null value',
      { kind: 'ui_blocks', blocks: [{ type: 'metrics', items: [{ label: 'a', value: null }] }] }
    ],
    [
      'metrics overlong string value',
      { kind: 'ui_blocks', blocks: [{ type: 'metrics', items: [{ label: 'a', value: overText }] }] }
    ],
    [
      'metrics bad status',
      {
        kind: 'ui_blocks',
        blocks: [{ type: 'metrics', items: [{ label: 'a', value: 1, status: 'info' }] }]
      }
    ],
    [
      'metrics overlong unit',
      {
        kind: 'ui_blocks',
        blocks: [{ type: 'metrics', items: [{ label: 'a', value: 1, unit: overText }] }]
      }
    ],
    [
      'metrics overlong hint',
      {
        kind: 'ui_blocks',
        blocks: [{ type: 'metrics', items: [{ label: 'a', value: 1, hint: overText }] }]
      }
    ],
    [
      'table empty columns',
      { kind: 'ui_blocks', blocks: [{ type: 'table', columns: [], rows: [] }] }
    ],
    [
      'table columns over limit',
      {
        kind: 'ui_blocks',
        blocks: [
          {
            type: 'table',
            columns: Array.from({ length: MAX_UI_TABLE_COLUMNS + 1 }, (_, i) => ({
              key: `c${i}`,
              label: `C${i}`
            })),
            rows: []
          }
        ]
      }
    ],
    [
      'table empty column key',
      {
        kind: 'ui_blocks',
        blocks: [{ type: 'table', columns: [{ key: '', label: 'A' }], rows: [] }]
      }
    ],
    [
      'table column key over 64 chars',
      {
        kind: 'ui_blocks',
        blocks: [{ type: 'table', columns: [{ key: overKey, label: 'A' }], rows: [] }]
      }
    ],
    [
      'table duplicate column keys',
      {
        kind: 'ui_blocks',
        blocks: [
          {
            type: 'table',
            columns: [
              { key: 'a', label: 'A' },
              { key: 'a', label: 'B' }
            ],
            rows: []
          }
        ]
      }
    ],
    [
      'table bad column align',
      {
        kind: 'ui_blocks',
        blocks: [{ type: 'table', columns: [{ key: 'a', label: 'A', align: 'justify' }], rows: [] }]
      }
    ],
    [
      'table extra column key',
      {
        kind: 'ui_blocks',
        blocks: [{ type: 'table', columns: [{ key: 'a', label: 'A', width: 100 }], rows: [] }]
      }
    ],
    [
      'table rows over limit',
      {
        kind: 'ui_blocks',
        blocks: [
          {
            type: 'table',
            columns: [{ key: 'a', label: 'A' }],
            rows: Array.from({ length: MAX_UI_TABLE_ROWS + 1 }, () => ({ a: 1 }))
          }
        ]
      }
    ],
    [
      'table undeclared row key',
      {
        kind: 'ui_blocks',
        blocks: [{ type: 'table', columns: [{ key: 'a', label: 'A' }], rows: [{ b: 1 }] }]
      }
    ],
    [
      'table undefined row cell',
      {
        kind: 'ui_blocks',
        blocks: [{ type: 'table', columns: [{ key: 'a', label: 'A' }], rows: [{ a: undefined }] }]
      }
    ],
    [
      'table NaN row cell',
      {
        kind: 'ui_blocks',
        blocks: [{ type: 'table', columns: [{ key: 'a', label: 'A' }], rows: [{ a: NaN }] }]
      }
    ],
    [
      'table overlong row cell',
      {
        kind: 'ui_blocks',
        blocks: [{ type: 'table', columns: [{ key: 'a', label: 'A' }], rows: [{ a: overText }] }]
      }
    ],
    [
      'table Date row',
      {
        kind: 'ui_blocks',
        blocks: [{ type: 'table', columns: [{ key: 'a', label: 'A' }], rows: [new Date()] }]
      }
    ],
    [
      'table Map row',
      {
        kind: 'ui_blocks',
        blocks: [{ type: 'table', columns: [{ key: 'a', label: 'A' }], rows: [new Map()] }]
      }
    ],
    [
      'table class instance row',
      {
        kind: 'ui_blocks',
        blocks: [{ type: 'table', columns: [{ key: 'a', label: 'A' }], rows: [new CustomRow()] }]
      }
    ],
    [
      'table array row',
      {
        kind: 'ui_blocks',
        blocks: [{ type: 'table', columns: [{ key: 'a', label: 'A' }], rows: [[]] }]
      }
    ],
    ['steps empty items', { kind: 'ui_blocks', blocks: [{ type: 'steps', items: [] }] }],
    [
      'steps items over limit',
      {
        kind: 'ui_blocks',
        blocks: [
          {
            type: 'steps',
            items: Array.from({ length: MAX_UI_STEPS + 1 }, (_, i) => ({
              label: `s${i}`,
              status: 'done'
            }))
          }
        ]
      }
    ],
    [
      'steps bad status',
      { kind: 'ui_blocks', blocks: [{ type: 'steps', items: [{ label: 's', status: 'skipped' }] }] }
    ],
    [
      'steps overlong detail',
      {
        kind: 'ui_blocks',
        blocks: [{ type: 'steps', items: [{ label: 's', status: 'done', detail: overText }] }]
      }
    ],
    [
      'steps extra item key',
      {
        kind: 'ui_blocks',
        blocks: [{ type: 'steps', items: [{ label: 's', status: 'done', extra: 1 }] }]
      }
    ]
  ]

  for (const [label, input] of invalidCases) {
    assertUiBlocksParity(label, input)
  }

  assert.equal(
    uiBlocksItemFromToolEvent({ toolCallId: 'c1', details: { kind: 'ui_blocks', blocks: [] } }),
    null
  )
  assert.deepEqual(
    unavailableUiBlocksItemFromToolEvent({
      toolCallId: 'c1',
      details: { kind: 'ui_blocks', blocks: [] }
    }),
    { id: 'ui-blocks-c1', role: 'ui_blocks', blocks: null }
  )
  assert.equal(
    unavailableUiBlocksItemFromToolEvent({
      toolCallId: 'c1',
      details: { kind: 'ui_blocks', blocks: [validBlock] }
    }),
    null
  )
})

test('semverCompare matches semver.valid across valid, loose, malformed, and boundary versions', () => {
  const candidates: Array<string | null | undefined> = [
    '0.0.0',
    '1.2.3',
    '10.20.30',
    'v1.2.3',
    '  1.2.3  ',
    '  v1.2.3  ',
    '=1.2.3',
    'v 1.2.3',
    'vv1.2.3',
    '===v1.2.3',
    '01.2.3',
    '1.02.3',
    '1.2.03',
    '1.2',
    '1',
    '1.2.3.4',
    '1.2.3-alpha',
    '1.2.3-0',
    '1.2.3-01',
    '1.2.3-01a',
    '1.2.3-alpha.1',
    '1.2.3-alpha..1',
    '1.2.3-alpha-',
    '1.2.3--',
    '1.2.3-',
    '1.2.3-a_b',
    '1.2.3+build.1',
    '1.2.3+01',
    '1.2.3+build-1',
    '1.2.3+build..1',
    '1.2.3+',
    '1.2.3+a_b',
    '1.2.3+a+b',
    '1.2.3-alpha.1+build.123',
    '1.2.3-alpha+001',
    '1.2.3-alpha-1+build-2',
    '9007199254740991.0.0',
    '9007199254740992.0.0',
    '0.9007199254740992.0',
    '0.0.9007199254740992',
    `1.2.3-${'a'.repeat(250)}`,
    `1.2.3-${'a'.repeat(251)}`,
    '',
    'current',
    null,
    undefined
  ]

  for (const version of candidates) {
    assert.equal(
      validSemver(version),
      semver.valid(version),
      `validSemver mismatch for ${JSON.stringify(version)}`
    )
  }
})

test('semverCompare matches semver.compare and semver.gt across precedence pairs and error cases', () => {
  const versions = [
    '0.0.0',
    '0.0.1',
    '1.0.0-alpha',
    '1.0.0-alpha.1',
    '1.0.0-alpha.beta',
    '1.0.0-beta',
    '1.0.0-beta.2',
    '1.0.0-beta.11',
    '1.0.0-rc.1',
    '1.0.0',
    'v1.0.0',
    '1.0.0+build.1',
    '1.0.0+build.2',
    '1.2.3-0',
    '1.2.3-1',
    '1.2.3-2',
    '1.2.3-10',
    '1.2.3-9007199254740991',
    '1.2.3-9007199254740992',
    '1.2.3--',
    '1.2.3-0a',
    '1.2.3-A',
    '1.2.3-a',
    '1.2.3',
    '1.10.0',
    '2.0.0'
  ]

  for (const left of versions) {
    for (const right of versions) {
      assert.equal(
        compareSemver(left, right),
        semver.compare(left, right),
        `compareSemver(${left}, ${right})`
      )
      assert.equal(gtSemver(left, right), semver.gt(left, right), `gtSemver(${left}, ${right})`)
      assert.equal(
        isSemanticUpgrade(left, right),
        Boolean(semver.valid(left) && semver.valid(right) && semver.gt(right, left)),
        `isSemanticUpgrade(${left}, ${right})`
      )
    }
  }

  for (const invalid of ['', 'current', '=1.2.3', '1.2', '01.2.3', '1.2.3-01']) {
    assert.throws(() => compareSemver(invalid, '1.0.0'), TypeError)
    assert.throws(() => compareSemver('1.0.0', invalid), TypeError)
    assert.throws(() => gtSemver(invalid, '1.0.0'), TypeError)
    assert.equal(isSemanticUpgrade(invalid, '2.0.0'), false)
    assert.equal(isSemanticUpgrade('1.0.0', invalid), false)
  }
})

test('renderer startup slimming keeps zod, semver, avatars, titlebar, and notebookViewModel deferred', () => {
  const uiBlocksSource = readFileSync(
    resolve('src/renderer/src/features/chat/lib/uiBlocks.ts'),
    'utf8'
  )
  assert.doesNotMatch(uiBlocksSource, /uiBlocksDetailsSchema/)
  assert.doesNotMatch(uiBlocksSource, /from ['"]zod['"]/)

  const phiPluginsSource = readFileSync(
    resolve('src/renderer/src/features/phi-plugin/lib/phiPlugins.ts'),
    'utf8'
  )
  const contentCatalogSource = readFileSync(
    resolve('src/renderer/src/lib/contentCatalog.ts'),
    'utf8'
  )
  assert.doesNotMatch(phiPluginsSource, /from ['"]semver['"]/)
  assert.doesNotMatch(contentCatalogSource, /from ['"]semver['"]/)

  const workspaceViewSource = readFileSync(
    resolve('src/renderer/src/features/workspace/WorkspaceView.tsx'),
    'utf8'
  )
  const sidePanelPreloadSource = readFileSync(
    resolve('src/renderer/src/lib/app-shell/sidePanelPreload.ts'),
    'utf8'
  )
  assert.doesNotMatch(workspaceViewSource, /from ['"][^'"]*WorkspaceTitlebar['"]/)
  assert.match(workspaceViewSource, /PreloadedWorkspaceFileHeader/)
  assert.doesNotMatch(
    sidePanelPreloadSource,
    /^import\s+(?!type\b)[\s\S]*?from ['"][^'"]*WorkspaceTitlebar['"]/m
  )
  assert.match(
    sidePanelPreloadSource,
    /import\(['"]\.\.\/\.\.\/components\/app-shell\/WorkspaceTitlebar['"]\)/
  )

  const notebookRuntimeSource = readFileSync(
    resolve('src/renderer/src/features/analysis/hooks/useAnalysisNotebookRuntime.ts'),
    'utf8'
  )
  assert.doesNotMatch(notebookRuntimeSource, /from ['"][^'"]*notebookSession['"]/)
  assert.match(notebookRuntimeSource, /import\(['"]\.\.\/lib\/notebookSession['"]\)/)

  const viteConfigSource = readFileSync(resolve('electron.vite.config.ts'), 'utf8')
  assert.match(viteConfigSource, /node_modules\/zod\//)
  assert.match(viteConfigSource, /node_modules\/semver\//)
  assert.match(viteConfigSource, /src\/renderer\/src\/assets\/agents\//)
  assert.match(viteConfigSource, /WorkspaceTitlebar\.tsx/)
  assert.match(viteConfigSource, /notebookViewModel\.ts/)
  assert.match(viteConfigSource, /assetsInlineLimit/)
})
