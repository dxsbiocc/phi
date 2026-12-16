import { readdirSync } from 'node:fs'
import { join } from 'node:path'

const SKIPPED_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  '.phi',
  '.nextflow',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  'work',
  'dist',
  'out',
  'build',
  'tmp'
])

const COMPOUND_DATA_EXTENSIONS = [
  'fastq.gz',
  'fq.gz',
  'vcf.gz',
  'bcf.gz',
  'bed.gz',
  'gtf.gz',
  'gff.gz',
  'gff3.gz',
  'mtx.gz',
  'fasta.gz',
  'fa.gz',
  'fna.gz',
  'tsv.gz',
  'csv.gz'
] as const

const SINGLE_DATA_EXTENSIONS = new Set([
  'h5ad',
  'loom',
  'rds',
  'rdata',
  'fastq',
  'fq',
  'bam',
  'cram',
  'sam',
  'vcf',
  'bcf',
  'mzml',
  'mzxml',
  'mgf',
  'bed',
  'gtf',
  'gff',
  'gff3',
  'mtx',
  'fasta',
  'fa',
  'fna',
  'parquet',
  'h5',
  'hdf5',
  'csv',
  'tsv'
])

function extractKnownDataExtension(fileName: string): string | undefined {
  const lower = fileName.toLowerCase()
  for (const compound of COMPOUND_DATA_EXTENSIONS) {
    if (lower.endsWith(`.${compound}`)) return compound
  }
  const lastDot = lower.lastIndexOf('.')
  if (lastDot <= 0 || lastDot === lower.length - 1) return undefined
  const ext = lower.slice(lastDot + 1)
  return SINGLE_DATA_EXTENSIONS.has(ext) ? ext : undefined
}

/**
 * Performs a fast, bounded shallow scan (depth <= 3, max 64 directories) of a workspace directory
 * to collect known bioinformatics/data file extensions as weak discovery signals.
 * Never throws on missing or unreadable directories.
 */
export function scanWorkspaceFileExtensions(
  rootDir: string,
  options?: {
    readonly maxDepth?: number
    readonly maxEntriesPerDir?: number
    readonly maxDirs?: number
  }
): string[] {
  if (!rootDir || typeof rootDir !== 'string') return []
  const maxDepth = options?.maxDepth ?? 3
  const maxEntriesPerDir = options?.maxEntriesPerDir ?? 120
  const maxDirs = options?.maxDirs ?? 64
  const found = new Set<string>()
  let visitedDirs = 0

  const visit = (dir: string, depth: number): void => {
    if (visitedDirs >= maxDirs) return
    visitedDirs += 1
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    const limit = Math.min(entries.length, maxEntriesPerDir)
    for (let i = 0; i < limit; i += 1) {
      const entry = entries[i]
      if (!entry) continue
      const name = entry.name
      if (name.startsWith('.') || SKIPPED_DIRS.has(name)) continue
      if (entry.isDirectory()) {
        if (depth < maxDepth && visitedDirs < maxDirs) {
          visit(join(dir, name), depth + 1)
        }
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        const ext = extractKnownDataExtension(name)
        if (ext) found.add(ext)
      }
    }
  }

  visit(rootDir, 0)
  return [...found].sort((a, b) => a.localeCompare(b, 'en'))
}
