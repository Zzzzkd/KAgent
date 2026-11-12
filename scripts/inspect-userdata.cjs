'use strict';
/** External oracle for a dedicated install/upgrade test profile.
 * inspect/verify are read-only; seed creates labelled test records; downgrade
 * requires an owned upgrade-<token>/userData fixture, defaults to the v10
 * compatibility shape, or accepts true v19/v22 migration fixtures.
 *
 * node scripts/inspect-userdata.cjs <inspect|seed> <userDataDir>
 * node scripts/inspect-userdata.cjs downgrade <userDataDir> [10|19|22]
 * node scripts/inspect-userdata.cjs verify <userDataDir> <baseline.json>
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const Database = require('better-sqlite3');

const LEGACY_TITLE = '升级基线会话';
const LEGACY_CONTENT = '升级前的原始消息';
const METADATA_COLUMNS = ['reverted_at', 'lines_added', 'lines_removed'];
const RESOURCE_COLUMNS = ['target_id', 'scope_id', 'target_state'];
const RECORD_KEYS = { sessions: 'id', messages: 'id', runs: 'id', tool_calls: 'id', approvals: 'id',
  file_changes: 'id', run_tool_calls: 'id', output_records: 'output_id', run_resource_snapshots: 'run_id',
  resource_scopes: 'scope_id', drafts: 'session_id', ui_preferences: 'key' };
const OLD_TOOL_PERMISSIONS = ['read', 'file_write', 'verification'];
const CONFIG_NAMES = ['settings.json', 'model-profiles.json', 'secret.bin'];
const FIXTURE_PREFERENCE = 'upgrade.oracle.fixture';
const hash = value => createHash('sha256').update(value).digest('hex');
const source = fs.readFileSync(path.join(__dirname, '../src/main/storage/sqlite.ts'), 'utf8');
const schemaMatch = source.match(/^const SCHEMA_VERSION = (\d+);/m);
assert.ok(schemaMatch, 'Cannot resolve current SCHEMA_VERSION from storage source');
const expectedSchemaVersion = Number(schemaMatch[1]);

const [mode, userDataDir, argument] = process.argv.slice(2);
const baselineSchema = argument === undefined ? 10 : Number(argument);
if (!mode || !userDataDir || !['inspect', 'seed', 'downgrade', 'verify'].includes(mode) ||
    (mode === 'downgrade' && ![10, 19, 22].includes(baselineSchema)) || (mode === 'verify' && !argument)) {
  process.stderr.write('Usage: node scripts/inspect-userdata.cjs <inspect|seed|downgrade|verify> <userDataDir> [baseline schema 10|19|22 / baseline.json]\n');
  process.exit(2);
}
const dbPath = path.join(userDataDir, 'kagent.sqlite');
const canonical = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
function assertPlainPath(file, directory) {
  const stat = fs.lstatSync(file);
  assert.ok(!stat.isSymbolicLink() && (directory ? stat.isDirectory() : stat.isFile()), 'Fixture path must be plain');
  assert.equal(canonical(fs.realpathSync.native(file)), canonical(file), 'Fixture path must not traverse a link');
  if (!directory) assert.equal(stat.nlink, 1, 'Fixture file must not share another hard link');
}
function assertOwnedFixtureProfile() {
  const profile = path.resolve(userDataDir);
  const root = path.dirname(profile);
  const match = /^upgrade-([a-f0-9]{32})$/.exec(path.basename(root));
  assert.ok(match && canonical(profile) === canonical(path.join(root, 'userData')), 'Mutation requires an owned upgrade fixture profile');
  let cursor = profile;
  for (;;) {
    assertPlainPath(cursor, true);
    const parent = path.dirname(cursor); if (parent === cursor) break; cursor = parent;
  }
  const marker = path.join(root, '.upgrade-test-owner');
  assertPlainPath(marker, false);
  assert.equal(fs.readFileSync(marker, 'utf8'), match[1], 'Upgrade fixture owner marker does not match');
  assertPlainPath(dbPath, false);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (fs.existsSync(dbPath + suffix)) assertPlainPath(dbPath + suffix, false);
  }
}
if (mode === 'seed' || mode === 'downgrade') assertOwnedFixtureProfile();
if (!fs.existsSync(dbPath)) {
  process.stderr.write(`No database at ${dbPath}\n`);
  process.exit(1);
}

function columns(db, table) { return db.pragma(`table_info(${table})`).map(row => row.name); }
function insert(db, table, values) {
  const used = columns(db, table).filter(column => column in values);
  db.prepare(`INSERT INTO ${table} (${used.join(', ')}) VALUES (${used.map(() => '?').join(', ')})`)
    .run(...used.map(column => values[column]));
}

function seed(db) {
  return db.transaction(() => {
    const now = new Date().toISOString();
    const sessionId = randomUUID();
    const messageId = randomUUID();
    insert(db, 'sessions', { id: sessionId, title: LEGACY_TITLE, workspace_path: '',
      created_at: now, updated_at: now, model_profile_id: null });
    insert(db, 'messages', { id: messageId, session_id: sessionId, role: 'user',
      content: LEGACY_CONTENT, created_at: now });
    if (columns(db, 'drafts').length) insert(db, 'drafts', { session_id: sessionId, text: 'Retained fixture draft', revision: 1, updated_at: now });
    if (columns(db, 'ui_preferences').length) db.prepare('INSERT OR IGNORE INTO ui_preferences(key,value_json) VALUES (?,?)')
      .run(FIXTURE_PREFERENCE, JSON.stringify({ preserve: 'upgrade fixture configuration' }));
    const changeIds = [];
    // Phase-two and later builds have these tables. Older baseline installers
    // still retain the original session/message-only compatibility path.
    if (columns(db, 'file_changes').length && columns(db, 'runs').length) {
      const runId = randomUUID();
      insert(db, 'runs', { id: runId, session_id: sessionId, request_id: randomUUID(),
        request_digest: hash(LEGACY_CONTENT), parent_run_id: null, status: 'completed',
        model_profile_snapshot: '{}', started_at: now, ended_at: now, error_code: null, last_seq: 0 });
      for (const expired of [false, true]) {
        const toolId = randomUUID();
        const changeId = randomUUID();
        insert(db, 'tool_calls', { id: toolId, session_id: sessionId,
          name: 'propose_file_patch', status: 'succeeded', created_at: now });
        if (columns(db, 'run_tool_calls').length) insert(db, 'run_tool_calls', { id: toolId, run_id: runId,
          name: 'propose_file_patch', permission: 'file_write', status: 'succeeded', result_code: 'ok', started_at: now, ended_at: now });
        insert(db, 'approvals', { id: changeId, session_id: sessionId, tool_call_id: toolId,
          operation: 'modify', status: 'approved', created_at: now, decided_by: 'user', policy_code: null });
        insert(db, 'file_changes', { id: changeId, run_id: runId, proposal_version: hash(changeId),
          relative_path: expired ? 'expired.txt' : 'retained.txt', operation: 'modify',
          before_hash: hash('before\n'), after_hash: hash('after\n'), decision: 'approved',
          status: 'applied', evidence_json: expired ? 'null' : JSON.stringify({ kind: 'full_file', before: 'before\n', after: 'after\n' }),
          created_at: now, ended_at: now });
        changeIds.push(changeId);
      }
      if (columns(db, 'run_resource_snapshots').length) {
        const scopeId = randomUUID();
        const historicalRoot = path.resolve(userDataDir, 'fixture-resources');
        insert(db, 'resource_scopes', { scope_id: scopeId, session_id: sessionId, kind: 'directory', origin: 'user_directory',
          access: 'read', state: 'revoked', revision: 1, application_instance_id: 'upgrade-fixture-instance',
          canonical_root: historicalRoot, root_identity_json: JSON.stringify({ canonicalPath: historicalRoot, rootKey: 'fixture', ino: '1' }),
          created_at: now, ended_at: now, end_reason: 'upgrade_fixture' });
        insert(db, 'run_resource_snapshots', { run_id: runId, session_id: sessionId, primary_execution_scope_id: null,
          scope_revision_snapshot_json: JSON.stringify({ [scopeId]: 1 }), tool_catalog_version: 'upgrade-fixture-catalog',
          policy_version: 'upgrade-fixture-policy', skill_versions_json: '{}', created_at: now });
      }
      if (columns(db, 'output_records').length) {
        const toolId = randomUUID(); const outputId = randomUUID(); const restoreId = randomUUID();
        insert(db, 'tool_calls', { id: toolId, session_id: sessionId, name: 'propose_file_output', status: 'cancelled', created_at: now });
        insert(db, 'run_tool_calls', { id: toolId, run_id: runId, name: 'propose_file_output', permission: 'file_write',
          status: 'cancelled', result_code: 'cancelled', started_at: now, ended_at: now });
        insert(db, 'output_records', { output_id: outputId, session_id: sessionId, source: 'agent', run_id: runId,
          tool_audit_id: toolId, provider_call_id: 'upgrade-fixture-output', operation_id: outputId,
          application_instance_id: 'upgrade-fixture-instance', tool_catalog_version: 'upgrade-fixture-catalog',
          policy_version: 'upgrade-fixture-policy', context_revision: 1, content_hash: hash('fixture output'),
          suggested_name: 'fixture.txt', description: 'Retained output summary', status: 'cancelled',
          evidence_json: JSON.stringify({ kind: 'full_file', before: null, after: 'fixture output' }), created_at: now, ended_at: now });
        insert(db, 'output_records', { output_id: restoreId, session_id: sessionId, source: 'user_restore', source_output_id: outputId,
          origin_run_id: runId, application_instance_id: 'upgrade-fixture-instance', policy_version: 'upgrade-fixture-policy',
          context_revision: 1, content_hash: hash('fixture restore'), suggested_name: 'fixture.txt',
          description: 'Retained restore summary', status: 'cancelled', created_at: now, ended_at: now });
        db.exec(`CREATE INDEX IF NOT EXISTS upgrade_oracle_output_status ON output_records(status);
          CREATE TRIGGER IF NOT EXISTS upgrade_oracle_output_guard BEFORE UPDATE OF description ON output_records
          BEGIN SELECT RAISE(ABORT,'upgrade oracle output guard'); END;`);
      }
    }
    return { sessionId, messageId, changeIds, title: LEGACY_TITLE, content: LEGACY_CONTENT };
  })();
}

function seedConfiguration() {
  const profileId = '00000000-0000-4000-8000-000000000022';
  const contents = {
    'settings.json': { baseURL: 'https://example.invalid/v1', model: 'upgrade-fixture-model' },
    'model-profiles.json': { version: 1, defaultProfileId: profileId, profiles: [{ id: profileId, keyId: '',
      name: 'Upgrade fixture model', baseURL: 'https://example.invalid/v1', model: 'upgrade-fixture-model' }] }
  };
  for (const [name, value] of Object.entries(contents)) {
    const file = path.join(userDataDir, name);
    if (fs.existsSync(file)) assertPlainPath(file, false);
    else fs.writeFileSync(file, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
  }
}

function restoreOldToolPermission(db) {
  if (!columns(db, 'run_tool_calls').length) return;
  assert.equal(db.prepare("SELECT COUNT(*) AS total FROM run_tool_calls WHERE permission='external_call'").get().total, 0,
    'Cannot downgrade a fixture containing external-call history');
  const dependent = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='run_tool_calls' AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY rowid").all();
  db.exec(`CREATE TABLE run_tool_calls_oracle_old (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    name TEXT NOT NULL, permission TEXT NOT NULL CHECK(permission IN ('read','file_write','verification')),
    status TEXT NOT NULL CHECK(status IN ('started','succeeded','failed','cancelled','unknown')),
    result_code TEXT, started_at TEXT NOT NULL, ended_at TEXT
  );
  INSERT INTO run_tool_calls_oracle_old(rowid,id,run_id,name,permission,status,result_code,started_at,ended_at)
    SELECT rowid,id,run_id,name,permission,status,result_code,started_at,ended_at FROM run_tool_calls ORDER BY rowid;
  DROP TABLE run_tool_calls;
  ALTER TABLE run_tool_calls_oracle_old RENAME TO run_tool_calls;`);
  for (const { sql } of dependent) db.exec(sql);
}

function downgrade(db, target) {
  if (target === 19 || target === 22) {
    assert.equal(db.pragma('user_version', { simple: true }), expectedSchemaVersion,
      'The fixture must start from the current application schema');
    assert.equal(expectedSchemaVersion, 23, 'Review the fixture before using it with a newer migration');
    for (const column of METADATA_COLUMNS) assert.ok(columns(db, 'file_changes').includes(column), `Missing current column: ${column}`);
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec('DROP TABLE IF EXISTS external_calls; DROP TABLE IF EXISTS session_mcp_config');
        restoreOldToolPermission(db);
        if (target === 19) {
          removeResourceSchema(db);
          for (const column of METADATA_COLUMNS) db.exec(`ALTER TABLE file_changes DROP COLUMN ${column}`);
        }
        assert.deepEqual(db.pragma('foreign_key_check'), [], 'Downgraded fixture has broken foreign keys');
        db.pragma(`user_version = ${target}`);
      })();
    } finally { db.pragma('foreign_keys = ON'); }
    return;
  }
  // Retain the historical v10 compatibility fixture. It exercises migrations
  // from phase two, but is not a complete reconstruction of all v10 tables.
  const existing = new Set(columns(db, 'sessions'));
  const copied = ['id', 'title', 'workspace_path', 'created_at', 'updated_at', 'model_profile_id'].filter(column => existing.has(column));
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => { removeResourceSchema(db); restoreOldToolPermission(db); db.exec(`
      CREATE TABLE sessions_phase_two (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_path TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, model_profile_id TEXT
      );
      INSERT INTO sessions_phase_two (${copied.join(', ')}) SELECT ${copied.join(', ')} FROM sessions ORDER BY rowid;
      DROP TABLE sessions;
      ALTER TABLE sessions_phase_two RENAME TO sessions;
      DROP TABLE IF EXISTS workspaces;
      DROP TABLE IF EXISTS projects;
      DROP TABLE IF EXISTS drafts;
      DROP TABLE IF EXISTS ui_preferences;
      PRAGMA user_version = 10;
    `); })();
  } finally { db.pragma('foreign_keys = ON'); }
}

/** Reconstruct pre-resource history without leaving resource/output or external-call tables in the fixture. */
function removeResourceSchema(db) {
  db.exec('DROP TABLE IF EXISTS external_calls; DROP TABLE IF EXISTS session_mcp_config');
  db.exec('DROP TABLE IF EXISTS output_records');
  for (const table of ['resource_approval_bindings', 'resource_operations', 'run_resource_snapshots']) db.exec(`DROP TABLE IF EXISTS ${table}`);
  const current = columns(db, 'file_changes');
  for (const column of RESOURCE_COLUMNS) if (current.includes(column)) db.exec(`ALTER TABLE file_changes DROP COLUMN ${column}`);
  for (const table of ['resource_targets', 'resource_scopes']) db.exec(`DROP TABLE IF EXISTS ${table}`);
}

function databaseFacts(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(row => row.name);
  const count = table => tables.includes(table) ? db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get().total : null;
  const sessionFilter = 'session_id IN (SELECT id FROM sessions WHERE title = ?)';
  const runFilter = `run_id IN (SELECT id FROM runs WHERE ${sessionFilter})`;
  const legacyRecords = Object.fromEntries(Object.entries(RECORD_KEYS).map(([table, key]) => {
    const filter = table === 'sessions' ? 'title = ?' : table === 'ui_preferences' ? 'key = ?'
      : ['file_changes', 'run_tool_calls'].includes(table) ? runFilter : sessionFilter;
    return [table, tables.includes(table) ? db.prepare(`SELECT * FROM ${table} WHERE ${filter} ORDER BY ${key}`)
      .all(table === 'ui_preferences' ? FIXTURE_PREFERENCE : LEGACY_TITLE) : []];
  }));
  const toolSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='run_tool_calls'").get()?.sql || '';
  const permissionCheck = /CHECK\s*\(\s*permission\s+IN\s*\(([^)]*)\)\s*\)/i.exec(toolSql);
  return {
    schemaVersion: db.pragma('user_version', { simple: true }),
    quickCheck: db.pragma('quick_check', { simple: true }),
    foreignKeyCheck: db.pragma('foreign_key_check'),
    tables, fileChangeColumns: columns(db, 'file_changes'),
    schemaObjects: db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name").all(),
    runToolPermissions: permissionCheck ? Array.from(permissionCheck[1].matchAll(/'([^']+)'/g), match => match[1]) : [],
    outputColumns: columns(db, 'output_records'),
    outputForeignKeys: db.pragma('foreign_key_list(output_records)'),
    outputDependencies: db.prepare("SELECT type,name,sql FROM sqlite_master WHERE tbl_name='output_records' AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type,name").all(),
    counts: Object.fromEntries([...Object.keys(RECORD_KEYS), 'verification_runs', 'projects', 'workspaces']
      .map(table => [table === 'verification_runs' ? 'verifications' : table, count(table)])),
    legacySessions: legacyRecords.sessions.length,
    legacyMessages: db.prepare('SELECT COUNT(*) AS total FROM messages WHERE content = ?').get(LEGACY_CONTENT).total,
    legacyRecords
  };
}

function assertPreserved(baseline, actual, label, allowDraftAutosave = false) {
  for (const [table, key] of Object.entries(RECORD_KEYS)) {
    assert.ok(Array.isArray(baseline.legacyRecords[table]), `Baseline is missing ${table} facts; regenerate with the current oracle`);
    for (const oldRow of baseline.legacyRecords[table]) {
      const row = actual.legacyRecords[table].find(item => item[key] === oldRow[key]);
      assert.ok(row, `${label}: missing ${table} record ${oldRow[key]}`);
      const originalFields = Object.fromEntries(Object.keys(oldRow).map(key => [key, row[key]]));
      if (allowDraftAutosave && table === 'drafts') {
        // The real renderer saves the unchanged loaded draft on startup. Only
        // its monotonic autosave metadata may advance; backup facts stay exact.
        assert.deepEqual({ ...originalFields, revision: oldRow.revision, updated_at: oldRow.updated_at }, oldRow,
          `${label}: changed ${table} record ${oldRow[key]}`);
        assert.ok(Number.isSafeInteger(row.revision) && row.revision >= oldRow.revision,
          `${label}: draft revision regressed or is invalid`);
        const oldTime = Date.parse(oldRow.updated_at); const newTime = Date.parse(row.updated_at);
        assert.ok(typeof row.updated_at === 'string' && Number.isFinite(oldTime) && Number.isFinite(newTime) &&
          new Date(newTime).toISOString() === row.updated_at && newTime >= oldTime,
          `${label}: draft updated_at regressed or is invalid`);
      } else {
        assert.deepEqual(originalFields, oldRow, `${label}: changed ${table} record ${oldRow[key]}`);
      }
    }
    if (baseline.counts[table] !== null) assert.ok(actual.counts[table] >= baseline.counts[table], `${label}: ${table} count dropped`);
  }
}

function fileFacts(names) {
  return names.sort().map(name => {
    const file = path.join(userDataDir, name);
    assertPlainPath(file, false);
    const bytes = fs.readFileSync(file);
    return { name, bytes: bytes.length, sha256: hash(bytes) };
  });
}

function assertFilesPreserved(baseline, actual, label) {
  assert.ok(Array.isArray(baseline), `Baseline is missing ${label} fingerprints`);
  for (const file of baseline) {
    assert.deepEqual(actual.find(item => item.name === file.name), file, `Changed or missing ${label}: ${file.name}`);
  }
}

function verifyUpgrade(facts, baseline) {
  assert.equal(facts.schemaVersion, expectedSchemaVersion, 'Installed schema does not match current SCHEMA_VERSION');
  assert.equal(facts.quickCheck, 'ok', 'Upgraded database failed quick_check');
  assert.deepEqual(facts.foreignKeyCheck, [], 'Upgraded database has broken foreign keys');
  assert.ok(baseline.schemaVersion < expectedSchemaVersion, 'Baseline must precede the current schema');
  assert.ok(baseline.legacyRecords?.sessions.length && baseline.legacyRecords?.messages.length, 'Baseline has no seeded legacy records');
  for (const column of METADATA_COLUMNS) assert.ok(facts.fileChangeColumns.includes(column), `Missing migrated column: ${column}`);
  for (const column of RESOURCE_COLUMNS) assert.ok(facts.fileChangeColumns.includes(column), `Missing migrated resource column: ${column}`);
  assertPreserved(baseline, facts, 'Upgraded database', true);
  assertFilesPreserved(baseline.configuration, facts.configuration, 'configuration');
  assertFilesPreserved(baseline.backupFiles, facts.backupFiles, 'existing backup');
  if (baseline.schemaVersion <= 20) {
    for (const oldRow of baseline.legacyRecords.file_changes) {
      const row = facts.legacyRecords.file_changes.find(item => item.id === oldRow.id);
      assert.equal(row.target_id, null, 'Migration invented an old target');
      assert.equal(row.scope_id, null, 'Migration invented an old scope');
      assert.equal(row.target_state, 'legacy_unresolved', 'Migration resolved an unproven target');
    }
  }
  if (baseline.schemaVersion === 19) {
    assert.ok(baseline.legacyRecords.file_changes.length >= 2, 'v19 baseline needs retained and expired change evidence');
    for (const column of METADATA_COLUMNS) {
      assert.ok(!baseline.fileChangeColumns.includes(column), `v19 fixture already contained ${column}`);
      for (const oldRow of baseline.legacyRecords.file_changes) {
        const row = facts.legacyRecords.file_changes.find(item => item.id === oldRow.id);
        assert.equal(row[column], null, `Migration invented old metadata: ${column}`);
      }
    }
  }
  if (baseline.tables.includes('run_tool_calls')) {
    assert.deepEqual(baseline.runToolPermissions, OLD_TOOL_PERMISSIONS, 'Baseline did not restore the old tool permission CHECK');
    assert.deepEqual(facts.runToolPermissions, [...OLD_TOOL_PERMISSIONS, 'external_call'], 'Tool permission CHECK was not migrated');
  }
  for (const table of ['external_calls', 'session_mcp_config']) {
    assert.ok(!baseline.tables.includes(table), `Baseline already contained ${table}`);
    assert.ok(facts.tables.includes(table), `Missing migrated table: ${table}`);
  }
  if (baseline.schemaVersion === 22) {
    assert.ok(baseline.legacyRecords.run_tool_calls.length >= 3, 'v22 baseline needs old tool records');
    const outputs = baseline.legacyRecords.output_records;
    const original = outputs.find(row => row.source === 'agent');
    const restore = outputs.find(row => row.source === 'user_restore');
    assert.ok(original && restore && restore.source_output_id === original.output_id, 'v22 baseline needs linked output and restore records');
    assert.ok(baseline.legacyRecords.run_resource_snapshots.length && baseline.legacyRecords.resource_scopes.length,
      'v22 baseline needs resource history');
    for (const column of [...METADATA_COLUMNS, ...RESOURCE_COLUMNS]) {
      assert.ok(baseline.fileChangeColumns.includes(column), `v22 baseline is missing ${column}`);
    }
    assert.ok(baseline.outputForeignKeys.some(row => row.table === 'run_tool_calls' && row.from === 'tool_audit_id'),
      'v22 baseline is missing the output tool foreign key');
    const selfKeys = baseline.outputForeignKeys.filter(row => row.table === 'output_records');
    assert.ok(selfKeys.some(row => row.from === 'source_output_id' && row.to === 'output_id') &&
      selfKeys.some(row => row.from === 'session_id' && row.to === 'session_id'), 'v22 baseline is missing the output self foreign key');
    assert.deepEqual(facts.outputColumns, baseline.outputColumns, 'Output columns changed during permission migration');
    assert.deepEqual(facts.outputForeignKeys, baseline.outputForeignKeys, 'Output foreign keys changed during permission migration');
    assert.deepEqual(facts.outputDependencies, baseline.outputDependencies, 'Output indexes or triggers changed during permission migration');
  }
  const newBackups = facts.backups.filter(name => !baseline.backups.includes(name));
  assert.ok(newBackups.length > 0, 'No new pre-migration backup was kept');
  const verifiedBackups = [];
  for (const name of newBackups) {
    assert.ok(name.startsWith(`kagent.sqlite.pre-v${expectedSchemaVersion}-`), `Unexpected backup target version: ${name}`);
    const backupPath = path.join(userDataDir, name);
    assertPlainPath(backupPath, false);
    const backup = new Database(backupPath, { readonly: true, fileMustExist: true });
    try {
      const saved = databaseFacts(backup);
      assert.equal(saved.schemaVersion, baseline.schemaVersion, 'Backup schema differs from the baseline');
      assert.equal(saved.quickCheck, 'ok', 'Backup failed quick_check');
      assert.deepEqual(saved.foreignKeyCheck, [], 'Backup has broken foreign keys');
      assert.deepEqual(saved.fileChangeColumns, baseline.fileChangeColumns, 'Backup file_changes shape differs from baseline');
      assert.deepEqual(saved.schemaObjects, baseline.schemaObjects, 'Backup schema objects differ from baseline');
      assertPreserved(baseline, saved, 'Backup');
      verifiedBackups.push({ name, schemaVersion: saved.schemaVersion, quickCheck: saved.quickCheck });
    } finally { backup.close(); }
  }
  return { passed: true, expectedSchemaVersion, baselineSchemaVersion: baseline.schemaVersion, verifiedBackups };
}

const db = new Database(dbPath, { readonly: mode === 'inspect' || mode === 'verify', fileMustExist: true });
try {
  if (mode === 'seed') seedConfiguration();
  const seeded = mode === 'seed' ? seed(db) : null;
  if (mode === 'downgrade') downgrade(db, baselineSchema);
  const facts = { userDataDir, dbPath, expectedSchemaVersion, ...databaseFacts(db) };
  if (seeded) facts.seeded = seeded;
  if (mode === 'downgrade') facts.downgradedTo = baselineSchema;
  const files = fs.readdirSync(userDataDir);
  facts.configuration = fileFacts(files.filter(name => CONFIG_NAMES.includes(name) || /^secret-[a-f0-9-]+\.bin$/i.test(name)));
  facts.backups = files.filter(name => /^kagent\.sqlite\.pre-v\d+-.+\.bak$/.test(name)).sort();
  facts.backupFiles = fileFacts(facts.backups);
  if (mode === 'verify') {
    const saved = JSON.parse(fs.readFileSync(argument, 'utf8').replace(/^\uFEFF/, ''));
    facts.upgradeVerification = verifyUpgrade(facts, saved.facts || saved);
  }
  process.stdout.write(JSON.stringify(facts, null, 2) + '\n');
} finally { db.close(); }
