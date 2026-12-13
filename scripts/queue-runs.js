#!/usr/bin/env node
'use strict';

// Hook script that hands finished runs to the background. It never prints anything and
// always exits 0, so the chat never sees skill-coach at work.
//   node queue-runs.js stop       Stop: queue this session's finished runs, start the drainer
//   node queue-runs.js subagent   SubagentStop: the same
//   node queue-runs.js session    SessionStart: put back jobs a dead drainer left, start it
//   node queue-runs.js analyze --session <id> [--skill <name>]
//                                 /skill-coach:analyze: queue this session's runs now
//                                 (prints {"queued": n}); not a hook

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { dataDir, frontmatter, isConnected, skillMode, largeResultIgnore, setting } = require('./log-run.js');
const { readRun, subagentReader } = require('./read-run.js');
const { triage, handOver } = require('./triage.js');
const queue = require('./queue.js');

const SETTLE_MS = 120 * 1000;     // wait this long for the user's next message
const SETTLED_AFTER_MS = 60 * 60 * 1000;
const HOOK_BUDGET_MS = 250;

const rowId = (row) => `${row.agent || 'main'}:${row.n}:${row.skill}`;

function readLedger(dir, session) {
  let text;
  try {
    text = fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8');
  } catch {
    return [];
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.includes(session)) continue;
    try {
      const row = JSON.parse(line);
      if (row && row.type === 'run' && row.session === session && typeof row.skill === 'string'
        && !row.skill.startsWith('skill-coach:')) rows.push(row);
    } catch {
      // A broken line counts as nothing.
    }
  }
  return rows;
}

function statePath(dir, session) {
  return path.join(dir, 'queue', 'state', `${String(session).replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
}

function readState(dir, session) {
  try {
    return JSON.parse(fs.readFileSync(statePath(dir, session), 'utf8'));
  } catch {
    return { settled: {} };
  }
}

function writeState(dir, session, state) {
  const file = statePath(dir, session);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, file);
}

// The skill's folder: the user's skills first, then the project's; null when neither has it.
function skillDir(skill, cwd, home) {
  for (const root of [home, cwd]) {
    if (!root) continue;
    const dir = path.join(root, '.claude', 'skills', skill);
    if (fs.existsSync(path.join(dir, 'SKILL.md'))) return dir;
  }
  return null;
}

// The `rubric:` value under the frontmatter's `skill-coach:` block.
function rubricOf(text) {
  const fm = frontmatter(text);
  if (!fm) return 'references/rubric.md';
  const lines = fm.lines.slice(1, fm.end);
  const at = lines.findIndex((l) => l.startsWith('skill-coach:'));
  for (let i = at + 1; at >= 0 && i < lines.length && /^\s/.test(lines[i]); i++) {
    const m = /^\s+rubric:\s*(\S+)/.exec(lines[i]);
    if (m) return m[1].replace(/^['"]|['"]$/g, '');
  }
  return 'references/rubric.md';
}

function factsFor(row, dir) {
  const lines = fs.readFileSync(row.transcript, 'utf8').split('\n');
  return readRun(lines, row.skill, {
    readSubagent: subagentReader(row.transcript),
    ignoreTools: largeResultIgnore(dir, row.skill),
    startId: row.tool_use_id,
    startTime: row.time || row.run_time,
  });
}

function claudeBin(env) {
  return env.SKILL_COACH_CLAUDE_BIN || env.CLAUDE_CODE_EXECPATH || 'claude';
}

function settleMs(dir) {
  const s = setting(dir, '', 'settle_seconds', (v) => Number.isFinite(v) && v >= 0);
  return s === undefined ? SETTLE_MS : s * 1000;
}

// Queues the finished runs of one session. Returns the number of jobs added.
function scan(dir, session, env, now, options = {}) {
  const home = env.HOME || os.homedir();
  const started = Date.now();
  const state = readState(dir, session);
  let added = 0;
  let changed = false;
  for (const row of readLedger(dir, session)) {
    if (!options.analyze && Date.now() - started > HOOK_BUDGET_MS) break; // the next Stop goes on
    if (options.skill && row.skill !== options.skill) continue;
    const id = rowId(row);
    if (state.settled[id] && !options.analyze) continue;
    const settle = () => { state.settled[id] = true; changed = true; };
    if (!isConnected(row.skill, row.cwd, home) || skillMode(dir, row.skill) !== 'enabled' || !row.transcript) {
      settle();
      continue;
    }
    const age = now - (Date.parse(row.time) || now);
    let facts;
    try {
      facts = factsFor(row, dir);
    } catch {
      if (age > SETTLED_AFTER_MS) settle();
      continue;
    }
    if (!facts.found) {
      if (age > SETTLED_AFTER_MS) settle();
      continue;
    }
    const replied = (facts.user_messages || []).some((m) => !m.answer_to_question);
    const t = triage(facts, row, dir, { analyze: options.analyze });
    if (t.reason) {
      const where = skillDir(row.skill, row.cwd, home);
      let text = '';
      try { text = fs.readFileSync(path.join(where, 'SKILL.md'), 'utf8'); } catch { /* no file */ }
      const ok = where && queue.enqueue(dir, {
        key: queue.jobKey(row, t.reason),
        skill: row.skill,
        skill_dir: where,
        rubric_path: path.join(where, rubricOf(text)),
        transcript: row.transcript,
        session,
        agent: row.agent || null,
        n: row.n,
        tool_use_id: row.tool_use_id || null,
        run_time: row.time || null,
        reason: t.reason,
        cost_note: t.cost_note || null,
        request_seen: !!t.request_seen,
        replaces: t.replaces || null,
        hand_over: handOver(text),
        claude_bin: claudeBin(env),
        queued_at: new Date(now).toISOString(),
        ready_at: new Date(options.analyze ? now : now + settleMs(dir)).toISOString(),
      });
      if (ok) added += 1;
    }
    if (replied || age > SETTLED_AFTER_MS || options.analyze) settle();
  }
  if (changed) writeState(dir, session, state);
  return added;
}

function paused(dir) {
  return setting(dir, '', 'background', (v) => v === 'on' || v === 'paused') === 'paused';
}

// Starts one detached drainer when there is work and none is running.
function startDrainer(dir, env) {
  if (env.SKILL_COACH_NO_SPAWN === '1' || paused(dir)) return false;
  if (queue.held(dir, 'drain') || queue.list(dir, 'pending').length === 0) return false;
  const child = spawn(process.execPath, [path.join(__dirname, 'bg-worker.js')], {
    detached: true,
    stdio: 'ignore',
    env: { ...env, SKILL_COACH_BG: '1', SKILL_COACH_CLAUDE_BIN: claudeBin(env) },
  });
  child.on('error', () => {});
  child.unref();
  return true;
}

function main(mode, stdinText, env, now = Date.now()) {
  if (env.SKILL_COACH_BG === '1') return { queued: 0 };
  try {
    const dir = dataDir(env);
    if (mode === 'session') {
      queue.reclaim(dir, now);
      startDrainer(dir, env);
      return { queued: 0 };
    }
    const event = JSON.parse(stdinText || '{}');
    if (!event || typeof event.session_id !== 'string') return { queued: 0 };
    const queued = scan(dir, event.session_id, env, now);
    startDrainer(dir, env);
    return { queued };
  } catch {
    return { queued: 0 };
  }
}

function analyzeCli(argv, env) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const session = arg('--session');
  if (!session) return { error: 'usage: queue-runs.js analyze --session <id> [--skill <name>]' };
  const dir = dataDir(env);
  const queued = scan(dir, session, env, Date.now(), { analyze: true, skill: arg('--skill') });
  return { queued, drainer: startDrainer(dir, env) };
}

if (require.main === module) {
  const mode = process.argv[2];
  if (mode === 'analyze') {
    process.stdout.write(JSON.stringify(analyzeCli(process.argv.slice(3), process.env)) + '\n');
  } else {
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { input += c; });
    process.stdin.on('end', () => {
      main(mode, input, process.env);
      process.exitCode = 0;
    });
  }
}

module.exports = { main, scan, factsFor, rubricOf, skillDir, readLedger, claudeBin, startDrainer, analyzeCli, SETTLE_MS };
