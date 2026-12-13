---
name: connect
description: >
  Connect one of the user's own skills to skill-coach in one guided pass: write its
  rules file (references/rubric.md) with the rubric-builder, asking the user only
  what it cannot decide, one question at a time in plain words, turn auto-fix on
  without asking, show the
  two exact edits to its SKILL.md, apply them on a yes, log them so
  /skill-coach:undo can reverse the connect, and confirm. Use when the user runs
  /skill-coach:connect, or asks to connect, hook up or wire a skill to skill-coach.
  Without a skill name it lists the user's unconnected skills, most used first.
  A skill connected by an older version is brought up to date the same way.
argument-hint: "[skill] [--root user|project]"
---

# connect

- `plugin_root` = this skill's base directory, two levels up.
- `data_dir` = `~/.claude/self-improvement` (expand `~`).
- `plan` = `node <plugin_root>/scripts/connect-plan.js` — read-only; it prints JSON.

Nothing in the skill's `SKILL.md` changes until step 5, and only after the user says
yes. The rubric (step 2) and the config entry (step 3) are written earlier, and undo
leaves them in place.

## How to ask

Every question in this skill — picking the skill, the rubric-builder's questions,
saving the rules, the final yes — is asked the same way:

- **Only real choices.** Ask only what you cannot decide yourself: a preference that
  only the user has, or a yes before something is written. What the skill's own
  text, a default or an earlier answer settles is decided and shown, never asked.
- With the AskUserQuestion tool, **one question per call**. Wait for the answer
  before the next question. Never put two questions in one call or one message.
- In plain words: one short sentence, no rubric or plugin terms (unit, must-not,
  rubric, logic, hook), and an example when it helps.
- The suggested answer is the first option, its label ending in `(Recommended)`.
  The family question is the one exception: no option is marked. Every option gets a
  one-line description of what choosing it does. A header has at most 12 characters.
- When the tool is not available, ask the same question as plain text, one per
  message, and stop until the user answers.

## 0. No skill named

Run `<plan> --list --cwd <the current folder>`. Show the unconnected skills as a short
table — skill, where it lives, runs recorded — most used first. Then ask *"Which skill
should I connect?"* with the four most used as options (the user can type any other
name). Stop here until the user picks.

## 1. Find and check

Run `<plan> --skill <name> --cwd <the current folder>` (add `--root user|project` if
the user gave one).

- `ok: false` → say the `reason` in one line and stop.
- `state: "connected"` and `shared_candidates` is empty → say it is already connected and
  up to date, whether its rubric exists, and stop.
- `state: "upgrade"`, or `state: "connected"` with `shared_candidates` → it is already
  connected, but its pointer sentence is out of date or it could join a family. Ask
  about the family below, then follow "Upgrade a connected skill" and not steps 2–4.
- `state: "not-connected"` → ask about the family below, then continue with step 2.
- `warning` present → say it once (a project skill's change shows in git).

## Family

`shared_candidates` lists folders holding files this skill reads that at least one
other skill reads too (home, Claude Code's own config folders, secret-like folders, hidden
folders such as `~/.ssh` and system folders such as `/etc` are never listed). Notes stay per skill: the judge reads every member's notes, and
facts that two or more members use live once, in `.md` files of the shared folder.
Ask it once, now, and pass the answer as `--shared '<folder>'` (single quotes, so `~`
stays as written) on every `<plan>` run from here on.

- **None** → no family; ask nothing and pass no `--shared`.
- **One or more** → always one question, asked as in "How to ask" but with no option
  marked `(Recommended)`: *"Do these skills share a folder for facts?"* — header
  `Family`, one option per folder (its description: the skills that read files there
  form one family, and skill-coach may write `.md` files in it), then `No family`:
  nothing is added. A typed folder is used as typed. Never decide it for the user —
  the folder is only a guess from paths the skills mention.

## 2. Rules first

The skill's `SKILL.md` must never point at a rules file that does not exist.

- `rubric.exists` is true → keep it. The useful lines of the current
  `## Self-improvement` section (`existingSection`) become the hand-over line, as
  `Hand over: <them>`, or `Hand over: —` when there are none; the preview shows it.
- `rubric.exists` is false:
  1. Call the subagent `skill-coach:rubric-builder` with `skill_dir` (the folder of
     `file`) and `plugin_root`.
  2. `## Questions` is `none` → go to 5. Otherwise say in one line: *"I set most of
     the rules from `<skill>` itself. <n> question(s) only you can answer, one at a
     time."*
  3. Ask its `## Questions` in order, one per call: the question is `ask` followed by
     `For example: <example>`; the header is the text after `Q<n> · `; the options
     are `suggested` (label + `(Recommended)`, its meaning as the description) and
     each `other`. Do not show the draft yet.
  4. Every answer was the suggested one → keep the draft. Any other answer → call the
     rubric-builder again with `answers`: each question's `ask` with the user's
     answer in their words. Ask any new question it returns the same way.
  5. Show its `## Decided for you` first, under the heading *"Decided from your
     skill — type a change if one is wrong"*; then the draft; then its
     `## Problems in the skill` under the heading *"Not part of the rules — problems
     in the skill itself"* (leave it out when it says none).
     Ask *"Save these rules for `<skill>`?"* — `Save them (Recommended)`: writes
     `references/rubric.md`, the skill itself is not changed yet; `Stop here`:
     nothing is written. A typed answer is a change: call the rubric-builder again
     with it, show the new draft, and ask again.
  6. Saved → Write the draft to `rubric.path`. Stopped → stop; nothing has been
     changed.

The hand-over line is the rubric-builder's `Hand over:` line as it is. Only when it
asked the evidence question: `Nothing extra` → `Hand over: —`; a typed answer →
`Hand over: <the user's words>`.

## 3. Auto-fix

Do not ask it — the user's standing answer is yes. If `<data_dir>/config.json` has
no `logic_auto` for this skill, add `"logic_auto"` set to `defaults.logic_auto`
(`on` unless the user changed the default) to the skill's entry under `skills` with
the Edit tool, keeping any other keys that entry already has. Say it in one line:
*"Auto-fix is on: when a run goes wrong, skill-coach fixes the skill by itself and
`/skill-coach:undo` reverses it."* A value the skill already has is kept.
Create the file as
`{"defaults":{"mode":"disabled","text_auto":"on","logic_auto":"on","score_after_run":"on"},"skills":{}}`
first if it does not exist. Never write `mode`: only `/skill-coach:enable` and
`/skill-coach:disable` change it.

## 4. Preview

Write the agreed hand-over line to `<data_dir>/tmp/hand-over.txt` with the Write tool,
then run `<plan>` again with the same `--cwd`/`--root` (and `--shared`, when the user
chose a family) plus `--hand-over-file <data_dir>/tmp/hand-over.txt`. Never pass the line as a shell
argument — backticks and `$` in it would be expanded. Show every edit in `edits`
exactly as before → after: first the frontmatter (with its `shared:` line when there is
a family), then the `## Self-improvement` section. `sectionMode` says whether the section replaces an old one, is added at the
end, or is `keep` (it already matches, so only the frontmatter changes). Then ask
*"Make these <2 or 1> changes to `<skill>`'s SKILL.md?"* — header `Connect`; options
`Yes, connect it (Recommended)`: applies the changes shown above, `/skill-coach:undo`
reverses them; `No, stop here`: the skill stays as it is and the saved rules stay.
No yes → stop.

## 5. Apply

1. Append one entry to `<data_dir>/changes.md` in the worker's format (see
   `<plugin_root>/agents/worker.md`, Formats), with status `started`, kind `connect`,
   and each edit as a numbered pair (`before 1:`/`after 1:`, `before 2:`/`after 2:` —
   one pair when `sectionMode` is `keep`, or when an upgrade has one edit). Create the file with its title and anchor
   first if it does not exist.
2. Read `file` with the Read tool now — the Edit tool needs it, and it catches a file
   that changed since the preview.
3. Apply the edits in order with the Edit tool, using `old_string` and `new_string`
   exactly as printed — never retype or reflow them.
4. All succeeded → set the entry to `done`. One failed → Edit any applied pair back
   (`after` → `before`), set the entry to `undone` with `- failed: <why>`, and stop.

## 6. Confirm

Run `<plan>` once more with the same `--cwd` and `--root` (and `--shared`). Both `state: "connected"`
and `hookConnected: true` are required. If either is missing, say the skill did not
connect and point to `/skill-coach:undo <change id>`. Otherwise read the skill's `mode`
(its own entry in `config.json`, else `defaults`, else `disabled`) and say in one
line:

- `enabled` → *"Connected `<skill>`. Every run is recorded; a run with trouble is
  scored in the background, with results in `/skill-coach:analyze`. Undo with `/skill-coach:undo <change id>`."*
- otherwise → *"Connected `<skill>`, disabled for now: its runs are recorded, never
  scored or changed. Turn it on with `/skill-coach:enable <skill>`. Undo with
  `/skill-coach:undo <change id>`."* Never offer to enable it: that is the user's call.

## Upgrade a connected skill

The skill's rules, its hand-over line and its auto-fix setting stay as they are; steps 2
and 3 are skipped.

1. Run `<plan>` again with the same `--cwd`/`--root` plus `--shared '<folder>'` when the
   user chose a family. `state: "connected"` → nothing to change; say so and stop.
2. `state: "upgrade"` → say in one line what changes, naming only what is true: *"The
   sentence about skill-coach in `<skill>` now says its runs are scored in the
   background, so the skill does nothing for it during a run"* and/or *"`<skill>` joins
   the family `<folder>`"*. Show every
   edit in `edits` exactly as before → after (the `shared:` line in the frontmatter comes
   first, then the pointer sentence). Ask *"Make these <1 or 2> changes to `<skill>`'s
   SKILL.md?"* — header `Upgrade`; options `Yes, update it (Recommended)`: applies the
   changes shown above, `/skill-coach:undo` reverses them; `No, stop here`: the skill
   stays as it is. No yes → stop.
3. Apply and confirm as in steps 5 and 6: one `connect` entry in `changes.md` with one
   numbered pair per edit, then the same checks. Say *"Updated `<skill>`. Undo with
   `/skill-coach:undo <change id>`."*

## Rules

- One question at a time, as in "How to ask" — never a list of questions in one
  message.
- Never write a skill file except through the planned edits: two for a connect, one or
  two for an upgrade.
- Never connect a plugin's skill; the planner refuses them.
- Never invent a rubric: either the user approves the rubric-builder's draft, or the
  skill already has one.
