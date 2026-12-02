import type { Manifest } from 'material-icon-theme'
import materialIconManifestJson from 'material-icon-theme/dist/material-icons.json' with { type: 'json' }
import {
  buildMaterialIconManifestTables,
  type MaterialIconManifestTables
} from './materialIconCoreMappings'

/**
 * Deferred atlas and full manifest for the `material-icon-theme` library.
 *
 * Common file and folder icons + mappings are bundled directly in `icons.ts` and
 * `materialIconCoreMappings.ts` so renderer startup does not parse the 497 KB
 * `material-icons.json` manifest or 1,200+ rarely used SVGs. When a workspace renders
 * a file/folder outside that core set, `icons.ts` dynamically imports this single chunk
 * once and caches both the full lookup tables and SVG markup by filename.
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
export const materialIconManifestTables: MaterialIconManifestTables =
  buildMaterialIconManifestTables(materialIconManifestJson as Manifest)

export const materialIconAtlasBundle = {
  atlasByFileName: materialIconAtlasByFileName,
  manifestTables: materialIconManifestTables
}
