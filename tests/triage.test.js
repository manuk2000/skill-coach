const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { triage, isRequest, costNote, handOver, scoredInSession } = require('../scripts/triage.js');
const { readRun, subagentReader } = require('../scripts/read-run.js');

const SESSION = '00000000-0000-0000-0000-000000000000';
const AGENT = 'a0000000000000001';

function dataFolder(config = { defaults: { mode: 'enabled' } }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-triage-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  return dir;
}
const row = (extra = {}) => ({ type: 'run', skill: 'demo-skill', session: SESSION, n: 1, ...extra });
const facts = (extra = {}) => ({
  found: true, tool_calls: 3, tool_errors: [], rejections: [], user_messages: [], started_by: 'list the records',
  results: { largest: [{ tool: 'fetch_records', kb: 2 }], oversize_errors: 0 }, subagents: [], ...extra,
});

test('a clean run is not scored', () => {
  assert.deepEqual(triage(facts(), row(), dataFolder()), { reason: null, skip: 'nothing to score' });
});

test('a run that was not found is not scored', () => {
  assert.equal(triage({ found: false }, row(), dataFolder()).skip, 'run not found');
});

test('each reason on its own', () => {
  const dir = dataFolder();
  assert.equal(triage(facts({ user_messages: [{ text: 'no, the other one', likely_correction: true }] }), row(), dir).reason, 'correction');
  assert.equal(triage(facts({ rejections: [{ tool: 'Bash', text: '' }] }), row(), dir).reason, 'correction');
  assert.equal(triage(facts({ tool_errors: [{ tool: 'Read', text: 'ENOENT' }] }), row(), dir).reason, 'trouble');
  assert.equal(triage(facts({ tool_calls: 21 }), row(), dir).reason, 'trouble');
  assert.equal(triage(facts({ tool_calls: 20 }), row(), dir).reason, null);
  assert.equal(triage(facts({ user_messages: [{ text: 'add this to the skill please', likely_correction: false }] }), row(), dir).reason, 'request');
  assert.equal(triage(facts({ results: { largest: [{ tool: 'fetch_records', kb: 41 }], oversize_errors: 0 } }), row(), dir).reason, 'cost');
  assert.equal(triage(facts(), row({ n: 10 }), dir).reason, 'spot-check');
  assert.equal(triage(facts(), row(), dir, { analyze: true }).reason, 'analyze');
});

test('the first reason in order wins, and the cost note is kept whatever the reason', () => {
  const t = triage(facts({
    tool_errors: [{ tool: 'Read', text: 'x' }], user_messages: [{ text: 'no', likely_correction: true }],
    results: { largest: [{ tool: 'fetch_records', kb: 50 }], oversize_errors: 0 },
  }), row({ n: 10 }), dataFolder());
  assert.equal(t.reason, 'correction');
  assert.match(t.cost_note, /largest result 50 KB from fetch_records \(main\)/);
});

test('an answer to the skill\'s own question is never a request or a correction', () => {
  const t = triage(facts({ user_messages: [{ text: 'from now on, the archive', likely_correction: false, answer_to_question: true }] }), row(), dataFolder());
  assert.equal(t.reason, null);
});

test('score_after_run off skips everything but analyze', () => {
  const dir = dataFolder({ defaults: { mode: 'enabled' }, skills: { 'demo-skill': { score_after_run: 'off' } } });
  assert.equal(triage(facts({ tool_calls: 30 }), row(), dir).skip, 'score_after_run is off');
  assert.equal(triage(facts(), row(), dir, { analyze: true }).reason, 'analyze');
});

function withScores(dir, rows) {
  fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'notes', 'demo-skill.md'), [
    '# demo-skill — notes', '', '## Scores', '', '| date | session | reason | result | efficiency | fix |', '|---|---|---|---|---|---|',
    ...rows, '<!-- skill-coach:scores-end -->', '',
  ].join('\n'));
}

test('already scored in this session: skipped, a correction replaces, a request adds', () => {
  const dir = dataFolder();
  withScores(dir, ['| 2026-11-01 | 00000000 | trouble | 6 | n/a | C-20261101-001 |']);
  assert.equal(triage(facts({ tool_calls: 30 }), row({ n: 2 }), dir).skip, 'already scored in this session');
  const c = triage(facts({ user_messages: [{ text: "that's wrong", likely_correction: true }] }), row(), dir);
  assert.deepEqual([c.reason, c.replaces], ['correction', 'C-20261101-001']);
  const r = triage(facts({ tool_calls: 30, user_messages: [{ text: 'do this every time', likely_correction: false }] }), row(), dir);
  assert.deepEqual([r.reason, r.request_seen, r.replaces], ['trouble', true, null]);
  assert.equal(triage(facts({ tool_calls: 30 }), row({ session: 'ffffffff-other' }), dir).reason, 'trouble', 'another session is not this one');
  assert.equal(triage(facts(), row(), dir, { analyze: true }).skip, 'already scored in this session', 'analyze never scores twice');
});

test('scoredInSession reads the session column and a missing fix as none', () => {
  const text = '| 2026-11-01 | 00000000 | trouble | 6 | n/a | — |\n| 2026-11-01 | 11111111 | cost | 8 | 7 | C-1 |';
  assert.deepEqual(scoredInSession(text, SESSION), [{ reason: 'trouble', fix: 'none' }]);
  assert.deepEqual(scoredInSession(text, ''), []);
});

test('isRequest: explicit asks only', () => {
  for (const yes of ['add this to the skill', 'Please add that step to your skill', 'from now on use the archive', 'do it every time', 'remember to show the query', 'put this in the skill']) {
    assert.ok(isRequest(yes), yes);
  }
  for (const no of ['add a column to the table', 'remember', 'the skill worked', 'every record', 'now on page two']) {
    assert.ok(!isRequest(no), no);
  }
});

test('handOver: the lines after "not here." inside the section', () => {
  const md = ['# demo', '', '## Self-improvement', '', 'skill-coach scores this skill\'s runs in the background; do nothing for it during a run. Settings live in the skill-coach data folder,', 'not here.', '', 'Hand over: the query and the answer.', '', '## Next', 'other'].join('\n');
  assert.equal(handOver(md), 'Hand over: the query and the answer.');
  assert.equal(handOver('# demo\n\n## Self-improvement\n\nby hand, no marker\n'), '');
  assert.equal(handOver('# demo'), '');
});

// ---- cost note, ported from the run-end hook ----

const note = (text) => `skill-coach: cost check due for demo-skill — ${text}; score this run.`;
const entry = (type, content, extra = {}) => ({ type, timestamp: 't', message: { role: type, content }, ...extra });
const skillStart = () => entry('assistant', [{ type: 'tool_use', id: 's1', name: 'Skill', input: { skill: 'demo-skill' } }]);
const toolUse = (id, name, input = {}) => entry('assistant', [{ type: 'tool_use', id, name, input }]);
const toolResultOf = (id, content, isError = false) => entry('user', [{ type: 'tool_result', tool_use_id: id, is_error: isError, content }]);
const runWith = (tool, content, isError = false) => [skillStart(), toolResultOf('s1', 'loaded'), toolUse('b1', tool), toolResultOf('b1', content, isError)];
const kb = (n) => 'x'.repeat(n * 1024);
const SAVED = 'Error: result (94,299 characters across 1,017 lines) exceeds maximum allowed tokens. Output has been saved to /tmp/x.txt';

// Facts the way queue-runs.js reads them: the main transcript plus subagent transcripts beside it.
function scenario(mainEntries, subEntries = null, ignoreTools = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-cost-'));
  const transcript = path.join(home, `${SESSION}.jsonl`);
  fs.writeFileSync(transcript, mainEntries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  if (subEntries) {
    const sub = path.join(home, SESSION, 'subagents', `agent-${AGENT}.jsonl`);
    fs.mkdirSync(path.dirname(sub), { recursive: true });
    fs.writeFileSync(sub, subEntries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  }
  return readRun(fs.readFileSync(transcript, 'utf8').split('\n'), 'demo-skill', { readSubagent: subagentReader(transcript), ignoreTools });
}
const withAgent = () => [skillStart(), toolResultOf('s1', 'loaded'), toolUse('ag1', 'Agent', { description: 'fetch' }),
  { ...toolResultOf('ag1', 'report'), toolUseResult: { agentId: AGENT, resolvedModel: 'm' } }];

test('costNote gives one of three sentences, main before subagent', () => {
  const f = (largest, oversize = 0, subs = []) => ({ results: { largest, oversize_errors: oversize }, subagents: subs });
  const sub = (v, tool) => ({ largest_kb: v, largest_tool: tool });
  assert.equal(costNote('demo-skill', f([{ tool: 'Bash', kb: 49.6 }]), 40), note('largest result 50 KB from Bash (main)'));
  assert.equal(costNote('demo-skill', f([{ tool: 'Bash', kb: 2 }], 0, [sub(45, 'fetch_records')]), 40), note('largest result 45 KB from fetch_records (subagent)'));
  assert.equal(costNote('demo-skill', f([], 1), 40), note("a result was over the tool's size limit (main)"));
  assert.equal(costNote('demo-skill', f([], 1, [sub(90, 'fetch_records')]), 40), note("a result was over the tool's size limit (main)"));
  assert.equal(costNote('demo-skill', f([{ tool: 'Bash', kb: 39.9 }], 0, [sub(12, 'x'), sub(null, null)]), 40), null);
  assert.equal(costNote('demo-skill', f([{ tool: 'Bash', kb: 40 }]), 40), note('largest result 40 KB from Bash (main)'));
});

test('cost scenarios from real transcripts', () => {
  const dir = dataFolder();
  const cost = (f) => triage(f, row(), dir).cost_note || null;
  assert.equal(cost(scenario(runWith('fetch_records', kb(50)))), note('largest result 50 KB from fetch_records (main)'));
  assert.equal(cost(scenario(runWith('fetch_records', kb(2)))), null);
  assert.equal(cost(scenario(withAgent(), [toolUse('f1', 'fetch_records'), toolResultOf('f1', kb(45))])), note('largest result 45 KB from fetch_records (subagent)'));
  const saved = [skillStart(), toolResultOf('s1', 'loaded'), toolUse('b1', 'fetch_records'), entry('user', [{ type: 'tool_result', tool_use_id: 'b1', content: [{ type: 'text', text: SAVED }] }])];
  assert.equal(cost(scenario(saved)), note('largest result 92 KB from fetch_records (main)'));
  assert.equal(cost(scenario(runWith('Read', 'File content (31000 tokens) exceeds maximum allowed tokens (25000).', true))), note("a result was over the tool's size limit (main)"));
  const image = [{ type: 'image', source: { type: 'base64', data: 'A'.repeat(300000) } }];
  assert.equal(cost(scenario(runWith('Read', image))), null, 'screenshots never count');
});

test('a higher limit, or an ignored tool, silences the cost note', () => {
  const big = scenario(runWith('fetch_records', kb(50)));
  const higher = dataFolder({ defaults: { mode: 'enabled' }, skills: { 'demo-skill': { large_result_kb: 100 } } });
  assert.equal(triage(big, row(), higher).reason, null);
  const ignored = scenario(runWith('fetch_records', kb(50)), null, ['fetch_records']);
  assert.equal(triage(ignored, row(), dataFolder()).reason, null);
});
