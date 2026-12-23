/**
 * Config schema and normalization for Dynamic skills.
 *
 * The Loader validates the row config against {@link Config}; every field is
 * volatile so the settings page can update it live through `configForms`
 * without remounting the plugin. `unwrapConfig` turns the Loader's volatile
 * references into a plain, normalized object for the provider and RPC route.
 */
import z from '@deepseek-ai/schemastery'

export const BINDING_KINDS = ['tool', 'path', 'env', 'text', 'probe']

export const DEFAULT_SCAN_TOOLS = ['python', 'python3', 'node', 'npm', 'pnpm', 'git', 'uv', 'ffmpeg']

export const LIMITS = Object.freeze({
  bindings: 200,
  customSkillDirs: 50,
  scanTools: 100,
  scanRoots: 50,
  bindingName: 80,
  bindingValue: 4096,
  bindingArgs: 32,
  bindingArg: 1024,
  bindingDescription: 512,
  directory: 1024,
  scanDepth: [1, 6],
  scanMaxEntries: [50, 20000],
  scanTimeoutMs: [250, 30000],
  probeTimeoutMs: [250, 30000],
  cacheTtlMs: [0, 600000],
})

export const DEFAULTS = Object.freeze({
  enabled: true,
  includeDefaultRoots: true,
  customSkillDirs: [],
  bindings: [],
  scanTools: [...DEFAULT_SCAN_TOOLS],
  scanRoots: [],
  scanDepth: 2,
  scanMaxEntries: 2000,
  scanTimeoutMs: 3000,
  probeTimeoutMs: 5000,
  cacheTtlMs: 30000,
  unresolvedMode: 'keep',
})

const BINDING_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/
const BINDING_NAME_MAX = LIMITS.bindingName

/** Whether a string is a valid binding/placeholder name. */
export function isValidBindingName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= BINDING_NAME_MAX && BINDING_NAME.test(name)
}

const BindingSchema = z.object({
  name: z.string().min(1).max(BINDING_NAME_MAX).required(),
  kind: z.union([
    z.const('tool'), z.const('path'), z.const('env'), z.const('text'), z.const('probe'),
  ]).default('text'),
  value: z.string().max(LIMITS.bindingValue).required(),
  args: z.array(z.string().max(LIMITS.bindingArg)).max(LIMITS.bindingArgs).default([]),
  description: z.string().max(LIMITS.bindingDescription).default(''),
})

/**
 * Loader row schema. `.volatile()` returns a copy in DSH's schemastery, so each
 * marked schema is passed directly into the object (never called for effect).
 */
export const Config = z.object({
  enabled: z.boolean().default(DEFAULTS.enabled).volatile(),
  includeDefaultRoots: z.boolean().default(DEFAULTS.includeDefaultRoots).volatile(),
  customSkillDirs: z.array(z.string().max(LIMITS.directory)).max(LIMITS.customSkillDirs).default([]).volatile(),
  bindings: z.array(BindingSchema).max(LIMITS.bindings).default([]).volatile(),
  scanTools: z.array(z.string().max(LIMITS.directory)).max(LIMITS.scanTools).default([...DEFAULT_SCAN_TOOLS]).volatile(),
  scanRoots: z.array(z.string().max(LIMITS.directory)).max(LIMITS.scanRoots).default([]).volatile(),
  scanDepth: z.number().step(1).min(LIMITS.scanDepth[0]).max(LIMITS.scanDepth[1]).default(DEFAULTS.scanDepth).volatile(),
  scanMaxEntries: z.number().step(1).min(LIMITS.scanMaxEntries[0]).max(LIMITS.scanMaxEntries[1]).default(DEFAULTS.scanMaxEntries).volatile(),
  scanTimeoutMs: z.number().step(1).min(LIMITS.scanTimeoutMs[0]).max(LIMITS.scanTimeoutMs[1]).default(DEFAULTS.scanTimeoutMs).volatile(),
  probeTimeoutMs: z.number().step(1).min(LIMITS.probeTimeoutMs[0]).max(LIMITS.probeTimeoutMs[1]).default(DEFAULTS.probeTimeoutMs).volatile(),
  cacheTtlMs: z.number().step(1).min(LIMITS.cacheTtlMs[0]).max(LIMITS.cacheTtlMs[1]).default(DEFAULTS.cacheTtlMs).volatile(),
  unresolvedMode: z.union([z.const('keep'), z.const('empty')]).default(DEFAULTS.unresolvedMode).volatile(),
})

/** Read a volatile reference or a plain value. */
function readValue(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try {
      return value.get()
    } catch {
      return undefined
    }
  }
  return value
}

function readString(value, max) {
  if (typeof value !== 'string') return ''
  return value.length > max ? value.slice(0, max) : value
}

function clampInt(value, [min, max], fallback) {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

function stringList(value, { maxItems, maxLength, trim = true }) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const result = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const text = trim ? item.trim() : item
    if (text.length === 0 || text.length > maxLength) continue
    if (seen.has(text)) continue
    seen.add(text)
    result.push(text)
    if (result.length >= maxItems) break
  }
  return result
}

/**
 * Normalize one binding input. Returns undefined when the name/value cannot
 * describe a usable binding. This is tolerant of partial RPC input; the schema
 * remains the strict authoring contract.
 * @param raw - unknown binding object.
 * @returns normalized binding or undefined.
 */
export function normalizeBinding(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw
  const name = typeof record.name === 'string' ? record.name.trim() : ''
  if (!isValidBindingName(name)) return undefined
  const kind = BINDING_KINDS.includes(record.kind) ? record.kind : 'text'
  const value = readString(record.value, LIMITS.bindingValue)
  if (kind !== 'text' && value.trim().length === 0) return undefined
  let args = []
  if (Array.isArray(record.args)) {
    args = record.args
      .filter((arg) => typeof arg === 'string')
      .map((arg) => readString(arg, LIMITS.bindingArg))
      .slice(0, LIMITS.bindingArgs)
  }
  return {
    name,
    kind,
    value,
    args,
    description: readString(record.description, LIMITS.bindingDescription),
  }
}

/**
 * Normalize a candidate config object (plain or containing volatile refs) into
 * the complete EffectiveConfig shape. Never throws; defaults fill missing or
 * invalid fields. Existing binding names win over later duplicates.
 * @param raw - plain config or a Loader config with `.get()` fields.
 * @returns complete normalized configuration.
 */
export function normalizeConfig(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const bindings = []
  const seenBindings = new Set()
  const rawBindings = readValue(source.bindings)
  if (Array.isArray(rawBindings)) {
    for (const item of rawBindings) {
      const binding = normalizeBinding(item)
      if (binding === undefined || seenBindings.has(binding.name)) continue
      seenBindings.add(binding.name)
      bindings.push(binding)
      if (bindings.length >= LIMITS.bindings) break
    }
  }
  const enabled = readValue(source.enabled)
  const includeDefaultRoots = readValue(source.includeDefaultRoots)
  const unresolvedMode = readValue(source.unresolvedMode)
  const rawScanTools = readValue(source.scanTools)
  return {
    enabled: typeof enabled === 'boolean' ? enabled : DEFAULTS.enabled,
    includeDefaultRoots: typeof includeDefaultRoots === 'boolean' ? includeDefaultRoots : DEFAULTS.includeDefaultRoots,
    customSkillDirs: stringList(readValue(source.customSkillDirs), {
      maxItems: LIMITS.customSkillDirs,
      maxLength: LIMITS.directory,
    }),
    bindings,
    scanTools: Array.isArray(rawScanTools)
      ? stringList(rawScanTools, { maxItems: LIMITS.scanTools, maxLength: LIMITS.directory })
      : [...DEFAULT_SCAN_TOOLS],
    scanRoots: stringList(readValue(source.scanRoots), {
      maxItems: LIMITS.scanRoots,
      maxLength: LIMITS.directory,
    }),
    scanDepth: clampInt(readValue(source.scanDepth), LIMITS.scanDepth, DEFAULTS.scanDepth),
    scanMaxEntries: clampInt(readValue(source.scanMaxEntries), LIMITS.scanMaxEntries, DEFAULTS.scanMaxEntries),
    scanTimeoutMs: clampInt(readValue(source.scanTimeoutMs), LIMITS.scanTimeoutMs, DEFAULTS.scanTimeoutMs),
    probeTimeoutMs: clampInt(readValue(source.probeTimeoutMs), LIMITS.probeTimeoutMs, DEFAULTS.probeTimeoutMs),
    cacheTtlMs: clampInt(readValue(source.cacheTtlMs), LIMITS.cacheTtlMs, DEFAULTS.cacheTtlMs),
    unresolvedMode: unresolvedMode === 'empty' ? 'empty' : 'keep',
  }
}

/** Alias used by the Host entry: read a Loader config object into plain values. */
export function unwrapConfig(raw) {
  return normalizeConfig(raw)
}
