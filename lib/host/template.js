/**
 * Pure template parser/renderer for Dynamic skills.
 *
 * Supported syntax (see docs/CONTRACT.md):
 *   {{expr}}   {{expr|fallback}}   \{{ escaped literal
 *   {{#if:COND}}...{{else}}...{{/if}}   (nested; COND = truthy expr or LEFT=RIGHT / LEFT!=RIGHT)
 *
 * This module does no I/O and never throws for malformed template text.
 * Resolution is delegated to an async `evaluate(expr)` callback returning
 * `{ ok: true, value, source? }` or `{ ok: false, reason }`.
 */

const FALSY_TRUTHY_VALUES = new Set(['false', '0', 'no', 'off'])
const MAX_REASON = 300

function boundReason(text) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  if (value.length <= MAX_REASON) return value
  return `${value.slice(0, MAX_REASON - 1)}…`
}

/** Index of the first `|` not preceded by an odd number of backslashes, or -1. */
function findFallbackPipe(text) {
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '|') continue
    let backslashes = 0
    for (let j = i - 1; j >= 0 && text[j] === '\\'; j--) backslashes++
    if (backslashes % 2 === 0) return i
  }
  return -1
}

/** Split `<expr>|<fallback>`; the fallback is everything after the first unescaped pipe, verbatim. */
function splitExpression(text) {
  const pipe = findFallbackPipe(text)
  if (pipe < 0) return { expr: text.trim(), fallback: undefined }
  return { expr: text.slice(0, pipe).trim(), fallback: text.slice(pipe + 1) }
}

/** Locate the first `=` or `!=` in a condition. */
function findComparison(text) {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '!' && text[i + 1] === '=') return { index: i, op: '!=' }
    if (text[i] === '=') return { index: i, op: '=' }
  }
  return undefined
}

function parseCondition(expr) {
  const comparison = findComparison(expr)
  if (comparison !== undefined) {
    return {
      type: 'comparison',
      expr,
      left: expr.slice(0, comparison.index).trim(),
      op: comparison.op,
      right: expr.slice(comparison.index + comparison.op.length).trim(),
    }
  }
  return { type: 'truthy', expr }
}

/**
 * Split raw text into text runs and `{{...}}` tags. `\{{` becomes literal `{{`;
 * an unclosed `{{` is literal to the end of the string.
 */
function scanTokens(source) {
  const items = []
  let text = ''
  let index = 0
  while (index < source.length) {
    if (source.startsWith('\\{{', index)) {
      text += '{{'
      index += 3
      continue
    }
    if (source.startsWith('{{', index)) {
      const close = source.indexOf('}}', index + 2)
      if (close < 0) {
        text += source.slice(index)
        index = source.length
        break
      }
      if (text.length > 0) {
        items.push({ type: 'text', value: text })
        text = ''
      }
      items.push({ type: 'tag', raw: source.slice(index, close + 2), inner: source.slice(index + 2, close) })
      index = close + 2
      continue
    }
    text += source[index]
    index += 1
  }
  if (text.length > 0) items.push({ type: 'text', value: text })
  return items
}

function classifyTag(inner, raw) {
  const trimmed = inner.trim()
  if (trimmed === 'else') return { kind: 'else', raw }
  if (trimmed === '/if') return { kind: 'end', raw }
  if (trimmed.startsWith('#if:')) {
    const { expr, fallback } = splitExpression(trimmed.slice('#if:'.length))
    return { kind: 'if', raw, expr, condition: parseCondition(expr), fallback }
  }
  // Unrecognized directive-like tags degrade to literal text; they are never tokens.
  if (trimmed.startsWith('#') || trimmed.startsWith('/')) return { kind: 'literal', raw }
  const { expr, fallback } = splitExpression(inner)
  return { kind: 'placeholder', raw, expr, fallback }
}

/**
 * Parse into a small tree:
 *   { type: 'text', value }
 *   { type: 'placeholder', raw, expr, fallback? }
 *   { type: 'if', raw, expr, condition, fallback?, then: [], else: [], hadElse, elseRaw }
 *
 * Stray `{{else}}`/`{{/if}}` become literal text. Unclosed `{{#if:...}}` blocks
 * are flattened back to literal tags plus their content (the `{{else}}` marker
 * also becomes literal), so nothing is silently dropped and nothing throws.
 */
function parseTemplate(source) {
  const items = scanTokens(source)
  const root = []
  const stack = []
  let list = root

  for (const item of items) {
    if (item.type === 'text') {
      list.push({ type: 'text', value: item.value })
      continue
    }
    const tag = classifyTag(item.inner, item.raw)
    if (tag.kind === 'if') {
      const node = {
        type: 'if',
        raw: tag.raw,
        expr: tag.expr,
        condition: tag.condition,
        fallback: tag.fallback,
        then: [],
        else: [],
        hadElse: false,
        elseRaw: undefined,
      }
      list.push(node)
      stack.push({ node, branch: 'then' })
      list = node.then
      continue
    }
    if (tag.kind === 'else') {
      const top = stack[stack.length - 1]
      if (top !== undefined && !top.node.hadElse) {
        top.node.hadElse = true
        top.node.elseRaw = tag.raw
        top.branch = 'else'
        list = top.node.else
      } else {
        list.push({ type: 'text', value: tag.raw })
      }
      continue
    }
    if (tag.kind === 'end') {
      if (stack.length > 0) {
        stack.pop()
        const top = stack[stack.length - 1]
        list = top === undefined ? root : top.node[top.branch]
      } else {
        list.push({ type: 'text', value: tag.raw })
      }
      continue
    }
    if (tag.kind === 'literal') {
      list.push({ type: 'text', value: tag.raw })
      continue
    }
    list.push({ type: 'placeholder', raw: tag.raw, expr: tag.expr, fallback: tag.fallback })
  }

  // Flatten unclosed conditionals into literal text, innermost first.
  while (stack.length > 0) {
    const frame = stack.pop()
    const node = frame.node
    const parentList = stack.length > 0
      ? stack[stack.length - 1].node[stack[stack.length - 1].branch]
      : root
    const at = parentList.lastIndexOf(node)
    if (at < 0) continue
    const replacement = [{ type: 'text', value: node.raw }, ...node.then]
    if (node.hadElse) replacement.push({ type: 'text', value: node.elseRaw ?? '{{else}}' }, ...node.else)
    parentList.splice(at, 1, ...replacement)
  }
  return root
}

function containsExpression(nodes) {
  for (const node of nodes) {
    if (node.type === 'placeholder' || node.type === 'if') return true
  }
  return false
}

/** True when `text` contains at least one template expression (escaped `\{{` does not count). */
export function hasTemplate(text) {
  if (typeof text !== 'string' || text.length === 0 || !text.includes('{{')) return false
  return containsExpression(parseTemplate(text))
}

/**
 * Every evaluatable expression in `text`, in document order, including both
 * branches of a conditional. For a comparison condition only the LEFT side is
 * reported (that is the part which is resolved). Fallbacks are never scanned.
 * @returns {string[]}
 */
export function collectExpressions(text) {
  const out = []
  if (typeof text !== 'string' || text.length === 0 || !text.includes('{{')) return out
  const walk = (nodes) => {
    for (const node of nodes) {
      if (node.type === 'placeholder') {
        out.push(node.expr)
      } else if (node.type === 'if') {
        out.push(node.condition.type === 'comparison' ? node.condition.left : node.condition.expr)
        walk(node.then)
        walk(node.else)
      }
    }
  }
  walk(parseTemplate(text))
  return out
}

/** Truthiness: resolved, non-empty after trim, and not false/0/no/off (case-insensitive). */
export function isTruthy(value) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  const trimmed = text.trim()
  if (trimmed.length === 0) return false
  return !FALSY_TRUTHY_VALUES.has(trimmed.toLowerCase())
}

/** Build a token record in the contract's field order. */
function makeToken(data) {
  const token = { raw: data.raw, expr: data.expr }
  if (data.fallback !== undefined) token.fallback = data.fallback
  token.role = data.role
  token.ok = data.ok
  if (data.value !== undefined) token.value = data.value
  if (data.source !== undefined) token.source = data.source
  if (data.reason !== undefined) token.reason = data.reason
  if (data.usedFallback === true) token.usedFallback = true
  return token
}

/**
 * Render a template.
 *
 * @param {string} source
 * @param {(expr: string) => ({ok: boolean, value?: string, source?: string, reason?: string} | Promise<...>)} evaluate
 * @param {{ unresolvedMode?: 'keep' | 'empty' }} [options]
 * @returns {Promise<{ text: string, tokens: object[], unresolved: object[] }>}
 *
 * `tokens` only contains expressions from the chosen branches (the other branch
 * is not evaluated). `unresolved` holds placeholder tokens with `ok: false`.
 * A placeholder that fails resolution but has a fallback is recorded with
 * `ok: true`, `usedFallback: true`, `value: fallback` and the failure `reason`;
 * it is not "unresolved" because the fallback supplied its output.
 */
export async function renderTemplate(source, evaluate, options = {}) {
  const input = typeof source === 'string' ? source : source === null || source === undefined ? '' : String(source)
  const unresolvedMode = options?.unresolvedMode === 'empty' ? 'empty' : 'keep'
  const evaluateFn = typeof evaluate === 'function' ? evaluate : null
  const tokens = []
  const unresolved = []

  async function resolveExpression(expr) {
    if (evaluateFn === null) return { ok: false, reason: 'No resolver available' }
    let result
    try {
      result = await evaluateFn(expr)
    } catch (error) {
      return { ok: false, reason: boundReason(`resolver failed: ${error instanceof Error ? error.message : String(error)}`) }
    }
    if (result !== null && typeof result === 'object' && result.ok === true) {
      const value = typeof result.value === 'string' ? result.value : String(result.value ?? '')
      return {
        ok: true,
        value,
        source: typeof result.source === 'string' && result.source.length > 0 ? result.source : undefined,
      }
    }
    const reason = result !== null && typeof result === 'object' && typeof result.reason === 'string' && result.reason.length > 0
      ? boundReason(result.reason)
      : 'could not be resolved'
    return { ok: false, reason }
  }

  async function renderNodes(nodes) {
    let output = ''
    for (const node of nodes) {
      if (node.type === 'text') {
        output += node.value
        continue
      }
      if (node.type === 'placeholder') {
        const result = await resolveExpression(node.expr)
        let token
        if (result.ok) {
          token = makeToken({
            raw: node.raw,
            expr: node.expr,
            fallback: node.fallback,
            role: 'placeholder',
            ok: true,
            value: result.value,
            source: result.source,
          })
          output += result.value
        } else if (node.fallback !== undefined) {
          token = makeToken({
            raw: node.raw,
            expr: node.expr,
            fallback: node.fallback,
            role: 'placeholder',
            ok: true,
            value: node.fallback,
            reason: result.reason,
            usedFallback: true,
          })
          output += node.fallback
        } else {
          token = makeToken({
            raw: node.raw,
            expr: node.expr,
            role: 'placeholder',
            ok: false,
            reason: result.reason,
          })
          output += unresolvedMode === 'empty' ? '' : node.raw
          unresolved.push(token)
        }
        tokens.push(token)
        continue
      }
      if (node.type === 'if') {
        const condition = node.condition
        let matched = false
        let token
        if (condition.type === 'comparison') {
          const result = await resolveExpression(condition.left)
          if (result.ok) {
            const left = result.value.trim().toLowerCase()
            const right = condition.right.trim().toLowerCase()
            const equal = left === right
            matched = condition.op === '!=' ? !equal : equal
            token = makeToken({
              raw: node.raw,
              expr: condition.expr,
              role: 'condition',
              ok: true,
              value: matched ? 'true' : 'false',
              source: result.source,
            })
          } else {
            matched = false
            token = makeToken({
              raw: node.raw,
              expr: condition.expr,
              role: 'condition',
              ok: false,
              value: 'false',
              reason: result.reason,
            })
          }
        } else {
          const result = await resolveExpression(condition.expr)
          if (result.ok) {
            matched = isTruthy(result.value)
            token = makeToken({
              raw: node.raw,
              expr: condition.expr,
              fallback: node.fallback,
              role: 'condition',
              ok: true,
              value: matched ? 'true' : 'false',
              source: result.source,
            })
          } else if (node.fallback !== undefined) {
            matched = isTruthy(node.fallback)
            token = makeToken({
              raw: node.raw,
              expr: condition.expr,
              fallback: node.fallback,
              role: 'condition',
              ok: true,
              value: matched ? 'true' : 'false',
              reason: result.reason,
              usedFallback: true,
            })
          } else {
            matched = false
            token = makeToken({
              raw: node.raw,
              expr: condition.expr,
              role: 'condition',
              ok: false,
              value: 'false',
              reason: result.reason,
            })
          }
        }
        tokens.push(token)
        output += await renderNodes(matched ? node.then : node.else)
        continue
      }
    }
    return output
  }

  const nodes = parseTemplate(input)
  const text = await renderNodes(nodes)
  return { text, tokens, unresolved }
}
