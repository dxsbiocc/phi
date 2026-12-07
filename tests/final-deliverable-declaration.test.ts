import assert from 'node:assert/strict'
import test from 'node:test'

import {
  finalDeliverablePathsFromMessage,
  parseFinalDeliverablePaths
} from '../src/main/agent/deliverables/final-declaration'
import { MAX_DELIVERABLE_CANDIDATES } from '../src/shared/presentedFileTypes'
import { buildPhiMainSystemPrompt } from '../src/main/agent/engine/phi-extension/lib/phi-main-system-prompt'

import { stripSuggestedNextActionFromText } from '../src/renderer/src/lib/suggestedNextAction'

const marker = (paths: unknown): string => `<!-- phi:deliverables ${JSON.stringify(paths)} -->`
const answer = (paths: unknown): string => `Final results attached.\n\n${marker(paths)}`

test('only a bounded, final, single-block deliverable declaration supplies candidates', () => {
  const paths = ['results/中文 报告.pdf', 'results/clusters.tsv']
  assert.deepEqual(parseFinalDeliverablePaths(answer([...paths, paths[0]])), paths)
  assert.deepEqual(parseFinalDeliverablePaths(`${answer(paths)}\r\n `), paths)
  assert.deepEqual(
    parseFinalDeliverablePaths(`Read \`inputs/counts.tsv\`; updated \`code.ts\`.`),
    []
  )
  assert.deepEqual(parseFinalDeliverablePaths('[Read the log](logs/run.txt)'), [])
  assert.deepEqual(parseFinalDeliverablePaths(`Final results: ${marker(paths)}`), [])
  assert.deepEqual(parseFinalDeliverablePaths(`${answer(paths)}\nNot finished yet.`), [])
  assert.deepEqual(parseFinalDeliverablePaths(`\`\`\`md\n${answer(paths)}\n\`\`\``), [])
  assert.deepEqual(parseFinalDeliverablePaths(`\`\`\`md\n${answer(paths)}`), [])
  assert.deepEqual(parseFinalDeliverablePaths(`> ${marker(paths)}`), [])
  assert.deepEqual(parseFinalDeliverablePaths(answer({ path: paths[0] })), [])
  assert.deepEqual(parseFinalDeliverablePaths(`Done.\n\n<!-- phi:deliverables [invalid] -->`), [])
  assert.deepEqual(
    parseFinalDeliverablePaths(
      answer(Array.from({ length: MAX_DELIVERABLE_CANDIDATES + 1 }, (_, i) => `result${i}`))
    ),
    []
  )
  assert.deepEqual(
    parseFinalDeliverablePaths(answer([paths[0], null, {}, 'a'.repeat(4097), ' '])),
    [paths[0]]
  )
  assert.deepEqual(parseFinalDeliverablePaths(`${'x'.repeat(2 ** 18)}\n\n${marker(paths)}`), [])
  assert.deepEqual(
    parseFinalDeliverablePaths(`\`\`\`python\nprint('example')\n\`\`\`\n\n${marker(paths)}`),
    paths
  )
})

test('assistant declaration is accepted only on a clean termination and absence of tool calls', () => {
  const paths = ['output/report.pdf']
  const content = [
    { type: 'thinking', thinking: 'ignore' },
    { type: 'text', text: answer(paths) }
  ]
  for (const stopReason of ['aborted', 'error', 'toolUse', 'length', undefined]) {
    assert.deepEqual(
      finalDeliverablePathsFromMessage({ role: 'assistant', stopReason, content }),
      []
    )
  }
  assert.deepEqual(
    finalDeliverablePathsFromMessage({ role: 'user', stopReason: 'stop', content }),
    []
  )
  assert.deepEqual(
    finalDeliverablePathsFromMessage({ role: 'assistant', stopReason: 'stop', content }),
    paths
  )
  assert.deepEqual(
    finalDeliverablePathsFromMessage({
      role: 'assistant',
      stopReason: 'stop',
      content: [...content, { type: 'toolCall' }]
    }),
    []
  )
  assert.deepEqual(
    finalDeliverablePathsFromMessage({
      role: 'assistant',
      stopReason: 'stop',
      content: [
        { type: 'text', text: '```md\n' },
        { type: 'text', text: answer(paths) }
      ]
    }),
    []
  )
  assert.deepEqual(
    finalDeliverablePathsFromMessage({
      role: 'assistant',
      stopReason: 'stop',
      content: [
        { type: 'text', text: 'Finished.\n\n' },
        { type: 'text', text: marker(paths) }
      ]
    }),
    paths
  )
})

test('the main prompt advertises declaration only when present_files is active', () => {
  assert.match(
    buildPhiMainSystemPrompt([], { activeTools: new Set(['present_files']) }).join('\n'),
    /<!-- phi:deliverables/
  )
  assert.doesNotMatch(
    buildPhiMainSystemPrompt([], { activeTools: new Set(['read']) }).join('\n'),
    /phi:deliverables/
  )
})

test('suggested next action and trailing deliverables comment coexist without breaking either parser', () => {
  const paths = ['results/summary.tsv', 'results/volcano.pdf']
  const zhReply = `分析已完成，共检出 42 个差异基因。\n\n推荐下一步：运行通路富集分析\n\n${marker(paths)}`
  assert.deepEqual(parseFinalDeliverablePaths(zhReply), paths)
  const zhStripped = stripSuggestedNextActionFromText(zhReply)
  assert.doesNotMatch(zhStripped, /推荐下一步/)
  assert.match(zhStripped, /分析已完成/)
  assert.deepEqual(parseFinalDeliverablePaths(zhStripped), paths)

  const enReply = `Analysis complete with 42 DEGs.\n\nNext step: Run pathway enrichment on results/summary.tsv\n\n${marker(paths)}`
  assert.deepEqual(parseFinalDeliverablePaths(enReply), paths)
  const enStripped = stripSuggestedNextActionFromText(enReply)
  assert.doesNotMatch(enStripped, /Next step:/)
  assert.match(enStripped, /Analysis complete/)
  assert.deepEqual(parseFinalDeliverablePaths(enStripped), paths)
})
