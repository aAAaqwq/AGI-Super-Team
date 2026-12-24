# Project Overlay Example (`examples/project-overlay`)

A minimal workspace `.ast/` overlay demonstrating DIY local role and skill support
without changing canonical AGI files.

- `.ast/config.json` selects the overlay and binds only `project:local-echo-skill`
  to the allowlisted roles (`ceo` and `project:local-echo`).
- `.ast/roles/local-echo/` is a project-local role (`IDENTITY`, `SOUL`, `MEMORY`,
  `TOOLS` plus optional `role.json`); its effective id is `project:local-echo`.
- `.ast/skills/local-echo-skill/SKILL.md` is a compliant local skill; its effective
  id is `project:local-echo-skill` and its content hash is tracked in the manifest.

Inspect it with:

```bash
ast skills list --workspace examples/project-overlay --json
ast doctor --workspace examples/project-overlay --json
ast run "梳理内部技术文档结构并给出技术方案" --workspace examples/project-overlay --mock --runs-dir /tmp/ast-runs
```

Canonical ids cannot be shadowed; `.ast/` can only add namespaced roles/skills and
tighten (never widen) canonical policy.
