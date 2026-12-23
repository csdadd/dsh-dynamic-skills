/**
 * Expression resolver, skill renderer, and auto-scan aggregation for Dynamic
 * skills.
 *
 * Pure Host code: Node built-ins only, no shell (except the documented
 * `cmd.exe /d /s /c` route for Windows `.cmd`/`.bat` probes), no network.
 * Every filesystem or process failure is turned into a bounded reason instead
 * of an exception; only `renderSkill` may throw when a skill file cannot be
 * read/parsed and no in-memory skill fields are available.
 */
import { execFile } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { collectExpressions, hasTemplate, renderTemplate } from './template.js'
import { parseSkillMarkdown } from './discovery.js'
import {
  IS_WINDOWS,
  envFingerprint,
  errorMessage,
  expandPath,
  findProjectRootSync,
  lookupEnv,
  resolveDshHome,
  resolveHome,
  resolvePathInput,
  resolveUserPath,
  truncate,
} from './util.js'

const MAX_REASON = 300
const MAX_PROBE_OUTPUT = 64 * 1024
const MAX_CACHE_ENTRIES = 500
const DEFAULT_PATHEXT = ['.com', '.exe', '.bat', '.cmd']
const SKIPPED_DIRECTORY_NAMES = new Set(['node_modules', '.git'])
const BUILTIN_NAMES = new Set([
  'workspace',
  'cwd',
  'project',
  'skillDir',
  'skillName',
  'skillPath',
  'home',
  'dshHome',
  'platform',
  'os',
  'arch',
  'hostname',
  'user',
  'date',
  'time',
  'datetime',
  'timestamp',
])
const CANDIDATE_KIND_ORDER = { tool: 0, path: 1, env: 2 }

function boundReason(text) {
  return truncate(typeof text === 'string' ? text : String(text ?? ''), MAX_REASON)
}

function fail(reason) {
  return { ok: false, reason: boundReason(reason) }
}

// ── Configuration / cache / clock ──────────────────────────────────────────

function clampInt(value, fallback, min, max) {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

function normalizeResolverConfig(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const strings = (value) => {
    if (!Array.isArray(value)) return []
    const out = []
    for (const item of value) {
      if (typeof item !== 'string') continue
      const text = item.trim()
      if (text.length > 0) out.push(text)
    }
    return out
  }
  return {
    includeDefaultRoots: source.includeDefaultRoots !== false,
    customSkillDirs: strings(source.customSkillDirs),
    bindings: Array.isArray(source.bindings) ? source.bindings : [],
    scanTools: strings(source.scanTools),
    scanRoots: strings(source.scanRoots),
    scanDepth: clampInt(source.scanDepth, 2, 1, 6),
    scanMaxEntries: clampInt(source.scanMaxEntries, 2000, 50, 20000),
    scanTimeoutMs: clampInt(source.scanTimeoutMs, 3000, 250, 30000),
    probeTimeoutMs: clampInt(source.probeTimeoutMs, 5000, 250, 30000),
    cacheTtlMs: clampInt(source.cacheTtlMs, 30000, 0, 600000),
    unresolvedMode: source.unresolvedMode === 'empty' ? 'empty' : 'keep',
  }
}

function normalizeBindingForResolver(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  if (name.length === 0) return undefined
  const kind = typeof raw.kind === 'string' && raw.kind.length > 0 ? raw.kind : 'text'
  let value = ''
  if (typeof raw.value === 'string') value = raw.value
  else if (raw.value !== undefined && raw.value !== null) value = String(raw.value)
  const args = Array.isArray(raw.args) ? raw.args.filter((arg) => typeof arg === 'string') : []
  const description = typeof raw.description === 'string' ? raw.description : ''
  return { name, kind, value, args, description }
}

/** Opaque, bounded, reusable resolver cache. */
export function createResolverCache() {
  return {
    tools: new Map(),
    paths: new Map(),
    probes: new Map(),
    roots: new Map(),
  }
}

function ensureCache(cache) {
  const names = ['tools', 'paths', 'probes', 'roots']
  if (cache !== null && typeof cache === 'object') {
    let usable = true
    for (const name of names) {
      if (cache[name] instanceof Map) continue
      try {
        cache[name] = new Map()
      } catch {
        usable = false
        break
      }
      if (!(cache[name] instanceof Map)) {
        usable = false
        break
      }
    }
    if (usable) return cache
  }
  return createResolverCache()
}

function coerceMs(value) {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const number = Number(value)
  return Number.isFinite(number) ? number : Date.now()
}

function createClock(now) {
  if (typeof now === 'function') return () => coerceMs(now())
  if (now instanceof Date) {
    const ms = now.getTime()
    return () => ms
  }
  if (typeof now === 'number' && Number.isFinite(now)) {
    const ms = now
    return () => ms
  }
  return () => Date.now()
}

function cacheGet(ctx, name, key) {
  if (ctx.config.cacheTtlMs <= 0) return undefined
  const map = ctx.cache[name]
  if (!(map instanceof Map)) return undefined
  const entry = map.get(key)
  if (entry === undefined) return undefined
  if (entry.expiresAt <= ctx.clock()) {
    map.delete(key)
    return undefined
  }
  return entry.value
}

function cacheSet(ctx, name, key, value) {
  if (ctx.config.cacheTtlMs <= 0) return
  const map = ctx.cache[name]
  if (!(map instanceof Map)) return
  if (map.has(key)) map.delete(key)
  map.set(key, { value, expiresAt: ctx.clock() + ctx.config.cacheTtlMs })
  while (map.size > MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next()
    if (oldest.done === true) break
    map.delete(oldest.value)
  }
}

// ── Search budget ──────────────────────────────────────────────────────────

function createBudget(config) {
  return {
    maxEntries: config.scanMaxEntries,
    deadline: Date.now() + config.scanTimeoutMs,
    entries: 0,
    timeExpired: false,
    entriesExhausted: false,
    expired() {
      if (this.timeExpired || this.entriesExhausted) return true
      if (Date.now() >= this.deadline) {
        this.timeExpired = true
        return true
      }
      return false
    },
    consume() {
      if (this.expired()) return false
      if (this.entries >= this.maxEntries) {
        this.entriesExhausted = true
        return false
      }
      this.entries += 1
      return true
    },
    get timedOut() {
      return this.timeExpired || this.entriesExhausted
    },
  }
}

// ── Path / env helpers ─────────────────────────────────────────────────────

function pathextFor(env) {
  const raw = lookupEnv(env, 'PATHEXT')
  const source = typeof raw === 'string' && raw.trim().length > 0 ? raw : DEFAULT_PATHEXT.join(';')
  const list = []
  for (const part of source.split(';')) {
    let ext = part.trim().toLowerCase()
    if (ext.length === 0) continue
    if (!ext.startsWith('.')) ext = `.${ext}`
    if (!list.includes(ext)) list.push(ext)
  }
  return list.length > 0 ? list : [...DEFAULT_PATHEXT]
}

function extensionOf(name) {
  const base = path.basename(name)
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot).toLowerCase() : ''
}

function hasPathextExtension(name, pathext) {
  const ext = extensionOf(name)
  return ext.length > 0 && pathext.includes(ext)
}

function isPathLike(text) {
  if (typeof text !== 'string' || text.length === 0) return false
  if (path.isAbsolute(text)) return true
  if (text.startsWith('~')) return true
  if (/[\\/]/.test(text)) return true
  if (/%[A-Za-z_][A-Za-z0-9_]*%/.test(text)) return true
  if (/\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(text)) return true
  return false
}

function pathDirectories(ctx) {
  const raw = ctx.pathEnv
  if (typeof raw !== 'string' || raw.length === 0) return []
  const dirs = []
  for (let entry of raw.split(path.delimiter)) {
    entry = entry.trim()
    if (entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"')) entry = entry.slice(1, -1)
    if (entry.length === 0) continue
    const expanded = expandPath(entry, { env: ctx.env, home: ctx.home })
    dirs.push(path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(ctx.cwd, expanded))
  }
  return dirs
}

function bareToolCandidates(name, pathext) {
  if (!IS_WINDOWS) return [name]
  if (hasPathextExtension(name, pathext)) return [name]
  return pathext.map((ext) => `${name}${ext}`)
}

async function isFileAt(filePath) {
  try {
    const info = await fsp.stat(filePath)
    return info.isFile()
  } catch {
    return false
  }
}

async function isExecutableFile(filePath) {
  try {
    const info = await fsp.stat(filePath)
    if (!info.isFile()) return false
    if (IS_WINDOWS) return true
    return (info.mode & 0o111) !== 0
  } catch {
    return false
  }
}

async function pathKindOf(filePath) {
  try {
    const info = await fsp.stat(filePath)
    if (info.isDirectory()) return 'dir'
    if (info.isFile()) return 'file'
    return 'other'
  } catch {
    return undefined
  }
}

async function findOnPath(ctx, name) {
  const candidates = bareToolCandidates(name, ctx.pathext)
  for (const dir of pathDirectories(ctx)) {
    for (const candidateName of candidates) {
      const candidate = path.join(dir, candidateName)
      if (IS_WINDOWS) {
        if (await isFileAt(candidate)) return path.resolve(candidate)
      } else if (await isExecutableFile(candidate)) {
        return path.resolve(candidate)
      }
    }
  }
  return undefined
}

/** Resolve an explicit file path used as a tool: exact file, or PATHEXT append on Windows. */
async function resolveToolFile(ctx, resolved) {
  if (await isFileAt(resolved)) return resolved
  if (IS_WINDOWS && !hasPathextExtension(resolved, ctx.pathext)) {
    for (const ext of ctx.pathext) {
      const candidate = `${resolved}${ext}`
      if (await isFileAt(candidate)) return candidate
    }
  }
  return undefined
}

function isCmdScript(filePath) {
  return IS_WINDOWS && /\.(?:cmd|bat)$/i.test(filePath)
}

// ── Bounded scan-root search ───────────────────────────────────────────────

async function rootInfoFor(ctx, root) {
  const cached = cacheGet(ctx, 'roots', root)
  if (cached !== undefined) return cached
  let result = { dir: false, real: undefined }
  try {
    const info = await fsp.stat(root)
    if (info.isDirectory()) {
      let real
      try {
        real = await fsp.realpath(root)
      } catch {
        real = undefined
      }
      result = { dir: true, real }
    }
  } catch {
    result = { dir: false, real: undefined }
  }
  if (result.dir) cacheSet(ctx, 'roots', root, result)
  return result
}

async function walkDirectory(ctx, dir, root, depth, visit, visited) {
  if (depth > ctx.config.scanDepth) return undefined
  if (ctx.budget.expired()) return undefined
  let entries
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return undefined
  }
  entries.sort((left, right) => left.name.localeCompare(right.name))
  for (const dirent of entries) {
    if (!ctx.budget.consume()) return undefined
    const entryName = dirent.name
    const fullPath = path.join(dir, entryName)
    let isDirectory = dirent.isDirectory()
    let isFile = dirent.isFile()
    if (dirent.isSymbolicLink()) {
      try {
        const target = await fsp.stat(fullPath)
        isDirectory = target.isDirectory()
        isFile = target.isFile()
      } catch {
        continue
      }
    } else if (!isDirectory && !isFile) {
      continue
    }
    if (isDirectory) {
      if (SKIPPED_DIRECTORY_NAMES.has(entryName.toLowerCase())) continue
      const hit = await visit({ path: fullPath, name: entryName, isDirectory: true, isRoot: false, root })
      if (hit !== undefined) return hit
      if (depth < ctx.config.scanDepth && !ctx.budget.expired()) {
        let real
        try {
          real = await fsp.realpath(fullPath)
        } catch {
          real = undefined
        }
        if (real !== undefined && !visited.has(real)) {
          visited.add(real)
          const nested = await walkDirectory(ctx, fullPath, root, depth + 1, visit, visited)
          if (nested !== undefined) return nested
        }
      }
      continue
    }
    if (isFile) {
      const hit = await visit({ path: fullPath, name: entryName, isDirectory: false, isRoot: false, root })
      if (hit !== undefined) return hit
    }
  }
  return undefined
}

/**
 * Depth-first, per-root search under `config.scanRoots` using the shared
 * budget. `visit(entry)` returns a match object to stop, or undefined.
 * Roots themselves are offered to `visit` before their contents.
 */
async function searchRoots(ctx, visit) {
  if (ctx.expandedRoots.length === 0) return undefined
  const visited = new Set()
  for (const root of ctx.expandedRoots) {
    if (ctx.budget.expired()) return undefined
    const info = await rootInfoFor(ctx, root)
    if (!info.dir) continue
    const rootHit = await visit({ path: root, name: path.basename(root), isDirectory: true, isRoot: true, root })
    if (rootHit !== undefined) return rootHit
    if (ctx.budget.expired()) return undefined
    if (info.real !== undefined) {
      if (visited.has(info.real)) continue
      visited.add(info.real)
    }
    const hit = await walkDirectory(ctx, root, root, 1, visit, visited)
    if (hit !== undefined) return hit
  }
  return undefined
}

async function toolEntryMatches(ctx, entry, target) {
  if (IS_WINDOWS) {
    const entryLower = entry.name.toLowerCase()
    const targetLower = target.toLowerCase()
    if (hasPathextExtension(targetLower, ctx.pathext)) return entryLower === targetLower
    for (const ext of ctx.pathext) {
      if (entryLower === `${targetLower}${ext}`) return true
    }
    return false
  }
  if (entry.name !== target) return false
  return isExecutableFile(entry.path)
}

// ── Tool / path resolution ─────────────────────────────────────────────────

async function resolveToolOnPath(ctx, name) {
  if (isPathLike(name)) {
    const expanded = expandPath(name, { env: ctx.env, home: ctx.home })
    const resolved = path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(ctx.cwd, expanded)
    const found = await resolveToolFile(ctx, resolved)
    if (found !== undefined) return { ok: true, value: path.resolve(found), source: 'path', origin: 'path', detail: 'Found at path' }
    return fail(`Path "${resolved}" does not exist or is not a file`)
  }
  const found = await findOnPath(ctx, name)
  if (found !== undefined) return { ok: true, value: found, source: 'path', origin: 'path', detail: 'Found on PATH' }
  return fail(`Tool "${name}" was not found on PATH`)
}

/**
 * Auto-resolve a tool: direct path (when the name looks like a path), else
 * PATH, then scan roots. Returns internal details for candidate rendering.
 */
async function resolveToolAuto(ctx, rawName) {
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  if (name.length === 0) return fail('Empty tool name')
  const key = JSON.stringify(['tool', name, ctx.cwd, ctx.home, ctx.pathEnv, ctx.pathext, ctx.scanKey, ctx.envHash])
  const cached = cacheGet(ctx, 'tools', key)
  if (cached !== undefined) return cached

  let result = await resolveToolOnPath(ctx, name)
  if (!result.ok) {
    const pathLike = isPathLike(name)
    const expanded = expandPath(name, { env: ctx.env, home: ctx.home })
    const resolvedLike = pathLike ? (path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(ctx.cwd, expanded)) : name
    const target = pathLike ? path.basename(resolvedLike) : name
    if (target.length > 0 && ctx.expandedRoots.length > 0) {
      const hit = await searchRoots(ctx, (entry) => {
        if (entry.isDirectory) return undefined
        return toolEntryMatches(ctx, entry, target).then((matched) => (matched ? { path: entry.path, root: entry.root } : undefined))
      })
      if (hit !== undefined) {
        result = {
          ok: true,
          value: path.resolve(hit.path),
          source: 'scan',
          origin: 'scan',
          root: hit.root,
          detail: `Found under ${hit.root}`,
        }
      } else {
        const suffix = ctx.budget.timedOut ? ' (scan-root search hit its budget limit)' : ''
        result = fail(
          pathLike
            ? `Tool at "${resolvedLike}" was not found and no matching tool exists under scan roots${suffix}`
            : `Tool "${name}" was not found on PATH or under scan roots${suffix}`,
        )
      }
    } else if (pathLike) {
      result = fail(`Tool at "${resolvedLike}" does not exist or is not a file`)
    } else {
      result = fail(`Tool "${name}" was not found on PATH`)
    }
  }
  if (result.ok || !ctx.budget.timedOut) cacheSet(ctx, 'tools', key, result)
  return result
}

/**
 * Auto-resolve a path: inline (expand `~`/env, resolve against cwd), else scan
 * roots for a file/dir whose basename matches (case-insensitive; roots included).
 */
async function resolvePathAuto(ctx, rawName) {
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  if (name.length === 0) return fail('Empty path name')
  const key = JSON.stringify(['path', name, ctx.cwd, ctx.home, ctx.scanKey, ctx.envHash])
  const cached = cacheGet(ctx, 'paths', key)
  if (cached !== undefined) return cached

  const expanded = expandPath(name, { env: ctx.env, home: ctx.home })
  const inline = path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(ctx.cwd, expanded)
  const inlineKind = await pathKindOf(inline)
  let result
  if (inlineKind !== undefined) {
    result = { ok: true, value: inline, source: 'path', origin: 'inline', kind: inlineKind, detail: 'Resolved from path' }
  } else {
    const target = path.basename(name)
    if (target.length > 0 && target !== '.' && target !== '..' && ctx.expandedRoots.length > 0) {
      const targetLower = target.toLowerCase()
      const hit = await searchRoots(ctx, (entry) => {
        if (entry.name.toLowerCase() !== targetLower) return undefined
        return { path: entry.path, root: entry.root, isDirectory: entry.isDirectory }
      })
      if (hit !== undefined) {
        result = {
          ok: true,
          value: path.resolve(hit.path),
          source: 'scan',
          origin: 'scan',
          kind: hit.isDirectory ? 'dir' : 'file',
          root: hit.root,
          detail: `Found under ${hit.root}`,
        }
      } else {
        const suffix = ctx.budget.timedOut ? ' (scan-root search hit its budget limit)' : ''
        result = fail(`Path "${name}" was not found and no matching entry exists under scan roots${suffix}`)
      }
    } else {
      result = fail(`Path "${name}" does not exist`)
    }
  }
  if (result.ok || !ctx.budget.timedOut) cacheSet(ctx, 'paths', key, result)
  return result
}

// ── Built-ins ──────────────────────────────────────────────────────────────

function osName() {
  if (process.platform === 'win32') return 'Windows'
  if (process.platform === 'darwin') return 'macOS'
  if (process.platform === 'linux') return 'Linux'
  return process.platform
}

function systemHostname(ctx) {
  try {
    const value = os.hostname()
    if (typeof value === 'string' && value.length > 0) return value
  } catch { /* fall through */ }
  return lookupEnv(ctx.env, 'COMPUTERNAME') || lookupEnv(ctx.env, 'HOSTNAME') || 'unknown'
}

function systemUser(ctx) {
  for (const key of ['USER', 'USERNAME', 'LOGNAME']) {
    const value = lookupEnv(ctx.env, key)
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  try {
    const value = os.userInfo().username
    if (typeof value === 'string' && value.length > 0) return value
  } catch { /* fall through */ }
  return undefined
}

function pad2(number) {
  return String(number).padStart(2, '0')
}

function localDate(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function localTime(date) {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

function resolveBuiltin(ctx, name) {
  switch (name) {
    case 'workspace':
    case 'cwd':
      return { ok: true, value: ctx.cwd, source: 'builtin' }
    case 'project':
      return { ok: true, value: ctx.projectRoot, source: 'builtin' }
    case 'skillDir':
      return { ok: true, value: ctx.skillDirectory, source: 'builtin' }
    case 'skillName':
      if (ctx.skillName === undefined) return fail('No skill is in context for skillName')
      return { ok: true, value: ctx.skillName, source: 'builtin' }
    case 'skillPath':
      if (ctx.skillPath === undefined) return fail('No skill is in context for skillPath')
      return { ok: true, value: ctx.skillPath, source: 'builtin' }
    case 'home':
      return { ok: true, value: ctx.home, source: 'builtin' }
    case 'dshHome':
      return { ok: true, value: ctx.dshHome, source: 'builtin' }
    case 'platform':
      return { ok: true, value: process.platform, source: 'builtin' }
    case 'os':
      return { ok: true, value: osName(), source: 'builtin' }
    case 'arch':
      return { ok: true, value: process.arch, source: 'builtin' }
    case 'hostname':
      return { ok: true, value: systemHostname(ctx), source: 'builtin' }
    case 'user': {
      const user = systemUser(ctx)
      if (user === undefined) return fail('Could not determine the current user')
      return { ok: true, value: user, source: 'builtin' }
    }
    case 'date':
      return { ok: true, value: localDate(new Date(ctx.clock())), source: 'builtin' }
    case 'time':
      return { ok: true, value: localTime(new Date(ctx.clock())), source: 'builtin' }
    case 'datetime':
      return { ok: true, value: `${localDate(new Date(ctx.clock()))} ${localTime(new Date(ctx.clock()))}`, source: 'builtin' }
    case 'timestamp':
      return { ok: true, value: String(Math.trunc(ctx.clock())), source: 'builtin' }
    default:
      return fail(`Unknown built-in "${name}"`)
  }
}

// ── Binding evaluation ─────────────────────────────────────────────────────

async function evaluateBinding(ctx, binding) {
  const name = binding.name
  switch (binding.kind) {
    case 'text':
      return { ok: true, value: binding.value, source: 'binding' }
    case 'path': {
      const raw = binding.value.trim()
      if (raw.length === 0) return fail(`Binding "${name}" (path) has no value`)
      const resolved = resolvePathInput(raw, ctx.cwd, { env: ctx.env, home: ctx.home })
      const kind = await pathKindOf(resolved)
      if (kind === undefined) return fail(`Binding "${name}" (path) target does not exist: ${resolved}`)
      return { ok: true, value: resolved, source: 'binding' }
    }
    case 'tool': {
      const raw = binding.value.trim()
      if (raw.length === 0) return fail(`Binding "${name}" (tool) has no value`)
      if (isPathLike(raw)) {
        const resolved = resolvePathInput(raw, ctx.cwd, { env: ctx.env, home: ctx.home })
        const found = await resolveToolFile(ctx, resolved)
        if (found === undefined) return fail(`Binding "${name}" (tool) path does not exist: ${resolved}`)
        return { ok: true, value: path.resolve(found), source: 'binding' }
      }
      const auto = await resolveToolAuto(ctx, raw)
      if (!auto.ok) return fail(`Binding "${name}" (tool): ${auto.reason}`)
      return { ok: true, value: auto.value, source: 'binding' }
    }
    case 'env': {
      const varName = binding.value.trim()
      if (varName.length === 0) return fail(`Binding "${name}" (env) has no variable name`)
      const value = lookupEnv(ctx.env, varName)
      if (value === undefined || value.length === 0) {
        return fail(`Binding "${name}" (env): environment variable "${varName}" is not set or is empty`)
      }
      return { ok: true, value, source: 'binding' }
    }
    case 'probe': {
      const result = await runProbeBinding(ctx, binding)
      if (!result.ok) return fail(result.reason)
      return { ok: true, value: result.value, source: 'probe' }
    }
    default:
      return fail(`Binding "${name}" has unsupported kind "${binding.kind}"`)
  }
}

/** Resolve one configured binding into a BindingStatus (never throws). */
async function resolveBindingStatus(ctx, rawBinding) {
  const binding = normalizeBindingForResolver(rawBinding)
  if (binding === undefined) {
    return {
      name: rawBinding !== null && typeof rawBinding === 'object' && typeof rawBinding.name === 'string' ? rawBinding.name : '',
      kind: 'text',
      value: '',
      args: [],
      description: '',
      resolved: true,
      resolvedValue: '',
      source: 'binding',
    }
  }
  const status = {
    name: binding.name,
    kind: binding.kind,
    value: binding.value,
    args: [...binding.args],
    description: binding.description,
    resolved: false,
  }
  try {
    const result = await evaluateBinding(ctx, binding)
    if (result.ok) {
      status.resolved = true
      status.resolvedValue = result.value
      if (typeof result.source === 'string') status.source = result.source
    } else {
      status.error = boundReason(result.reason)
    }
  } catch (error) {
    status.error = boundReason(`Binding "${binding.name}" failed: ${errorMessage(error)}`)
  }
  return status
}

// ── Probe execution ────────────────────────────────────────────────────────

function buildSpawnEnv(env) {
  const merged = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') merged[key] = value
  }
  if (env !== null && typeof env === 'object') {
    for (const [key, value] of Object.entries(env)) {
      if (typeof value !== 'string') continue
      if (IS_WINDOWS) {
        const lower = key.toLowerCase()
        for (const existing of Object.keys(merged)) {
          if (existing !== key && existing.toLowerCase() === lower) delete merged[existing]
        }
      }
      merged[key] = value
    }
  }
  return merged
}

function quoteCmdArgument(value) {
  const text = String(value ?? '')
  if (text.length === 0) return '""'
  if (/^[A-Za-z0-9_\-.,:=/\\@+]+$/.test(text)) return text
  return `"${text.replace(/"/g, '""')}"`
}

/**
 * Build the command string handed to `cmd.exe /d /s /c`. The whole command is
 * wrapped in quotes so `/s` strips exactly the outer pair; each argument is
 * quoted only when needed.
 */
function buildCmdCommandLine(executable, args) {
  const parts = [quoteCmdArgument(executable), ...args.map(quoteCmdArgument)]
  return `"${parts.join(' ')}"`
}

function normalizeSnippet(text, max = 160) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (value.length <= max) return value
  return `${value.slice(0, max - 1)}…`
}

function classifyProbeError(label, error, stdout, stderr, timeoutMs) {
  const code = error !== null && typeof error === 'object' ? error.code : undefined
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return fail(`${label} output exceeded ${Math.round(MAX_PROBE_OUTPUT / 1024)} KiB`)
  }
  if (error !== null && typeof error === 'object' && (error.killed === true || code === 'ETIMEDOUT')) {
    return fail(`${label} timed out after ${timeoutMs}ms`)
  }
  const stderrText = normalizeSnippet(stderr)
  if (typeof code === 'number' && code !== 0) {
    return fail(`${label} exited with code ${code}${stderrText.length > 0 ? `: ${stderrText}` : ''}`)
  }
  if (error !== null && typeof error === 'object' && typeof error.signal === 'string' && error.signal.length > 0) {
    return fail(`${label} was terminated by signal ${error.signal}${stderrText.length > 0 ? `: ${stderrText}` : ''}`)
  }
  if (code === 'ENOENT') return fail(`${label} failed to start: command not found`)
  if (code === 'EACCES') return fail(`${label} failed to start: permission denied`)
  const detail = stderrText.length > 0 ? stderrText : normalizeSnippet(errorMessage(error))
  return fail(`${label} failed to start${code !== undefined ? ` (${code})` : ''}: ${detail}`)
}

function executeProbe(ctx, label, command, args) {
  const timeout = ctx.config.probeTimeoutMs
  const spawnEnv = buildSpawnEnv(ctx.env)
  return new Promise((resolve) => {
    let settled = false
    const done = (result) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    const callback = (error, stdout, stderr) => {
      if (error === null || error === undefined) {
        done({ ok: true, value: String(stdout ?? '').trim(), source: 'probe' })
        return
      }
      done(classifyProbeError(label, error, stdout, stderr, timeout))
    }
    const options = {
      cwd: ctx.cwd,
      env: spawnEnv,
      timeout,
      maxBuffer: MAX_PROBE_OUTPUT,
      windowsHide: true,
      encoding: 'utf8',
    }
    try {
      if (IS_WINDOWS && isCmdScript(command)) {
        // cmd.exe expands %VAR% and !VAR! even inside quotes, and doubled
        // quotes are not an escape for cmd itself. Refuse ambiguous arguments
        // instead of pretending the quoting is safe for untrusted text.
        const unsafe = [command, ...args].find((value) => /["%!\r\n]/.test(String(value ?? '')))
        if (unsafe !== undefined) {
          done(fail(`${label} cannot run through cmd.exe: the command path and arguments must not contain double quotes, %, !, CR or LF`))
          return
        }
        const comspec = lookupEnv(ctx.env, 'ComSpec') || lookupEnv(process.env, 'ComSpec') || 'cmd.exe'
        execFile(
          comspec,
          ['/d', '/s', '/c', buildCmdCommandLine(command, args)],
          { ...options, windowsVerbatimArguments: true },
          callback,
        )
      } else {
        execFile(command, args, options, callback)
      }
    } catch (error) {
      done(fail(`${label} failed to start: ${errorMessage(error)}`))
    }
  })
}

async function runProbeBinding(ctx, binding) {
  const label = `Probe "${binding.name}"`
  const command = binding.value.trim()
  if (command.length === 0) return fail(`${label} has no command`)
  const args = binding.args.map((arg) => String(arg))
  const key = JSON.stringify(['probe', command, args, ctx.cwd, ctx.config.probeTimeoutMs, ctx.envHash])
  const cached = cacheGet(ctx, 'probes', key)
  if (cached !== undefined) return cached

  let result
  const expanded = expandPath(command, { env: ctx.env, home: ctx.home })
  if (isPathLike(command)) {
    const resolved = path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(ctx.cwd, expanded)
    const found = await resolveToolFile(ctx, resolved)
    if (found === undefined) {
      result = fail(`${label} command was not found: ${resolved}`)
    } else {
      result = await executeProbe(ctx, label, path.resolve(found), args)
    }
  } else {
    const found = await findOnPath(ctx, expanded)
    result = await executeProbe(ctx, label, found ?? command, args)
  }
  cacheSet(ctx, 'probes', key, result)
  return result
}

// ── Expression evaluation ──────────────────────────────────────────────────

async function resolveToolExpression(ctx, name) {
  const auto = await resolveToolAuto(ctx, name)
  if (!auto.ok) return fail(auto.reason)
  return { ok: true, value: auto.value, source: auto.origin === 'scan' ? 'scan' : 'path' }
}

async function evaluateExpressionInner(ctx, expr) {
  const colon = expr.indexOf(':')
  if (colon >= 0) {
    const prefix = expr.slice(0, colon).trim()
    const rest = expr.slice(colon + 1).trim()

    if (prefix === 'tool') {
      if (rest.length === 0) return fail('Missing tool name in expression')
      const binding = ctx.bindingsMap.get(rest)
      if (binding !== undefined && binding.kind === 'tool') {
        const result = await evaluateBinding(ctx, binding)
        return result.ok ? { ok: true, value: result.value, source: result.source } : fail(result.reason)
      }
      return resolveToolExpression(ctx, rest)
    }

    if (prefix === 'path') {
      if (rest.length === 0) return fail('Missing path name in expression')
      const binding = ctx.bindingsMap.get(rest)
      if (binding !== undefined && binding.kind === 'path') {
        const result = await evaluateBinding(ctx, binding)
        return result.ok ? { ok: true, value: result.value, source: 'binding' } : fail(result.reason)
      }
      const auto = await resolvePathAuto(ctx, rest)
      if (!auto.ok) return fail(auto.reason)
      return { ok: true, value: auto.value, source: auto.origin === 'scan' ? 'scan' : 'path' }
    }

    if (prefix === 'env') {
      if (rest.length === 0) return fail('Missing environment variable name in expression')
      const binding = ctx.bindingsMap.get(rest)
      if (binding !== undefined && binding.kind === 'env') {
        const result = await evaluateBinding(ctx, binding)
        return result.ok ? { ok: true, value: result.value, source: 'binding' } : fail(result.reason)
      }
      const value = lookupEnv(ctx.env, rest)
      if (value === undefined || value.length === 0) {
        return fail(`Environment variable "${rest}" is not set or is empty`)
      }
      return { ok: true, value, source: 'env' }
    }

    if (prefix === 'var') {
      if (rest.length === 0) return fail('Missing binding name in expression')
      const binding = ctx.bindingsMap.get(rest)
      if (binding === undefined) return fail(`No binding named "${rest}"`)
      const result = await evaluateBinding(ctx, binding)
      return result.ok ? { ok: true, value: result.value, source: result.source } : fail(result.reason)
    }

    if (prefix === 'probe') {
      if (rest.length === 0) return fail('Missing probe name in expression')
      const binding = ctx.bindingsMap.get(rest)
      if (binding === undefined || binding.kind !== 'probe') return fail(`No probe binding named "${rest}"`)
      const result = await evaluateBinding(ctx, binding)
      return result.ok ? { ok: true, value: result.value, source: 'probe' } : fail(result.reason)
    }

    // A name containing `:` resolves as an explicit binding only, never as a tool/path/env.
    const exact = ctx.bindingsMap.get(expr)
    if (exact !== undefined) {
      const result = await evaluateBinding(ctx, exact)
      return result.ok ? { ok: true, value: result.value, source: result.source } : fail(result.reason)
    }
    return fail(`Unsupported expression "${expr}" (unknown prefix "${prefix}")`)
  }

  if (BUILTIN_NAMES.has(expr)) return resolveBuiltin(ctx, expr)
  const binding = ctx.bindingsMap.get(expr)
  if (binding !== undefined) {
    const result = await evaluateBinding(ctx, binding)
    return result.ok ? { ok: true, value: result.value, source: result.source } : fail(result.reason)
  }
  return resolveToolExpression(ctx, expr)
}

async function evaluateExpression(ctx, rawExpr) {
  const expr = typeof rawExpr === 'string' ? rawExpr.trim() : ''
  if (expr.length === 0) return fail('Empty expression')
  try {
    return await evaluateExpressionInner(ctx, expr)
  } catch (error) {
    return fail(`Resolution failed: ${errorMessage(error)}`)
  }
}

// ── Context ────────────────────────────────────────────────────────────────

function applySkillContext(ctx, skill) {
  const info = skill !== null && typeof skill === 'object' && !Array.isArray(skill) ? skill : undefined
  const name = info !== undefined && typeof info.name === 'string' && info.name.length > 0 ? info.name : undefined
  const rawPath = info !== undefined && typeof info.path === 'string' && info.path.trim().length > 0 ? info.path : undefined
  const rawDirectory = info !== undefined && typeof info.directory === 'string' && info.directory.trim().length > 0 ? info.directory : undefined
  ctx.skillName = name
  ctx.skillPath = rawPath !== undefined ? resolvePathInput(rawPath, ctx.cwd, { env: ctx.env, home: ctx.home }) : undefined
  ctx.skillDirectory = rawDirectory !== undefined
    ? resolvePathInput(rawDirectory, ctx.cwd, { env: ctx.env, home: ctx.home })
    : ctx.skillPath !== undefined
      ? path.dirname(ctx.skillPath)
      : ctx.cwd
}

function withSkill(baseCtx, skill) {
  const ctx = { ...baseCtx }
  applySkillContext(ctx, skill)
  return ctx
}

function buildContext(options = {}) {
  const rawConfig = options.config !== null && typeof options.config === 'object' ? options.config : {}
  const config = normalizeResolverConfig(rawConfig)
  const env = options.env !== null && typeof options.env === 'object' ? options.env : process.env
  const home = resolveHome(options.home)
  const cwd = resolvePathInput(
    typeof options.cwd === 'string' && options.cwd.trim().length > 0 ? options.cwd : process.cwd(),
    process.cwd(),
    { env, home },
  )
  const projectRoot = typeof options.projectRoot === 'string' && options.projectRoot.trim().length > 0
    ? resolvePathInput(options.projectRoot, cwd, { env, home })
    : findProjectRootSync(cwd)
  const cache = ensureCache(options.cache)
  const clock = createClock(options.now)
  const budget = options.budget !== undefined && options.budget !== null && typeof options.budget === 'object'
    ? options.budget
    : createBudget(config)
  const envHash = envFingerprint(env)
  const expandedRoots = []
  const seenRoots = new Set()
  for (const root of config.scanRoots) {
    const resolved = resolveUserPath(root, { env, home })
    if (seenRoots.has(resolved)) continue
    seenRoots.add(resolved)
    expandedRoots.push(resolved)
  }
  const bindingList = []
  const bindingsMap = new Map()
  for (const raw of config.bindings) {
    const binding = normalizeBindingForResolver(raw)
    if (binding === undefined || bindingsMap.has(binding.name)) continue
    bindingsMap.set(binding.name, binding)
    bindingList.push(binding)
  }
  const ctx = {
    rawConfig,
    config,
    env,
    home,
    cwd,
    projectRoot,
    cache,
    clock,
    budget,
    envHash,
    expandedRoots,
    bindingsMap,
    bindingList,
    dshHome: resolveDshHome(env, home),
    pathEnv: lookupEnv(env, 'PATH') ?? '',
    pathext: pathextFor(env),
    scanKey: JSON.stringify([expandedRoots, config.scanDepth]),
    skillName: undefined,
    skillPath: undefined,
    skillDirectory: cwd,
  }
  applySkillContext(ctx, options.skill)
  return ctx
}

// ── createResolver ─────────────────────────────────────────────────────────

/**
 * Create a resolver bound to one context. `evaluate(expr)` receives the
 * expression part only (no `|fallback`); `resolveBinding(binding)` reports a
 * BindingStatus. Neither rejects.
 *
 * @param {object} options - { config, cwd, projectRoot, skill?, env?, home?, now?, cache? }
 */
export function createResolver(options = {}) {
  const ctx = buildContext(options)
  return {
    evaluate: (expr) => evaluateExpression(ctx, expr),
    resolveBinding: (binding) => resolveBindingStatus(ctx, binding),
  }
}

// ── renderSkill ────────────────────────────────────────────────────────────

/**
 * Load frontmatter/body for rendering: the file at `skill.path` wins (extra
 * fields ignored); when the path is absent/unreadable, fall back to in-memory
 * skill fields so callers such as auto-scan and unit tests can render directly.
 */
async function loadSkillContent(ctx, skill) {
  const info = skill !== null && typeof skill === 'object' && !Array.isArray(skill) ? skill : {}
  let pendingError
  if (ctx.skillPath !== undefined) {
    try {
      const raw = await fsp.readFile(ctx.skillPath, 'utf8')
      const parsed = parseSkillMarkdown(raw, ctx.skillPath)
      return {
        name: parsed.name,
        description: parsed.description,
        whenToUse: parsed.whenToUse,
        body: parsed.body,
      }
    } catch (error) {
      pendingError = error
    }
  }
  if (typeof info.raw === 'string') {
    try {
      const parsed = parseSkillMarkdown(info.raw, typeof info.path === 'string' ? info.path : undefined)
      return {
        name: parsed.name,
        description: parsed.description,
        whenToUse: parsed.whenToUse,
        body: parsed.body,
      }
    } catch (error) {
      if (pendingError === undefined) pendingError = error
    }
  }
  if (typeof info.description === 'string' || typeof info.body === 'string' || typeof info.content === 'string') {
    return {
      name: typeof info.name === 'string' && info.name.length > 0 ? info.name : undefined,
      description: typeof info.description === 'string' ? info.description : '',
      whenToUse: typeof info.whenToUse === 'string' && info.whenToUse.length > 0 ? info.whenToUse : undefined,
      body: typeof info.body === 'string' ? info.body : typeof info.content === 'string' ? info.content : '',
    }
  }
  if (pendingError !== undefined) {
    throw pendingError instanceof Error ? pendingError : new Error(errorMessage(pendingError))
  }
  throw new Error('renderSkill requires a readable skill file or in-memory description/body')
}

async function renderSkillInternal(ctx, options = {}) {
  const skill = options.skill !== null && typeof options.skill === 'object' && !Array.isArray(options.skill) ? options.skill : {}
  const fields = await loadSkillContent(ctx, skill)
  if (ctx.skillName === undefined && typeof fields.name === 'string' && fields.name.length > 0) ctx.skillName = fields.name

  const unresolvedMode = options.unresolvedMode === 'empty'
    ? 'empty'
    : options.unresolvedMode === 'keep'
      ? 'keep'
      : ctx.config.unresolvedMode

  const tokens = []
  const unresolved = []
  const evaluate = (expr) => evaluateExpression(ctx, expr)

  const renderField = async (source, field) => {
    const rendered = await renderTemplate(source, evaluate, { unresolvedMode })
    for (const token of rendered.tokens) {
      const fielded = { ...token, field }
      tokens.push(fielded)
      if (fielded.role === 'placeholder' && fielded.ok === false) unresolved.push(fielded)
    }
    return rendered.text
  }

  const description = await renderField(fields.description, 'description')
  let whenToUse
  const hasWhenToUse = typeof fields.whenToUse === 'string' && fields.whenToUse.length > 0
  if (hasWhenToUse) whenToUse = await renderField(fields.whenToUse, 'whenToUse')
  const content = await renderField(fields.body, 'content')

  return {
    description,
    ...(hasWhenToUse ? { whenToUse } : {}),
    content,
    tokens,
    unresolved,
  }
}

/**
 * Render one skill's description, optional whenToUse, and body.
 * @returns {Promise<{description:string, whenToUse?:string, content:string, tokens:object[], unresolved:object[]}>}
 */
export async function renderSkill(options = {}) {
  const ctx = buildContext(options)
  return renderSkillInternal(ctx, options)
}

// ── runAutoScan ────────────────────────────────────────────────────────────

function collectReference(expr, toolRefs, pathRefs, envRefs) {
  if (typeof expr !== 'string') return
  const text = expr.trim()
  if (text.length === 0) return
  const colon = text.indexOf(':')
  if (colon >= 0) {
    const prefix = text.slice(0, colon).trim()
    const name = text.slice(colon + 1).trim()
    if (name.length === 0) return
    if (prefix === 'tool') toolRefs.add(name)
    else if (prefix === 'path') pathRefs.add(name)
    else if (prefix === 'env') envRefs.add(name)
    return
  }
  if (BUILTIN_NAMES.has(text)) return
  if (/[\s=!]/.test(text)) return
  toolRefs.add(text)
}

function compareStrings(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

function skillFieldValue(skill, keys) {
  for (const key of keys) {
    if (typeof skill[key] === 'string') return skill[key]
  }
  return undefined
}

/**
 * Resolve bindings, render every discovered skill, and aggregate unresolved
 * expressions and binding candidates for the settings page.
 *
 * @param {object} options - { config, cwd, projectRoot, skills, warnings, env?, home?, now?, cache? }
 * @returns {Promise<object>} ScanResult (JSON-serializable)
 */
export async function runAutoScan(options = {}) {
  const startedAt = Date.now()
  const baseCtx = buildContext(options)
  const config = baseCtx.config
  const warnings = Array.isArray(options.warnings)
    ? options.warnings.filter((warning) => warning !== null && typeof warning === 'object').map((warning) => ({ ...warning }))
    : []
  const skillsInput = Array.isArray(options.skills) ? options.skills : []

  // 1. Every configured binding, base context (cwd, no skill).
  const bindings = []
  for (const binding of baseCtx.bindingList) bindings.push(await resolveBindingStatus(baseCtx, binding))
  const boundNames = new Set(baseCtx.bindingList.map((binding) => binding.name))

  // 2. Every discovered skill; collect references from raw (unrendered) fields.
  const toolRefs = new Set()
  const pathRefs = new Set()
  const envRefs = new Set()
  const skillStatuses = []
  const unresolvedMap = new Map()

  for (const skill of skillsInput) {
    if (skill === null || typeof skill !== 'object' || Array.isArray(skill)) continue

    const rawDescription = skillFieldValue(skill, ['description'])
    const rawWhenToUse = skillFieldValue(skill, ['whenToUse'])
    const rawBody = skillFieldValue(skill, ['body', 'content'])
    for (const field of [rawDescription, rawWhenToUse, rawBody]) {
      if (typeof field !== 'string' || field.length === 0) continue
      for (const expr of collectExpressions(field)) collectReference(expr, toolRefs, pathRefs, envRefs)
    }
    if (rawBody === undefined && typeof skill.raw === 'string') {
      for (const expr of collectExpressions(skill.raw)) collectReference(expr, toolRefs, pathRefs, envRefs)
    }

    const isDynamic = typeof skill.dynamic === 'boolean'
      ? skill.dynamic
      : hasTemplate(rawDescription) || hasTemplate(rawWhenToUse) || hasTemplate(rawBody)

    const name = typeof skill.name === 'string' ? skill.name : ''
    const sctx = withSkill(baseCtx, skill)
    if (!isDynamic) {
      // Static skills are served verbatim by the filesystem provider; show the
      // same raw fields here (including escaped `\{{` text) instead of running
      // the template engine over content that has no active placeholders.
      skillStatuses.push({
        name: name.length > 0 ? name : (sctx.skillName ?? ''),
        path: typeof skill.path === 'string' ? skill.path : '',
        directory: typeof skill.directory === 'string' ? skill.directory : sctx.skillDirectory,
        source: typeof skill.source === 'string' ? skill.source : '',
        rank: typeof skill.rank === 'number' && Number.isFinite(skill.rank) ? skill.rank : 0,
        description: rawDescription ?? '',
        dynamic: false,
        tokens: [],
        unresolvedCount: 0,
      })
      continue
    }
    try {
      const rendered = await renderSkillInternal(sctx, { skill, unresolvedMode: config.unresolvedMode })
      let tokens = Array.isArray(rendered.tokens) ? rendered.tokens : []
      let unresolvedCount = 0
      for (const token of tokens) {
        if (token.role !== 'placeholder' || token.ok !== false) continue
        unresolvedCount += 1
        const expr = typeof token.expr === 'string' ? token.expr : typeof token.raw === 'string' ? token.raw : ''
        const reason = typeof token.reason === 'string' && token.reason.length > 0 ? token.reason : 'could not be resolved'
        const key = `${expr}\u0000${reason}`
        let entry = unresolvedMap.get(key)
        if (entry === undefined) {
          entry = { expr, reason, usedBy: [] }
          unresolvedMap.set(key, entry)
        }
        const owner = name.length > 0 ? name : (sctx.skillName ?? '')
        if (!entry.usedBy.includes(owner)) entry.usedBy.push(owner)
      }
      skillStatuses.push({
        name: name.length > 0 ? name : (sctx.skillName ?? ''),
        path: typeof skill.path === 'string' ? skill.path : '',
        directory: typeof skill.directory === 'string' ? skill.directory : sctx.skillDirectory,
        source: typeof skill.source === 'string' ? skill.source : '',
        rank: typeof skill.rank === 'number' && Number.isFinite(skill.rank) ? skill.rank : 0,
        description: typeof rendered.description === 'string' ? rendered.description : '',
        dynamic: isDynamic,
        tokens,
        unresolvedCount,
      })
    } catch (error) {
      skillStatuses.push({
        name,
        path: typeof skill.path === 'string' ? skill.path : '',
        directory: typeof skill.directory === 'string' ? skill.directory : '',
        source: typeof skill.source === 'string' ? skill.source : '',
        rank: typeof skill.rank === 'number' && Number.isFinite(skill.rank) ? skill.rank : 0,
        description: rawDescription ?? '',
        dynamic: isDynamic,
        tokens: [],
        unresolvedCount: 0,
        error: boundReason(errorMessage(error)),
      })
    }
  }

  // 3. Candidates.
  const toolOrder = []
  const seenTools = new Set()
  const addToolName = (value) => {
    if (typeof value !== 'string') return
    const name = value.trim()
    if (name.length === 0 || seenTools.has(name)) return
    seenTools.add(name)
    toolOrder.push(name)
  }
  for (const name of config.scanTools) addToolName(name)
  for (const name of toolRefs) addToolName(name)
  const attemptedTools = toolOrder.filter((name) => !boundNames.has(name))

  const candidateMap = new Map()
  const addCandidate = (candidate) => {
    const key = `${candidate.kind}\u0000${candidate.name}\u0000${candidate.value}`
    if (!candidateMap.has(key)) candidateMap.set(key, candidate)
  }

  for (const name of attemptedTools) {
    const result = await resolveToolAuto(baseCtx, name)
    if (!result.ok) continue
    const source = result.origin === 'scan' ? 'scan' : 'path'
    const detail = result.origin === 'scan' ? `Found under ${result.root}` : (result.detail ?? 'Found on PATH')
    addCandidate({ name, kind: 'tool', value: result.value, source, detail })
  }

  for (const name of [...pathRefs].sort(compareStrings)) {
    if (name.length === 0 || boundNames.has(name)) continue
    const result = await resolvePathAuto(baseCtx, name)
    if (!result.ok) continue
    const source = result.origin === 'scan' ? 'scan' : 'inline'
    const detail = result.origin === 'scan' ? `Found under ${result.root}` : 'Resolved from path'
    addCandidate({ name, kind: 'path', value: result.value, source, detail })
  }

  for (const name of [...envRefs].sort(compareStrings)) {
    if (name.length === 0 || boundNames.has(name)) continue
    const value = lookupEnv(baseCtx.env, name)
    if (value === undefined || value.length === 0) continue
    addCandidate({ name, kind: 'env', value: name, source: 'env', detail: 'Set in the Host environment' })
  }

  const candidates = [...candidateMap.values()].sort((left, right) => {
    const kindDelta = (CANDIDATE_KIND_ORDER[left.kind] ?? 9) - (CANDIDATE_KIND_ORDER[right.kind] ?? 9)
    if (kindDelta !== 0) return kindDelta
    const nameDelta = compareStrings(left.name, right.name)
    if (nameDelta !== 0) return nameDelta
    return compareStrings(left.value, right.value)
  })

  let hostnameValue
  try {
    hostnameValue = os.hostname()
  } catch {
    hostnameValue = ''
  }

  return {
    cwd: baseCtx.cwd,
    projectRoot: baseCtx.projectRoot,
    durationMs: Math.max(0, Date.now() - startedAt),
    bindings,
    candidates,
    skills: skillStatuses,
    unresolved: [...unresolvedMap.values()],
    warnings,
    environment: {
      platform: process.platform,
      arch: process.arch,
      hostname: hostnameValue,
      node: process.version,
      home: baseCtx.home,
      dshHome: baseCtx.dshHome,
    },
    scan: {
      tools: attemptedTools.length,
      roots: config.scanRoots.length,
      timedOut: baseCtx.budget.timedOut === true,
    },
  }
}
