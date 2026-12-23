/**
 * Local skill discovery for Dynamic skills.
 *
 * Mirrors the shipped filesystem provider's roots, ranks and one-level layout
 * (`<root>/<name>/SKILL.md` bundles and `<root>/<name>.md` flat files) while
 * parsing frontmatter with a self-contained YAML subset (no third-party
 * dependencies, no shell, no network).
 */
import { isUtf8 } from 'node:buffer'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { hasTemplate } from './template.js'
import {
  errorMessage,
  findProjectRootSync,
  resolveAgentsHome,
  resolveDshHome,
  resolveHome,
  resolvePathInput,
  resolveUserPath,
} from './util.js'

/** Ranks are one below the filesystem provider's ranks (100/200/300/400/500). */
export const SOURCE_RANKS = Object.freeze({
  'project-dsh': 90,
  'project-agents': 190,
  custom: 290,
  'user-dsh': 390,
  'user-agents': 490,
})

export const MAX_SKILL_BYTES = 1024 * 1024
export const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

const LEGACY_INVOCATION_KEYS = [
  ['disableModelInvocation', 'disable-model-invocation'],
  ['modelInvocable', 'disable-model-invocation'],
  ['userInvocable', 'user-invocable'],
]

const RECORDED_KEYS = new Set([
  'name',
  'description',
  'whenToUse',
  'disable-model-invocation',
  'user-invocable',
  ...LEGACY_INVOCATION_KEYS.map(([legacy]) => legacy),
])

const TOP_LEVEL_KEY = /^([A-Za-z_][A-Za-z0-9_.-]*)[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/

// ── YAML subset ────────────────────────────────────────────────────────────

function isBlankLine(line) {
  return line.trim().length === 0
}

function indentWidth(line) {
  const match = /^[ \t]*/.exec(line)
  return match === null ? 0 : match[0].length
}

function stripPlainComment(text) {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t')) {
      return text.slice(0, i).replace(/[ \t]+$/, '')
    }
  }
  return text.replace(/[ \t]+$/, '')
}

/** Plain scalars that YAML 1.2 resolves to non-string values (bool, null, number). */
function isTypedPlain(value) {
  if (/^(?:true|false)$/i.test(value)) return true
  if (/^(?:null|~)$/i.test(value)) return true
  if (/^[-+]?(?:0|[1-9][0-9_]*)(?:\.[0-9_]*)?(?:[eE][-+]?[0-9]+)?$/.test(value)) return true
  if (/^[-+]?\.(?:inf|Inf|INF)$/.test(value) || /^\.(?:nan|NaN|NAN)$/.test(value)) return true
  if (/^0x[0-9a-fA-F_]+$/.test(value) || /^0o[0-7_]+$/.test(value)) return true
  return false
}

function parseQuotedScalar(text) {
  const quote = text[0]
  let value = ''
  if (quote === "'") {
    let i = 1
    let closed = false
    while (i < text.length) {
      const ch = text[i]
      if (ch === "'") {
        if (text[i + 1] === "'") {
          value += "'"
          i += 2
          continue
        }
        closed = true
        i += 1
        break
      }
      value += ch
      i += 1
    }
    if (!closed) throw new Error('unterminated single-quoted scalar')
    assertScalarTail(text.slice(i))
    return { type: 'string', value }
  }

  // Double-quoted scalar with YAML escapes. Unknown escapes keep the backslash
  // so Windows-style paths written in double quotes are not destroyed.
  const simple = {
    0: '\0',
    a: '\x07',
    b: '\b',
    t: '\t',
    '\t': '\t',
    n: '\n',
    v: '\v',
    f: '\f',
    r: '\r',
    e: '\x1b',
    ' ': ' ',
    '"': '"',
    '/': '/',
    '\\': '\\',
    N: '\u0085',
    _: '\u00a0',
    L: '\u2028',
    P: '\u2029',
  }
  let i = 1
  let closed = false
  while (i < text.length) {
    const ch = text[i]
    if (ch === '"') {
      closed = true
      i += 1
      break
    }
    if (ch !== '\\') {
      value += ch
      i += 1
      continue
    }
    const next = text[i + 1]
    if (next === undefined) break
    if (Object.hasOwn(simple, next)) {
      value += simple[next]
      i += 2
      continue
    }
    if (next === 'x' || next === 'u' || next === 'U') {
      const length = next === 'x' ? 2 : next === 'u' ? 4 : 8
      const hex = text.slice(i + 2, i + 2 + length)
      if (hex.length === length && /^[0-9a-fA-F]+$/.test(hex)) {
        const codePoint = Number.parseInt(hex, 16)
        if (codePoint <= 0x10ffff) {
          value += String.fromCodePoint(codePoint)
          i += 2 + length
          continue
        }
      }
      value += `\\${next}`
      i += 2
      continue
    }
    value += `\\${next}`
    i += 2
  }
  if (!closed) throw new Error('unterminated double-quoted scalar')
  assertScalarTail(text.slice(i))
  return { type: 'string', value }
}

function assertScalarTail(tail) {
  const rest = tail.trim()
  if (rest.length === 0 || rest.startsWith('#')) return
  throw new Error('unexpected characters after quoted scalar')
}

function parseBlockIndicator(content) {
  let text = content.trim()
  if (!/^[|>]/.test(text)) return undefined
  const commentAt = text.search(/[ \t]#/)
  if (commentAt >= 0) text = text.slice(0, commentAt).trim()
  const match = /^([|>])(?:([+-])(\d?)|(\d?)([+-])?)$/.exec(text)
  if (match === null) return undefined
  return {
    style: match[1],
    chomp: match[2] || match[5] || '',
    indent: match[3] || match[4] || '',
  }
}

function formatBlockScalar(rawLines, indicator) {
  const nonBlank = rawLines.filter((line) => !isBlankLine(line))
  if (nonBlank.length === 0) return ''
  let indent = Number.parseInt(indicator.indent || '', 10)
  if (!Number.isFinite(indent) || indent < 1) {
    indent = Math.min(...nonBlank.map((line) => indentWidth(line)))
    if (indent < 1) indent = 1
  }
  const contentLines = rawLines.map((line) => {
    if (isBlankLine(line)) return ''
    return line.length > indent ? line.slice(indent) : ''
  })
  let trailing = 0
  while (trailing < contentLines.length && contentLines[contentLines.length - 1 - trailing] === '') trailing++
  const core = trailing > 0 ? contentLines.slice(0, contentLines.length - trailing) : contentLines
  const chomp = indicator.chomp

  if (indicator.style === '|') {
    if (chomp === '+') return `${contentLines.join('\n')}\n`
    const joined = core.join('\n')
    if (chomp === '-') return joined
    return joined.length > 0 ? `${joined}\n` : ''
  }

  // Folded: single newlines fold to spaces, blank lines become newlines.
  let folded = ''
  let previousEmpty = true
  for (const line of core) {
    if (line === '') {
      folded += '\n'
      previousEmpty = true
      continue
    }
    if (folded.length > 0 && !previousEmpty) folded += ' '
    folded += line
    previousEmpty = false
  }
  if (chomp === '+') return `${folded}${'\n'.repeat(trailing + 1)}`
  if (chomp === '-') return folded
  return folded.length > 0 ? `${folded}\n` : ''
}

function collectIndented(lines, index) {
  let cursor = index + 1
  const collected = []
  while (cursor < lines.length) {
    const line = lines[cursor]
    if (isBlankLine(line) || /^[ \t]/.test(line)) {
      collected.push(line)
      cursor += 1
      continue
    }
    break
  }
  return { lines: collected, next: cursor - 1 }
}

function skipIndented(lines, index) {
  return collectIndented(lines, index).next
}

/**
 * Parse the YAML subset used by SKILL.md frontmatter.
 * Returns a Map of top-level key -> scalar descriptor.
 */
function parseYamlSubset(yamlText) {
  const lines = yamlText.split('\n')
  const fields = new Map()

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (isBlankLine(line)) continue
    const trimmedStart = line.trimStart()
    if (trimmedStart.startsWith('#')) continue
    if (/^[ \t]/.test(line)) continue // stray continuation of an ignored key
    if (trimmedStart === '---' || trimmedStart === '...') continue

    const match = TOP_LEVEL_KEY.exec(line)
    if (match === null) throw new Error(`invalid YAML frontmatter: expected "key: value" on line ${i + 1}`)
    const key = match[1]
    if (fields.has(key)) throw new Error(`invalid YAML frontmatter: duplicate field "${key}"`)

    if (!RECORDED_KEYS.has(key)) {
      i = skipIndented(lines, i)
      continue
    }

    const content = match[2] ?? ''
    const indicator = parseBlockIndicator(content)
    if (indicator !== undefined) {
      const block = collectIndented(lines, i)
      i = block.next
      fields.set(key, { type: 'block', value: formatBlockScalar(block.lines, indicator) })
      continue
    }

    const first = content.trimStart()
    if (first.length === 0 || first.startsWith('#')) {
      // Possibly an indented plain scalar on the following lines.
      const continuation = collectIndented(lines, i)
      const meaningful = continuation.lines.filter((entry) => !isBlankLine(entry) && !entry.trimStart().startsWith('#'))
      if (meaningful.length === 0) {
        fields.set(key, { type: 'empty' })
        continue
      }
      i = continuation.next
      const looksNested = meaningful.some((entry) => /^[ \t]*(?:-[ \t]|[^#\s][^:]*:(?:[ \t]|$))/.test(entry))
      if (looksNested) {
        fields.set(key, { type: 'nested' })
      } else {
        fields.set(key, { type: 'plain', value: meaningful.map((entry) => entry.trim()).join(' '), typed: false })
      }
      continue
    }

    if (first.startsWith("'") || first.startsWith('"')) {
      try {
        fields.set(key, parseQuotedScalar(first))
      } catch (error) {
        throw new Error(`invalid YAML frontmatter: ${errorMessage(error)}`)
      }
      continue
    }

    // Unquoted plain scalar, optionally continued on indented lines.
    let value = stripPlainComment(content).trim()
    const continuation = collectIndented(lines, i)
    const extra = continuation.lines
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0 && !entry.startsWith('#'))
    if (extra.length > 0) {
      value = [value, ...extra].join(' ')
      i = continuation.next
    }
    fields.set(key, { type: 'plain', value, typed: isTypedPlain(value) })
  }

  return fields
}

function stringFieldValue(scalar) {
  if (scalar === undefined) return undefined
  if (scalar.type === 'string' || scalar.type === 'block') {
    const value = scalar.value.trim()
    return value.length > 0 ? value : undefined
  }
  if (scalar.type === 'plain' && scalar.typed !== true) {
    const value = scalar.value.trim()
    return value.length > 0 ? value : undefined
  }
  return undefined
}

function booleanFieldValue(fields, key) {
  if (!fields.has(key)) return undefined
  const scalar = fields.get(key)
  let raw = ''
  if (scalar.type === 'string' || scalar.type === 'block' || scalar.type === 'plain') raw = scalar.value
  const text = raw.trim().toLowerCase()
  switch (text) {
    case 'true':
    case 'yes':
    case 'on':
    case '1':
      return true
    case 'false':
    case 'no':
    case 'off':
    case '0':
      return false
    default:
      throw new Error(`frontmatter field "${key}" must be a boolean`)
  }
}

function parseInvocationPolicy(fields) {
  for (const [legacy, canonical] of LEGACY_INVOCATION_KEYS) {
    if (fields.has(legacy)) {
      throw new Error(`frontmatter field "${legacy}" is unsupported; use "${canonical}"`)
    }
  }
  const disableModelInvocation = booleanFieldValue(fields, 'disable-model-invocation')
  const userInvocable = booleanFieldValue(fields, 'user-invocable')
  return {
    modelInvocable: disableModelInvocation !== true,
    userInvocable: userInvocable !== false,
  }
}

function parseFrontmatterDocument(raw, filePath) {
  let text = raw
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)

  const firstNewline = text.indexOf('\n')
  if (firstNewline < 0) throw new Error('missing YAML frontmatter: file must start with "---"')
  const firstLine = text.slice(0, firstNewline).replace(/\r$/, '')
  if (firstLine !== '---') throw new Error('missing YAML frontmatter: file must start with "---"')

  let lineStart = firstNewline + 1
  let closingStart = -1
  let bodyStart = text.length
  while (lineStart <= text.length) {
    const nextNewline = text.indexOf('\n', lineStart)
    const lineEnd = nextNewline < 0 ? text.length : nextNewline
    const line = text.slice(lineStart, lineEnd).replace(/\r$/, '')
    if (line === '---') {
      closingStart = lineStart
      bodyStart = nextNewline < 0 ? text.length : nextNewline + 1
      break
    }
    if (nextNewline < 0) break
    lineStart = nextNewline + 1
  }
  if (closingStart < 0) throw new Error('unterminated YAML frontmatter: missing closing "---"')

  const yamlText = text.slice(firstNewline + 1, closingStart).replace(/\r\n?/g, '\n')
  const fields = parseYamlSubset(yamlText)
  const body = text.slice(bodyStart).replace(/^[ \t]*\r?\n/, '')
  return { fields, body, filePath }
}

/**
 * Parse SKILL.md text: YAML-subset frontmatter plus body.
 * Throws an Error for missing/invalid frontmatter, name, description, or
 * invocation fields; callers (discovery) turn that into a warning.
 * @param {string} raw - full file text.
 * @param {string} [filePath] - source path, for error context only.
 */
export function parseSkillMarkdown(raw, filePath) {
  const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '')
  const { fields, body } = parseFrontmatterDocument(text, filePath)

  const name = stringFieldValue(fields.get('name'))
  const description = stringFieldValue(fields.get('description'))
  if (name === undefined || description === undefined) {
    throw new Error('frontmatter requires name and description')
  }
  if (!SKILL_NAME_PATTERN.test(name)) throw new Error(`invalid skill name "${name}"`)

  let invocation
  try {
    invocation = parseInvocationPolicy(fields)
  } catch (error) {
    throw new Error(`invalid invocation frontmatter: ${errorMessage(error)}`)
  }

  const whenToUse = stringFieldValue(fields.get('whenToUse'))
  return {
    name,
    description,
    ...(whenToUse === undefined ? {} : { whenToUse }),
    invocation,
    body,
  }
}

// ── Project root / roots / discovery ───────────────────────────────────────

function isAbsentError(error) {
  const code = error && typeof error === 'object' ? error.code : undefined
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function expandedCwd(cwd, env, home) {
  const base = typeof cwd === 'string' && cwd.trim().length > 0 ? cwd : process.cwd()
  return resolvePathInput(base, process.cwd(), { env, home })
}

/**
 * Nearest ancestor of `cwd` containing `.git`; falls back to `cwd` itself.
 * @returns {Promise<string>} absolute path
 */
export async function findProjectRoot(cwd, env = process.env, home) {
  const envObject = env && typeof env === 'object' ? env : process.env
  const homeDir = resolveHome(home)
  return findProjectRootSync(expandedCwd(cwd, envObject, homeDir))
}

function normalizeStringList(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const text = item.trim()
    if (text.length > 0) out.push(text)
  }
  return out
}

async function readSkillFile(filePath) {
  let buffer
  try {
    buffer = await readFile(filePath)
  } catch (error) {
    if (isAbsentError(error)) return { skip: true }
    return { warning: `could not read skill file: ${errorMessage(error)}` }
  }
  if (buffer.length > MAX_SKILL_BYTES) return { warning: 'skill file exceeds the 1 MiB size limit' }
  if (!isUtf8(buffer)) return { warning: 'skill file is not valid UTF-8 text' }
  if (buffer.indexOf(0) >= 0) return { warning: 'skill file appears to contain binary data' }
  return { raw: buffer.toString('utf8') }
}

async function readSkillEntry({ filePath, directory, root, source, rank, warnings }) {
  let info
  try {
    info = await stat(filePath)
  } catch (error) {
    if (isAbsentError(error)) return undefined
    warnings.push({ path: filePath, message: `could not read skill file: ${errorMessage(error)}` })
    return undefined
  }
  if (!info.isFile()) return undefined
  if (info.size > MAX_SKILL_BYTES) {
    warnings.push({ path: filePath, message: 'skill file exceeds the 1 MiB size limit' })
    return undefined
  }
  const read = await readSkillFile(filePath)
  if (read.skip) return undefined
  if (read.warning !== undefined) {
    warnings.push({ path: filePath, message: read.warning })
    return undefined
  }
  const raw = read.raw
  let parsed
  try {
    parsed = parseSkillMarkdown(raw, filePath)
  } catch (error) {
    warnings.push({ path: filePath, message: `skill file ignored: ${errorMessage(error)}` })
    return undefined
  }
  return {
    name: parsed.name,
    description: parsed.description,
    ...(parsed.whenToUse === undefined ? {} : { whenToUse: parsed.whenToUse }),
    invocation: parsed.invocation,
    path: filePath,
    directory,
    root,
    source,
    rank,
    raw,
    body: parsed.body,
    dynamic: hasTemplate(parsed.description) || hasTemplate(parsed.whenToUse) || hasTemplate(parsed.body),
  }
}

async function scanRoot(spec, { warnings }) {
  const entry = {
    path: spec.path,
    source: spec.source,
    rank: spec.rank,
    kind: spec.kind,
    exists: false,
  }
  const skills = []

  let info
  try {
    info = await stat(spec.path)
  } catch (error) {
    if (!isAbsentError(error)) {
      entry.error = errorMessage(error)
      warnings.push({ path: spec.path, message: `could not read skill root: ${entry.error}` })
    }
    return { entry, skills }
  }
  if (!info.isDirectory()) return { entry, skills }
  entry.exists = true

  let entries
  try {
    entries = await readdir(spec.path, { withFileTypes: true })
  } catch (error) {
    entry.error = errorMessage(error)
    warnings.push({ path: spec.path, message: `could not read skill root: ${entry.error}` })
    return { entry, skills }
  }
  entries.sort((left, right) => left.name.localeCompare(right.name))

  for (const dirent of entries) {
    const name = dirent.name
    // Skip dotfiles, with the one DSH-compatible exception: `.system` is only
    // excluded from the user DSH root (where system skills live).
    if (name.startsWith('.') && !(name === '.system' && spec.source !== 'user-dsh')) continue
    if (spec.skipSystem === true && name === '.system') continue

    const fullPath = path.join(spec.path, name)
    let kind = dirent.isDirectory() ? 'dir' : dirent.isFile() ? 'file' : 'other'
    if (kind === 'other' && dirent.isSymbolicLink()) {
      try {
        const target = await stat(fullPath)
        kind = target.isDirectory() ? 'dir' : target.isFile() ? 'file' : 'other'
      } catch {
        kind = 'other'
      }
    }
    if (kind === 'other') continue

    let filePath
    let directory
    if (kind === 'dir') {
      filePath = path.join(fullPath, 'SKILL.md')
      directory = fullPath
    } else {
      if (!name.endsWith('.md')) continue
      filePath = fullPath
      directory = spec.path
    }

    const skill = await readSkillEntry({
      filePath,
      directory,
      root: spec.path,
      source: spec.source,
      rank: spec.rank,
      warnings,
    })
    if (skill !== undefined) skills.push(skill)
  }

  return { entry, skills }
}

/**
 * Discover local skills under DSH-compatible roots.
 *
 * @param {object} options
 * @param {string} options.cwd - session working directory
 * @param {object} options.config - EffectiveConfig (or a partial one)
 * @param {object} [options.env] - environment (defaults to process.env)
 * @param {string} [options.home] - user home directory
 * @returns {Promise<{cwd:string, projectRoot:string, roots:object[], skills:object[], warnings:{path:string,message:string}[]}>}
 */
export async function discoverSkills({ cwd, config, env = process.env, home } = {}) {
  const envObject = env && typeof env === 'object' ? env : process.env
  const homeDir = resolveHome(home)
  const resolvedCwd = expandedCwd(cwd, envObject, homeDir)
  const projectRoot = findProjectRootSync(resolvedCwd)
  const cfg = config && typeof config === 'object' ? config : {}
  const includeDefaultRoots = cfg.includeDefaultRoots !== false
  const customSkillDirs = normalizeStringList(cfg.customSkillDirs)
  const warnings = []
  const specs = []

  if (includeDefaultRoots) {
    specs.push({
      path: path.join(projectRoot, '.dsh', 'skills'),
      source: 'project-dsh',
      rank: SOURCE_RANKS['project-dsh'],
      kind: 'default',
    })
    specs.push({
      path: path.join(projectRoot, '.agents', 'skills'),
      source: 'project-agents',
      rank: SOURCE_RANKS['project-agents'],
      kind: 'default',
    })
  }
  for (const dir of customSkillDirs) {
    specs.push({
      path: resolveUserPath(dir, { env: envObject, home: homeDir }),
      source: 'custom',
      rank: SOURCE_RANKS.custom,
      kind: 'custom',
    })
  }
  if (includeDefaultRoots) {
    specs.push({
      path: path.join(resolveDshHome(envObject, homeDir), 'skills'),
      source: 'user-dsh',
      rank: SOURCE_RANKS['user-dsh'],
      kind: 'default',
      skipSystem: true,
    })
    specs.push({
      path: path.join(resolveAgentsHome(envObject, homeDir), 'skills'),
      source: 'user-agents',
      rank: SOURCE_RANKS['user-agents'],
      kind: 'default',
    })
  }

  const roots = []
  const skills = []
  for (const spec of specs) {
    const scanned = await scanRoot(spec, { warnings })
    roots.push(scanned.entry)
    skills.push(...scanned.skills)
  }
  return { cwd: resolvedCwd, projectRoot, roots, skills, warnings }
}
