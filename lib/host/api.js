/**
 * Host RPC route for the Dynamic skills settings page.
 *
 * One authenticated same-origin endpoint serves machine scanning, skill
 * previews, and catalog refresh. The browser settings page owns all editing and
 * persists through the regular settings service; this route is read-only apart
 * from resetting the provider's cached catalog.
 */
import { isAbsolute, resolve } from 'node:path'
import { stat } from 'node:fs/promises'
import { discoverSkills } from './discovery.js'
import { renderSkill, runAutoScan } from './resolver.js'
import { normalizeConfig } from './schema.js'

export const RPC_PATH = '/dynamic-skills/api/rpc'
const MAX_BODY_BYTES = 1024 * 1024
const OPTION_KEYS = [
  'enabled', 'includeDefaultRoots', 'customSkillDirs', 'bindings', 'scanTools', 'scanRoots',
  'scanDepth', 'scanMaxEntries', 'scanTimeoutMs', 'probeTimeoutMs', 'cacheTtlMs', 'unresolvedMode',
]

class HttpError extends Error {
  constructor(status, code, message) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.code = code
  }
}

function writeJson(res, status, payload, extraHeaders = {}) {
  if (res.headersSent) {
    res.end()
    return
  }
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(body)
}

/** Read and parse one JSON request body with a hard byte cap. */
async function readJsonBody(req) {
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new HttpError(413, 'payload_too_large', 'Request body is too large.')
  }
  const chunks = []
  let size = 0
  let tooLarge = false
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) {
      tooLarge = true
      // Keep draining so the socket can still receive the error response.
      continue
    }
    chunks.push(buffer)
  }
  if (tooLarge) throw new HttpError(413, 'payload_too_large', 'Request body is too large.')
  const raw = Buffer.concat(chunks).toString('utf8')
  if (raw.trim().length === 0) throw new HttpError(400, 'bad_request', 'Request body is required.')
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new HttpError(400, 'bad_request', 'Request body must be valid JSON.')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'bad_request', 'Request body must be a JSON object.')
  }
  return parsed
}

function pickOptions(base, raw) {
  if (raw === undefined || raw === null) return base
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'bad_request', 'options must be an object.')
  }
  const merged = { ...base }
  for (const key of OPTION_KEYS) {
    if (Object.hasOwn(raw, key)) merged[key] = raw[key]
  }
  return normalizeConfig(merged)
}

async function resolveCwd(input, fallback) {
  const fallbackCwd = typeof fallback === 'string' && fallback.length > 0 ? fallback : process.cwd()
  if (input === undefined || input === null || input === '') {
    return isAbsolute(fallbackCwd) ? fallbackCwd : resolve(fallbackCwd)
  }
  if (typeof input !== 'string' || input.length > 4096) {
    throw new HttpError(400, 'bad_request', 'cwd must be a path string.')
  }
  const candidate = resolve(fallbackCwd, input)
  let info
  try {
    info = await stat(candidate)
  } catch {
    throw new HttpError(400, 'cwd_not_found', `Workspace directory does not exist: ${candidate}`)
  }
  if (!info.isDirectory()) {
    throw new HttpError(400, 'cwd_not_found', `Workspace path is not a directory: ${candidate}`)
  }
  return candidate
}

function samePath(left, right) {
  const a = resolve(left)
  const b = resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function simplifyUnresolved(list, skillName) {
  if (!Array.isArray(list)) return []
  return list.map((item) => ({
    expr: typeof item?.expr === 'string' ? item.expr : String(item?.raw ?? ''),
    reason: typeof item?.reason === 'string' ? item.reason : 'could not be resolved',
    usedBy: [skillName],
  }))
}

/**
 * @param {object} deps
 * @param {() => object} deps.getConfig - current normalized config
 * @param {() => object} deps.getCache - current resolver cache
 * @param {() => string} deps.getDefaultCwd - Host default session directory
 * @param {() => void} deps.refresh - clear caches and invalidate the provider
 * @param {object} [deps.logger]
 */
export function createRpcHandler(deps) {
  const log = deps.logger

  async function dispatch(body) {
    const action = body.action
    if (action === 'scan') {
      const fallback = await deps.getDefaultCwd()
      const cwd = await resolveCwd(body.cwd, fallback)
      const config = pickOptions(deps.getConfig(), body.options)
      const discovered = await discoverSkills({ cwd, config })
      return runAutoScan({
        config,
        cwd,
        projectRoot: discovered.projectRoot,
        skills: discovered.skills,
        warnings: discovered.warnings,
        cache: deps.getCache(),
      })
    }
    if (action === 'preview') {
      if (typeof body.skillPath !== 'string' || body.skillPath.length === 0 || body.skillPath.length > 4096) {
        throw new HttpError(400, 'bad_request', 'skillPath must be a non-empty path string.')
      }
      const fallback = await deps.getDefaultCwd()
      const cwd = await resolveCwd(body.cwd, fallback)
      const config = pickOptions(deps.getConfig(), body.options)
      const discovered = await discoverSkills({ cwd, config })
      const skill = discovered.skills.find((candidate) => samePath(candidate.path, body.skillPath))
      if (skill === undefined) {
        throw new HttpError(404, 'skill_not_found', 'That skill is no longer present in the scanned skill roots.')
      }
      const startedAt = Date.now()
      if (skill.dynamic !== true) {
        // Static skills are not shadowed; preview the same raw fields the
        // filesystem provider serves (escaped `\{{` stays literal).
        return {
          name: skill.name,
          path: skill.path,
          directory: skill.directory,
          description: skill.description,
          ...(skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse }),
          content: skill.body,
          dynamic: false,
          template: false,
          tokens: [],
          unresolved: [],
          durationMs: Date.now() - startedAt,
        }
      }
      const rendered = await renderSkill({
        config,
        cwd,
        projectRoot: discovered.projectRoot,
        skill,
        cache: deps.getCache(),
      })
      return {
        name: skill.name,
        path: skill.path,
        directory: skill.directory,
        description: rendered.description,
        ...(rendered.whenToUse === undefined ? {} : { whenToUse: rendered.whenToUse }),
        content: rendered.content,
        dynamic: skill.dynamic === true,
        template: skill.dynamic === true,
        tokens: Array.isArray(rendered.tokens) ? rendered.tokens : [],
        unresolved: simplifyUnresolved(rendered.unresolved, skill.name),
        durationMs: Date.now() - startedAt,
      }
    }
    if (action === 'refresh') {
      deps.refresh()
      return { refreshed: true }
    }
    throw new HttpError(400, 'bad_request', 'Unknown action. Expected scan, preview, or refresh.')
  }

  return async function handle(req, res) {
    try {
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method_not_allowed', message: 'Use POST.' } }, { allow: 'POST' })
        return
      }
      const body = await readJsonBody(req)
      const result = await dispatch(body)
      writeJson(res, 200, { ok: true, result })
    } catch (error) {
      if (error instanceof HttpError) {
        writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      try {
        log?.error?.('dynamic-skills: RPC request failed: %s', message)
      } catch { /* logging must never mask the failure */ }
      writeJson(res, 500, {
        ok: false,
        error: { code: 'internal', message: 'The Dynamic skills Host half failed to complete the request.' },
      })
    }
  }
}

/**
 * Register the exact RPC route on the Host web server.
 * @param {object} ctx - context carrying `webServer`.
 * @param {object} deps - see {@link createRpcHandler}.
 * @returns {() => void} route disposer.
 */
export function registerRpcRoute(ctx, deps) {
  return ctx.webServer.register({
    kind: 'exact',
    path: RPC_PATH,
    auth: 'required',
    handler: createRpcHandler(deps),
  })
}
