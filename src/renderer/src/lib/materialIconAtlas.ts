/**
 * Deferred atlas for the full `material-icon-theme` SVG library.
 *
 * Common file and folder icons are bundled directly in `icons.ts` so renderer
 * startup does not parse 1,200+ rarely used SVGs. When a workspace renders an
 * icon outside that direct set, `icons.ts` dynamically imports this single chunk
 * once and caches the SVG markup by filename.
 */
function loadBundledMaterialIconAtlas(): Record<string, string> {
  try {
    const rawByPath = import.meta.glob('../../../../node_modules/material-icon-theme/icons/*.svg', {
      eager: true,
      import: 'default',
      query: '?raw'
    }) as Record<string, string>
    const byFileName: Record<string, string> = {}
    for (const [assetPath, markup] of Object.entries(rawByPath)) {
      const fileName = assetPath.split('/').pop()
      if (fileName) byFileName[fileName] = markup
    }
    return byFileName
  } catch {
    return {}
  }
}

export const materialIconAtlasByFileName: Record<string, string> = loadBundledMaterialIconAtlas()
