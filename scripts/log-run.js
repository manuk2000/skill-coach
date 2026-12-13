#!/usr/bin/env node
'use strict';

// Hook script: records one ledger line per skill run, at zero AI cost.
//   node log-run.js tool    — PreToolUse on the Skill tool
//   node log-run.js typed   — UserPromptSubmit (only prompts starting with "/")
// It must never get in the way of a skill: it always exits 0 and prints nothing. Scoring
// happens later, in the background (queue-runs.js and bg-worker.js), never in the chat.
// Inside skill-coach's own background process (SKILL_COACH_BG=1) it records nothing.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const DEFAULT_LARGE_RESULT_KB = 40;

function dataDir(env) {
  if (env.SKILL_COACH_DATA) return env.SKILL_COACH_DATA;
  return path.join(env.HOME || os.homedir(), '.claude', 'self-improvement');
}

function exists(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function skillFromEvent(mode, event, cwd, home) {
  if (mode === 'tool') {
    const skill = event.tool_input && event.tool_input.skill;
    return typeof skill === 'string' && skill ? skill : null;
  }
  const match = /^\/([A-Za-z0-9_.:-]+)/.exec(String(event.prompt || '').trimStart());
  if (!match) return null;
  const name = match[1];
  if (name.includes(':')) return name;
  const candidates = [
    path.join(home, '.claude', 'skills', name, 'SKILL.md'),
    path.join(home, '.claude', 'commands', `${name}.md`),
    path.join(cwd, '.claude', 'skills', name, 'SKILL.md'),
    path.join(cwd, '.claude', 'commands', `${name}.md`),
  ];
  return candidates.some(exists) ? name : null;
}

// The frontmatter's lines and the index of its closing line, or null. Shared with
// connect-plan.js so "connected" means the same thing to both.
function frontmatter(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  if (!/^---\s*$/.test(lines[0])) return null;
  const end = lines.findIndex((l, i) => i > 0 && /^---\s*$/.test(l));
  return end < 0 ? null : { lines, end };
}

function isConnected(skill, cwd, home) {
  if (!skill || skill.includes(':')) return false;
  for (const root of [home, cwd]) {
    try {
      const fm = frontmatter(fs.readFileSync(path.join(root, '.claude', 'skills', skill, 'SKILL.md'), 'utf8'));
      if (fm && fm.lines.slice(1, fm.end).some((line) => line.startsWith('skill-coach:'))) return true;
    } catch {
      // Not in this folder.
    }
  }
  return false;
}

function countRuns(ledgerPath, skill) {
  let text;
  try {
    text = fs.readFileSync(ledgerPath, 'utf8');
  } catch {
    return 0;
  }
  let n = 0;
  for (const line of text.split('\n')) {
    try {
      const row = JSON.parse(line);
      if (row && row.type === 'run' && row.skill === skill) n += 1;
    } catch {
      // A broken line counts as nothing.
    }
  }
  return n;
}

// A setting for one skill from config.json: its own entry, else the defaults; undefined
// when neither has a value that `valid` accepts or the file cannot be read.
function setting(dir, skill, key, valid) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    const own = config.skills && config.skills[skill];
    return [own && own[key], config.defaults && config.defaults[key]].find(valid);
  } catch {
    return undefined;
  }
}

// The size, in KB, from which one tool result starts a cost check: the skill's own
// setting, else the default for all skills, else 40.
function largeResultKb(dir, skill) {
  const value = setting(dir, skill, 'large_result_kb', (v) => Number.isFinite(v) && v > 0);
  return value === undefined ? DEFAULT_LARGE_RESULT_KB : value;
}

// The tools whose results never start a cost check for this skill (the judge adds a tool
// here when it rules its large result unavoidable).
function largeResultIgnore(dir, skill) {
  const list = setting(dir, skill, 'large_result_ignore', Array.isArray);
  return list ? list.filter((t) => typeof t === 'string' && t) : [];
}

// Whether skill-coach works on this skill: its own `mode`, else the default, else
// "disabled". A disabled skill's runs are recorded but never scored, until the user
// enables it.
function skillMode(dir, skill) {
  return setting(dir, skill, 'mode', (v) => v === 'enabled' || v === 'disabled') || 'disabled';
}

function transcriptFor(event) {
  const t = event.transcript_path || null;
  if (t && event.agent_id && event.session_id) {
    return path.join(path.dirname(t), event.session_id, 'subagents', `agent-${event.agent_id}.jsonl`);
  }
  return t;
}

function main(mode, stdinText, env, now) {
  const nothing = { line: null, output: null };
  if (env.SKILL_COACH_BG === '1') return nothing;
  try {
    const event = JSON.parse(stdinText);
    if (!event || typeof event !== 'object' || Array.isArray(event)) return nothing;
    const home = env.HOME || os.homedir();
    const cwd = event.cwd || process.cwd();
    const skill = skillFromEvent(mode, event, cwd, home);
    if (!skill) return nothing;

    const dir = dataDir(env);
    const ledger = path.join(dir, 'ledger.jsonl');
    const n = countRuns(ledger, skill) + 1;
    const line = {
      type: 'run',
      time: now.toISOString(),
      session: event.session_id || null,
      transcript: transcriptFor(event),
      cwd,
      skill,
      via: mode === 'typed' ? 'typed' : 'tool',
      n,
    };
    if (event.agent_id) line.agent = event.agent_id;
    if (mode === 'tool' && typeof event.tool_use_id === 'string' && event.tool_use_id) line.tool_use_id = event.tool_use_id;

    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(ledger, JSON.stringify(line) + '\n');

    const output = null;
    return { line, output };
  } catch {
    return nothing;
  }
}

if (require.main === module) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => {
    const { output } = main(process.argv[2], input, process.env, new Date());
    if (output) process.stdout.write(output);
    process.exitCode = 0;
  });
}

module.exports = {
  dataDir, skillFromEvent, frontmatter, isConnected, countRuns, setting, largeResultKb, largeResultIgnore, skillMode, transcriptFor, main,
};
