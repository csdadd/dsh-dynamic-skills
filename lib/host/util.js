/**
 * Small, dependency-free helpers shared by the Host core modules.
 *
 * Nothing here touches the network or the Harness runtime; only Node built-ins.
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const IS_WINDOWS = process.platform === 'win32'

/** Render any thrown value as a concise message. */
export function errorMessage(error) {
  if (error instanceof Error && typeof error.message === 'string' && error.message.length > 0) return error.message
  if (typeof error === 'string') return error
  if (error && typeof error === 'object' && typeof error.message === 'string') return error.message
  return String(error)
}

/** Hard-cap a diagnostic string (used for reasons/errors: contract caps them at 300 chars). */
export function truncate(text, max = 300) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  if (value.length <= max) return value
  if (max <= 1) return value.slice(0, Math.max(0, max))
  return `${value.slice(0, max - 1)}…`
}

/** Case-aware environment lookup: Windows environment names are case-insensitive. */
export function lookupEnv(env, name) {
  if (!env || typeof env !== 'object' || typeof name !== 'string' || name.length === 0) return undefined
  if (Object.hasOwn(env, name)) {
    const value = env[name]
    return value === undefined || value === null ? undefined : String(value)
  }
  if (!IS_WINDOWS) return undefined
  const lower = name.toLowerCase()
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() !== lower) continue
    const value = env[key]
    return value === undefined || value === null ? undefined : String(value)
  }
  return undefined
}

/** Resolve the user's home directory, preferring an explicit path. */
export function resolveHome(home) {
  if (typeof home === 'string' && home.trim().length > 0) return path.resolve(home.trim())
  return path.resolve(os.homedir())
}

/**
 * Expand `~`, `%VAR%`, and `${VAR}` in a path-like string. Unknown variables are
 * left untouched so a literal `%` in a filename still works.
 */
export function expandPath(input, { env = process.env, home } = {}) {
  if (typeof input !== 'string') return ''
  let text = input
  if (text.includes('${')) {
    text = text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, name) => {
      const value = lookupEnv(env, name)
      return value === undefined ? match : value
    })
  }
  if (text.includes('%')) {
    text = text.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (match, name) => {
      const value = lookupEnv(env, name)
      return value === undefined ? match : value
    })
  }
  if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) {
    const resolvedHome = resolveHome(home)
    text = text === '~' ? resolvedHome : path.join(resolvedHome, text.slice(2))
  }
  return text
}

/**
 * Expand and resolve a path-like input against `base`.
 * Absolute paths (after expansion) are returned normalized.
 */
export function resolvePathInput(input, base, { env = process.env, home } = {}) {
  const expanded = expandPath(input, { env, home })
  if (path.isAbsolute(expanded)) return path.normalize(expanded)
  return path.resolve(base, expanded)
}

/**
 * Resolve a user-configured directory (`customSkillDirs`, `scanRoots`):
 * `~` / env expansion, with relative paths resolved against the user's home.
 */
export function resolveUserPath(input, { env = process.env, home } = {}) {
  const resolvedHome = resolveHome(home)
  const expanded = expandPath(input, { env, home: resolvedHome })
  if (path.isAbsolute(expanded)) return path.normalize(expanded)
  return path.resolve(resolvedHome, expanded)
}

/** Resolve the DSH home directory: `$DSH_HOME` or `<home>/.dsh`. */
export function resolveDshHome(env, home) {
  const resolvedHome = resolveHome(home)
  const configured = lookupEnv(env, 'DSH_HOME')
  if (typeof configured === 'string' && configured.trim().length > 0) {
    return resolvePathInput(configured.trim(), resolvedHome, { env, home: resolvedHome })
  }
  return path.join(resolvedHome, '.dsh')
}

/** Resolve the shared agents home directory: `$DSH_AGENTS_HOME` or `<home>/.agents`. */
export function resolveAgentsHome(env, home) {
  const resolvedHome = resolveHome(home)
  const configured = lookupEnv(env, 'DSH_AGENTS_HOME')
  if (typeof configured === 'string' && configured.trim().length > 0) {
    return resolvePathInput(configured.trim(), resolvedHome, { env, home: resolvedHome })
  }
  return path.join(resolvedHome, '.agents')
}

/**
 * Nearest ancestor of `cwd` containing a `.git` entry (directory or worktree
 * file), else `cwd` itself. Purely lexical + existsSync; never throws.
 */
export function findProjectRootSync(cwd) {
  const start = path.resolve(typeof cwd === 'string' && cwd.trim().length > 0 ? cwd : process.cwd())
  let current = start
  for (;;) {
    try {
      if (existsSync(path.join(current, '.git'))) return current
    } catch { /* keep walking upward */ }
    const parent = path.dirname(current)
    if (parent === current) return start
    current = parent
  }
}

/** Stable fingerprint of an environment object, for cache keys. */
export function envFingerprint(env) {
  const source = env && typeof env === 'object' ? env : {}
  const entries = Object.keys(source).sort()
  const hash = createHash('sha1')
  for (const key of entries) {
    hash.update(key)
    hash.update('\u0000')
    hash.update(String(source[key]))
    hash.update('\u0001')
  }
  return hash.digest('hex')
}
