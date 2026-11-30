---
name: disable
description: >
  Turn skill-coach off for one connected skill, or for all of them. A disabled
  skill's runs are still recorded, but it is never scored or changed until the user
  runs /skill-coach:enable. Use when the user runs /skill-coach:disable or asks to
  turn off, stop, pause or mute skill-coach for a skill. Without a name it lists the
  connected skills and whether each is enabled.
argument-hint: "[skill | all]"
---

# disable

- `plugin_root` = this skill's base directory, two levels up.
- `config` = `~/.claude/self-improvement/config.json` (expand `~`).
- `list` = the output of `node <plugin_root>/scripts/connect-plan.js --list --cwd <the current folder>`;
  its skills with `connected: true` are the connected ones, each with its `mode`.

## 1. No name given

Show the connected skills as a short table — skill, where it lives, mode, runs
recorded. Ask *"Which skill should I disable?"* with up to four enabled ones as
options, most used first (the user can type another name, or `all`). Stop until the
user picks. No connected skill → say so and stop.

## 2. Check the name

A name other than `all` must be a connected skill in `list`. If it is not, say it is
not connected to skill-coach, and stop.

## 3. Write the setting

Create `config` as
`{"defaults":{"mode":"disabled","text_auto":"on","logic_auto":"on","score_after_run":"on"},"skills":{}}`
with the Write tool if it does not exist. Read it, then with the Edit tool:

- one skill → set `"mode": "disabled"` in its entry under `skills`; create the entry
  if needed and keep its other keys.
- `all` → set `defaults.mode` to `"disabled"` and remove `mode` from every entry under
  `skills`, so every connected skill follows the default — skills connected later too.

Change nothing else: its notes, proposals and past changes stay, and undo still works.

## 4. Confirm

Say in one line, naming only what is true:

- one skill → *"skill-coach is disabled for `<skill>` from its next run: its runs are
  recorded, never scored or changed. `/skill-coach:enable <skill>` turns it back on."*
- `all` → *"skill-coach is disabled for every connected skill, and for skills you
  connect later. `/skill-coach:enable <skill>` turns one back on."*
