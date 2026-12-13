'use strict';

// The background job queue: one JSON file per job, moved between folders by rename so a
// job is never run twice. queue/pending → queue/running → queue/done or queue/failed.
// Plus small lock files, so one drainer runs at a time and one job writes the data folder.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const STATES = ['pending', 'running', 'done', 'failed'];
const MAX_ATTEMPTS = 3; // the first try and two retries
const BACKOFF_MS = [2 * 60 * 1000, 10 * 60 * 1000];
const STALE_RUNNING_MS = 30 * 60 * 1000;

const qdir = (dir, state) => path.join(dir, 'queue', state);

function ensure(dir) {
  for (const s of STATES) fs.mkdirSync(qdir(dir, s), { recursive: true });
  fs.mkdirSync(path.join(dir, 'locks'), { recursive: true });
}

// One job per run, per reason: Stop fires on every turn, so queuing must be idempotent.
function jobKey(row, reason) {
  return `${row.session || 'none'}:${row.agent || 'main'}:${row.n}:${row.skill}:${reason}`;
}

const fileOf = (key) => `${crypto.createHash('sha1').update(key).digest('hex').slice(0, 20)}.json`;

function known(dir, key) {
  const f = fileOf(key);
  return STATES.some((s) => fs.existsSync(path.join(qdir(dir, s), f)));
}

function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  return tmp;
}

// Adds a job unless one with the same key exists in any state. True when added.
function enqueue(dir, job) {
  ensure(dir);
  if (!job.key) throw new Error('job without key');
  if (known(dir, job.key)) return false;
  const final = path.join(qdir(dir, 'pending'), fileOf(job.key));
  const tmp = writeAtomic(final, { attempts: 0, ...job, file: fileOf(job.key) });
  try {
    fs.linkSync(tmp, final); // fails when another process added it first
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// Marks a key as already handled (a done stub), so no job for it is queued later.
function reserve(dir, key, by) {
  ensure(dir);
  if (known(dir, key)) return false;
  const final = path.join(qdir(dir, 'done'), fileOf(key));
  const tmp = writeAtomic(final, { key, file: fileOf(key), result: { skipped: `scored by ${by}` }, finished_at: new Date().toISOString() });
  try {
    fs.linkSync(tmp, final);
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function readJob(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function list(dir, state) {
  let names;
  try {
    names = fs.readdirSync(qdir(dir, state)).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  return names.map((n) => readJob(path.join(qdir(dir, state), n))).filter(Boolean);
}

// Pending jobs whose time has come, oldest first.
function ready(dir, now = Date.now()) {
  return list(dir, 'pending')
    .filter((j) => !j.ready_at || Date.parse(j.ready_at) <= now)
    .sort((a, b) => String(a.queued_at).localeCompare(String(b.queued_at)));
}

// Moves a pending job to running. Null when another drainer took it first.
function claim(dir, job, now = Date.now()) {
  const from = path.join(qdir(dir, 'pending'), job.file);
  const to = path.join(qdir(dir, 'running'), job.file);
  try {
    fs.renameSync(from, to);
  } catch {
    return null;
  }
  const claimed = { ...readJob(to), claimed_at: new Date(now).toISOString(), pid: process.pid };
  fs.writeFileSync(to, JSON.stringify(claimed, null, 2) + '\n');
  return claimed;
}

function move(dir, job, state, extra) {
  const from = path.join(qdir(dir, 'running'), job.file);
  const to = path.join(qdir(dir, state), job.file);
  const data = { ...job, ...extra };
  fs.writeFileSync(from, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(from, to);
  return data;
}

function finish(dir, job, result, now = Date.now()) {
  return move(dir, job, 'done', { result, finished_at: new Date(now).toISOString() });
}

// A failed try goes back to pending with a later ready time, or to failed after the last.
function retry(dir, job, error, now = Date.now()) {
  const attempts = (job.attempts || 0) + 1;
  const errors = [...(job.errors || []), String(error).slice(0, 500)];
  if (attempts >= MAX_ATTEMPTS) {
    return { state: 'failed', job: move(dir, job, 'failed', { attempts, errors, finished_at: new Date(now).toISOString() }) };
  }
  const readyAt = new Date(now + BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)]).toISOString();
  return { state: 'pending', job: move(dir, job, 'pending', { attempts, errors, ready_at: readyAt }) };
}

// Running jobs whose drainer died (app quit, sleep, crash): back to pending, one try used.
function reclaim(dir, now = Date.now()) {
  let n = 0;
  for (const job of list(dir, 'running')) {
    const since = Date.parse(job.claimed_at || 0);
    if (Number.isFinite(since) && now - since < STALE_RUNNING_MS && alive(job.pid)) continue;
    try {
      retry(dir, job, 'the drainer stopped before the job ended', now);
      n += 1;
    } catch {
      // Another process moved it.
    }
  }
  return n;
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// A lock file holds its owner: a pid, or `until:<ms>` for a hold taken from the chat,
// which has no process of its own. A lock whose owner is gone or expired is taken over.
function owned(content, now = Date.now()) {
  const m = /^until:(\d+)$/.exec(content);
  return m ? Number(m[1]) > now : alive(Number(content));
}

// Returns a release function, or null when another live owner holds it.
function lock(dir, name, owner = String(process.pid)) {
  ensure(dir);
  const file = path.join(dir, 'locks', `${name}.lock`);
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(file, owner, { flag: 'wx' });
      return () => { try { if (fs.readFileSync(file, 'utf8') === owner) fs.rmSync(file); } catch { /* gone */ } };
    } catch (err) {
      if (err.code !== 'EEXIST') return null;
      let content = '';
      try { content = fs.readFileSync(file, 'utf8'); } catch { /* removed meanwhile */ }
      if (owned(content)) return null;
      fs.rmSync(file, { force: true });
    }
  }
  return null;
}

function held(dir, name) {
  try {
    return owned(fs.readFileSync(path.join(dir, 'locks', `${name}.lock`), 'utf8'));
  } catch {
    return false;
  }
}

// The chat's hold on a lock (analyze while it approves or rejects): it expires by itself.
function hold(dir, name, minutes = 15) {
  return lock(dir, name, `until:${Date.now() + minutes * 60 * 1000}`) !== null;
}

// Ends the chat's hold; a process's lock is never removed here.
function unhold(dir, name) {
  const file = path.join(dir, 'locks', `${name}.lock`);
  try {
    if (/^until:/.test(fs.readFileSync(file, 'utf8'))) fs.rmSync(file);
  } catch { /* none */ }
}

// Jobs that ran a model since `since` (skipped jobs cost nothing), for the hourly cap.
function finishedSince(dir, since) {
  return [...list(dir, 'done'), ...list(dir, 'failed')]
    .filter((j) => j.finished_at && Date.parse(j.finished_at) >= since && !(j.result && j.result.skipped)).length;
}

module.exports = {
  ensure, jobKey, enqueue, reserve, known, list, ready, claim, finish, retry, reclaim, lock, held, hold, unhold, alive, finishedSince,
  MAX_ATTEMPTS, STALE_RUNNING_MS,
};

// CLI for the analyze skill: `hold data [--minutes N]` prints {"held":true|false};
// `release data` ends the hold.
if (require.main === module) {
  const { dataDir } = require('./log-run.js');
  const [cmd, name] = process.argv.slice(2);
  const dir = dataDir(process.env);
  const i = process.argv.indexOf('--minutes');
  if (cmd === 'hold' && name) {
    process.stdout.write(`${JSON.stringify({ held: hold(dir, name, i > 0 ? Number(process.argv[i + 1]) || 15 : 15) })}\n`);
  } else if (cmd === 'release' && name) {
    unhold(dir, name);
    process.stdout.write('{"released":true}\n');
  } else {
    process.stderr.write('usage: queue.js hold|release <lock> [--minutes N]\n');
    process.exitCode = 2;
  }
}
