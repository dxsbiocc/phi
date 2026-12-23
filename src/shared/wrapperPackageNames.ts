const PACKAGE_ID = /^(?:module|subworkflow|workflow)-(?:nf-core|local)-(.+)$/

export const LEADING_NUMBER_WORDS: Readonly<Record<string, string>> = {
  zero: '0',
  one: '1',
  two: '2',
  three: '3',
  four: '4',
  five: '5',
  six: '6',
  seven: '7',
  eight: '8',
  nine: '9',
  ten: '10'
}

export function normalizeWrapperPackageSlug(value: string): string {
  return value
    .toLowerCase()
    .replace(/_/g, '-')
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
}

export function replaceLeadingNumberWord(slug: string): string {
  return slug.replace(
    /^(zero|one|two|three|four|five|six|seven|eight|nine|ten)-(?=[a-z0-9])/,
    (_, word: string) => `${LEADING_NUMBER_WORDS[word] ?? word}-`
  )
}

/**
 * Canonicalizes leading spelled-out digit tokens used in YAML wrapper ids when the on-disk
 * directory begins with a digit (e.g. `three-d-dna` ↔ `3d-dna`, `ten-x-cellranger` ↔ `10x-cellranger`).
 */
export function canonicalWrapperSlugKey(value: string): string {
  return replaceLeadingNumberWord(normalizeWrapperPackageSlug(value)).replace(
    /^(\d+)-([a-z])/,
    '$1$2'
  )
}

/** `module-nf-core-samtools` → `samtools`; ids that do not follow the convention are kept. */
export function wrapperFamilyName(packageId: string): string {
  return PACKAGE_ID.exec(packageId)?.[1] ?? packageId
}

export function isConventionalWrapperPackageId(packageId: string): boolean {
  return PACKAGE_ID.test(packageId)
}
