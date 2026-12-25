import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

test('AgentStorage.open initializes schema_version and all tables after SqliteAuthCredentialStore pre-creates cache index', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'phi-agent-storage-init-'))
  const dbPath = path.join(dir, 'agent.db')
  try {
    const script = `
      import { Database } from "bun:sqlite";
      import { SqliteAuthCredentialStore } from "./node_modules/@oh-my-pi/pi-ai/src/auth/sqlite-credential-store.ts";
      import { AgentStorage } from "./node_modules/@oh-my-pi/pi-coding-agent/src/session/agent-storage.ts";

      const dbPath = process.env.TEST_AGENT_DB_PATH;
      const auth = await SqliteAuthCredentialStore.open(dbPath);
      auth.close();

      await AgentStorage.open(dbPath);

      const db = new Database(dbPath, { readonly: true });
      const tables = db
        .query('SELECT name FROM sqlite_master WHERE type="table" ORDER BY name')
        .all()
        .map((row) => row.name);
      const versionRow = db
        .query("SELECT version FROM schema_version ORDER BY version DESC LIMIT 1")
        .get();
      db.close();
      console.log(JSON.stringify({ tables, version: versionRow?.version ?? null }));
    `
    const stdout = execFileSync('bun', ['-e', script], {
      cwd: process.cwd(),
      env: { ...process.env, TEST_AGENT_DB_PATH: dbPath },
      encoding: 'utf8'
    })
    const parsed = JSON.parse(stdout.trim()) as { tables: string[]; version: number | null }
    for (const requiredTable of [
      'cache',
      'model_usage',
      'model_perf',
      'command_usage',
      'hint_usage',
      'meta',
      'notice_claims',
      'schema_version',
      'settings'
    ]) {
      assert.ok(
        parsed.tables.includes(requiredTable),
        `expected agent.db to contain table ${requiredTable}, got ${parsed.tables.join(', ')}`
      )
    }
    assert.ok(
      typeof parsed.version === 'number' && parsed.version >= 8,
      `expected schema_version >= 8, got ${parsed.version}`
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
