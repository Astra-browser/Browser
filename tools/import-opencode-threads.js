#!/usr/bin/env node
/**
 * Import OpenCode sessions into T3 Code as native threads.
 *
 * Uses T3's own v1 -> v2 migration path: rows are written to the legacy
 * `projection_threads` / `projection_thread_messages` tables, and the server's
 * LegacyV1ThreadImporter turns them into real v2 threads (with text messages)
 * at the next startup. No v2 event or projection is hand-written.
 *
 * Usage:
 *   node tools/import-opencode-threads.js --dry-run   # validate on a DB copy
 *   node tools/import-opencode-threads.js             # write to the real DB
 *
 * Idempotent: thread/message ids are derived deterministically from the
 * OpenCode ids, and existing threads are skipped.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const OS_DB = path.join(process.env.USERPROFILE, '.local', 'share', 'opencode', 'opencode.db');
const T3_DB = path.join(process.env.USERPROFILE, '.t3', 'userdata', 'statev2.sqlite');
const DRY = process.argv.includes('--dry-run');
const TMP = path.join(process.env.TEMP || process.env.TMP || '.', `t3-import-dryrun-${process.pid}.sqlite`);

// The session powering the live T3 thread; importing it would duplicate that thread.
const LIVE_SESSION = 'ses_de2f8a2edffeuCTs0qd2h1urQM';

const uuid = (seed) => {
  const h = crypto.createHash('sha1').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${(8 + (parseInt(h[16], 16) % 4)).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const iso = (ms) => new Date(ms).toISOString();

const target = DRY ? TMP : T3_DB;
if (DRY) {
  const src = new DatabaseSync(T3_DB, { readOnly: true });
  src.exec(`VACUUM INTO '${TMP.replace(/'/g, "''")}'`);
  src.close();
  console.log('dry-run copy:', TMP);
}

// Consistent snapshot before any write, live run or not.
{
  const backup = `${T3_DB}.backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const src = new DatabaseSync(T3_DB, { readOnly: true });
  src.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
  src.close();
  console.log('backup:', backup);
}

const t3 = new DatabaseSync(target);
const oc = new DatabaseSync(OS_DB, { readOnly: true });

const projects = t3.prepare('select project_id, workspace_root, title from projection_projects').all();
const projectByRoot = new Map(projects.map((p) => [p.workspace_root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(), p]));

const existingThreads = new Set(t3.prepare('select thread_id from projection_threads').all().map((r) => r.thread_id));

const sessions = oc.prepare(`
  select s.id, s.title, s.directory, s.time_created, s.time_updated, s.model, s.project_id, p.worktree
  from session_v2 s left join project p on p.id = s.project_id
  order by s.time_created asc
`).all();

const mStmt = oc.prepare('select id, type, seq, time_created, data from session_message where session_id = ? order by seq');
const pStmt = oc.prepare('select ordinal, type, data from session_part where message_id = ? order by ordinal');

const modelFor = (raw) => {
  try {
    const parsed = JSON.parse(raw || '');
    if (parsed && parsed.providerID && parsed.id) {
      return { instanceId: 'opencode', model: `${parsed.providerID}/${parsed.id}`, options: [{ id: 'variant', value: 'low' }] };
    }
  } catch { /* fall back */ }
  return { instanceId: 'opencode', model: 'opencode-go/deepseek-v4.1-flash', options: [{ id: 'variant', value: 'low' }] };
};

function textOf(message) {
  const data = JSON.parse(message.data);
  if (message.type === 'user') {
    const bits = [];
    if (data.text && data.text.trim()) bits.push(data.text.trim());
    return bits.join('\n\n').trim();
  }
  // Newer sessions keep parts in session_part; older ones inline in $.content.
  const partRows = pStmt.all(message.id);
  const items = partRows.length
    ? partRows.map((row) => JSON.parse(row.data))
    : (Array.isArray(data.content) ? data.content : []);
  const bits = [];
  for (const item of items) {
    if (item.type !== 'text') continue;
    if (item.text && item.text.trim()) bits.push(item.text.trim());
  }
  return bits.join('\n\n').trim();
}

const insertThread = t3.prepare(`
  insert into projection_threads (
    thread_id, project_id, title, branch, worktree_path, latest_turn_id,
    created_at, updated_at, deleted_at, runtime_mode, interaction_mode, model_selection_json
  ) values (?, ?, ?, null, null, null, ?, ?, null, 'full-access', 'default', ?)
`);
const insertMessage = t3.prepare(`
  insert into projection_thread_messages (
    message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
  ) values (?, ?, null, ?, ?, 0, ?, ?)
`);

let threads = 0;
let messages = 0;
const skipped = [];

t3.exec('BEGIN');
try {
  for (const session of sessions) {
    if (session.id === LIVE_SESSION) { skipped.push([session.id, 'live T3 session']); continue; }
    const root = (session.worktree || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const project = projectByRoot.get(root);
    if (!project) { skipped.push([session.id, `no T3 project for ${session.worktree}`]); continue; }

    const threadId = uuid(`opencode-thread:${session.id}`);
    if (existingThreads.has(threadId)) { skipped.push([session.id, 'already imported']); continue; }

    const rows = [];
    let lastMs = 0;
    for (const message of mStmt.all(session.id)) {
      if (message.type !== 'user' && message.type !== 'assistant') continue;
      const text = textOf(message);
      if (!text) continue;
      const created = JSON.parse(message.data).time?.created ?? message.time_created;
      lastMs = Math.max(created, lastMs + 1);
      rows.push({ id: uuid(`opencode-message:${session.id}:${message.seq}`), role: message.type, text, created });
    }
    if (rows.length === 0) { skipped.push([session.id, 'no text messages']); continue; }

    insertThread.run(
      threadId,
      project.project_id,
      (session.title || 'Untitled thread').slice(0, 200),
      iso(session.time_created),
      iso(session.time_updated),
      JSON.stringify(modelFor(session.model))
    );

    for (const row of rows) {
      insertMessage.run(row.id, threadId, row.role, row.text, iso(row.created), iso(row.created));
      messages++;
    }
    threads++;
  }
  t3.exec('COMMIT');
  console.log(`threads=${threads} messages=${messages} skipped=${skipped.length}`);
} catch (error) {
  t3.exec('ROLLBACK');
  console.error('FAILED, rolled back:', error.message);
  process.exitCode = 1;
}

if (skipped.length) {
  const reasons = new Map();
  for (const [, reason] of skipped) reasons.set(reason, (reasons.get(reason) || 0) + 1);
  console.log('skip reasons:');
  for (const [reason, count] of reasons) console.log(`  ${count}  ${reason}`);
}

if (DRY) {
  const check = t3.prepare('select count(*) c from projection_thread_messages').get().c;
  const threadsInDb = t3.prepare('select count(*) c from projection_threads').get().c;
  console.log(`dry-run db now holds threads=${threadsInDb} messages=${check}`);
  t3.close();
  fs.rmSync(TMP, { force: true });
  console.log('dry-run copy removed; live DB untouched');
}
