'use strict';

// Fences the unattended worker. Before it runs, the guard copies every watched file (all
// skills, plus the user's own Claude settings and instructions). After it ran, any change
// outside the allowed folders is put back, and a changed skill file inside them is put
// back when it lost its frontmatter or its skill-coach block, or gained a line that looks
// like an injected instruction (a URL, a download, "ignore previous instructions").

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { frontmatter } = require('./log-run.js');

const MAX_FILE_BYTES = 1024 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'graphify-out', '__pycache__']);
const SUSPICIOUS = [
  /https?:\/\//i,
  /\b(curl|wget)\b/i,
  /\bignore (all |any )?(the )?(previous|prior|above) (instructions|rules)\b/i,
  /\bdisregard\b[^.\n]{0,40}\binstructions\b/i,
  /\brm\s+-rf?\b/i,
  /\bbase64\s+(-d|--decode)\b/i,
];

// The files and folders the guard watches.
function watchList(home, extraRoots = []) {
  const c = path.join(home, '.claude');
  return [
    path.join(c, 'skills'), path.join(c, 'agents'), path.join(c, 'commands'), path.join(c, 'hooks'),
    path.join(c, 'CLAUDE.md'), path.join(c, 'settings.json'), path.join(c, 'settings.local.json'),
    ...extraRoots,
  ];
}

function walk(target, out) {
  let st;
  try {
    st = fs.lstatSync(target);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    if (SKIP_DIRS.has(path.basename(target))) return;
    for (const name of fs.readdirSync(target)) walk(path.join(target, name), out);
  } else if (st.isFile() && st.size <= MAX_FILE_BYTES) {
    out.set(target, fs.readFileSync(target));
  }
}

function snapshot(list) {
  const files = new Map();
  for (const target of list) walk(target, files);
  return { list, files };
}

const inside = (file, dirs) => dirs.some((d) => d && (file === d || file.startsWith(d.endsWith(path.sep) ? d : d + path.sep)));
const same = (a, b) => !!a && !!b && a.length === b.length && crypto.timingSafeEqual(a, b);

// Lines in `after` that `before` did not have.
function addedLines(before, after) {
  const old = new Set(String(before).split('\n'));
  return String(after).split('\n').filter((l) => !old.has(l));
}

const hasCoachBlock = (text) => {
  const fm = frontmatter(text);
  return !!fm && fm.lines.slice(1, fm.end).some((l) => l.startsWith('skill-coach:'));
};

// Why an allowed text change is refused, or null when it is fine.
function refuse(file, before, after) {
  if (!/\.md$/i.test(file)) return null;
  const bad = addedLines(before || '', after).find((l) => SUSPICIOUS.some((r) => r.test(l)));
  if (bad) return `a new line looks like an injected instruction: «${bad.trim().slice(0, 80)}»`;
  if (path.basename(file) === 'SKILL.md' && before) {
    if (frontmatter(before) && !frontmatter(after)) return 'the frontmatter was broken';
    if (hasCoachBlock(before) && !hasCoachBlock(after)) return 'the skill-coach block was removed from the frontmatter';
  }
  return null;
}

function restore(file, content) {
  if (content === undefined) {
    fs.rmSync(file, { force: true });
  } else {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

// Compares a new snapshot with `before`, puts back what may not change, and reports.
function enforce(before, allowedDirs) {
  const after = snapshot(before.list).files;
  const changed = [];
  const reverted = [];
  for (const file of new Set([...before.files.keys(), ...after.keys()])) {
    const old = before.files.get(file);
    const now = after.get(file);
    if (same(old, now)) continue;
    if (!inside(file, allowedDirs)) {
      restore(file, old);
      reverted.push({ file, why: 'outside the folders this job may change' });
      continue;
    }
    const why = now === undefined ? null : refuse(file, old && old.toString('utf8'), now.toString('utf8'));
    if (why) {
      restore(file, old);
      reverted.push({ file, why });
    } else {
      changed.push(file);
    }
  }
  return { changed, reverted };
}

module.exports = { watchList, snapshot, enforce, refuse, addedLines, SUSPICIOUS };
