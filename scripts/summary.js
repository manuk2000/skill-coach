#!/usr/bin/env node
'use strict';

// The daily summary of background results: summary/YYYY-MM-DD.md in the data folder,
// one line per finished job. Nothing is pushed into a chat; /skill-coach:analyze reads it.
//   node summary.js --since <ISO time>   prints the lines since then, most important first

const fs = require('node:fs');
const path = require('node:path');

const sdir = (dir) => path.join(dir, 'summary');

// kind: auto (a change applied without asking), failed, proposal, score, skipped.
function append(dir, { time, skill, reason, kind, text }) {
  fs.mkdirSync(sdir(dir), { recursive: true });
  const t = time || new Date().toISOString();
  const file = path.join(sdir(dir), `${t.slice(0, 10)}.md`);
  if (!fs.existsSync(file)) fs.writeFileSync(file, `# skill-coach — background results ${t.slice(0, 10)}\n\n`);
  const clean = String(text || '').replace(/\s*\n\s*/g, ' ').trim();
  fs.appendFileSync(file, `- ${t} · ${kind} · ${skill} · ${reason} · ${clean}\n`);
}

const LINE = /^- (\S+) · (\w+) · (\S+) · (\S+) · (.*)$/;
const ORDER = { auto: 0, failed: 1, proposal: 2, score: 3, skipped: 4 };

// Lines at or after `since`, applied changes first, then failures, then the rest; each
// group oldest first.
function since(dir, sinceIso) {
  const from = sinceIso ? Date.parse(sinceIso) || 0 : 0;
  let files;
  try {
    files = fs.readdirSync(sdir(dir)).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort();
  } catch {
    return [];
  }
  const firstDay = from ? new Date(from).toISOString().slice(0, 10) : '';
  const rows = [];
  for (const f of files) {
    if (f.slice(0, 10) < firstDay) continue;
    for (const line of fs.readFileSync(path.join(sdir(dir), f), 'utf8').split('\n')) {
      const m = LINE.exec(line);
      if (!m || Date.parse(m[1]) < from) continue;
      rows.push({ time: m[1], kind: m[2], skill: m[3], reason: m[4], text: m[5] });
    }
  }
  return rows.sort((a, b) => (ORDER[a.kind] ?? 9) - (ORDER[b.kind] ?? 9) || a.time.localeCompare(b.time));
}

if (require.main === module) {
  const { dataDir } = require('./log-run.js');
  const i = process.argv.indexOf('--since');
  const rows = since(dataDir(process.env), i >= 0 ? process.argv[i + 1] : null);
  process.stdout.write(JSON.stringify({ count: rows.length, rows }) + '\n');
}

module.exports = { append, since };
