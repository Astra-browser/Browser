#!/usr/bin/env node
/**
 * Import OpenCode session history into readable Markdown transcripts.
 *
 * Why this exists: T3 Code's store is event-sourced (orchestration_v2_events ->
 * projections) and exposes no import API, so OpenCode threads cannot be injected
 * without corrupting it. This writes lossless, greppable transcripts instead,
 * which any T3 thread can read.
 *
 * Layout:
 *   Default (Astra scope)  -> <repo>/docs/astra/imports/opencode/
 *   --all-projects         -> <central>/<project>/   (one folder per project,
 *                             never merged; Astra still goes to the repo path)
 *
 * Usage:
 *   node tools/import-opencode-sessions.js                 # Astra only
 *   node tools/import-opencode-sessions.js --all-projects   # every project, grouped
 *   node tools/import-opencode-sessions.js --all-projects --central <dir>
 *   node tools/import-opencode-sessions.js --all             # every session, one list
 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const REPO = path.resolve(__dirname, '..');
const DB_PATH = opt('--db', path.join(process.env.USERPROFILE || '', '.local', 'share', 'opencode', 'opencode.db'));
const ASTRA_OUT = path.resolve(opt('--out', path.join(REPO, 'docs', 'astra', 'imports', 'opencode')));
const CENTRAL = path.resolve(opt('--central', path.join(process.env.USERPROFILE || '', '.t3', 'userdata', 'imports', 'opencode')));
const ALL_PROJECTS = flag('--all-projects');
const ALL_SESSIONS = flag('--all');

const CAP_TOOL_OUT = 3000;
const CAP_TOOL_IN = 1500;
const CAP_REASONING = 4000;

const cut = (value, limit) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '';
  return text.length <= limit ? text : text.slice(0, limit) + `\n…[truncated ${text.length - limit} chars]`;
};

// Tool results can arrive as a string, or as an array of content items.
const toolContent = (content) => {
  if (!Array.isArray(content)) return undefined;
  const text = content
    .filter((item) => item && item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join('\n');
  return text || undefined;
};
const slug = (value) => (value || 'untitled')
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-+|-+$/g, '')
  .slice(0, 48) || 'untitled';
const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');
const norm = (p) => (p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const isAstra = (worktree) => /^e:\/astra$/.test(norm(worktree)) || /(^|\/)astra$/.test(norm(worktree));

const db = new DatabaseSync(DB_PATH, { readOnly: true });
const messages = db.prepare('select id, type, seq, data from session_message where session_id = ? order by seq');
const parts = db.prepare('select ordinal, type, data from session_part where message_id = ? order by ordinal');

function render(session) {
  const out = [
    '---',
    `session_id: ${session.id}`,
    `title: ${JSON.stringify(session.title || '')}`,
    `directory: ${JSON.stringify(session.directory)}`,
    `project: ${JSON.stringify(session.worktree)}`,
    `created: ${iso(session.time_created)}`,
    `updated: ${iso(session.time_updated)}`,
    ...(session.model ? [`model: ${JSON.stringify(session.model)}`] : []),
    ...(session.agent ? [`agent: ${JSON.stringify(session.agent)}`] : []),
    'source: opencode',
    '---',
    '',
    `# ${session.title || '(untitled)'}`,
    '',
    `> OpenCode session \`${session.id}\` in \`${session.directory}\`, ${iso(session.time_created).slice(0, 10)}.`,
    ''
  ];

  let count = 0;
  for (const message of messages.all(session.id)) {
    count++;
    const data = JSON.parse(message.data);

    if (message.type === 'user') {
      out.push('## User', '');
      if (data.text) out.push(data.text.trim(), '');
      for (const part of parts.all(message.id)) {
        const payload = JSON.parse(part.data);
        if (payload.text) out.push(payload.text.trim(), '');
      }
      out.push('');
      continue;
    }

    if (message.type === 'assistant') {
      const model = data.model ? `${data.model.providerID}/${data.model.id}` : 'unknown';
      out.push(`## Assistant — ${model}`, '');
      if (data.error) out.push(`> error: ${cut(JSON.stringify(data.error), 600)}`, '');
      // Newer sessions store parts in session_part; older ones store the same
      // items inline in $.content. Use whichever this message has.
      const partRows = parts.all(message.id);
      const items = partRows.length
        ? partRows.map((row) => JSON.parse(row.data))
        : (Array.isArray(data.content) ? data.content : []);
      for (const payload of items) {
        if (payload.type === 'text') {
          if (payload.text && payload.text.trim()) out.push(payload.text.trim(), '');
        } else if (payload.type === 'reasoning') {
          if (payload.text && payload.text.trim()) {
            out.push('<details><summary>reasoning</summary>', '', cut(payload.text.trim(), CAP_REASONING), '', '</details>', '');
          }
        } else if (payload.type === 'tool') {
          const state = payload.state || {};
          out.push(`**tool: \`${payload.name}\`** — ${state.status || 'unknown'}`, '');
          if (state.input !== undefined) out.push('```json', cut(state.input, CAP_TOOL_IN), '```', '');
          const output = state.output ?? state.error ?? state.result ?? toolContent(state.content);
          if (output !== undefined && output !== '') out.push('```text', cut(output, CAP_TOOL_OUT), '```', '');
        } else if (payload.type === 'file') {
          out.push(`**file:** \`${payload.path || payload.filename || 'unknown'}\`${payload.mime ? ` (${payload.mime})` : ''}`, '');
        } else {
          out.push(`**${payload.type}:**`, '```json', cut(payload, 800), '```', '');
        }
      }
      out.push('');
      continue;
    }

    out.push(`## ${message.type}`, '', '```json', cut(data, 1200), '```', '');
  }

  return { body: out.join('\n') + '\n', count };
}

function exportGroup(label, dir, sessions) {
  // Idempotent: a re-run must not leave transcripts from a previous layout behind.
  fs.rmSync(path.join(dir, 'sessions'), { recursive: true, force: true });
  fs.rmSync(path.join(dir, 'index.md'), { force: true });
  fs.rmSync(path.join(dir, 'index.json'), { force: true });
  fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
  const index = [];
  let bytes = 0;

  for (const session of sessions) {
    const { body, count } = render(session);
    const file = `${iso(session.time_created).slice(0, 10)}-${slug(session.title)}-${session.id.slice(-6)}.md`;
    fs.writeFileSync(path.join(dir, 'sessions', file), body, 'utf8');
    bytes += body.length;
    index.push({
      id: session.id,
      title: session.title || '',
      directory: session.directory,
      project: session.worktree,
      created: iso(session.time_created),
      updated: iso(session.time_updated),
      messages: count,
      model: session.model || null,
      file: `sessions/${file}`
    });
    process.stdout.write('.');
  }

  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify(index, null, 2), 'utf8');

  const lines = [
    `# ${label} — OpenCode session archive`,
    '',
    `Imported ${index.length} sessions (${iso(sessions[0].time_created).slice(0, 10)} to ${iso(sessions[sessions.length - 1].time_updated).slice(0, 10)}).`,
    '',
    `Total messages: ${index.reduce((sum, entry) => sum + entry.messages, 0)}. Machine-readable metadata: [index.json](./index.json).`,
    '',
    'Regenerate with `node tools/import-opencode-sessions.js`.',
    '',
    '| Date | Session | Msgs | File |',
    '|---|---|---|---|'
  ];
  for (const entry of index.slice().reverse()) {
    lines.push(`| ${entry.created.slice(0, 10)} | ${(entry.title || '(untitled)').replace(/\|/g, '\\|')} | ${entry.messages} | [open](./${entry.file}) |`);
  }
  lines.push('');
  fs.writeFileSync(path.join(dir, 'index.md'), lines.join('\n'), 'utf8');

  return { index, bytes };
}

const select = `
  select s.id, s.title, s.directory, s.project_id, s.time_created, s.time_updated,
         s.model, s.agent, p.worktree
  from session_v2 s left join project p on p.id = s.project_id
`;

if (!ALL_PROJECTS && !ALL_SESSIONS) {
  const sessions = db.prepare(`${select} where ${`
    lower(s.directory) like '%astra%'
    or s.project_id in (select id from project where lower(worktree) like '%astra%')
  `} order by s.time_created asc`).all();
  const result = exportGroup('Astra', ASTRA_OUT, sessions);
  console.log(`\n\n[Astra] sessions=${result.index.length} bytes=${(result.bytes / 1048576).toFixed(1)}MB out=${ASTRA_OUT}`);
  process.exit(0);
}

if (ALL_SESSIONS) {
  const sessions = db.prepare(`${select} order by s.time_created asc`).all();
  const result = exportGroup('All projects', path.join(CENTRAL, 'all-projects'), sessions);
  console.log(`\n\n[all-projects] sessions=${result.index.length} bytes=${(result.bytes / 1048576).toFixed(1)}MB out=${path.join(CENTRAL, 'all-projects')}`);
  process.exit(0);
}

// --all-projects: one folder per project worktree, never merged.
const sessions = db.prepare(`${select} order by s.time_created asc`).all();
const groups = new Map();
for (const session of sessions) {
  const key = norm(session.worktree) || '(no project)';
  if (!groups.has(key)) groups.set(key, { worktree: session.worktree || '(no project)', sessions: [] });
  groups.get(key).sessions.push(session);
}

const used = new Set();
const summary = [];
for (const [key, group] of groups) {
  const base = isAstra(group.worktree) ? 'astra' : slug(path.basename(norm(group.worktree)) || key);
  let name = base;
  let n = 2;
  while (used.has(name)) name = `${base}-${n++}`;
  used.add(name);

  const dir = isAstra(group.worktree) ? ASTRA_OUT : path.join(CENTRAL, name);
  const result = exportGroup(group.worktree, dir, group.sessions);
  summary.push({
    name,
    worktree: group.worktree,
    sessions: result.index.length,
    messages: result.index.reduce((sum, entry) => sum + entry.messages, 0),
    dir,
    inRepo: isAstra(group.worktree)
  });
  console.log(`\n[${name}] ${result.index.length} sessions, ${(result.bytes / 1048576).toFixed(1)}MB -> ${dir}`);
}

summary.sort((a, b) => b.sessions - a.sessions);

fs.mkdirSync(CENTRAL, { recursive: true });
fs.writeFileSync(path.join(CENTRAL, 'projects.json'), JSON.stringify(summary, null, 2), 'utf8');
const root = [
  '# OpenCode session archive — by project',
  '',
  'Every project is a separate list. Nothing is merged across projects.',
  '',
  `Regenerate: \`node tools/import-opencode-sessions.js --all-projects\``,
  '',
  '| Project | Worktree | Sessions | Messages | Where |',
  '|---|---|---|---|---|'
];
for (const entry of summary) {
  const where = entry.inRepo
    ? '`E:\\Astra\\docs\\astra\\imports\\opencode`'
    : `[\`${entry.name}\`](./${entry.name}/index.md)`;
  root.push(`| ${entry.name} | \`${entry.worktree}\` | ${entry.sessions} | ${entry.messages} | ${where} |`);
}
root.push('');
fs.writeFileSync(path.join(CENTRAL, 'index.md'), root.join('\n'), 'utf8');
console.log(`\n\nprojects=${summary.length} sessions=${sessions.length} root=${CENTRAL}`);
