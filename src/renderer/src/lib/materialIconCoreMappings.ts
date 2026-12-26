import type { Manifest } from 'material-icon-theme'

export interface MaterialIconManifestTables {
  fileNames: Record<string, string>
  fileExtensions: Record<string, string>
  fileExtensionKeys: string[]
  folderNames: Record<string, string>
  folderNamesExpanded: Record<string, string>
  rootFolderNames: Record<string, string>
  rootFolderNamesExpanded: Record<string, string>
  iconFileNames: Record<string, string>
  defaultFile: string
  defaultFolder: string
  defaultFolderExpanded: string
  defaultRootFolder: string
  defaultRootFolderExpanded: string
}

export const MATERIAL_FILE_NAME_ICON_OVERRIDES: Record<string, string> = {
  '.venv': 'folder-environment'
}

export const MATERIAL_FILE_EXTENSION_ICON_OVERRIDES: Record<string, string> = {
  arrow: 'database',
  bam: 'database',
  bed: 'database',
  db: 'database',
  docm: 'word',
  dotx: 'word',
  dta: 'database',
  fa: 'database',
  fasta: 'database',
  fastq: 'database',
  feather: 'database',
  fq: 'database',
  gff: 'database',
  gtf: 'database',
  h5: 'database',
  h5ad: 'database',
  hdf5: 'database',
  loom: 'database',
  numbers: 'table',
  pages: 'document',
  parquet: 'database',
  rda: 'database',
  rds: 'database',
  sam: 'database',
  sav: 'database',
  vcf: 'database',
  xlsb: 'table',
  xlt: 'table',
  xltx: 'table',
  zarr: 'database'
}

const MAX_ICON_RESOLUTION_CACHE_ENTRIES = 512
const coreFileIconCache = new Map<string, string | null>()
const fullFileIconCache = new WeakMap<MaterialIconManifestTables, Map<string, string>>()

function lookupOwn(map: Record<string, string>, key: string): string | null {
  return Object.hasOwn(map, key) ? map[key] : null
}

/**
 * O(#dots) left-to-right dot-suffix hash lookup.
 * Checking `normalized` itself followed by slices after each `.` from left to right
 * visits candidate extensions in strictly descending length order — 100% identical
 * to scanning keys sorted by `b.length - a.length`, without O(|extensions|) loops
 * or per-extension `.${extension}` string allocations.
 */
function lookupExtensionByDotSuffixes(
  normalizedFileName: string,
  extensionMap: Record<string, string>
): string | null {
  const exact = lookupOwn(extensionMap, normalizedFileName)
  if (exact) return exact
  let dotIndex = normalizedFileName.indexOf('.')
  while (dotIndex !== -1) {
    const ext = normalizedFileName.slice(dotIndex + 1)
    const hit = lookupOwn(extensionMap, ext)
    if (hit) return hit
    dotIndex = normalizedFileName.indexOf('.', dotIndex + 1)
  }
  return null
}

/**
 * Compact synchronous mapping for common filenames, extensions, and folders backed by the
 * inline SVG set in `icons.ts`. Everything else resolves via the deferred full Material Icon
 * Theme manifest + SVG atlas in `materialIconAtlas.ts`.
 */
export const CORE_MATERIAL_FILE_NAME_ICONS: Record<string, string> = {
  '.env.development': 'tune',
  '.env.example': 'tune',
  '.env.local': 'tune',
  '.env.production': 'tune',
  '.env.test': 'tune',
  '.gitattributes': 'git',
  '.gitignore': 'git',
  '.gitmodules': 'git',
  '.python-version': 'python-misc',
  'bun.lock': 'bun',
  'bun.lockb': 'bun',
  'bunfig.toml': 'bun',
  containerfile: 'docker',
  'deno.json': 'deno',
  'deno.jsonc': 'deno',
  dockerfile: 'docker',
  'package.json': 'nodejs',
  'pyproject.toml': 'python-misc',
  readme: 'readme',
  'readme.md': 'readme',
  'readme.txt': 'readme',
  'requirements.txt': 'python-misc',
  'uv.lock': 'uv'
}

export const CORE_MATERIAL_FILE_EXTENSION_ICONS: Record<string, string> = {
  '7z': 'zip',
  aac: 'audio',
  ai: 'adobe-illustrator',
  astro: 'astro',
  avi: 'video',
  avif: 'image',
  bash: 'console',
  bin: 'hex',
  bmp: 'image',
  bz2: 'zip',
  c: 'c',
  cc: 'cpp',
  cer: 'certificate',
  cjs: 'javascript',
  clj: 'clojure',
  cljc: 'clojure',
  cljs: 'clojure',
  cpp: 'cpp',
  crt: 'certificate',
  cs: 'csharp',
  css: 'css',
  csv: 'table',
  cxx: 'cpp',
  dart: 'dart',
  doc: 'word',
  docx: 'word',
  env: 'tune',
  eps: 'image',
  erl: 'erlang',
  ex: 'elixir',
  exs: 'elixir',
  fish: 'console',
  flac: 'audio',
  gif: 'image',
  go: 'go',
  gz: 'zip',
  heic: 'image',
  hs: 'haskell',
  htm: 'html',
  html: 'html',
  ico: 'image',
  ini: 'settings',
  ipynb: 'jupyter',
  java: 'java',
  jl: 'julia',
  jpeg: 'image',
  jpg: 'image',
  js: 'javascript',
  json: 'json',
  jsonc: 'json',
  jsonl: 'json',
  key: 'key',
  kt: 'kotlin',
  kts: 'kotlin',
  lock: 'lock',
  lua: 'lua',
  md: 'markdown',
  mjs: 'javascript',
  mov: 'video',
  mp3: 'audio',
  mp4: 'video',
  mpeg: 'video',
  mpg: 'video',
  ods: 'table',
  ogg: 'video',
  otf: 'font',
  pdf: 'pdf',
  pem: 'key',
  php: 'php',
  plist: 'xml',
  pm: 'perl',
  png: 'image',
  potx: 'powerpoint',
  pps: 'powerpoint',
  ppsx: 'powerpoint',
  ppt: 'powerpoint',
  pptm: 'powerpoint',
  pptx: 'powerpoint',
  psd: 'adobe-photoshop',
  py: 'python',
  r: 'r',
  rar: 'zip',
  rb: 'ruby',
  rmd: 'r',
  rs: 'rust',
  rst: 'markdown',
  sas: 'sas',
  sas7bdat: 'sas',
  sass: 'sass',
  scala: 'scala',
  scss: 'sass',
  sh: 'console',
  sol: 'solidity',
  sql: 'database',
  sqlite: 'database',
  sqlite3: 'database',
  svelte: 'svelte',
  swift: 'swift',
  tar: 'zip',
  tif: 'image',
  tiff: 'image',
  toml: 'toml',
  ts: 'typescript',
  tsv: 'table',
  tsx: 'react_ts',
  ttf: 'font',
  txt: 'document',
  vue: 'vue',
  wav: 'audio',
  webm: 'video',
  webp: 'image',
  woff: 'font',
  woff2: 'font',
  xls: 'table',
  xlsm: 'table',
  xlsx: 'table',
  xml: 'xml',
  yaml: 'yaml',
  yml: 'yaml',
  zig: 'zig',
  zip: 'zip',
  zsh: 'console'
}

export const CORE_MATERIAL_FOLDER_NAME_ICONS: Record<string, string> = {
  __tests__: 'folder-test',
  '.env': 'folder-environment',
  '.git': 'folder-git',
  '.venv': 'folder-environment',
  bin: 'folder-dist',
  build: 'folder-dist',
  data: 'folder-database',
  database: 'folder-database',
  databases: 'folder-database',
  db: 'folder-database',
  dist: 'folder-dist',
  doc: 'folder-docs',
  docs: 'folder-docs',
  documentation: 'folder-docs',
  env: 'folder-environment',
  environment: 'folder-environment',
  environments: 'folder-environment',
  figures: 'folder-images',
  git: 'folder-git',
  image: 'folder-images',
  images: 'folder-images',
  img: 'folder-images',
  include: 'folder-include',
  lib: 'folder-lib',
  libs: 'folder-lib',
  log: 'folder-log',
  logs: 'folder-log',
  out: 'folder-dist',
  output: 'folder-dist',
  outputs: 'folder-dist',
  script: 'folder-scripts',
  scripts: 'folder-scripts',
  source: 'folder-src',
  sources: 'folder-src',
  spec: 'folder-test',
  specs: 'folder-test',
  src: 'folder-src',
  test: 'folder-test',
  tests: 'folder-test',
  venv: 'folder-environment'
}

function lowerCaseRecord(record?: Record<string, string>): Record<string, string> {
  if (!record) return {}
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key.toLowerCase(), value])
  )
}

function iconFileNamesFromManifest(manifest: Manifest): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [iconName, def] of Object.entries(manifest.iconDefinitions ?? {})) {
    const fileName = def.iconPath?.split('/').pop()
    if (fileName) result[iconName] = fileName
  }
  return result
}

export function buildMaterialIconManifestTables(manifest: Manifest): MaterialIconManifestTables {
  const fileExtensions = lowerCaseRecord(manifest.fileExtensions)
  return {
    fileNames: lowerCaseRecord(manifest.fileNames),
    fileExtensions,
    fileExtensionKeys: Object.keys(fileExtensions),
    folderNames: lowerCaseRecord(manifest.folderNames),
    folderNamesExpanded: lowerCaseRecord(manifest.folderNamesExpanded),
    rootFolderNames: lowerCaseRecord(manifest.rootFolderNames),
    rootFolderNamesExpanded: lowerCaseRecord(manifest.rootFolderNamesExpanded),
    iconFileNames: iconFileNamesFromManifest(manifest),
    defaultFile: manifest.file ?? 'file',
    defaultFolder: manifest.folder ?? 'folder',
    defaultFolderExpanded: manifest.folderExpanded ?? 'folder-open',
    defaultRootFolder: manifest.rootFolder ?? manifest.folder ?? 'folder-root',
    defaultRootFolderExpanded:
      manifest.rootFolderExpanded ?? manifest.folderExpanded ?? 'folder-root-open'
  }
}

function rememberBounded<V>(cache: Map<string, V>, key: string, value: V): V {
  if (cache.size >= MAX_ICON_RESOLUTION_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, value)
  return value
}

/**
 * Synchronously resolves common filenames and extensions without loading the 497 KB
 * full Material Icon Theme manifest. Returns `null` when a name needs the deferred manifest.
 */
export function resolveCoreFileMaterialIconName(fileName: string): string | null {
  if (coreFileIconCache.has(fileName)) return coreFileIconCache.get(fileName) ?? null

  const normalized = fileName.toLowerCase()
  const resolved =
    lookupOwn(MATERIAL_FILE_NAME_ICON_OVERRIDES, normalized) ??
    lookupOwn(CORE_MATERIAL_FILE_NAME_ICONS, normalized) ??
    lookupExtensionByDotSuffixes(normalized, MATERIAL_FILE_EXTENSION_ICON_OVERRIDES) ??
    lookupExtensionByDotSuffixes(normalized, CORE_MATERIAL_FILE_EXTENSION_ICONS)

  return rememberBounded(coreFileIconCache, fileName, resolved)
}

export function resolveFullFileMaterialIconName(
  fileName: string,
  tables: MaterialIconManifestTables
): string {
  let tableCache = fullFileIconCache.get(tables)
  if (!tableCache) {
    tableCache = new Map<string, string>()
    fullFileIconCache.set(tables, tableCache)
  }
  const cached = tableCache.get(fileName)
  if (cached !== undefined) return cached

  const normalized = fileName.toLowerCase()
  const resolved =
    lookupOwn(MATERIAL_FILE_NAME_ICON_OVERRIDES, normalized) ??
    lookupOwn(tables.fileNames, normalized) ??
    lookupExtensionByDotSuffixes(normalized, MATERIAL_FILE_EXTENSION_ICON_OVERRIDES) ??
    lookupExtensionByDotSuffixes(normalized, tables.fileExtensions) ??
    tables.defaultFile

  return rememberBounded(tableCache, fileName, resolved)
}

export function resolveCoreDirectoryMaterialIconName(
  directoryName: string,
  expanded: boolean,
  root: boolean
): string | null {
  if (root) return expanded ? 'folder-root-open' : 'folder-root'
  const baseIcon = lookupOwn(CORE_MATERIAL_FOLDER_NAME_ICONS, directoryName.toLowerCase())
  if (!baseIcon) return null
  return expanded ? `${baseIcon}-open` : baseIcon
}

export function resolveFullDirectoryMaterialIconName(
  directoryName: string,
  expanded: boolean,
  root: boolean,
  tables: MaterialIconManifestTables
): string {
  const normalized = directoryName.toLowerCase()
  if (root) {
    const named = lookupOwn(
      expanded ? tables.rootFolderNamesExpanded : tables.rootFolderNames,
      normalized
    )
    return named ?? (expanded ? tables.defaultRootFolderExpanded : tables.defaultRootFolder)
  }
  const named = lookupOwn(expanded ? tables.folderNamesExpanded : tables.folderNames, normalized)
  return named ?? (expanded ? tables.defaultFolderExpanded : tables.defaultFolder)
}
