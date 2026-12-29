import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'

import {
  condaSpecName,
  parseCranPackagesIndex,
  planCranSourceInstall
} from '../src/main/agent/envs/r-cran-closure'
import {
  classifyRemoteBuildFailure,
  RemoteBuildFailureError
} from '../src/main/agent/remote-runtime/build-failure-diagnostics'
import {
  buildWithCranFallback,
  cranFallbackCandidates,
  type CranFallbackTransport
} from '../src/main/agent/envs/cran-source-fallback'
import { missingCondaSpecsOf } from '../src/main/agent/remote-runtime/cran-fallback'
import { localCranFallbackTransport } from '../src/main/agent/envs/cran-local-transport'
import { solverFailureText } from '../src/main/agent/envs/solve'
import { MAMBA_JSON_MISSING_OMICWAS } from './helpers/micromambaJsonFailures'
import { RemoteEnvironmentService } from '../src/main/agent/remote-runtime/environment-service'
import {
  createRemoteRuntimeFixture,
  installFakeMicromamba,
  readFakeMicromambaInvocations
} from './helpers/remoteRuntimeFixture'

// Verbatim micromamba 2.10 output from the a-15-2 session (2026-12-28).
const MAMBA_MISSING_OMICWAS = [
  'error    libmamba Could not solve for environment specs',
  '    The following package could not be installed',
  '    └─ r-omicwas =* * does not exist (perhaps a typo or a missing channel).',
  'critical libmamba Could not solve for environment specs',
  '',
  'Fetch Shard Index for conda-forge/linux-64                                                ✔ Done (1.0 sec)',
  'Resolving Environment                                                                     ✔ Done (4.7 sec)'
].join('\n')

const CRAN_INDEX = `Package: omicwas
Version: 0.8.0
Depends: R (>= 3.6.0)
Imports: broom, data.table, dplyr, ff, glmnet, magrittr, MASS,
        matrixStats, parallel, purrr, rlang, tidyr
Suggests: testthat, knitr, rmarkdown
License: GPL-3
NeedsCompilation: no

Package: glmnet
Version: 4.1-8
Depends: R (>= 3.6.0), Matrix (>= 1.0-6)
Imports: methods, utils, foreach, shape, survival, Rcpp
LinkingTo: RcppEigen, Rcpp
NeedsCompilation: yes

Package: rarepkg
Version: 1.0
Imports: omicwas, helperpkg
NeedsCompilation: no

Package: helperpkg
Version: 2.1
Imports: stats
NeedsCompilation: yes
`

test('micromamba 2.x "does not exist" is package_not_found with every missing spec', () => {
  const diag = classifyRemoteBuildFailure(MAMBA_MISSING_OMICWAS, 'conda')
  assert.equal(diag.category, 'package_not_found')
  assert.equal(diag.offendingSpec, 'r-omicwas')
  assert.deepEqual(diag.offendingSpecs, ['r-omicwas'])

  const two = classifyRemoteBuildFailure(
    [
      'error    libmamba Could not solve for environment specs',
      '    The following packages are incompatible',
      '    ├─ r-foo =* * does not exist (perhaps a typo or a missing channel);',
      '    └─ r-bar >=1.2 * does not exist (perhaps a typo or a missing channel).'
    ].join('\n'),
    'conda'
  )
  assert.equal(two.category, 'package_not_found')
  assert.deepEqual(two.offendingSpecs, ['r-foo', 'r-bar'])

  // A genuine conflict must stay a conflict.
  const conflict = classifyRemoteBuildFailure(
    'error libmamba Could not solve for environment specs\n└─ r-base 4.4.* is not installable because it conflicts with r-foo',
    'conda'
  )
  assert.equal(conflict.category, 'solver_conflict')
})

test('CRAN index parsing and source plan: deps via conda, builtins skipped, topological order', () => {
  const index = parseCranPackagesIndex(CRAN_INDEX)
  assert.deepEqual(index.get('omicwas')?.dependencies, [
    'broom',
    'data.table',
    'dplyr',
    'ff',
    'glmnet',
    'magrittr',
    'MASS',
    'matrixStats',
    'parallel',
    'purrr',
    'rlang',
    'tidyr'
  ])
  assert.deepEqual(index.get('glmnet')?.dependencies.slice(0, 2), ['Matrix', 'methods'])

  const plan = planCranSourceInstall(index, ['omicwas'])
  assert.deepEqual(
    plan.sourcePackages.map((entry) => entry.name),
    ['omicwas']
  )
  assert.deepEqual(plan.condaSpecs, [
    'r-broom',
    'r-data.table',
    'r-dplyr',
    'r-ff',
    'r-glmnet',
    'r-magrittr',
    'r-mass',
    'r-matrixstats',
    'r-purrr',
    'r-rlang',
    'r-tidyr'
  ])

  const nested = planCranSourceInstall(index, ['rarepkg', 'omicwas', 'helperpkg'])
  const order = nested.sourcePackages.map((entry) => entry.name)
  assert.ok(order.indexOf('omicwas') < order.indexOf('rarepkg'))
  assert.ok(order.indexOf('helperpkg') < order.indexOf('rarepkg'))
  assert.ok(nested.condaSpecs.includes('compilers') && nested.condaSpecs.includes('make'))
  assert.ok(!nested.condaSpecs.includes('r-omicwas'))

  assert.throws(() => planCranSourceInstall(index, ['nope']), /not in the current CRAN index/)
  assert.equal(condaSpecName('conda-forge::r-Data.Table>=1.14'), 'r-data.table')
})

function missingError(specs: string[]): RemoteBuildFailureError {
  const text = [
    'error    libmamba Could not solve for environment specs',
    ...specs.map(
      (spec) => `    └─ ${spec} =* * does not exist (perhaps a typo or a missing channel).`
    )
  ].join('\n')
  return new RemoteBuildFailureError(text, classifyRemoteBuildFailure(text, 'conda'))
}

test('fallback promotes a missing conda dependency to source and asks before compiling it', async () => {
  const index =
    CRAN_INDEX.replace('Imports: broom,', 'Imports: obscuredep, broom,') +
    '\nPackage: obscuredep\nVersion: 0.1\nNeedsCompilation: no\n'
  const transport: CranFallbackTransport = {
    queryIndex: async () => index,
    fetchArchiveSha256: async (urls) =>
      createHash('sha256')
        .update(urls[0] ?? '')
        .digest('hex')
  }
  const attempts: Array<{ packages: string[]; source: string[] }> = []
  const asked: string[][] = []
  const outcome = await buildWithCranFallback({
    requestedPackages: ['r-omicwas', 'r-glmnet'],
    transport,
    signal: new AbortController().signal,
    missingSpecsOf: missingCondaSpecsOf,
    confirmExtraSource: async (extra) => {
      asked.push(extra.map((entry) => entry.name))
      return true
    },
    build: async (attempt) => {
      attempts.push({
        packages: attempt.packages,
        source: attempt.sourcePackages.map((pkg) => pkg.name)
      })
      if (attempt.packages.includes('r-omicwas')) throw missingError(['r-omicwas'])
      if (attempt.packages.includes('r-obscuredep')) throw missingError(['r-obscuredep'])
      return 'ok'
    }
  })
  assert.equal(outcome.kind, 'built')
  assert.equal(attempts.length, 3)
  assert.deepEqual(attempts[2]?.source, ['obscuredep', 'omicwas'])
  assert.ok(!attempts[2]?.packages.includes('r-obscuredep'))
  assert.ok(attempts[2]?.packages.includes('r-glmnet'))
  assert.deepEqual(asked, [['obscuredep']], 'only the unrequested source package needs approval')

  // Non-r specs or unrequested specs never trigger the fallback.
  const candidates = (error: unknown, packages: string[]): string[] | undefined =>
    cranFallbackCandidates(missingCondaSpecsOf(error), packages)
  assert.equal(candidates(missingError(['samtools']), ['samtools']), undefined)
  assert.equal(candidates(missingError(['r-x']), ['r-y']), undefined)
  assert.equal(candidates(new Error('boom'), ['r-x']), undefined)
  assert.deepEqual(
    candidates(new Error(MAMBA_MISSING_OMICWAS), ['conda-forge::r-omicwas']),
    ['r-omicwas'],
    'plain solver errors (local builds) are classified from their message'
  )
})

test('production env_request entry builds a CRAN-only R package from source with conda dependencies', async () => {
  const fixture = createRemoteRuntimeFixture()
  const originalPath = process.env.PATH
  try {
    // CRAN fixture: PACKAGES index + a real omicwas source tarball.
    const cranDir = join(fixture.root, 'fake-cran')
    const stage = join(cranDir, 'stage')
    mkdirSync(join(stage, 'omicwas'), { recursive: true })
    writeFileSync(join(cranDir, 'PACKAGES'), CRAN_INDEX)
    writeFileSync(
      join(stage, 'omicwas', 'DESCRIPTION'),
      'Package: omicwas\nVersion: 0.8.0\nTitle: Test\n'
    )
    const tarball = join(cranDir, 'omicwas_0.8.0.tar.gz')
    const tar = spawnSync('tar', ['-czf', tarball, '-C', stage, 'omicwas'], { encoding: 'utf8' })
    assert.equal(tar.status, 0, tar.stderr)
    const tarballSha = createHash('sha256').update(readFileSync(tarball)).digest('hex')

    // Fake curl on the server PATH: serves only the CRAN URLs this fallback may request.
    const binDir = join(fixture.root, 'fake-net-bin')
    mkdirSync(binDir)
    const curlLog = join(fixture.root, 'curl.log')
    writeFileSync(
      join(binDir, 'curl'),
      `#!/bin/sh
out=""; url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    --retry|--connect-timeout|--max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
printf '%s\\n' "$url" >> '${curlLog}'
case "$url" in
  https://cran.r-project.org/src/contrib/PACKAGES) cp '${join(cranDir, 'PACKAGES')}' "$out" ;;
  https://cran.r-project.org/src/contrib/omicwas_0.8.0.tar.gz) cp '${tarball}' "$out" ;;
  *) exit 22 ;;
esac
`
    )
    chmodSync(join(binDir, 'curl'), 0o755)
    process.env.PATH = `${binDir}${delimiter}${originalPath ?? ''}`

    // Fake micromamba: conda-forge has no r-omicwas; R CMD INSTALL records what it built.
    const rLog = join(fixture.root, 'r-install.log')
    const mmPath = installFakeMicromamba(fixture)
    const original = readFileSync(mmPath, 'utf8')
    const patched = original
      .replace(
        'if [ "$command_name" = create ]; then\n',
        `if [ "$command_name" = create ]; then
  for phi_a in "$@"; do
    if [ "$phi_a" = r-omicwas ]; then
      printf '%s\\n' 'error    libmamba Could not solve for environment specs' '    The following package could not be installed' '    └─ r-omicwas =* * does not exist (perhaps a typo or a missing channel).' >&2
      exit 1
    fi
  done
`
      )
      .replace(
        'if [ "$command_name" = run ]; then\n  [ "$1" = -p ]\n  shift 2\n  exec "$@"\nfi',
        `if [ "$command_name" = run ]; then
  [ "$1" = -p ]
  prefix="$2"
  shift 2
  if [ "$1" = R ] && [ "$2" = CMD ] && [ "$3" = INSTALL ]; then
    pkg_dir=""
    for arg in "$@"; do pkg_dir="$arg"; done
    pkg=$(sed -n 's/^Package:[[:space:]]*//p' "$pkg_dir/DESCRIPTION" | head -n 1)
    ver=$(sed -n 's/^Version:[[:space:]]*//p' "$pkg_dir/DESCRIPTION" | head -n 1)
    mkdir -p "$prefix/.fake-r-lib"
    printf '%s' "$ver" > "$prefix/.fake-r-lib/$pkg"
    printf 'INSTALL %s %s\\n' "$pkg" "$ver" >> '${rLog}'
    exit 0
  fi
  if [ "$1" = Rscript ]; then
    shift
    while [ "$#" -gt 0 ] && [ "$1" != -e ]; do shift; done
    pkg=$(printf '%s' "$2" | sed -n 's/.*packageVersion("\\([^"]*\\)".*/\\1/p')
    cat "$prefix/.fake-r-lib/$pkg"
    exit 0
  fi
  exec "$@"
fi`
      )
    assert.notEqual(patched, original)
    writeFileSync(mmPath, patched)
    chmodSync(mmPath, 0o755)

    const confirmations: string[] = []
    const service = new RemoteEnvironmentService({
      openWorkspace: async () => fixture.workspace,
      micromambaVersion: 'test',
      confirm: async (req) => {
        confirmations.push(req.question)
        return true
      },
      resolveBaseEnvironment: async () => ({
        packages: ['r-base=4.5'],
        channels: ['conda-forge', 'bioconda']
      })
    })
    const result = await service.request({
      requestId: 'cran-fallback-1',
      runtimeSessionId: 'runtime-1',
      packages: ['r-omicwas', 'r-glmnet'],
      reason: 'Task a-15-2 needs omicwas::ctcisQTL',
      environment: 'phi:r@1'
    })

    assert.ok('ref' in result, JSON.stringify(result))
    assert.equal(confirmations.length, 1, 'requested source package reuses the original approval')
    assert.match(result.notice ?? '', /built from CRAN source: omicwas 0\.8\.0/)
    assert.deepEqual(
      result.added,
      ['r-omicwas', 'r-glmnet'],
      'reports what the user asked for, not its deps'
    )
    assert.match(result.notice ?? '', /r-data\.table/)

    const creates = readFakeMicromambaInvocations(fixture).filter(
      (call) => call.argv[0] === 'create'
    )
    assert.equal(creates.length, 2)
    assert.ok(creates[0]?.argv.includes('r-omicwas'))
    const second = creates[1]?.argv ?? []
    assert.ok(!second.includes('r-omicwas'))
    for (const dep of ['r-glmnet', 'r-dplyr', 'r-data.table', 'r-ff', 'r-matrixstats']) {
      assert.ok(second.includes(dep), `${dep} must come from conda`)
    }
    // conda-forge r-base omits recommended packages, so MASS must come from conda;
    // base-priority packages such as parallel ship with R itself.
    assert.ok(second.includes('r-mass') && !second.includes('r-parallel'))

    assert.equal(readFileSync(rLog, 'utf8').trim(), 'INSTALL omicwas 0.8.0')
    assert.equal(
      readFileSync(join(fixture.runtimeRoot, 'sources', tarballSha)).length > 0,
      true,
      'resolved archive is cached under its sha256 for the installer'
    )
    const urls = readFileSync(curlLog, 'utf8').trim().split('\n')
    assert.deepEqual(urls, [
      'https://cran.r-project.org/src/contrib/PACKAGES',
      'https://cran.r-project.org/src/contrib/omicwas_0.8.0.tar.gz'
    ])
    assert.ok(result.envId.length === 64)
  } finally {
    process.env.PATH = originalPath
    fixture.cleanup()
  }
})

test('local --json solver failure keeps every missing spec for the CRAN fallback', () => {
  const text = solverFailureText({ code: 1, stdout: MAMBA_JSON_MISSING_OMICWAS, stderr: '' })
  assert.match(text, /^\s*└─ r-omicwas =\* \* does not exist/mu)
  assert.deepEqual(missingCondaSpecsOf(new Error(`osx-arm64:\n${text}`)), ['r-omicwas'])
  assert.equal(
    solverFailureText({ code: 1, stdout: 'not json', stderr: 'boom' }),
    'boom\nnot json',
    'non-JSON output is kept as-is'
  )
})

test('local CRAN transport caches the PACKAGES index for a day and serves it stale offline', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-cran-index-'))
  let clock = 1_000_000
  let calls = 0
  let online = true
  const fetchImpl = (async () => {
    calls += 1
    if (!online) throw new TypeError('fetch failed')
    return new Response(`Package: omicwas\nVersion: 0.8.${calls}\n`)
  }) as typeof fetch
  try {
    const transport = localCranFallbackTransport(root, fetchImpl, () => clock)
    const signal = new AbortController().signal
    assert.match(await transport.queryIndex(['omicwas'], signal), /0\.8\.1/)
    clock = statSync(join(root, 'cache', 'cran', 'PACKAGES')).mtimeMs + 60_000
    assert.match(await transport.queryIndex(['omicwas'], signal), /0\.8\.1/)
    assert.equal(calls, 1, 'a fresh cache is not refetched')
    clock += 2 * 24 * 60 * 60 * 1000
    online = false
    assert.match(await transport.queryIndex(['omicwas'], signal), /0\.8\.1/)
    assert.equal(calls, 2, 'a stale cache is refreshed when possible')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CRAN fallback rewrites unapproved Bioconductor transitive deps, skips baseSourcePackages, and enforces requested version constraints', async () => {
  const multiIndex = parseCranPackagesIndex(
    [
      'Package: subrouted\nVersion: 9.9.9\nPath: 4.5.0/Recommended\nNeedsCompilation: no',
      'Package: omicwas\nVersion: 0.7.9\nImports: limma, baseonly\nNeedsCompilation: no',
      'Package: omicwas\nVersion: 0.8.0\nImports: limma, baseonly, Biobase\nNeedsCompilation: no'
    ].join('\n\n')
  )
  assert.equal(multiIndex.has('subrouted'), false, 'Path:-routed stanzas must be skipped')
  assert.equal(multiIndex.get('omicwas')?.version, '0.8.0', 'highest CRAN version wins')

  let queryCalls = 0
  let refreshSeen = false
  const transport: CranFallbackTransport = {
    queryIndex: async (_names, _signal, opts) => {
      queryCalls += 1
      if (opts?.refresh) refreshSeen = true
      return 'Package: omicwas\nVersion: 0.8.0\nImports: limma, baseonly, Biobase\nNeedsCompilation: no\n'
    },
    fetchArchiveSha256: async () => 'a'.repeat(64)
  }
  const attempts: string[][] = []
  let extraPrompts = 0
  const built = await buildWithCranFallback({
    requestedPackages: ['r-omicwas>=0.8.0,<1.0', 'bioconductor-biobase>=2.60'],
    basePackages: ['r-base=4.4'],
    baseSourcePackages: [
      { language: 'r', name: 'baseonly', source: 'cran', ref: '1.0.0', sha256: 'b'.repeat(64) }
    ],
    transport,
    signal: new AbortController().signal,
    missingSpecsOf: missingCondaSpecsOf,
    confirmExtraSource: async () => {
      extraPrompts += 1
      return true
    },
    build: async (attempt) => {
      attempts.push(attempt.packages)
      if (attempt.packages.some((p) => p.startsWith('r-omicwas'))) throw missingError(['r-omicwas'])
      if (attempt.packages.includes('r-limma')) throw missingError(['r-limma'])
      return attempt
    }
  })
  assert.equal(built.kind, 'built')
  assert.equal(extraPrompts, 0, 'Bioconductor conda rewrite and baseSourcePackages must not prompt')
  assert.equal(refreshSeen, true)
  assert.equal(queryCalls, 3)
  assert.deepEqual(attempts[1], ['bioconductor-biobase>=2.60', 'r-limma'])
  assert.deepEqual(attempts[2], ['bioconductor-biobase>=2.60', 'bioconductor-limma'])
  assert.deepEqual(
    built.result.sourcePackages.map((p) => p.name),
    ['baseonly', 'omicwas']
  )

  for (const [pkgs, expected] of [
    [['r-limma'], /Bioconductor packages use bioconductor-<lowercase>/],
    [
      ['r-omicwas>=0.9.0'],
      /requested "r-omicwas>=0\.9\.0" is not satisfied by CRAN omicwas 0\.8\.0/
    ]
  ] as const) {
    await assert.rejects(
      () =>
        buildWithCranFallback({
          requestedPackages: pkgs,
          transport,
          signal: new AbortController().signal,
          missingSpecsOf: missingCondaSpecsOf,
          confirmExtraSource: async () => true,
          build: async () => {
            throw missingError([condaSpecName(pkgs[0])])
          }
        }),
      expected
    )
  }
})

test('CRAN transports reject captive-portal non-DCF payloads, support forced refresh, and parse CRLF remote indices', async () => {
  const { remoteCranFallbackTransport } =
    await import('../src/main/agent/remote-runtime/cran-fallback')
  const root = mkdtempSync(join(tmpdir(), 'phi-cran-captive-'))
  try {
    const portalTransport = localCranFallbackTransport(
      root,
      (async () => new Response('<html><body>Captive Portal</body></html>')) as typeof fetch
    )
    await assert.rejects(
      () => portalTransport.queryIndex(['omicwas'], new AbortController().signal),
      /valid Debian control index/
    )
    let ver = 1
    const refreshTransport = localCranFallbackTransport(
      root,
      (async () => new Response(`Package: omicwas\nVersion: 0.8.${ver++}\n`)) as typeof fetch
    )
    const sig = new AbortController().signal
    assert.match(await refreshTransport.queryIndex(['omicwas'], sig), /0\.8\.1/)
    assert.match(await refreshTransport.queryIndex(['omicwas'], sig, { refresh: true }), /0\.8\.2/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  const fixture = createRemoteRuntimeFixture()
  try {
    const cranCacheDir = join(fixture.runtimeRoot, 'cache', 'cran')
    mkdirSync(cranCacheDir, { recursive: true })
    writeFileSync(
      join(cranCacheDir, 'PACKAGES'),
      'Package: alpha\r\nVersion: 1.0\r\n\r\nPackage: omicwas\r\nVersion: 0.8.0\r\nImports: glmnet\r\n'
    )
    const remoteTransport = remoteCranFallbackTransport(fixture.workspace)
    const stanza = await remoteTransport.queryIndex(['omicwas'], new AbortController().signal)
    assert.equal(parseCranPackagesIndex(stanza).get('omicwas')?.version, '0.8.0')
  } finally {
    fixture.cleanup()
  }
})

test('buildWithCranFallback skips baseSourcePackages on Round 0 and extracts multiple offending specs', async () => {
  const { classifyRemoteBuildFailure } =
    await import('../src/main/agent/remote-runtime/build-failure-diagnostics')

  // 1. Multiple "nothing provides requested" lines are all extracted; log-level lines are ignored.
  const diag = classifyRemoteBuildFailure(
    [
      'warning libmamba /tmp/cache does not exist',
      'nothing provides requested r-foo',
      'nothing provides requested r-bar'
    ].join('\n')
  )
  assert.deepEqual(diag?.offendingSpecs, ['r-foo', 'r-bar'])

  // 2. Round 0 filters out r-* specs already satisfied by baseSourcePackages.
  const seenAttempts: string[][] = []
  const outcome = await buildWithCranFallback({
    requestedPackages: ['r-omicwas', 'r-ggplot2'],
    baseSourcePackages: [
      { language: 'r', name: 'omicwas', source: 'cran', ref: '0.8.0', sha256: 'a'.repeat(64) }
    ],
    transport: {
      queryIndex: async () => {
        throw new Error('should not query CRAN when omicwas is already in baseSourcePackages')
      },
      fetchArchiveSha256: async () => {
        throw new Error('should not fetch archive when omicwas is already in baseSourcePackages')
      }
    },
    signal: new AbortController().signal,
    missingSpecsOf: missingCondaSpecsOf,
    confirmExtraSource: async () => true,
    build: async (attempt) => {
      seenAttempts.push([...attempt.packages])
      return 'ok'
    }
  })
  assert.equal(outcome.kind, 'built')
  assert.deepEqual(seenAttempts, [['r-ggplot2']])
})
