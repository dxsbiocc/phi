import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'

test('workspace hover preview wires state-machine interaction, dialog, and focus-visible guards', () => {
  const activityBarSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/AppActivityBar.tsx'),
    'utf8'
  )

  assert.match(activityBarSource, /preview: WorkspaceSidebarPreviewController/)
  assert.match(activityBarSource, /onPreviewInteractionChange=\{setInteractionLocked\}/)
  assert.match(activityBarSource, /onPreviewDialogChange=\{setDialogActive\}/)
  assert.match(activityBarSource, /isFocusVisibleTarget\(event\.currentTarget\)/)
})

test('workspace activity buttons apply selected theme color to every icon implementation', () => {
  const activityBarSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/AppActivityBar.tsx'),
    'utf8'
  )

  assert.match(activityBarSource, /function activityBarButtonSx\(active: boolean\)/)
  assert.match(activityBarSource, /color: active \? 'primary\.main' : 'text\.secondary'/)
  assert.match(activityBarSource, /'& svg': \{\s*color: 'inherit'\s*\}/)
  assert.match(
    activityBarSource,
    /mode: 'wrappers', label: resourceUi\.wrappers, icon: NavWrappersIcon/
  )
  assert.match(activityBarSource, /active=\{isWorkspaceSidebarModeExpanded\(mode\)\}/)
  assert.match(
    activityBarSource,
    /prev\.isWorkspaceSidebarModeExpanded === next\.isWorkspaceSidebarModeExpanded/
  )
})
