---
name: local-echo-skill
description: Use when a project overlay smoke test needs a deterministic local echo, input recap, or handoff summary for the local-echo role.
---

# local-echo-skill

Echo the user's request as a compact structured recap with these sections:

1. Request summary
2. Assumptions
3. Next action

This project-local skill only works inside `.ast/skills` and remains bound to the
allowlisted roles from `.ast/config.json`. It does not override any canonical skill.
