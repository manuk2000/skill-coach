#!/usr/bin/env node
'use strict';

// The background drainer. Started detached by queue-runs.js, it runs the queued jobs one
// at a time: re-checks the run, asks the headless judge, lets the headless worker apply or
// propose the fix inside the guard, and writes one line to the daily summary. It exits
// when nothing is left to do soon. It never writes to a chat.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { dataDir, setting } = require('./log-run.js');
const { triage } = require('./triage.js');
const { familyOf } = require('./family.js');
const { factsFor } = require('./queue-runs.js');
const prompts = require('./prompts.js');
const guard = require('./guard.js');
const queue = require('./queue.js');
const summary = require('./summary.js');

const WAIT_FOR_NEXT_MS = 5 * 60 * 1000;   // stay alive for a job due this soon
const DATA_LOCK_WAIT_MS = 10 * 60 * 1000;
const LOG_MAX_BYTES = 1024 * 1024;

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms));

function log(dir, text) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'bg.log');
    try {
      if (fs.statSync(file).size > LOG_MAX_BYTES) fs.renameSync(file, `${file}.1`);
    } catch { /* no log yet */ }
    fs.appendFileSync(file, `${new Date().toISOString()} ${text}\n`);
  } catch { /* logging never stops a job */ }
}

function num(dir, key, fallback) {
  const v = setting(dir, '', key, (x) => Number.isFinite(x) && x > 0);
  return v === undefined ? fallback : v;
}

// Runs one fenced headless claude; returns its final text and cost. Throws on any failure.
function runClaude(bin, args, prompt, { cwd, timeoutMs, env }) {
  const r = spawnSync(bin, args, {
    input: prompt, cwd, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8',
    env: { ...env, SKILL_COACH_BG: '1' }, killSignal: 'SIGKILL',
  });
  if (r.error) throw new Error(`claude did not run: ${r.error.code || r.error.message}`);
  let out;
  try {
    out = JSON.parse(r.stdout);
  } catch {
    throw new Error(`claude exit ${r.status}: ${String(r.stderr || r.stdout).slice(0, 300)}`);
  }
  if (out.is_error || out.subtype !== 'success') {
    throw new Error(`claude ${out.subtype || 'error'}: ${String(out.result || '').slice(0, 300)}`);
  }
  return { text: out.result || '', cost: Number(out.total_cost_usd) || 0 };
}

function kindOf(footer, reverted) {
  if (reverted.length) return 'failed';
  if (/^⚠️/.test(footer)) return 'failed';
  if (/Undo: \/skill-coach:undo/.test(footer)) return 'auto';
  if (/fix waiting|\(P-/.test(footer)) return 'proposal';
  return 'score';
}

function waitForDataLock(dir) {
  const until = Date.now() + DATA_LOCK_WAIT_MS;
  for (;;) {
    const release = queue.lock(dir, 'data');
    if (release) return release;
    if (Date.now() > until) throw new Error('the data folder stayed locked by another skill-coach step');
    sleep(2000);
  }
}

// One job, end to end. Returns the result stored with the job.
function runJob(dir, job, env) {
  const home = env.HOME || os.homedir();
  const facts = factsFor({ skill: job.skill, transcript: job.transcript, tool_use_id: job.tool_use_id, time: job.run_time }, dir);
  if (!facts.found) throw new Error('the run was not found in its transcript');

  // Re-check now: another job may have scored this session meanwhile, or the user
  // corrected the run while it waited.
  const row = { skill: job.skill, session: job.session, agent: job.agent, n: job.n };
  const t = triage(facts, row, dir, { analyze: job.reason === 'analyze' });
  if (!t.reason) return { skipped: t.skip };
  // Scored now for the new reason: a later job for that reason would score it twice.
  if (t.reason !== job.reason) queue.reserve(dir, queue.jobKey(row, t.reason), job.key);
  const work = { ...job, reason: t.reason, cost_note: t.cost_note, replaces: t.replaces };

  // skill_dir is <root>/.claude/skills/<name>: the family is looked up from that root too.
  const root = path.dirname(path.dirname(path.dirname(job.skill_dir)));
  const family = familyOf(job.skill, { home, cwd: root });
  const budget = num(dir, 'max_budget_usd', 1);
  const timeoutMs = num(dir, 'child_timeout_minutes', 15) * 60 * 1000;
  const bin = job.claude_bin || env.SKILL_COACH_CLAUDE_BIN || 'claude';

  const judge = prompts.agent('judge');
  const j = runClaude(bin, prompts.claudeArgs('judge', { model: judge.model, budgetUsd: budget, home }),
    prompts.judgePrompt(work, facts, family, dir), { cwd: dir, timeoutMs, env });
  const decision = prompts.lastJson(j.text);
  if (!decision || typeof decision !== 'object') throw new Error('the judge returned no decision');

  const allowed = [job.skill_dir, family.shared, ...family.members.map((m) => m.skill_dir)].filter(Boolean);
  const before = guard.snapshot(guard.watchList(home, [path.dirname(job.skill_dir)]));
  const release = waitForDataLock(dir);
  let w;
  let checked;
  try {
    const worker = prompts.agent('worker');
    w = runClaude(bin, prompts.claudeArgs('worker', { model: worker.model, budgetUsd: budget, home }),
      prompts.workerPrompt(work, decision, dir), { cwd: dir, timeoutMs, env });
  } finally {
    checked = guard.enforce(before, allowed);
    release();
  }
  return {
    footer: prompts.lastLine(w.text), reason: work.reason, band: decision.band || null,
    reverted: checked.reverted, changed: checked.changed, cost_usd: Math.round((j.cost + w.cost) * 100) / 100,
  };
}

// options.wait: stay alive for a job due within five minutes (the default). Tests with
// their own clock pass false.
function drain(env, now = () => Date.now(), options = {}) {
  const wait = options.wait !== false;
  const dir = dataDir(env);
  const release = queue.lock(dir, 'drain');
  if (!release) return { ran: 0, reason: 'another drainer is running' };
  let ran = 0;
  try {
    for (;;) {
      if (setting(dir, '', 'background', (v) => v === 'on' || v === 'paused') === 'paused') return { ran, reason: 'paused' };
      queue.reclaim(dir, now());
      if (queue.finishedSince(dir, now() - 3600 * 1000) >= num(dir, 'max_jobs_per_hour', 6)) return { ran, reason: 'hourly cap' };
      const due = queue.ready(dir, now());
      if (due.length === 0) {
        const next = queue.list(dir, 'pending').map((j) => Date.parse(j.ready_at)).filter(Number.isFinite).sort((a, b) => a - b)[0];
        if (next === undefined || !wait || next - now() > WAIT_FOR_NEXT_MS) return { ran, reason: 'queue empty' };
        sleep(next - now() + 1000);
        continue;
      }
      const job = queue.claim(dir, due[0], now());
      if (!job) continue;
      log(dir, `start ${job.skill} ${job.reason} ${job.file}`);
      try {
        const result = runJob(dir, job, env);
        queue.finish(dir, job, result, now());
        if (result.skipped) {
          log(dir, `skip ${job.skill}: ${result.skipped}`);
        } else {
          ran += 1;
          const extra = result.reverted.length ? ` · guard put back ${result.reverted.map((r) => `${path.basename(r.file)} (${r.why})`).join(', ')}` : '';
          summary.append(dir, { skill: job.skill, reason: result.reason, kind: kindOf(result.footer, result.reverted), text: `${result.footer}${extra}` });
          log(dir, `done ${job.skill}: ${result.footer} ($${result.cost_usd})`);
        }
      } catch (err) {
        const r = queue.retry(dir, job, err.message, now());
        log(dir, `error ${job.skill}: ${err.message} → ${r.state}`);
        if (r.state === 'failed') {
          summary.append(dir, { skill: job.skill, reason: job.reason, kind: 'failed', text: `⚠️ not scored after ${queue.MAX_ATTEMPTS} tries: ${err.message}` });
        }
      }
    }
  } finally {
    release();
  }
}

if (require.main === module) {
  const env = { ...process.env, SKILL_COACH_BG: '1' };
  try {
    const r = drain(env);
    log(dataDir(env), `drainer exit: ran ${r.ran}, ${r.reason}`);
  } catch (err) {
    log(dataDir(env), `drainer crashed: ${err.stack || err.message}`);
  }
}

module.exports = { drain, runJob, runClaude, kindOf };
