# Dynamic skills

English | [中文](README.zh.md) · [GitHub](https://github.com/csdadd/dsh-dynamic-skills)

Dynamic skills lets a `SKILL.md` contain machine-local values without packaging
toolchains or paths into the skill bundle. At session start the plugin discovers
templated skills, resolves their descriptions for the catalog, and renders the
full body when the skill is loaded. Values come from local tool discovery, the
session workspace, environment variables, configured bindings, and optional
probe commands.

The plugin is the DSH bundle `dsh-dynamic-skills`: a Host half (skill provider,
scanner, settings RPC) and a Web Client half (the **Dynamic skills** settings
page).

## How it works

- A skill is **dynamic** when its `description`, `whenToUse`, or body contains a
  template expression such as `{{tool:python}}`. Static skills are not touched.
- `dsh-dynamic-skills` registers a skill provider named `dynamic-skills`
  for the Host's global layer and for every live Agent's own context. Agent
  presets mount DSH's filesystem skill provider in their own, nearer layer, so
  a host-global provider alone would be shadowed regardless of rank; the
  per-agent registration sits above the preset layer and is disposed with that
  Agent (and when the plugin unloads). Dynamic candidates win over the
  filesystem provider's raw copy. Static skills stay with DSH's filesystem
  skill provider.
- Discovery runs when DSH builds the session skill catalog (the first model step
  of a session). Placeholders in `description` and `whenToUse` are rendered then;
  placeholders in the body are rendered every time the skill is loaded, against
  the session's current workspace.
- Skill roots match DSH's local provider: `<project>/.dsh/skills` (rank 100,
  project root = nearest `.git` ancestor or cwd), `<project>/.agents/skills`,
  additional `customSkillDirs`, `<dshHome>/skills`, and `<agentsHome>/skills`.
  The plugin assigns dynamic ranks 90/190/290/390/490 so its copy wins for the
  same source. Dynamic skills are only emitted locally; a lookup on a non-local
  execution host is left to the host-aware providers.
- The plugin watches discovered skill roots and bundle directories. The shipped
  filesystem provider also watches the default roots, so edits usually refresh
  the catalog without a reload. The settings page has a **Refresh skills**
  action for the cases where a watcher cannot see a change.
- Bindings and scan settings are live: changing them in Settings updates the
  provider and appends a replacement catalog on the next model step. No plugin
  restart is needed.

The global and per-agent providers are re-registered on plugin reload, and
volatile config edits invalidate every registration. If the filesystem provider
is mounted in the same layer as one of these providers, DSH may log
`skill "<name>" from project-dsh ignored because a higher-priority skill already
exists` for a dynamic skill: that is the raw filesystem candidate losing to the
rendered one inside that layer, and is expected.

## Quick start

1. **Install** the bundle. Pick one method (replace `desktop` with your DSH
   profile name):

   - **GitHub Release tarball** (recommended; no build step):

     ```sh
     dsh plugin --profile desktop add https://github.com/csdadd/dsh-dynamic-skills/releases/download/v1.0.0/dsh-dynamic-skills-1.0.0.tgz
     ```

   - **From source:**

     ```sh
     git clone https://github.com/csdadd/dsh-dynamic-skills.git
     dsh plugin --profile desktop add ./dsh-dynamic-skills
     ```

   The plugin ships plain ESM JavaScript, so there is no build step. Restart
   DSH if you installed through the CLI while the app was running. For local
   development from a git checkout, use `dsh plugin --profile <name> add .`.
   An npm package is not published yet; until then use the release tarball or
   install from source.
2. Add a skill with placeholders under a scanned root, for example
   `.dsh/skills/my-skill/SKILL.md`. A complete demo is at
   `examples/dynamic-demo/SKILL.md`; copy it to your workspace's
   `.dsh/skills/dynamic-demo/SKILL.md` to try it in a session.
3. Open **Settings → Dynamic skills** (also available on the plugin's page in
   **Plugins**). Review the automatic scan results, add bindings, and save.
4. Start a new session (or wait for the next model step in this one) and invoke
   the skill with `skill` or `/dynamic-demo`. The rendered content shows real
   local paths instead of `{{...}}`.

## Template syntax

Placeholders are `{{ expression }}` (spaces inside braces are optional). A
first `|` separates a literal fallback: `{{env:TOOLCHAIN|C:\Tools\default}}`.
Fallbacks are never re-parsed. Use `\{{` when you need a literal `{{`.

### Built-in expressions

| Expression | Value |
|---|---|
| `{{workspace}}` / `{{cwd}}` | Current session workspace (absolute) |
| `{{project}}` | Nearest ancestor containing `.git`, else the workspace |
| `{{skillDir}}` | Skill directory (bundle dir; for a flat `<name>.md`, its root dir) |
| `{{skillName}}`, `{{skillPath}}` | Skill name / instruction file path |
| `{{home}}` | User home directory |
| `{{dshHome}}` | `$DSH_HOME` or `~/.dsh` |
| `{{platform}}` | `win32`, `darwin`, `linux`, … |
| `{{os}}` | `Windows`, `macOS`, or `Linux` |
| `{{arch}}` | `x64`, `arm64`, … |
| `{{hostname}}`, `{{user}}`, `{{timestamp}}` | Host name, OS user name, epoch milliseconds |
| `{{date}}`, `{{time}}`, `{{datetime}}` | Local date / time / date-time |

### Tool, path, env, and probe expressions

| Expression | Resolution |
|---|---|
| `{{tool:python}}` | Binding `python` of kind `tool`; otherwise the executable on `PATH`, then under `scanRoots`. Returns an absolute path. |
| `{{path:toolchain}}` | Binding `toolchain` of kind `path`; otherwise `toolchain` itself is expanded as a path; otherwise a file/directory named `toolchain` is searched under `scanRoots`. |
| `{{env:DSH_PROFILE}}` | Binding of kind `env`, otherwise the Host process environment. Unset or empty is unresolved. |
| `{{var:name}}` | Any explicit binding named `name`, evaluated by its kind. No auto-resolution. |
| `{{probe:git-head}}` | Explicit binding of kind `probe`; runs its command with arguments in the workspace. No auto-resolution. |
| `{{python}}` | Built-in first, then any binding named `python`, then auto-resolved as a tool. |

A value that cannot be resolved is replaced by its fallback if present;
otherwise `unresolvedMode` decides: `keep` leaves the original `{{...}}`
(default), `empty` removes it.

### Conditionals

```
{{#if:os=Windows}}
Use `{{skillDir}}\bin\tool.exe` on Windows.
{{else}}
Use `{{skillDir}}/bin/tool` elsewhere.
{{/if}}
```

- `{{#if:COND}} ... {{else}} ... {{/if}}` supports nesting; `{{else}}` is optional.
- `COND` may be a comparison (`name=value` or `name!=value`) or a truthiness
  check. `os=Windows`, `platform=win32`, `env:CI=1`, and `tool:python` are all
  valid conditions.
- Comparisons are case-insensitive after trimming. A truthy value is non-empty
  and not `false`, `0`, `no`, or `off`.
- An unresolved condition is false; condition expressions are not reported as
  unresolved bindings. Expressions in both branches are still discovered by
  auto-scan.
- A fallback on a truthiness condition (`{{#if:env:CI|off}}`) supplies the
  value used for truthiness when its left side is unresolved. Comparison
  conditions (`name=value`, `name!=value`) ignore a fallback and are false when
  their left side is unresolved.

### Bindings

Edit bindings under **Settings → Dynamic skills → Bindings**. Kinds:

| Kind | `value` | `args` | Result |
|---|---|---|---|
| `text` | Literal text (no expansion) | ignored | The literal value |
| `tool` | Tool name, absolute path, or workspace-relative path | ignored | Absolute executable path |
| `path` | Path (`~`, `%VAR%`, `${VAR}` supported; relative to workspace) | ignored | Absolute path if it exists |
| `env` | Environment variable name | ignored | The environment value (unset/empty is unresolved) |
| `probe` | Executable name or path | Arguments, one per line in the UI | Trimmed stdout of the command |

`probe` runs without a shell (`execFile`) in the session workspace with
`probeTimeoutMs`; on Windows `.cmd`/`.bat` targets are run through `cmd.exe`.
Only configure probes you trust: a skill render can execute them.

Example bindings:

- `{{path:toolchain}}` → kind `path`, value `D:\Tools\arm-gcc`
- `{{tool:arm-gcc}}` → kind `tool`, value `arm-none-eabi-gcc`
- `{{probe:git-head}}` → kind `probe`, value `git`, args `rev-parse --short HEAD`
- `{{greeting}}` → kind `text`, value `hello`

## Example skill

```markdown
---
name: toolchain-notes
description: 'Local toolchain at {{path:toolchain|not configured}}; Python {{tool:python|missing}}.'
---

# Toolchain notes

- Workspace: `{{workspace}}`
- Toolchain: `{{path:toolchain|not configured}}`
- Python: `{{tool:python|missing}}`
- Git HEAD: `{{probe:git-head|unknown}}`

{{#if:os=Windows}}
Windows instructions use `{{skillDir}}\references\windows.md`.
{{else}}
Non-Windows instructions use `{{skillDir}}/references/unix.md`.
{{/if}}
```

Invoke a demo with `/dynamic-demo` (or `skill({ name: "dynamic-demo" })`). The
demo also demonstrates escaping and fallbacks.

## The settings page

Open **Settings → Dynamic skills**, or **Plugins → Dynamic skills** (the same
section is shown on the plugin's page; a **Configure** control appears on the
bundle row when applicable).

- **Enabled** — temporarily stop shadowing dynamic skills. Static files still
  serve the original files, which is a safe way to compare raw vs. rendered
  content. Saving is revision-fenced: if settings changed elsewhere while your
  draft is dirty, the first Save warns instead of overwriting; a second Save
  overwrites, and any Host-side race is refused with the latest values reloaded.
- **Bindings** — add, edit, or remove explicit bindings. The editor warns about
  reserved built-in names and blocks invalid or duplicate names, empty or
  overlong values, and invalid probe arguments. A **Placeholder syntax** cheat
  sheet at the top of the page maps each binding kind to the expression to
  write in `SKILL.md`. After a scan, each binding shows whether it currently
  resolves and why not.
- **Auto-scan** — configure tools, extra scan roots, depth, entry/time budgets,
  and skill roots. **Scan this machine** runs the Host scanner with the current
  draft values. Results list detected tool/path/env candidates, unresolved
  references grouped by skill, warnings, and scan statistics. **Add** on a
  candidate adds a binding to the draft (save to persist).
- **Skills** — every skill found in the scanned roots, with dynamic/static and
  resolved/unresolved counts. **Preview** renders one skill with the draft
  bindings and shows each placeholder's resolved value or error, plus the
  rendered description and body. **Refresh skills** clears the provider's
  catalog cache and rescans. Scan and preview actions are disabled while the
  draft has validation errors.
- **Advanced scan settings** (inside Auto-scan) — `includeDefaultRoots`,
  `customSkillDirs`, `scanTools`, `scanRoots`, `scanDepth`, `scanMaxEntries`,
  `scanTimeoutMs`, `probeTimeoutMs`, `cacheTtlMs`, and `unresolvedMode`.

The page talks to the Host through one authenticated route:
`POST /dynamic-skills/api/rpc` with actions `scan`, `preview`, and `refresh`.
The route is only registered when the Web server is mounted; the core skill
provider still works without it.

Preview and scan default to the newest registered workspace (the scan summary
shows the resolved path), falling back to the Host's deployment default when
no workspace is registered. The session-time provider never uses this fallback:
it always renders with each session's own workspace.

## Auto-scan

Auto-scan collects candidates for:

1. Every tool in `scanTools` (defaults to `python`, `python3`, `node`, `npm`,
   `pnpm`, `git`, `uv`, `ffmpeg`).
2. Tool names referenced by skills (`{{tool:name}}` and unqualified names).
3. Path names referenced by skills (`{{path:name}}`).
4. Environment variable names referenced by skills (`{{env:NAME}}`), reported
   only as present/absent; candidates never include environment values. Resolved
   bindings and previews do show the value a placeholder actually produced,
   including an `env` binding.

Tools are resolved on `PATH` first, then by a bounded search under `scanRoots`.
Paths are checked directly first, then searched under `scanRoots`. The root
search is iterative, skips `node_modules` and `.git`, respects `scanDepth`,
`scanMaxEntries`, and a shared `scanTimeoutMs` budget, and never throws on
unreadable directories. Names that already have an explicit binding are not
offered as auto candidates.

Skills are discovered with the same roots as the provider. The scanner renders
each dynamic skill to report unresolved placeholders, and returns descriptions
and token diagnostics for the settings page. Static skills are reported exactly
as DSH's filesystem provider serves them (including escaped `\{{` text) and
carry no tokens.

## Configuration reference

Defaults are in `lib/host/schema.js`; every field is volatile and editable live.

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Serve rendered dynamic skills |
| `includeDefaultRoots` | `true` | Include project and user skill roots |
| `customSkillDirs` | `[]` | Extra skill roots (rank 290); relative to home |
| `bindings` | `[]` | Explicit bindings (`name`, `kind`, `value`, `args`, `description`) |
| `scanTools` | `python`, `python3`, `node`, `npm`, `pnpm`, `git`, `uv`, `ffmpeg` | Tools to detect beyond referenced ones |
| `scanRoots` | `[]` | Extra directories searched for tools and named paths; relative to home |
| `scanDepth` | `2` | Root-search depth (1–6) |
| `scanMaxEntries` | `2000` | Root-search entry budget (50–20000) |
| `scanTimeoutMs` | `3000` | Root-search time budget (250–30000 ms) |
| `probeTimeoutMs` | `5000` | Probe timeout (250–30000 ms) |
| `cacheTtlMs` | `30000` | Lookup/probe cache lifetime (0–600000 ms) |
| `unresolvedMode` | `keep` | `keep` or `empty` for unresolved placeholders |

`customSkillDirs` and `scanRoots` support `~`, `%VAR%`, and `${VAR}`; relative
values resolve against the user's home directory.

## Security and limitations

- **Trusted content and probes.** Skills and bindings are trusted local content.
  Placeholders are rendered into model-visible skill content (a description is
  rendered when the catalog is built; the body is rendered when the skill
  loads). `probe` bindings run commands you configure; do not add probes from
  untrusted sources. Rendering a description or body may run probes, so keep
  them fast and side-effect free.
- **Probe environment and Windows shims.** Probes inherit the Host process
  environment (which may contain provider credentials) and run as your user in
  the session workspace. On Windows, `.cmd`/`.bat` probe paths and arguments
  must not contain `"`, `%`, `!`, CR, or LF; such probes are refused because
  `cmd.exe` would expand or misquote them.
- **Settings route.** `POST /dynamic-skills/api/rpc` requires an authenticated
  DSH Web peer, returns no CORS headers, and rejects unknown actions. It can
  scan configured roots and read scanned skill files; it does not write files
  or change configuration. Writes go through the regular settings service.
- **Only local execution hosts.** A skill lookup for a non-local execution host
  is not shadowed by this plugin; its project skills are read and served by
  DSH's host-aware filesystem provider.
- **Static vs. dynamic.** Only skills containing template expressions are
  shadowed. If a skill escapes every expression, the filesystem provider serves
  it; if it contains at least one unescaped expression, the rendered copy wins.
- **Unresolved tokens stay visible by default.** Use fallbacks and the preview
  to catch them; `unresolvedMode: "empty"` removes them instead.
- **Code samples.** A literal `{{...}}` in a code fence is still processed
  unless escaped as `\{{...}}`.
- **File watching.** The plugin watches discovered roots and bundle directories
  and polls missing roots once per second. Edits that a watcher misses can be
  picked up with **Refresh skills** or by saving settings.
- **Scan scope.** Tools are found on `PATH` or under configured `scanRoots`;
  arbitrary disk-wide searching is intentionally not performed.
- **Settings page rendering** uses only host theme tokens and its own controls;
  no Harness Client package is imported at runtime.

## Development and tests

```
cd dsh-dynamic-skills
node --test test/core.test.mjs        # 37 unit tests (template, discovery, resolver, scan)
node test/client-smoke.mjs            # loads client.js in a VM; registration + initial render
node --check client.js

# Inside a DSH shell (DSH_NODE_EXECUTABLE is set there):
.\test\run-electron-node.ps1 -Script "$PWD\test\host-integration.mjs"
```

`test/host-integration.mjs` mounts the Host half in a fake Cordis context against
a temporary workspace and exercises the provider, local/non-local host
handling, workspace fallback, RPC handler, scan, preview (dynamic and static
skills), refresh, and error paths. It prints `ALL CHECKS PASSED` on success.
Per-agent provider registration and catalog delivery are verified live rather
than by this fake-context harness.

Host modules:

- `index.js` — provider registration, rendering, watchers, optional route
- `lib/host/schema.js` — Config schema, defaults, normalization
- `lib/host/template.js` — template parser/renderer
- `lib/host/discovery.js` — skill root discovery and frontmatter parsing
- `lib/host/resolver.js` — bindings, local tool/path lookup, probes, auto-scan
- `lib/host/api.js` — authenticated settings RPC
- `client.js` — settings page (plain lazy-CJS factory, React via the browser module table)
- `docs/CONTRACT.md` — internal interface contract used while building

`icon.svg` is an original illustration for this plugin. The demo skill lives in
`examples/dynamic-demo/SKILL.md`.

## License

MIT
