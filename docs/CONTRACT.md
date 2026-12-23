# Dynamic skills — implementation contract

This file is the shared contract between the Host half, the Client half, and tests. Keep it in sync with code.

Package: `@local/dsh-dynamic-skills` (`dsh-dynamic-skills/`). Loader row id: `dynamic-skills`.
DSH version to target: `0.3.0-rc.4` (`engines.dsh: ^0.3.0-rc.4`).

## Product behavior

A skill under a scanned skill root is **dynamic** when its `description`, `whenToUse`, or body contains at least one template expression (`{{...}}`, not escaped as `\{{`). The Host registers a skill provider named `dynamic-skills` that:

- discovers local skills from the same roots as the filesystem provider (project `.dsh/skills`, `.agents/skills`, extra roots, user roots), plus `customSkillDirs`;
- emits a candidate **only for dynamic skills**, at a rank below the filesystem provider's rank for the same source, so the template is rendered before the model sees it;
- renders description, `whenToUse`, and body when the candidate is listed or loaded;
- does not emit static skills; the filesystem provider keeps serving them.

The plugin works on its own if the filesystem provider is absent (dynamic skills are still served; static local skills are not).

## Template syntax

`lib/host/template.js` owns parsing/rendering.

- Placeholder: `{{ expr }}` or `{{expr}}`.
  - `expr` is trimmed. A first unescaped `|` separates the expression from a literal fallback: `{{env:FOO|C:\fallback}}`. The fallback is used verbatim when resolution fails; it is never re-parsed.
  - `\{{` is literal `{{` and never a token.
  - Unclosed `{{` is literal text.
- Conditionals (nested allowed):
  - `{{#if:COND}}...{{else}}...{{/if}}`; `{{else}}` optional.
  - `COND` is either a comparison `LEFT=RIGHT` / `LEFT!=RIGHT` (first `=` or `!=`; both sides trimmed; comparison is case-insensitive on the trimmed resolved LEFT and literal RIGHT), or a truthiness expression.
  - Truthiness: resolution succeeds and the trimmed value is not empty and not one of `false`, `0`, `no`, `off` (case-insensitive).
  - Unresolved condition = false. `{{else}}`/`{{/if}}` without a matching opener and an unclosed `{{#if:...}}` degrade to literal text where possible and never throw.
  - The chosen branch is evaluated; the other is not. `collectExpressions` still reports expressions from both branches.
- Built-in names (no `:` prefix): `workspace`, `cwd`, `project`, `skillDir`, `skillName`, `skillPath`, `home`, `dshHome`, `platform`, `os`, `arch`, `hostname`, `user`, `date`, `time`, `datetime`, `timestamp`.
  - `workspace`/`cwd` = effective session cwd (absolute).
  - `project` = nearest ancestor containing `.git`, else cwd.
  - `skillDir` = skill directory (bundle dir; for a flat `<name>.md`, the root dir). When no skill is in context, the effective cwd.
  - `platform` = `process.platform`; `os` = `Windows` | `macOS` | `Linux`; `arch` = `process.arch`.
  - `date` = local `YYYY-MM-DD`; `time` = local `HH:mm:ss`; `datetime` = local `YYYY-MM-DD HH:mm:ss`; `timestamp` = epoch milliseconds as string.
- Prefixed expressions:
  - `tool:NAME`: explicit binding `NAME` of kind `tool` (value = tool name or path), otherwise auto-resolve `NAME` on `PATH`, then under configured `scanRoots`. Resolved value is the absolute executable path.
  - `path:NAME`: explicit binding of kind `path`; otherwise expand `NAME` itself as a path (supports `~`, `%VAR%`, `${VAR}`; relative paths resolve against cwd); otherwise search `scanRoots` for a file/dir whose basename matches `NAME` (case-insensitive; roots themselves included). Resolved value is absolute path.
  - `env:NAME`: explicit binding of kind `env` (value = env var name); otherwise `NAME` from the process environment. A variable that is unset or empty is unresolved (so fallback applies).
  - `var:NAME`: explicit binding `NAME` of any kind, evaluated per kind. No auto fallback.
  - `probe:NAME`: explicit binding of kind `probe`; runs `value` with `args` (no shell) in the effective cwd, timeout `probeTimeoutMs`. Resolved value is trimmed stdout. Non-zero exit, timeout, or spawn failure is unresolved with a bounded reason. No auto fallback.
  - Unqualified `NAME` (not builtin, no `:`): explicit binding of any kind, else auto-resolve as a tool (`PATH`, then `scanRoots`), else unresolved.
  - `NAME` containing `:` is otherwise resolved as explicit binding/var only, never as tool/path/env.
  - Fallback (`|`) is applied by `template.js` around the resolver result for placeholders and non-comparison conditions.
- Binding kinds and evaluation:
  - `text`: literal `value` (no expansion); always resolved.
  - `tool`: `value` may be bare command name (PATH/scanRoots lookup), absolute path, or relative path (resolved against cwd and checked to exist). Must exist.
  - `path`: `value` expanded and resolved against cwd; must exist. Value is absolute path.
  - `env`: `value` is an env var name; resolved if set and non-empty.
  - `probe`: `value` + `args[]`; as above.
- Unresolved handling (`unresolvedMode`): `keep` (default) outputs the original raw token; `empty` outputs nothing. Fallbacks take precedence over this.
- Token record (returned by `renderTemplate` and used by scan/preview):
  ```ts
  { raw, expr, fallback?, role: 'placeholder' | 'condition', ok: boolean,
    value?: string, source?: string, reason?: string, usedFallback?: boolean }
  ```
  `raw` is the original `{{...}}` text. For comparison conditions, `expr` is the full condition text (`os=Windows`). `source` is a short origin label from the resolver (e.g. `binding`, `path`, `scan`, `env`, `builtin`, `probe`). Unresolved array = placeholder tokens (`role: 'placeholder'`) with `ok: false`; condition tokens never count as unresolved.
- Skill rendering field order: `description`, `whenToUse` (if present), body. Tokens are concatenated in that order. Scan/preview adds `field: 'description' | 'whenToUse' | 'content'` to each token.

## Config shape and defaults (`lib/host/schema.js`, lead-owned)

```ts
type BindingKind = 'tool' | 'path' | 'env' | 'text' | 'probe'
interface Binding { name: string; kind: BindingKind; value: string; args: string[]; description: string }
interface EffectiveConfig {
  enabled: boolean                         // true
  includeDefaultRoots: boolean             // true
  customSkillDirs: string[]                // []
  bindings: Binding[]                      // []
  scanTools: string[]                      // ['python','python3','node','npm','pnpm','git','uv','ffmpeg']
  scanRoots: string[]                      // []
  scanDepth: number                        // 2   (1..6)
  scanMaxEntries: number                   // 2000 (50..20000)
  scanTimeoutMs: number                    // 3000 (250..30000)
  probeTimeoutMs: number                   // 5000 (250..30000)
  cacheTtlMs: number                       // 30000 (0..600000)
  unresolvedMode: 'keep' | 'empty'         // 'keep'
}
```

- Every top-level field is a DSH-`.volatile()` field in the exported `Config` schemastery schema so the settings page can edit it live through `configForms`.
- Binding `name` grammar: `^[A-Za-z0-9][A-Za-z0-9_.-]*$` (max 80). Empty/invalid names are dropped by normalization; duplicate names: first wins.
- Limits enforced by normalization: at most 200 bindings, 50 `customSkillDirs`, 100 `scanTools`, 50 `scanRoots`; value strings max 4096; arg strings max 1024 and at most 32 args; dir/root strings max 1024.
- `customSkillDirs` and `scanRoots` relative paths resolve against the user's home directory; `~`, `%VAR%`, `${VAR}` expand.
- `schema.js` exports: `BINDING_KINDS`, `DEFAULTS`, `Config`, `normalizeBinding`, `normalizeConfig`, `unwrapConfig` (reads a Loader config object containing `.get()` volatile refs and returns a normalized plain object).

## Discovery (`lib/host/discovery.js`, host-core)

```js
export const SOURCE_RANKS = { 'project-dsh': 90, 'project-agents': 190, custom: 290, 'user-dsh': 390, 'user-agents': 490 }
export async function findProjectRoot(cwd, env?, home?) // -> absolute path
export function parseSkillMarkdown(raw, filePath) // -> ParsedSkill; throws Error on invalid frontmatter/name/description/invocation
export async function discoverSkills({ cwd, config, env?, home? })
// -> { cwd, projectRoot, roots, skills, warnings }
```

- Skill roots, in order:
  1. `<projectRoot>/.dsh/skills` (`project-dsh`, rank 90)
  2. `<projectRoot>/.agents/skills` (`project-agents`, rank 190)
  3. each `config.customSkillDirs` (`custom`, rank 290)
  4. `<dshHome>/skills` (`user-dsh`, rank 390), skipping a direct `.system` child
  5. `<agentsHome>/skills` (`user-agents`, rank 490)
  - `agentsHome` = `$DSH_AGENTS_HOME` or `~/.agents`; `dshHome` = `$DSH_HOME` or `~/.dsh`.
  - When `config.includeDefaultRoots === false`, only roots from `customSkillDirs` are scanned.
  - A root is discovered only one level deep: `<root>/<entry>/SKILL.md` for directories and `<root>/<entry>.md` for flat files. Nested SKILL.md is ignored.
- `roots` entries: `{ path, source, rank, kind: 'default' | 'custom', exists: boolean, error?: string }`.
- `ParsedSkill`: `{ name, description, whenToUse?, invocation: { modelInvocable, userInvocable }, body }`.
  - Frontmatter is a YAML subset: required `name` (kebab-case, same regex as DSH: `^[a-z0-9]+(?:-[a-z0-9]+)*$`), required non-empty `description`; optional `whenToUse`, `disable-model-invocation`, `user-invocable`; `metadata` and unknown keys are ignored (including nested/indented values); quoted scalars, block scalars (`|`, `>`, `|-`, `>-`, `|+`, `>+`), and comments must parse. Strict booleans: true/false/yes/no/on/off/1/0 (case-insensitive); anything else drops the skill with a warning. Reject legacy `disableModelInvocation`, `modelInvocable`, `userInvocable` keys.
  - Body = everything after the closing `---` line, trimmed of a single leading blank line.
- `SkillDoc`: `{ name, description, whenToUse?, invocation, path, directory, root, source, rank, raw, body, dynamic }`; `path` is the absolute instruction file; `directory` is bundle dir or root dir for flat files; `dynamic` = template expression present in description, whenToUse, or body (via `hasTemplate`). `root` is the root path.
- Invalid/malformed skill files and per-root failures are skipped with entries in `warnings` (`{ path, message }`); root I/O failures also set `roots[].error` and `exists` as appropriate. Never throw for malformed individual skills. Missing roots are normal empty state (`exists: false`, no warning).
- Entries inside a root: skip dotfiles except nothing; ignore non-`.md` files; skip `.system` when `source === 'user-dsh'`; directory entries without `SKILL.md` are ignored; file size limit 1 MiB, binary/non-UTF-8 skip with warning.

## Resolver and scanner (`lib/host/resolver.js`, host-core)

```js
export function createResolverCache()
// opaque { tools, paths, probes, roots }-shaped cache; safe to reuse across calls; host clears on config change

export function createResolver({ config, cwd, projectRoot, skill?, env?, home?, now?, cache? })
// skill: { name, path, directory } | undefined
// -> { evaluate(expr): Promise<{ok:true,value,source?}|{ok:false,reason}>, resolveBinding(binding): Promise<BindingStatus> }

export async function renderSkill({ config, cwd, projectRoot, skill, env?, home?, now?, cache?, unresolvedMode? })
// -> { description, whenToUse?, content, tokens, unresolved }

export async function runAutoScan({ config, cwd, projectRoot, skills, warnings, env?, home?, now?, cache? })
// -> ScanResult
```

- `evaluate(expr)` receives only the expression part (no `|fallback`); template owns fallback and condition logic.
- `renderSkill` resolves description, whenToUse (if there is one), and body with skill context. `skill` must include `{ name, path, directory }` (extra fields ignored). Returns rendered strings; `tokens` have `field` added in the order description → whenToUse → content.
- `createResolverCache()` may also be omitted; functions create a fresh cache. Cache entries respect `config.cacheTtlMs`; probe/path/tool lookups may be cached; cache must be bounded (e.g. ≤ 500 entries).
- `runAutoScan` shapes (JSON-serializable):
  ```ts
  interface BindingStatus { name, kind, value, args: string[], description: string,
    resolved: boolean, resolvedValue?: string, source?: string, error?: string }
  interface Candidate { name, kind: 'tool'|'path'|'env', value: string,
    source: 'path'|'scan'|'inline'|'env', detail?: string }
  interface SkillStatus { name, path, directory, source, rank, description: string,
    dynamic: boolean, tokens: TokenStatus[], unresolvedCount: number, error?: string }
  interface Unresolved { expr: string, reason: string, usedBy: string[] }
  interface ScanResult {
    cwd, projectRoot, durationMs,
    bindings: BindingStatus[],
    candidates: Candidate[],
    skills: SkillStatus[],
    unresolved: Unresolved[],
    warnings: Warning[],
    environment: { platform, arch, hostname, node, home, dshHome },
    scan: { tools: number, roots: number, timedOut: boolean }
  }
  ```
- Auto-scan behavior:
  - `bindings`: resolve every configured binding in base context (cwd, no skill).
  - `skills`: run `renderSkill` for every discovered **dynamic** skill. Static skills have no tokens, `dynamic: false`, and report their raw description/body (including escaped `\{{`, exactly as the filesystem provider serves them). Dynamic `description` is the rendered description. Tokens get `field`. `preview` likewise returns raw fields for a static skill.
  - `unresolved`: aggregate placeholder tokens with `!ok` across all skills, deduped by `(expr, reason)`, `usedBy` unique skill names in discovery order. Conditions never count.
  - `candidates`:
    - Tools: `config.scanTools` plus tool names referenced by any skill (from `collectExpressions`: `tool:NAME` and unqualified non-builtin names). Skip names that have an explicit binding with that name. Resolve on `PATH` first (`source: 'path'`, detail `Found on PATH`), then under `scanRoots` (`source: 'scan'`, detail `Found under <root>`).
    - Paths: `path:NAME` references without an explicit binding; try inline path first (`source: 'inline'`), then `scanRoots` (`source: 'scan'`). Skip bound names.
    - Env: `env:NAME` references without an explicit binding that are set/non-empty (`source: 'env'`, value = env name, detail `Set in the Host environment`). Never return env values for env candidates.
    - Dedupe by `(kind, name, value)`; sort by kind order `tool`, `path`, `env` then name then value.
    - `scan.tools` = number of distinct tool names attempted; `scan.roots` = number of configured scan roots; `scan.timedOut` = true if the root-search budget expired while resolving candidates.
  - Search budget: one shared budget per `runAutoScan`/resolver for root searches: `scanTimeoutMs`, `scanMaxEntries`, depth `scanDepth`, skipping `node_modules`, `.git`, and unreadable entries; avoid following symlink cycles. Never throw on fs errors.
  - `PATH` resolution: manual, no shell. Windows uses `PATHEXT` (`.COM;.EXE;.BAT;.CMD`), case-insensitive; POSIX checks executable bit. Bare names and paths with separators both handled.
  - Probe execution: `child_process.execFile` (no shell) with timeout; on Windows `.cmd`/`.bat` may be invoked via `cmd.exe /d /s /c`; keep bounded output (e.g. 64 KiB) and reason strings ≤ 300 chars.
  - Resolved path values are absolute. Missing/unreadable roots never throw.
- `util` maybe separate; host-core owns `lib/host/paths.js` (or util) if desired.

## RPC API (`lib/host/api.js`, lead-owned)

Exact route: `POST /dynamic-skills/api/rpc`, auth `required` (same-origin desktop cookie). Content-Type JSON, body ≤ 1 MiB.
Response envelope: success HTTP 200 `{ ok: true, result: <payload> }`; error HTTP 4xx/5xx `{ ok: false, error: { code, message } }`.

- `{ action: 'scan', cwd?: string, options?: Partial<EffectiveConfig> }`
  - Merge `options` over the current stored config (`normalizeConfig({ ...current, ...options })`).
  - Effective cwd: explicit `cwd` must be an existing directory (else 400 `cwd_not_found`); default = newest registered workspace (falling back to the Host working-directory default, then `process.cwd()`).
  - Discover skills with effective config, then call `runAutoScan`; result = `ScanResult` plus `cwd`/`projectRoot` (already included) → returned as `result`.
- `{ action: 'preview', skillPath: string, cwd?: string, options?: Partial<EffectiveConfig> }`
  - Same effective cwd/options; discover skills; find exact skill by `path` (case-insensitive on Windows); 404 `skill_not_found` if absent.
  - Render that skill with `renderSkill`; result:
    `{ name, path, directory, description, whenToUse?, content, dynamic, template: boolean, tokens, unresolved, durationMs }` (tokens include `field`; unresolved from that skill only, shape `{ expr, reason }` plus no usedBy needed — include `usedBy: [name]` for consistency).
- `{ action: 'refresh' }` → Host clears resolver caches and invalidates the skill provider; result `{ refreshed: true }`.
- Unknown action / malformed body → 400 `bad_request`; non-JSON body → 400; GET → 405 on the route; request body over limit → 413 `payload_too_large`; auth refusal handled by WebServer/Connection.
- CORS: none. Relative URL only.

## Client settings page (`client.js`, client-ui-owned)

- Client module format: `window.__ModuleLoader__.load({ id: '@local/dsh-dynamic-skills', factory(require) { ... return { inject, apply } } })`. `require('react')` only. No imports of Harness client packages.
- `inject: ['slots', 'locale', 'configForms']`. Register locale namespace `dynamicSkills` via `ctx.locale.register('dynamicSkills', { en, zh })` in an effect; bind `t`.
- `configForms.get('dynamic-skills')` supplies the live ConfigForm. Register a `settings.section` entry:
  - `id: 'dynamic-skills'`, `order: 110`, `label: () => t('navLabel')`, `locale: 'dynamicSkills'`, `inject: () => ({ form, hooks: { config: form } })`.
  - Register `settings.section.icon` with matching `id` and a small SVG.
  - Wrap in `ctx.slots.inject('settings.section', () => ctx.slots.register(...))` (and icon likewise).
  - Optional: call `ctx.settings.configure`? That is Host-side; done in Host.
- Calls Host RPC with `fetch(apiUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(...) })`, where `apiUrl` resolves `dynamic-skills/api/rpc` against `document.baseURI` with a trailing-slash directory base (prefix-safe, including `dsh-app://app/`). Error handling must show readable messages.
- Must cover: loading/unavailable form state; enabled and advanced scan/skill options; a placeholder-syntax cheat sheet mapping binding kinds to expressions; bindings table editor (add/edit/remove, kind select, args for probe, validation, duplicate warnings); save/reset with revision-fenced atomic `form.mutate` and conflict/refusal messaging (draft base revision retained while dirty; stale Save warns first; Host refusals reload accepted while keeping the draft); auto-scan run and candidate apply; skills list and preview with rendered content and unresolved diagnostics; refresh skills; empty/error/loading states; accessible labels, focus styles, responsive layout at ~390px; theme-token-only colors (`--dsw-alias-*`, with safe fallbacks) and no host primitive imports.
- All visible copy localized in `en` and `zh`. Keep both dictionaries complete.

## Host entry (`index.js`, lead-owned)

- Exports `name`, `inject` (`['skills']`; optional children via `ctx.inject`), `Config`, `apply`.
- Registers provider `dynamic-skills` on `ctx.skills` globally and, for every live Agent (existing via `ctx.agents.list()` plus `agent/created`), on that Agent's own context through a child plugin that injects `skills` (so the provider lands in the Agent's nearer scope layer). This is required because agent presets mount the filesystem provider in the preset layer; a host-global provider alone would be shadowed by layer order. Per-Agent providers are disposed with the Agent and on plugin unload; all registrations share provider logic, caches and invalidation controls (`control.invalidate()`).
- Uses discovery + renderSkill; caches; invalidates on config change (`loader/volatile-update`), filesystem changes to roots, and RPC refresh. Returns disposers and cleans up watchers/agent providers.
- Registers RPC route via optional `ctx.inject(['webServer'], ...)`; reads auth via WebServer `auth: 'required'`.
- Registers `settings.configure({ auto: false }, ctx.fiber)` via optional `ctx.inject(['settings'], ...)`.
- Logs concise warnings for root failures; never throws on filesystem errors during discovery/load.
- Host plugin version 1.0.0.

## Verification & tests

- `node --test test/*.test.mjs` from `dsh-dynamic-skills/` (Node 22+ / Electron Node) must pass.
- Host-core writes `test/core.test.mjs` covering template, frontmatter/discovery, resolver/scan with temp fixtures.
- Lead writes/run an integration probe and installs the bundle with `plugin_manager`.
