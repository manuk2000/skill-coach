'use strict';

// Decides, without a model, whether one finished run of a connected skill is worth
// scoring, and why. It is the trouble test run-end used to do in the chat, now run by the
// background hooks on the facts block of read-run.js.

const fs = require('node:fs');
const path = require('node:path');
const { setting, largeResultKb } = require('./log-run.js');

const SPOT_CHECK_EVERY = 10;
const MAX_TOOL_CALLS = 20;
const REASONS = ['analyze', 'correction', 'trouble', 'request', 'cost', 'spot-check'];

// Explicit asks to change the skill. A script cannot see a step the run improvised; the
// judge looks for those on every run it scores for another reason.
const REQUESTS = [
  /\badd (this|that|it|these)\b[^.!?\n]{0,60}\bskill\b/i,
  /\b(put|write|save|keep) (this|that|it)\b[^.!?\n]{0,30}\b(in|into|to) (the|this|your) skill\b/i,
  /\b(every time|each time|from now on|always do this)\b/i,
  /\bremember (to|that)\b/i,
];

function isRequest(text) {
  return REQUESTS.some((r) => r.test(String(text || '')));
}

// One sentence when the run's biggest result is at or over the limit: the main run first
// (its biggest result, or an over-limit error), then a subagent's biggest result.
function costNote(skill, facts, limitKb) {
  const head = `skill-coach: cost check due for ${skill} — `;
  const tail = '; score this run.';
  const results = facts.results || {};
  const top = results.largest && results.largest[0];
  if (top && top.kb >= limitKb) return `${head}largest result ${Math.round(top.kb)} KB from ${top.tool || 'a tool'} (main)${tail}`;
  if (results.oversize_errors > 0) return `${head}a result was over the tool's size limit (main)${tail}`;
  let big = null;
  for (const sub of facts.subagents || []) {
    if (sub.largest_kb >= limitKb && (!big || sub.largest_kb > big.largest_kb)) big = sub;
  }
  if (big) return `${head}largest result ${Math.round(big.largest_kb)} KB from ${big.largest_tool || 'a tool'} (subagent)${tail}`;
  return null;
}

// The lines of a skill's `## Self-improvement` section after the line ending `not here.`:
// the evidence the skill asks the judge to look at. Empty when there is none.
function handOver(skillMdText) {
  const lines = String(skillMdText || '').split(/\r?\n/);
  const at = lines.findIndex((l) => /^##\s+Self-improvement\b/.test(l));
  if (at < 0) return '';
  let i = at + 1;
  while (i < lines.length && !/^##\s/.test(lines[i]) && !lines[i].trimEnd().endsWith('not here.')) i++;
  if (i >= lines.length || /^##\s/.test(lines[i])) return '';
  const out = [];
  for (let j = i + 1; j < lines.length && !/^##\s/.test(lines[j]); j++) out.push(lines[j]);
  return out.join('\n').trim();
}

// The Scores rows of a notes file whose session column is this session's first 8
// characters: `{ reason, fix }` each, in file order.
function scoredInSession(notesText, session) {
  const s8 = String(session || '').slice(0, 8);
  if (!s8) return [];
  const rows = [];
  for (const line of String(notesText || '').split('\n')) {
    const cells = line.split('|').map((c) => c.trim());
    if (cells.length < 8 || cells[2] !== s8) continue;
    rows.push({ reason: cells[3], fix: cells[6] && cells[6] !== '—' ? cells[6] : 'none' });
  }
  return rows;
}

function readNotes(dir, skill) {
  try {
    return fs.readFileSync(path.join(dir, 'notes', `${skill}.md`), 'utf8');
  } catch {
    return '';
  }
}

// facts: read-run.js output for the run. row: its ledger line. dir: the data folder.
// options.analyze: the user asked for it. Returns { reason, cost_note, request_seen,
// replaces } when the run should be scored, else { reason: null, skip }.
function triage(facts, row, dir, options = {}) {
  const skill = row.skill;
  if (!facts || !facts.found) return { reason: null, skip: 'run not found' };
  const messages = facts.user_messages || [];
  const corrected = (facts.rejections || []).length > 0 || messages.some((m) => m.likely_correction);
  const requestSeen = isRequest(facts.started_by) || messages.some((m) => !m.answer_to_question && isRequest(m.text));
  const trouble = (facts.tool_errors || []).length > 0 || (facts.tool_calls || 0) > MAX_TOOL_CALLS;
  const note = costNote(skill, facts, largeResultKb(dir, skill));
  const spot = Number.isInteger(row.n) && row.n % SPOT_CHECK_EVERY === 0;

  const hits = {
    analyze: !!options.analyze, correction: corrected, trouble, request: requestSeen, cost: !!note, 'spot-check': spot,
  };
  const reason = REASONS.find((r) => hits[r]) || null;
  if (!reason) return { reason: null, skip: 'nothing to score' };

  const after = setting(dir, skill, 'score_after_run', (v) => v === 'on' || v === 'off') || 'on';
  if (after === 'off' && reason !== 'analyze') return { reason: null, skip: 'score_after_run is off' };

  // Already scored in this session: a correction replaces that scoring, a request adds
  // its own row, anything else (analyze included) is skipped.
  const earlier = scoredInSession(readNotes(dir, skill), row.session);
  let replaces = null;
  if (earlier.length > 0 && reason === 'analyze') return { reason: null, skip: 'already scored in this session' };
  if (earlier.length > 0) {
    if (reason === 'correction') replaces = earlier[earlier.length - 1].fix;
    else if (!requestSeen) return { reason: null, skip: 'already scored in this session' };
  }
  return { reason, cost_note: note, request_seen: requestSeen, replaces };
}

module.exports = { triage, isRequest, costNote, handOver, scoredInSession, REASONS, SPOT_CHECK_EVERY };
