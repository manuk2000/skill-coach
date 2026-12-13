---
name: enable
description: >
  Turn skill-coach on for one connected skill, or for all of them. Connected skills
  start disabled: their runs are recorded but never scored or changed until the user
  enables them here. Use when the user runs /skill-coach:enable or asks to turn on,
  start or resume skill-coach for a skill. Without a name it lists the connected
  skills and whether each is enabled.
argument-hint: "[skill | all]"
---

# enable

- `plugin_root` = this skill's base directory, two levels up.
- `config` = `~/.claude/self-improvement/config.json` (expand `~`).
- `list` = the output of `node <plugin_root>/scripts/connect-plan.js --list --cwd <the current folder>`;
  its skills with `connected: true` are the connected ones, each with its `mode`.

## 1. No name given

Show the connected skills as a short table — skill, where it lives, mode, runs
recorded. Ask *"Which skill should I enable?"* with up to four disabled ones as
options, most used first (the user can type another name, or `all`). Stop until the
user picks. No connected skill → say so, point to `/skill-coach:connect`, and stop.

## 2. Check the name

A name other than `all` must be a connected skill in `list`. If it is not, say it is
not connected to skill-coach, point to `/skill-coach:connect <skill>`, and stop.

## 3. Write the setting

Create `config` as
`{"defaults":{"mode":"disabled","text_auto":"on","logic_auto":"on","score_after_run":"on"},"skills":{}}`
with the Write tool if it does not exist. Read it, then with the Edit tool:

- one skill → set `"mode": "enabled"` in its entry under `skills`; create the entry
  if needed and keep its other keys.
- `all` → set `defaults.mode` to `"enabled"` and remove `mode` from every entry under
  `skills`, so every connected skill follows the default — skills connected later too.

Change nothing else.

## 4. Confirm

Say in one line, naming only what is true:

- one skill → *"skill-coach is enabled for `<skill>` from its next run: a run with
  trouble is scored in the background and may change the skill; results appear in
  `/skill-coach:analyze`. `/skill-coach:disable <skill>` turns it off."*
- `all` → *"skill-coach is enabled for every connected skill, and for skills you
  connect later. Runs are scored in the background; results appear in
  `/skill-coach:analyze`. `/skill-coach:disable <skill>` turns one off."*
