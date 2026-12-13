---
name: run-end
description: >
  Retired in skill-coach 0.4: runs are now scored in the background. Only a skill
  connected by an older version still calls it; it does nothing. Never invoke it
  yourself.
---

# run-end (retired)

skill-coach now scores runs in the background, so there is nothing to do here. Do not
print anything about skill-coach; carry on with the conversation.

The skill that called this still has the old sentence in its `## Self-improvement`
section. `/skill-coach:connect <skill>` updates it, after which this is never called.
