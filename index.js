/**
 * Dynamic skills — Host half.
 *
 * Registers a skill provider that shadows templated local skills with a
 * rendered copy. Placeholders are resolved against the current session's
 * workspace and machine-local bindings; static skills stay with the shipped
 * filesystem provider. The optional Web route powers the settings page.
 */
import { readFile } from 'node:fs/promises'
import { existsSync, watch, watchFile, unwatchFile } from 'node:fs'
import { Config as ConfigSchema, unwrapConfig } from './lib/host/schema.js'
import { discoverSkills, findProjectRoot, parseSkillMarkdown } from './lib/host/discovery.js'
import { createResolver, createResolverCache, renderSkill } from './lib/host/resolver.js'
import { hasTemplate, renderTemplate } from './lib/host/template.js'
import { registerRpcRoute } from './lib/host/api.js'

export const name = '@local/dsh-dynamic-skills'
export const inject = ['skills']
export const Config = ConfigSchema

const PROVIDER_NAME = 'dynamic-skills'
const PROVIDER_SOURCE = PROVIDER_NAME
const WATCH_DEBOUNCE_MS = 100

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function cleanDescription(rendered, fallback, name) {
  const text = typeof rendered === 'string' ? rendered.trim() : ''
  if (text.length > 0) return text
  const raw = typeof fallback === 'string' ? fallback.trim() : ''
  if (raw.length > 0) return raw
  return `Dynamic skill ${name}`
}

function cleanWhenToUse(rendered, fallback) {
  const text = typeof rendered === 'string' ? rendered.trim() : ''
  if (text.length > 0) return text
  const raw = typeof fallback === 'string' ? fallback.trim() : ''
  return raw.length > 0 ? raw : undefined
}

/**
 * @param {object} ctx
 * @param {object} config - Loader row config with volatile references.
 */
export function apply(ctx, config) {
  const getConfig = () => unwrapConfig(config)
  let cache = createResolverCache()
  const controls = new Set()
  const trackControl = (control) => {
    controls.add(control)
    try {
      control.signal?.addEventListener('abort', () => controls.delete(control), { once: true })
    } catch { /* ignore */ }
  }
  const invalidateProviders = () => {
    for (const control of [...controls]) {
      try {
        control.invalidate()
      } catch (error) {
        ctx.logger?.warn?.('dynamic-skills: invalidation failed: %s', errorMessage(error))
      }
    }
  }
  let disposed = false

  const resetCache = () => {
    cache = createResolverCache()
  }

  const readDefaultCwd = () => {
    // Settings has no session of its own. Prefer the newest registered
    // workspace, which is the project the user most likely just opened; fall
    // back to the deployment default or the process directory. Session-time
    // rendering never uses this: each provider call receives the Agent's cwd.
    try {
      const registry = ctx.get('workspaceRegistry')
      const workspaces = registry?.list?.()
      if (Array.isArray(workspaces)) {
        for (const workspace of workspaces) {
          const candidate = workspace?.path
          if (typeof candidate !== 'string' || candidate.length === 0) continue
          if (existsSync(candidate)) return candidate
        }
      }
    } catch { /* fall through to the deployment default */ }
    try {
      const workingDirectory = ctx.get('workingDirectory')
      const value = workingDirectory?.defaultDirectory
      if (typeof value === 'string' && value.length > 0) return value
    } catch { /* fall through */ }
    return process.cwd()
  }

  // Skill lookups name an execution host only when one is selected. A local
  // alias selection still refers to files this plugin can read; anything else
  // belongs to the host-aware filesystem provider.
  const isLocalHost = (host) => {
    if (host === undefined || host === null) return true
    try {
      const localAlias = ctx.get('toolExecHosts')?.localAlias
      if (typeof localAlias === 'string') {
        if (typeof host === 'string') return host === localAlias
        if (typeof host === 'object' && typeof host.id === 'string') return host.id === localAlias
      }
    } catch { /* fall through */ }
    return false
  }

  // ── filesystem watchers for roots and skill directories ───────────────
  const watchers = new Map()
  const polls = new Map()
  let watchTimer

  const scheduleInvalidate = () => {
    if (disposed) return
    if (watchTimer !== undefined) clearTimeout(watchTimer)
    watchTimer = setTimeout(() => {
      watchTimer = undefined
      if (disposed) return
      resetCache()
      invalidateProviders()
    }, WATCH_DEBOUNCE_MS)
    if (typeof watchTimer.unref === 'function') watchTimer.unref()
  }

  const closeWatcher = (target) => {
    try {
      target.close()
    } catch { /* already closed */ }
  }

  const refreshWatchers = (roots, skills) => {
    if (disposed) return
    const desiredDirs = new Set()
    const desiredPolls = new Set()
    for (const root of roots) {
      if (root.exists) desiredDirs.add(root.path)
      else desiredPolls.add(root.path)
    }
    for (const skill of skills) {
      if (typeof skill.directory === 'string' && skill.directory.length > 0) desiredDirs.add(skill.directory)
    }
    // Prune targets that left the current root set.
    for (const [path, watcher] of [...watchers]) {
      if (!desiredDirs.has(path)) {
        closeWatcher(watcher)
        watchers.delete(path)
      }
    }
    for (const [path, listener] of [...polls]) {
      if (!desiredPolls.has(path)) {
        try { unwatchFile(path, listener) } catch { /* ignore */ }
        polls.delete(path)
      }
    }
    for (const path of desiredDirs) {
      if (watchers.has(path)) continue
      if (polls.has(path)) {
        try { unwatchFile(path, polls.get(path)) } catch { /* ignore */ }
        polls.delete(path)
      }
      try {
        const watcher = watch(path, { persistent: false }, () => scheduleInvalidate())
        watcher.on('error', () => {
          closeWatcher(watcher)
          if (watchers.get(path) === watcher) watchers.delete(path)
        })
        watchers.set(path, watcher)
      } catch {
        // An unreadable/vanished directory is not fatal; discovery already
        // reported its state, and a later refresh can retry the watch.
      }
    }
    for (const path of desiredPolls) {
      if (polls.has(path) || watchers.has(path)) continue
      const listener = (current) => {
        if (disposed) return
        if (current.isDirectory()) scheduleInvalidate()
      }
      try {
        watchFile(path, { persistent: false, interval: 1000 }, listener)
        polls.set(path, listener)
      } catch { /* ignore unsupported watchFile target */ }
    }
  }

  ctx.effect(() => () => {
    disposed = true
    if (watchTimer !== undefined) clearTimeout(watchTimer)
    for (const watcher of watchers.values()) closeWatcher(watcher)
    watchers.clear()
    for (const [path, listener] of polls) {
      try { unwatchFile(path, listener) } catch { /* ignore */ }
    }
    polls.clear()
  }, 'dynamic-skills: directory watchers')

  // ── skill provider ─────────────────────────────────────────────────────
  const provider = {
    name: PROVIDER_NAME,

    async list(options = {}) {
      const cfg = getConfig()
      if (!cfg.enabled) return []
      // A non-local execution host owns its own skill roots; local paths would
      // be wrong there, so leave those skills to the host-aware provider.
      if (!isLocalHost(options.host)) return []
      const cwd = typeof options.cwd === 'string' && options.cwd.length > 0 ? options.cwd : readDefaultCwd()
      let discovered
      try {
        discovered = await discoverSkills({ cwd, config: cfg })
      } catch (error) {
        ctx.logger?.warn?.('dynamic-skills: skill discovery failed: %s', errorMessage(error))
        return { candidates: [], complete: false }
      }
      refreshWatchers(discovered.roots, discovered.skills)
      const candidates = []
      for (const skill of discovered.skills) {
        if (!skill.dynamic) continue
        let description = skill.description
        let whenToUse = skill.whenToUse
        try {
          const resolver = createResolver({
            config: cfg,
            cwd,
            projectRoot: discovered.projectRoot,
            skill: { name: skill.name, path: skill.path, directory: skill.directory },
            cache,
          })
          if (hasTemplate(skill.description)) {
            const rendered = await renderTemplate(skill.description, (expr) => resolver.evaluate(expr), {
              unresolvedMode: cfg.unresolvedMode,
            })
            description = rendered.text
          }
          if (typeof skill.whenToUse === 'string' && hasTemplate(skill.whenToUse)) {
            const rendered = await renderTemplate(skill.whenToUse, (expr) => resolver.evaluate(expr), {
              unresolvedMode: cfg.unresolvedMode,
            })
            whenToUse = rendered.text
          }
        } catch (error) {
          ctx.logger?.warn?.('dynamic-skills: could not render description for "%s": %s', skill.name, errorMessage(error))
        }
        const renderedDescription = cleanDescription(description, skill.description, skill.name)
        const renderedWhenToUse = cleanWhenToUse(whenToUse, skill.whenToUse)
        candidates.push({
          name: skill.name,
          description: renderedDescription,
          ...(renderedWhenToUse === undefined ? {} : { whenToUse: renderedWhenToUse }),
          invocation: skill.invocation,
          source: skill.source,
          provider: PROVIDER_SOURCE,
          resourceBase: { kind: 'directory', path: skill.directory },
          rank: skill.rank,
          locator: {
            path: skill.path,
            directory: skill.directory,
            source: skill.source,
            rank: skill.rank,
          },
          path: skill.path,
        })
      }
      return candidates
    },

    async get(candidate, options = {}) {
      if (!getConfig().enabled) return undefined
      if (!isLocalHost(options.host)) return undefined
      const locator = candidate?.locator !== null && typeof candidate?.locator === 'object' ? candidate.locator : {}
      const filePath = typeof locator.path === 'string' ? locator.path : candidate?.path
      const directory = typeof locator.directory === 'string'
        ? locator.directory
        : (candidate?.resourceBase?.kind === 'directory' ? candidate.resourceBase.path : undefined)
      if (typeof filePath !== 'string' || typeof directory !== 'string') return undefined
      let raw
      try {
        raw = await readFile(filePath, 'utf8')
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
          ctx.logger?.warn?.('dynamic-skills: could not read "%s": %s', filePath, errorMessage(error))
        }
        return undefined
      }
      let parsed
      try {
        parsed = parseSkillMarkdown(raw, filePath)
      } catch (error) {
        ctx.logger?.warn?.('dynamic-skills: skill "%s" is no longer valid: %s', candidate.name, errorMessage(error))
        return undefined
      }
      if (parsed.name !== candidate.name) return undefined
      const cfg = getConfig()
      const cwd = typeof options.cwd === 'string' && options.cwd.length > 0 ? options.cwd : readDefaultCwd()
      let projectRoot = cwd
      try {
        projectRoot = await findProjectRoot(cwd)
      } catch { /* use cwd */ }
      let rendered
      try {
        rendered = await renderSkill({
          config: cfg,
          cwd,
          projectRoot,
          skill: { name: parsed.name, path: filePath, directory },
          cache,
        })
      } catch (error) {
        ctx.logger?.warn?.('dynamic-skills: could not render "%s": %s', parsed.name, errorMessage(error))
        rendered = {
          description: parsed.description,
          whenToUse: parsed.whenToUse,
          content: parsed.body,
          tokens: [],
          unresolved: [],
        }
      }
      const description = cleanDescription(rendered.description, parsed.description, parsed.name)
      const whenToUse = cleanWhenToUse(rendered.whenToUse, parsed.whenToUse)
      return {
        name: parsed.name,
        description,
        ...(whenToUse === undefined ? {} : { whenToUse }),
        invocation: parsed.invocation,
        source: typeof locator.source === 'string' ? locator.source : candidate.source,
        provider: PROVIDER_SOURCE,
        resourceBase: { kind: 'directory', path: directory },
        path: filePath,
        content: typeof rendered.content === 'string' ? rendered.content : parsed.body,
      }
    },
  }

  // Skill providers are layered by scope. Agent presets commonly mount the
  // filesystem provider in their own nearer layer, which would shadow a
  // host-global provider for every agent regardless of rank. Register both:
  // the global provider covers unscoped/non-preset lookups, while a provider
  // on each live agent's own context sits in the nearest layer and shadows the
  // preset's raw filesystem copy of a dynamic skill.
  const agentProviders = new Map()
  const ensureAgentProvider = (agent) => {
    if (disposed || !agent || !agent.ctx || agentProviders.has(agent)) return
    try {
      // `agent.ctx` itself does not inject the skills service, so load a small
      // child plugin that does; it inherits the agent's scope, so its provider
      // lands in the agent layer, and its fiber is disposed with the agent.
      const fiber = agent.ctx.inject(['skills'], (child) => {
        child.effect(() => child.skills.registerProvider((control) => {
          trackControl(control)
          return provider
        }), 'dynamic-skills: agent provider')
      })
      agentProviders.set(agent, () => {
        try {
          const pending = fiber?.dispose?.()
          if (pending && typeof pending.catch === 'function') pending.catch(() => {})
        } catch { /* already disposed */ }
      })
    } catch (error) {
      ctx.logger?.warn?.('dynamic-skills: could not register per-agent provider: %s', errorMessage(error))
    }
  }

  ctx.skills.registerProvider((control) => {
    trackControl(control)
    return provider
  })

  ctx.effect(() => () => {
    for (const dispose of [...agentProviders.values()]) {
      try { dispose() } catch { /* agent context may already be disposed */ }
    }
    agentProviders.clear()
  }, 'dynamic-skills: agent providers')

  ctx.on('agent/created', ({ agent }) => {
    ensureAgentProvider(agent)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    agentProviders.delete(agent)
  })
  ctx.inject(['agents'], (child) => {
    try {
      for (const agent of child.agents.list()) ensureAgentProvider(agent)
    } catch (error) {
      ctx.logger?.warn?.('dynamic-skills: could not enumerate existing agents: %s', errorMessage(error))
    }
  })

  // Volatile config writes do not remount the plugin; rebuild caches and let
  // the skill registry refresh catalogs on its own next read.
  ctx.on('loader/volatile-update', () => {
    resetCache()
    invalidateProviders()
  })

  // Own settings page: hide the generic schema-generated page where a client
  // would otherwise offer one.
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber), 'dynamic-skills: settings presentation')
  })

  // Optional Web RPC for the settings page.
  ctx.inject(['webServer'], (child) => {
    const refresh = () => {
      resetCache()
      invalidateProviders()
    }
    child.effect(() => registerRpcRoute(child, {
      getConfig,
      getCache: () => cache,
      getDefaultCwd: readDefaultCwd,
      refresh,
      logger: ctx.logger,
    }), 'dynamic-skills: settings RPC route')
  })
}
