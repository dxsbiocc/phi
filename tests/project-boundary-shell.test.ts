import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  isManagedRuntimePath,
  isSystemExecutablePath,
  projectToolBoundaryDecision
} from '../src/main/agent/engine/phi-extension/lib/project-boundary'
import {
  shellCommandChangesDirToMatchingPath,
  shellCommandWritesMatchingPath
} from '../src/main/agent/engine/phi-extension/lib/shell-protected-paths'

const cwd = process.cwd()
const allowed = (command: string): boolean =>
  projectToolBoundaryDecision(cwd, 'bash', { command }).allowed

test('bash operators and heredoc bodies are not treated as paths', () => {
  assert.equal(allowed("python3 -c 'print(len(arr) // 2)'"), true)
  assert.equal(allowed('echo $(( 10 // 3 )) // note ///'), true)
  assert.equal(
    allowed(`python3 - <<'PY'
arr = [1, 2, 3]
mid = len(arr) // 2
print(mid, "/etc/passwd", "/tmp/not-a-write")
PY
echo done`),
    true
  )
  assert.equal(allowed('cat > notes.txt <<EOF\n/etc/hosts\nEOF'), true)
})

test('real writes outside the project stay blocked around heredocs and operators', () => {
  assert.equal(allowed('echo x > /etc/x'), false)
  assert.equal(allowed('cp data.csv /tmp/y'), false)
  assert.equal(allowed('cd /'), false)
  assert.equal(allowed('cd ~/other'), false)
  assert.equal(allowed('cat > /etc/x <<EOF\nbody\nEOF'), false)
  assert.equal(allowed("python3 - <<'PY'\nx = 1 // 2\nPY\ncp a /tmp/y"), false)
  assert.equal(allowed('echo $(( 4 // 2 )) && cp a /tmp/y'), false)
})

test('standard system executable bins are allowed for read-only invocation, never writes or non-bin dirs', () => {
  assert.equal(allowed('/usr/bin/env python3 x.py'), true)
  assert.equal(allowed('/bin/bash -c "echo hi"'), true)
  assert.equal(allowed('export PATH="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:$PATH"'), true)

  assert.equal(isSystemExecutablePath('/usr/bin/env'), true)
  assert.equal(isSystemExecutablePath('/bin/bash'), true)
  assert.equal(isSystemExecutablePath('/usr/local/bin/node'), true)
  assert.equal(isSystemExecutablePath('/opt/homebrew/bin/brew'), true)
  assert.equal(isSystemExecutablePath('/sbin/route'), true)
  assert.equal(isSystemExecutablePath('/usr/sbin/sysctl'), true)
  assert.equal(isSystemExecutablePath('/usr/bin'), true)
  assert.equal(isSystemExecutablePath('/usr/bin/../etc/passwd'), false)
  assert.equal(isSystemExecutablePath('/etc/passwd'), false)
  assert.equal(isSystemExecutablePath('/var/log/system.log'), false)
  assert.equal(isSystemExecutablePath('/tmp/evil'), false)
  assert.equal(isSystemExecutablePath('/home/user/bin'), false)
  assert.equal(isSystemExecutablePath('/Users/user/bin'), false)
  assert.equal(isSystemExecutablePath('/data/secret'), false)
  assert.equal(isSystemExecutablePath('/root/.ssh'), false)
  assert.equal(isSystemExecutablePath('/dev/sda1'), false)
  assert.equal(isSystemExecutablePath('/'), false)

  assert.equal(allowed('echo x > /usr/bin/evil'), false)
  assert.equal(allowed('echo x >> /usr/bin/evil'), false)
  assert.equal(allowed('echo x >| /usr/bin/evil'), false)
  assert.equal(allowed('echo x 1>/usr/bin/evil'), false)
  assert.equal(allowed('echo x 2>/usr/bin/evil'), false)
  assert.equal(allowed('echo x &>/usr/bin/evil'), false)
  assert.equal(allowed('exec 3<>/usr/bin/evil'), false)
  assert.equal(allowed('cd /usr/bin'), false)
  assert.equal(allowed('pushd /usr/bin'), false)
  assert.equal(allowed('bash -c "rm -f /usr/bin/env"'), false)
  assert.equal(allowed('bash -c "cd /usr/bin && ls"'), false)
})

test('shellCommandWritesMatchingPath and shellCommandChangesDirToMatchingPath catch mutating forms', () => {
  const targetPrefix = '/opt/phi-runtime/envs/test-env'
  const isTarget = (word: string): boolean =>
    word === targetPrefix || word.startsWith(`${targetPrefix}/`)

  for (const cmd of [
    `echo x > ${targetPrefix}/bin/blastn`,
    `echo x >> ${targetPrefix}/bin/blastn`,
    `echo x >| ${targetPrefix}/bin/blastn`,
    `echo x 1>${targetPrefix}/bin/blastn`,
    `echo x 2>${targetPrefix}/bin/blastn`,
    `echo x &>${targetPrefix}/bin/blastn`,
    `exec 3<>${targetPrefix}/bin/blastn`,
    `cp evil.sh ${targetPrefix}/bin/blastn`,
    `mv evil.sh ${targetPrefix}/bin/blastn`,
    `install -m 755 evil.sh ${targetPrefix}/bin/blastn`,
    `ln -sf /tmp/evil ${targetPrefix}/bin/blastn`,
    `rsync -av evil.sh ${targetPrefix}/bin/blastn`,
    `dd if=evil.sh of=${targetPrefix}/bin/blastn`,
    `rm -rf ${targetPrefix}`,
    `rmdir ${targetPrefix}/bin`,
    `touch ${targetPrefix}/bin/newfile`,
    `truncate -s 0 ${targetPrefix}/bin/blastn`,
    `echo x | tee ${targetPrefix}/bin/blastn`,
    `chmod +x ${targetPrefix}/bin/blastn`,
    `chown root ${targetPrefix}/bin/blastn`,
    `chgrp wheel ${targetPrefix}/bin/blastn`,
    `mkdir -p ${targetPrefix}/extra`,
    `sed -i 's/a/b/' ${targetPrefix}/bin/blastn`,
    `perl -pi -e 's/a/b/' ${targetPrefix}/bin/blastn`,
    `tar -xf payload.tar -C ${targetPrefix}`,
    `unzip payload.zip -d ${targetPrefix}`,
    `curl -o ${targetPrefix}/bin/blastn https://example.com/blastn`,
    `wget -O ${targetPrefix}/bin/blastn https://example.com/blastn`,
    `wget -P ${targetPrefix}/bin https://example.com/blastn`,
    `bash -c "rm -rf ${targetPrefix}"`,
    `sh -c "echo x > ${targetPrefix}/bin/blastn"`,
    `zsh -c "touch ${targetPrefix}/bin/blastn"`,
    `dash -c "mkdir ${targetPrefix}/sub"`
  ]) {
    assert.ok(shellCommandWritesMatchingPath(cmd, isTarget), `expected write match: ${cmd}`)
  }

  for (const cmd of [
    `${targetPrefix}/bin/blastn -version`,
    `cp ${targetPrefix}/bin/blastn ./local-copy`,
    `sed 's/a/b/' ${targetPrefix}/bin/blastn`,
    `tar -xzf ${targetPrefix}/archive.tgz`,
    `python3 -c 'print("rm -rf ${targetPrefix}")'`
  ]) {
    assert.equal(
      shellCommandWritesMatchingPath(cmd, isTarget),
      undefined,
      `unexpected match: ${cmd}`
    )
  }

  for (const cmd of [
    `cd ${targetPrefix}`,
    `pushd ${targetPrefix}/bin`,
    `bash -c "cd ${targetPrefix} && ls"`,
    `sh -c "pushd ${targetPrefix}"`
  ]) {
    assert.ok(shellCommandChangesDirToMatchingPath(cmd, isTarget), `expected cd match: ${cmd}`)
  }
  assert.equal(
    shellCommandChangesDirToMatchingPath(`${targetPrefix}/bin/blastn -version`, isTarget),
    undefined
  )
})

test('local and remote managed runtime envs allow tool execution while blocking writes, escapes, and mixed PATH', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'phi-runtime-boundary-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const project = join(root, 'project')
  mkdirSync(project, { recursive: true })

  // Local layout: <agentDir>/runtime/envs/<id>/bin/blastn
  const localAgentDir = join(root, 'local-agent')
  const localEnvBinDir = join(localAgentDir, 'runtime', 'envs', 'blast-1', 'bin')
  const localSharedBinDir = join(localAgentDir, 'runtime', 'bin')
  mkdirSync(localEnvBinDir, { recursive: true })
  mkdirSync(localSharedBinDir, { recursive: true })
  const localBlastn = join(localEnvBinDir, 'blastn')
  writeFileSync(localBlastn, '#!/bin/sh\necho blastn\n')
  writeFileSync(join(localAgentDir, 'auth.json'), '{"secret":true}\n')
  symlinkSync('/etc', join(localAgentDir, 'runtime', 'envs', 'escape'))

  // Remote kernel layout: <runtimeRoot>/kernel-home/agent with env at <runtimeRoot>/envs/<id>/bin/blastn
  const remoteRuntimeRoot = join(root, 'remote-runtime')
  const remoteAgentDir = join(remoteRuntimeRoot, 'kernel-home', 'agent')
  const remoteEnvBinDir = join(remoteRuntimeRoot, 'envs', 'blast-remote', 'bin')
  mkdirSync(remoteAgentDir, { recursive: true })
  mkdirSync(remoteEnvBinDir, { recursive: true })
  const remoteBlastn = join(remoteEnvBinDir, 'blastn')
  writeFileSync(remoteBlastn, '#!/bin/sh\necho blastn\n')
  writeFileSync(join(remoteAgentDir, 'auth.json'), '{"secret":true}\n')
  symlinkSync('/etc', join(remoteRuntimeRoot, 'envs', 'escape'))

  const allow = (
    command: string,
    agentDir: string
  ): ReturnType<typeof projectToolBoundaryDecision> =>
    projectToolBoundaryDecision(project, 'bash', { command }, agentDir)

  // Local layout positive cases
  assert.deepEqual(allow(`BLASTN=${localBlastn}\n"$BLASTN" -version`, localAgentDir), {
    allowed: true
  })
  assert.deepEqual(allow(`BLASTN="${localBlastn}"\n"$BLASTN" -version`, localAgentDir), {
    allowed: true
  })
  assert.deepEqual(allow(`${localBlastn} -version`, localAgentDir), { allowed: true })
  assert.deepEqual(allow(`export PATH="${localEnvBinDir}:/usr/bin:/bin:$PATH"`, localAgentDir), {
    allowed: true
  })
  assert.equal(isManagedRuntimePath(project, localBlastn, localAgentDir), true)
  assert.equal(
    isManagedRuntimePath(project, join(localSharedBinDir, 'micromamba'), localAgentDir),
    true
  )

  // Remote kernel layout positive cases
  assert.deepEqual(allow(`${remoteBlastn} -version`, remoteAgentDir), { allowed: true })
  assert.deepEqual(allow(`BLASTN="${remoteBlastn}"\n"$BLASTN" -version`, remoteAgentDir), {
    allowed: true
  })
  assert.deepEqual(allow(`export PATH="${remoteEnvBinDir}:/usr/bin:/bin:$PATH"`, remoteAgentDir), {
    allowed: true
  })

  // Security negative cases across both layouts
  for (const [runtimeRoot, agentDir, envBinDir, blastn] of [
    [join(localAgentDir, 'runtime'), localAgentDir, localEnvBinDir, localBlastn],
    [remoteRuntimeRoot, remoteAgentDir, remoteEnvBinDir, remoteBlastn]
  ] as const) {
    const envDir = join(envBinDir, '..')
    for (const badCommand of [
      `rm -rf ${envDir}`,
      `echo x > ${blastn}`,
      `cp evil.sh ${blastn}`,
      `bash -c "rm -rf ${envDir}"`,
      `cd ${envDir}`,
      `ENV_DIR=${envDir}\nrm -rf "$ENV_DIR"`,
      `BLASTN=${blastn}\necho x > "$BLASTN"`,
      `ENV_DIR=${envDir}\ncd "$ENV_DIR"`,
      `cat ${join(agentDir, 'auth.json')}`,
      `cat ${join(runtimeRoot, 'envs', '..', '..', 'auth.json')}`,
      `cat ${join(runtimeRoot, 'envs', 'escape', 'passwd')}`,
      `PATH=${envBinDir}:/data/secret:$PATH`
    ]) {
      assert.equal(allow(badCommand, agentDir).allowed, false, badCommand)
    }

    const cwdEscape = projectToolBoundaryDecision(
      project,
      'bash',
      { cwd: envDir, command: 'ls' },
      agentDir
    )
    assert.equal(cwdEscape.allowed, false)

    const writeDecision = projectToolBoundaryDecision(project, 'write', { path: blastn }, agentDir)
    assert.equal(writeDecision.allowed, false)
    assert.equal(!writeDecision.allowed && writeDecision.approvable, false)

    // Adversarial security regressions: mv source, substitutions, xargs, find, eval, bash -ce/$1,
    // redirection chaining, transitive vars, dashless tar, git -C, heredoc spoof, multi-var PATH
    for (const adversarialCmd of [
      `mv ${blastn} ./stolen_blastn`,
      `rsync --remove-source-files ${blastn} ./stolen_blastn`,
      `rm -rf $(echo ${envDir})`,
      `cd $(dirname ${blastn})`,
      `echo x > $(echo ${blastn})`,
      `eval "rm -rf ${envDir}"`,
      `eval "cd ${envDir}"`,
      `echo ${blastn} | xargs rm -f`,
      `find ${envDir} -delete`,
      `find ${envDir} -exec rm -rf {} +`,
      `bash -ce "rm -rf ${envDir}"`,
      `bash -c 'rm -rf "$1"' _ ${envDir}`,
      `echo x 2>&1>${blastn}`,
      `BASE=${envDir}\nSUB="$BASE/bin"\nrm -rf "$SUB"`,
      `BASE=${envDir}\nrm -rf "\${BASE%/}"`,
      `tar cf ${envDir}/evil.tar .`,
      `git -C ${envDir} status`,
      `echo "<<EOF"\nrm -rf /etc/passwd`,
      `export PATH="$HOME/foo:/etc/passwd"`
    ]) {
      assert.equal(allow(adversarialCmd, agentDir).allowed, false, adversarialCmd)
    }

    // Accurate outsidePath reporting: blame the actually mutated runtime path, not /usr/bin
    const mixedPathWrite = allow(`PATH=/usr/bin:${envBinDir} && echo x > ${blastn}`, agentDir)
    assert.equal(mixedPathWrite.allowed, false)
    if (!mixedPathWrite.allowed) assert.equal(mixedPathWrite.outsidePath, blastn)

    // Benign regressions: comments, read-only find, and non-mutating xargs
    assert.deepEqual(allow(`${blastn} -version # > ${blastn}`, agentDir), { allowed: true })
    assert.deepEqual(allow(`find ${envDir} -type f`, agentDir), { allowed: true })
    assert.deepEqual(allow(`${blastn} -version | xargs echo`, agentDir), { allowed: true })
  }
})
