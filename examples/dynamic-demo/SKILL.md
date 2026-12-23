---
name: dynamic-demo
description: 'Demonstrates Dynamic skills on this machine: Python at {{tool:python|python}}, workspace {{workspace}}.'
whenToUse: 'When the user asks to test Dynamic skills, inspect local toolchain paths, or see a worked placeholder example.'
---

# Dynamic demo skill

This skill is rendered by the **Dynamic skills** plugin. The values below were
resolved from this machine and this session's workspace, not copied from the
skill package.

## Session and machine

- Workspace (`workspace`): `{{workspace}}`
- Project root (`project`): `{{project}}`
- Skill directory (`skillDir`): `{{skillDir}}`
- Platform: `{{os}}` (`{{platform}}` / `{{arch}}`)
- Home directory: `{{home}}`
- DSH home: `{{dshHome}}`

## Local toolchains

- Python: `{{tool:python|not found on this machine}}`
- Node: `{{tool:node|not found on this machine}}`
- Git: `{{tool:git|not found on this machine}}`
- Windows profile (environment variable `USERPROFILE`): `{{env:USERPROFILE|not set}}`

{{#if:os=Windows}}
You are on Windows. Prefer backslash-separated paths like `{{skillDir}}\references\notes.md`
and quote executable paths containing spaces when writing shell commands.
{{else}}
You are not on Windows. Prefer forward-slash paths like `{{skillDir}}/references/notes.md`
and quote executable paths containing spaces when writing shell commands.
{{/if}}

## Custom bindings and probes

Try adding a binding in **Settings → Dynamic skills**, for example:

- `toolchain` → kind `path`, value `D:\Tools\arm-gcc` → `{{path:toolchain|not configured}}`
- `git-head` → kind `probe`, value `git`, args `rev-parse --short HEAD` → `{{probe:git-head|not configured}}`
- `greeting` → kind `text`, value `hello` → `{{greeting|not configured}}`

The expressions above take effect from the next skill load or model step; no
restart is needed.

## Escaping

Write `\\{{tool:python}}` when you want the literal text `\{{tool:python}}` in the
rendered skill (for example, when documenting the syntax). This paragraph
contains one escaped example: \{{tool:python}}.

## What to tell the user

Report the resolved workspace, Python path, platform, and which custom bindings
resolved or fell back. If anything still shows a raw `\{{...}}` placeholder,
mention that it is unresolved and can be configured under **Settings → Dynamic
skills**.
