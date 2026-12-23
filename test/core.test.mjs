/**
 * Core tests for the Dynamic skills Host half.
 *
 * Run from dsh-dynamic-skills/:  node --test test/core.test.mjs
 * All fixtures live under unique os.tmpdir() directories and are removed after
 * each test; nothing depends on real installed tools besides `node`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { collectExpressions, hasTemplate, renderTemplate } from '../lib/host/template.js'
import { SOURCE_RANKS, discoverSkills, findProjectRoot, parseSkillMarkdown } from '../lib/host/discovery.js'
import { createResolver, createResolverCache, renderSkill, runAutoScan } from '../lib/host/resolver.js'

const IS_WIN = process.platform === 'win32'
const WIN_ENV = { PATHEXT: '.COM;.EXE;.BAT;.CMD' }

// ── Helpers ────────────────────────────────────────────────────────────────

async function tempDir(t, prefix = 'dsh-dyn-core-') {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

async function writeAt(dir, relativePath, content) {
  const target = path.join(dir, relativePath)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, content)
  return target
}

function skillMarkdown(name, description, extra = {}) {
  const lines = ['---', `name: ${name}`, `description: ${JSON.stringify(description)}`]
  if (extra.whenToUse !== undefined) lines.push(`whenToUse: ${JSON.stringify(extra.whenToUse)}`)
  if (extra.disableModelInvocation !== undefined) lines.push(`disable-model-invocation: ${extra.disableModelInvocation}`)
  if (extra.userInvocable !== undefined) lines.push(`user-invocable: ${extra.userInvocable}`)
  lines.push('---')
  if (extra.body !== undefined) lines.push(extra.body)
  return `${lines.join('\n')}\n`
}

function baseConfig(overrides = {}) {
  return {
    enabled: true,
    includeDefaultRoots: true,
    customSkillDirs: [],
    bindings: [],
    scanTools: [],
    scanRoots: [],
    scanDepth: 2,
    scanMaxEntries: 2000,
    scanTimeoutMs: 3000,
    probeTimeoutMs: 5000,
    cacheTtlMs: 30000,
    unresolvedMode: 'keep',
    ...overrides,
  }
}

function envWith(extra = {}) {
  return { ...WIN_ENV, ...extra }
}

/** Create a runnable fake tool in `dir`; returns its absolute path. On Windows it is a .cmd shim. */
async function makeFakeTool(dir, name) {
  await mkdir(dir, { recursive: true })
  if (IS_WIN) {
    const file = path.join(dir, `${name}.cmd`)
    await writeFile(file, `@echo off\r\necho ${name}\r\n`)
    return file
  }
  const file = path.join(dir, name)
  await writeFile(file, `#!/bin/sh\necho ${name}\n`)
  await chmod(file, 0o755)
  return file
}

/** A probe script that prints its two arguments (exercises paths/args with spaces). */
async function makeArgEchoScript(dir) {
  await mkdir(dir, { recursive: true })
  if (IS_WIN) {
    const file = path.join(dir, 'echo args.cmd')
    await writeFile(file, '@echo off\r\necho [%~1] [%~2]\r\n')
    return file
  }
  const file = path.join(dir, 'echo args.sh')
  await writeFile(file, '#!/bin/sh\necho "[$1] [$2]"\n')
  await chmod(file, 0o755)
  return file
}

/** Evaluator backed by a plain map: missing entries fail with `missing <expr>`. */
function mapEvaluator(map, calls = []) {
  return async (expr) => {
    calls.push(expr)
    if (Object.hasOwn(map, expr)) return { ok: true, value: map[expr], source: 'test' }
    return { ok: false, reason: `missing ${expr}` }
  }
}

function isTruthyForTest(value) {
  const trimmed = value.trim()
  if (trimmed.length === 0) return false
  return !['false', '0', 'no', 'off'].includes(trimmed.toLowerCase())
}

// ═══════════════════════════════════════════════════════════════════════════
// Template engine
// ═══════════════════════════════════════════════════════════════════════════

test('template: placeholders, whitespace, token records, unresolved keep/empty', async () => {
  const calls = []
  const evaluate = mapEvaluator({ 'env:X': 'val', 'num': 42 }, calls)

  const rendered = await renderTemplate('A {{ env:X }} B {{num}} C {{missing}} D', evaluate)
  assert.equal(rendered.text, 'A val B 42 C {{missing}} D')
  assert.deepEqual(calls, ['env:X', 'num', 'missing'])
  assert.equal(rendered.tokens.length, 3)
  assert.deepEqual(rendered.tokens[0], {
    raw: '{{ env:X }}',
    expr: 'env:X',
    role: 'placeholder',
    ok: true,
    value: 'val',
    source: 'test',
  })
  assert.deepEqual(rendered.tokens[1], {
    raw: '{{num}}',
    expr: 'num',
    role: 'placeholder',
    ok: true,
    value: '42',
    source: 'test',
  })
  assert.deepEqual(rendered.tokens[2], {
    raw: '{{missing}}',
    expr: 'missing',
    role: 'placeholder',
    ok: false,
    reason: 'missing missing',
  })
  assert.deepEqual(rendered.unresolved, [rendered.tokens[2]])

  // unresolvedMode: empty omits the raw token but keeps the same token record.
  const empty = await renderTemplate('A {{ env:X }} B {{missing}} C', evaluate, { unresolvedMode: 'empty' })
  assert.equal(empty.text, 'A val B  C')
  assert.deepEqual(empty.unresolved, [
    { raw: '{{missing}}', expr: 'missing', role: 'placeholder', ok: false, reason: 'missing missing' },
  ])

  // An unknown mode behaves like the default (keep).
  const fallbackMode = await renderTemplate('{{missing}}', evaluate, { unresolvedMode: 'bogus' })
  assert.equal(fallbackMode.text, '{{missing}}')
})

test('template: fallbacks are verbatim, never re-parsed, and take precedence over unresolved modes', async () => {
  const calls = []
  const evaluate = mapEvaluator({ 'env:A': 'resolved' }, calls)

  const rendered = await renderTemplate(
    '{{env:A|fallback}}|{{env:B|C:\\fallback}}|{{env:C|}}|{{env:D| a b }}|{{env:A|unused}}',
    evaluate,
  )
  assert.equal(rendered.text, 'resolved|C:\\fallback|| a b |resolved')
  assert.equal(rendered.unresolved.length, 0)
  // A resolved expression never invokes its fallback.
  assert.ok(!calls.includes('env:A|unused'))

  const fallbackToken = rendered.tokens[1]
  assert.deepEqual(fallbackToken, {
    raw: '{{env:B|C:\\fallback}}',
    expr: 'env:B',
    fallback: 'C:\\fallback',
    role: 'placeholder',
    ok: true,
    value: 'C:\\fallback',
    reason: 'missing env:B',
    usedFallback: true,
  })
  assert.equal(fallbackToken.reason.length > 0, true)
  // Unused fallback stays on the token but is not marked usedFallback.
  assert.equal(rendered.tokens[4].fallback, 'unused')
  assert.equal('usedFallback' in rendered.tokens[4], false)
  // Empty fallback still counts as a fallback (suppresses the raw token).
  assert.equal(rendered.tokens[2].value, '')
  assert.equal(rendered.tokens[2].usedFallback, true)

  // Even in unresolvedMode: empty, a fallback wins.
  const empty = await renderTemplate('x{{env:B|fb}}y', evaluate, { unresolvedMode: 'empty' })
  assert.equal(empty.text, 'xfby')
  assert.equal(empty.tokens[0].ok, true)
  assert.equal(empty.tokens[0].usedFallback, true)
  assert.equal(empty.unresolved.length, 0)

  // A resolved empty string still counts as resolution success: fallback is not used.
  const emptyResolved = await renderTemplate('{{empty|fb}}', async () => ({ ok: true, value: '', source: 'test' }))
  assert.equal(emptyResolved.text, '')
  assert.equal(emptyResolved.tokens[0].value, '')
  assert.equal('usedFallback' in emptyResolved.tokens[0], false)

  // Fallback text is literal: nested template syntax is not evaluated.
  const nestedCalls = []
  const nested = await renderTemplate('{{env:B|{{workspace}}}}', mapEvaluator({}, nestedCalls))
  assert.equal(nested.text, '{{workspace}}')
  assert.deepEqual(nestedCalls, ['env:B'])
  assert.equal(nested.tokens.length, 1)

  // Escaped pipes do not split an expression; only the first unescaped pipe does.
  const pipeCalls = []
  await renderTemplate('{{env:A\\|B}} {{env:A|one|two}}', mapEvaluator({}, pipeCalls))
  assert.deepEqual(pipeCalls, ['env:A\\|B', 'env:A'])
  const twoPipes = await renderTemplate('{{env:MISSING|one|two}}', mapEvaluator({}))
  assert.equal(twoPipes.text, 'one|two')
})

test('template: \\{{ escapes are literal and never tokens; unclosed {{ is literal', async () => {
  const calls = []
  const evaluate = mapEvaluator({}, calls)

  const escaped = await renderTemplate('\\{{env:X}} and \\{{#if:os=Windows}} \\{{else}} \\{{/if}}', evaluate)
  assert.equal(escaped.text, '{{env:X}} and {{#if:os=Windows}} {{else}} {{/if}}')
  assert.deepEqual(calls, [])
  assert.deepEqual(escaped.tokens, [])
  assert.equal(hasTemplate('\\{{env:X}}'), false)
  assert.deepEqual(collectExpressions('\\{{env:X}}'), [])

  // Escapes inside a chosen branch still unescape exactly once.
  const inBranch = await renderTemplate('{{#if:yes}}A \\{{env:X}} B{{/if}}', mapEvaluator({ yes: '1' }))
  assert.equal(inBranch.text, 'A {{env:X}} B')
  assert.equal(inBranch.tokens.length, 1)
  assert.equal(inBranch.tokens[0].role, 'condition')

  // Unclosed {{ is literal to the end of the string.
  const unclosed = await renderTemplate('x {{env:X and more', evaluate)
  assert.equal(unclosed.text, 'x {{env:X and more')
  assert.deepEqual(unclosed.tokens, [])

  // A backslash that is not directly before {{ is ordinary text (one directly before {{ escapes it).
  const plainBackslash = await renderTemplate('C:\\temp\\x {{env:X}}', mapEvaluator({ 'env:X': 'ok' }))
  assert.equal(plainBackslash.text, 'C:\\temp\\x ok')
  const escapedBackslash = await renderTemplate('C:\\temp\\{{env:X}}', mapEvaluator({ 'env:X': 'ok' }))
  assert.equal(escapedBackslash.text, 'C:\\temp{{env:X}}')

  // Left-to-right scanning: \\{{ is a literal backslash followed by the \{{ escape.
  const double = await renderTemplate('\\\\{{env:X}}', mapEvaluator({ 'env:X': 'ok' }))
  assert.equal(double.text, '\\{{env:X}}')
  assert.deepEqual(double.tokens, [])

  // Template text containing {{ and {} but no complete token is unchanged.
  for (const source of ['{{', '{{}', '{ }', 'no templates here', '{{#if}}', '{{else}}', '{{/if}}', '{{#unless:x}}']) {
    const result = await renderTemplate(source, evaluate)
    assert.equal(result.text, source, `source: ${source}`)
  }
  assert.equal(hasTemplate('{{#if}}'), false)
  assert.equal(hasTemplate('{{else}}'), false)
  assert.equal(hasTemplate('{{/if}}'), false)
  assert.equal(hasTemplate('{{#unless:x}}'), false)
  assert.equal(hasTemplate('{{'), false)
})

test('template: comparisons = and != are case-insensitive, trimmed, first-operator split', async () => {
  const osValue = { os: 'Windows' }
  const render = (source, map = osValue) => renderTemplate(source, mapEvaluator(map))

  assert.equal((await render('{{#if:os=Windows}}Y{{else}}N{{/if}}')).text, 'Y')
  assert.equal((await render('{{#if:os=windows}}Y{{else}}N{{/if}}')).text, 'Y')
  assert.equal((await render('{{#if:os = Windows }}Y{{else}}N{{/if}}')).text, 'Y')
  assert.equal((await render('{{#if:os=Linux}}Y{{else}}N{{/if}}')).text, 'N')
  assert.equal((await render('{{#if:os!=Linux}}Y{{else}}N{{/if}}')).text, 'Y')
  assert.equal((await render('{{#if:os!=windows}}Y{{else}}N{{/if}}')).text, 'N')

  // First `=` splits; the rest of the right side is literal.
  const withEquals = { 'env:A': 'x=y' }
  assert.equal((await render('{{#if:env:A=x=y}}Y{{else}}N{{/if}}', withEquals)).text, 'Y')
  // `!=` is detected before the inner `=`.
  const bang = { 'env:A': 'yes' }
  assert.equal((await render('{{#if:env:A!=no}}Y{{else}}N{{/if}}', bang)).text, 'Y')
  assert.equal((await render('{{#if:env:A!=yes}}Y{{else}}N{{/if}}', bang)).text, 'N')

  // A comparison condition ignores its fallback entirely, including when LEFT is unresolved.
  const unresolvedLeft = await render('{{#if:env:MISSING=yes|yes}}Y{{else}}N{{/if}}')
  assert.equal(unresolvedLeft.text, 'N')
  assert.equal(unresolvedLeft.tokens.length, 1)
  assert.deepEqual(unresolvedLeft.tokens[0], {
    raw: '{{#if:env:MISSING=yes|yes}}',
    expr: 'env:MISSING=yes',
    role: 'condition',
    ok: false,
    value: 'false',
    reason: 'missing env:MISSING',
  })
  assert.deepEqual(unresolvedLeft.unresolved, [])

  const falseComparison = await render('{{#if:os=Linux|yes}}Y{{else}}N{{/if}}')
  assert.equal(falseComparison.text, 'N')
  assert.deepEqual(falseComparison.tokens[0], {
    raw: '{{#if:os=Linux|yes}}',
    expr: 'os=Linux',
    role: 'condition',
    ok: true,
    value: 'false',
    source: 'test',
  })
  assert.equal('usedFallback' in falseComparison.tokens[0], false)
  // A pipe always splits first, so `env:MISSING|yes=yes` is a truthiness condition with a
  // fallback (truthy), not a comparison whose LEFT contains a pipe.
  const fallbackTruthiness = await render('{{#if:env:MISSING|yes=yes}}Y{{else}}N{{/if}}')
  assert.equal(fallbackTruthiness.text, 'Y')
  assert.equal(fallbackTruthiness.tokens[0].fallback, 'yes=yes')
  assert.equal(fallbackTruthiness.tokens[0].usedFallback, true)

  // Comparison token records carry the full condition text as expr.
  const detail = await render('{{#if: os = Windows }}Y{{/if}}')
  assert.equal(detail.tokens[0].expr, 'os = Windows')
  assert.equal(detail.tokens[0].role, 'condition')
  assert.equal(detail.tokens[0].value, 'true')
  assert.equal(detail.tokens[0].source, 'test')
})

test('template: truthiness grammar and unresolved conditions', async () => {
  const truthyValues = ['true', 'TRUE', 'yes', 'on', '1', 'hello', ' 1 ', 'no-way', 'falsey']
  for (const value of truthyValues) {
    const rendered = await renderTemplate('{{#if:env:X}}T{{else}}F{{/if}}', mapEvaluator({ 'env:X': value }))
    assert.equal(rendered.text, 'T', `value ${JSON.stringify(value)} should be truthy`)
    assert.equal(rendered.tokens[0].ok, true)
    assert.equal(rendered.tokens[0].value, 'true')
    assert.equal(rendered.tokens[0].source, 'test')
  }
  const falsyValues = ['', '   ', 'false', 'FALSE', '0', 'no', 'NO', 'off', 'Off', ' 0 ']
  for (const value of falsyValues) {
    const rendered = await renderTemplate('{{#if:env:X}}T{{else}}F{{/if}}', mapEvaluator({ 'env:X': value }))
    assert.equal(rendered.text, 'F', `value ${JSON.stringify(value)} should be falsy`)
    assert.equal(rendered.tokens[0].ok, true, 'a resolved falsy value is not a resolution failure')
    assert.equal(rendered.tokens[0].value, 'false')
  }

  // Unresolved condition = false; condition tokens never enter `unresolved`.
  const unresolved = await renderTemplate('{{#if:env:NO}}T{{else}}F{{/if}}', mapEvaluator({}))
  assert.equal(unresolved.text, 'F')
  assert.deepEqual(unresolved.tokens, [
    { raw: '{{#if:env:NO}}', expr: 'env:NO', role: 'condition', ok: false, value: 'false', reason: 'missing env:NO' },
  ])
  assert.deepEqual(unresolved.unresolved, [])
})

test('template: condition fallback supplies truthiness; only the chosen branch is evaluated', async () => {
  const fallbackYes = await renderTemplate('{{#if:env:NO|yes}}T{{else}}F{{/if}}', mapEvaluator({}))
  assert.equal(fallbackYes.text, 'T')
  assert.deepEqual(fallbackYes.tokens[0], {
    raw: '{{#if:env:NO|yes}}',
    expr: 'env:NO',
    fallback: 'yes',
    role: 'condition',
    ok: true,
    value: 'true',
    reason: 'missing env:NO',
    usedFallback: true,
  })
  assert.deepEqual(fallbackYes.unresolved, [])

  const fallbackNo = await renderTemplate('{{#if:env:NO|0}}T{{else}}F{{/if}}', mapEvaluator({}))
  assert.equal(fallbackNo.text, 'F')
  assert.equal(fallbackNo.tokens[0].ok, true)
  assert.equal(fallbackNo.tokens[0].value, 'false')
  assert.equal(fallbackNo.tokens[0].usedFallback, true)

  // Nested conditionals; the untaken branch is not evaluated and contributes no tokens.
  const source = '{{#if:env:A}}A{{#if:env:B}}B{{else}}b{{/if}}{{else}}X{{#if:env:C}}C{{/if}}{{/if}}'
  const abCalls = []
  const ab = await renderTemplate(source, mapEvaluator({ 'env:A': 'yes', 'env:B': 'no', 'env:C': 'yes' }, abCalls))
  assert.equal(ab.text, 'Ab')
  assert.deepEqual(abCalls, ['env:A', 'env:B'])
  assert.deepEqual(ab.tokens.map((token) => [token.expr, token.role, token.value]), [
    ['env:A', 'condition', 'true'],
    ['env:B', 'condition', 'false'],
  ])

  const xCalls = []
  const x = await renderTemplate(source, mapEvaluator({ 'env:A': 'no', 'env:B': 'yes', 'env:C': 'yes' }, xCalls))
  assert.equal(x.text, 'XC')
  assert.deepEqual(xCalls, ['env:A', 'env:C'])
  assert.deepEqual(x.tokens.map((token) => [token.expr, token.role]), [
    ['env:A', 'condition'],
    ['env:C', 'condition'],
  ])
})

test('template: malformed control tags degrade to literal text and never throw', async () => {
  const calls = []
  const evaluate = mapEvaluator({ yes: '1', val: 'V' }, calls)

  // Stray else / end tags.
  const stray = await renderTemplate('a {{else}} b {{/if}} c', evaluate)
  assert.equal(stray.text, 'a {{else}} b {{/if}} c')
  assert.deepEqual(stray.tokens, [])

  // A second {{else}} in the same conditional is literal inside the else branch.
  assert.equal((await renderTemplate('{{#if:yes}}A{{else}}B{{else}}C{{/if}}', evaluate)).text, 'A')
  const elseTwice = await renderTemplate('{{#if:no}}A{{else}}B{{else}}C{{/if}}', evaluate)
  assert.equal(elseTwice.text, 'B{{else}}C')

  // Whitespace inside control directives is allowed.
  assert.equal((await renderTemplate('{{#if:yes}}A{{ else }}B{{ /if }}', evaluate)).text, 'A')
  assert.equal((await renderTemplate('{{#if:no}}A{{ else }}B{{ /if }}', evaluate)).text, 'B')

  // Unclosed if: the opener and else marker become literal; content placeholders still render.
  const unclosed = await renderTemplate('X {{#if:yes}}A {{val}} {{else}}B', evaluate)
  assert.equal(unclosed.text, 'X {{#if:yes}}A V {{else}}B')
  assert.deepEqual(unclosed.tokens.map((token) => [token.expr, token.role]), [['val', 'placeholder']])
  assert.deepEqual(unclosed.unresolved, [])

  // An unclosed opener with no template content is not a template at all.
  assert.equal(hasTemplate('{{#if:yes}}A{{else}}B'), false)
  assert.equal(hasTemplate('{{#if:yes}}'), false)
  assert.equal(hasTemplate('{{#if:yes}}A{{/if}}'), true)

  // Closed inner conditional inside an unclosed outer one: the outer opener is literal,
  // the inner one still evaluates, and `collectExpressions` sees the inner condition.
  const nestedCalls = []
  const nested = await renderTemplate(
    '{{#if:yes}}A{{#if:no}}B{{/if}}C',
    mapEvaluator({ yes: '1', no: '0' }, nestedCalls),
  )
  assert.equal(nested.text, '{{#if:yes}}AC')
  assert.deepEqual(nestedCalls, ['no'])
  assert.deepEqual(collectExpressions('{{#if:yes}}A{{#if:no}}B{{/if}}C'), ['no'])

  // Deeply malformed input must not throw.
  const garbage = [
    '{{#if:}}{{/if}}',
    '{{#if:yes}}{{else}}{{else}}{{/if}}{{/if}}',
    '{{#if:yes}}{{#if:no}}',
    '{{else}}{{else}}{{/if}}{{/if}}',
    '{{#if:yes}} {{/if}} {{/if}} {{else}}',
    '{{#if:yes}}{{else}}{{#if:yes}}{{else}}',
  ]
  for (const source of garbage) {
    const result = await renderTemplate(source, evaluate)
    assert.equal(typeof result.text, 'string')
    assert.ok(Array.isArray(result.tokens))
    assert.ok(Array.isArray(result.unresolved))
  }

  // Unrecognized directives stay literal but recognized content inside still renders.
  const unknownDirective = await renderTemplate('{{#unless:yes}} {{val}} {{/unless}}', evaluate)
  assert.equal(unknownDirective.text, '{{#unless:yes}} V {{/unless}}')
  assert.equal(hasTemplate('{{#unless:yes}}'), false)
})

test('template: hasTemplate and collectExpressions cover both branches and ignore fallbacks/escapes', async () => {
  assert.equal(hasTemplate('plain text'), false)
  assert.equal(hasTemplate('{{workspace}}'), true)
  assert.equal(hasTemplate('a {{ env:X }} b'), true)
  assert.equal(hasTemplate('{{#if:os=Windows}}win{{/if}}'), true)
  assert.equal(hasTemplate('{{#if:os=Windows}}win{{else}}other{{/if}}'), true)
  assert.equal(hasTemplate('{{#if:}}x{{/if}}'), true)
  assert.equal(hasTemplate(undefined), false)
  assert.equal(hasTemplate(null), false)
  assert.equal(hasTemplate(123), false)

  const source = '{{env:A}} {{#if:os=Windows}}{{env:B}}{{else}}{{tool:git}}{{/if}} {{env:A}}'
  assert.deepEqual(collectExpressions(source), ['env:A', 'os', 'env:B', 'tool:git', 'env:A'])
  assert.deepEqual(collectExpressions('{{#if:env:A}}{{env:B}}{{else}}{{env:C}}{{/if}}'), ['env:A', 'env:B', 'env:C'])
  // Fallback text is never scanned for expressions.
  assert.deepEqual(collectExpressions('{{env:A|{{env:B}}}}'), ['env:A'])
  // Escaped expressions and unclosed openers are not collected.
  assert.deepEqual(collectExpressions('\\{{env:A}}'), [])
  assert.deepEqual(collectExpressions('{{#if:env:A}}x'), [])
  assert.equal(hasTemplate('{{#if:env:A}}x'), false)
  assert.deepEqual(collectExpressions('{{#if:env:A}}x{{env:B}}'), ['env:B'])
  assert.deepEqual(collectExpressions('no templates'), [])
  assert.deepEqual(collectExpressions(undefined), [])
})

test('template: a throwing or missing evaluator becomes a bounded unresolved reason, never an exception', async () => {
  const throwing = await renderTemplate('{{boom}}', async () => {
    throw new Error('resolver exploded')
  })
  assert.equal(throwing.text, '{{boom}}')
  assert.equal(throwing.tokens[0].ok, false)
  assert.match(throwing.tokens[0].reason, /resolver exploded/)
  assert.ok(throwing.tokens[0].reason.length <= 300)

  const missing = await renderTemplate('{{x}}', undefined)
  assert.equal(missing.text, '{{x}}')
  assert.equal(missing.tokens[0].ok, false)
  assert.match(missing.tokens[0].reason, /No resolver available/)

  const badResult = await renderTemplate('{{x}}', async () => ({ ok: false, reason: 'r'.repeat(500) }))
  assert.equal(badResult.tokens[0].ok, false)
  assert.ok(badResult.tokens[0].reason.length <= 300)

  // Non-string values are coerced to strings.
  const numeric = await renderTemplate('{{n}}', async () => ({ ok: true, value: 7, source: 'x' }))
  assert.equal(numeric.text, '7')
  assert.equal(numeric.tokens[0].value, '7')

  // Conditions tolerate a throwing evaluator too.
  const cond = await renderTemplate('{{#if:boom}}T{{else}}F{{/if}}', async () => {
    throw new Error('kaboom')
  })
  assert.equal(cond.text, 'F')
  assert.equal(cond.tokens[0].ok, false)
  assert.match(cond.tokens[0].reason, /kaboom/)
})

test('template: tokens only include evaluated branches, in source order', async () => {
  const calls = []
  const rendered = await renderTemplate(
    '{{a}} {{#if:c}}{{b}}{{else}}{{d}}{{/if}} {{e}}',
    mapEvaluator({ a: 'A', c: '1', b: 'B', d: 'D', e: 'E' }, calls),
  )
  assert.equal(rendered.text, 'A B E')
  assert.deepEqual(calls, ['a', 'c', 'b', 'e'])
  assert.deepEqual(rendered.tokens.map((token) => token.expr), ['a', 'c', 'b', 'e'])
  assert.deepEqual(rendered.tokens.map((token) => token.role), ['placeholder', 'condition', 'placeholder', 'placeholder'])
  // `collectExpressions` still sees both branches even though `d` was never evaluated.
  assert.deepEqual(collectExpressions('{{a}} {{#if:c}}{{b}}{{else}}{{d}}{{/if}} {{e}}'), ['a', 'c', 'b', 'd', 'e'])
})

// ═══════════════════════════════════════════════════════════════════════════
// Frontmatter / parseSkillMarkdown
// ═══════════════════════════════════════════════════════════════════════════

test('frontmatter: required fields, defaults, whenToUse, quoted scalars and comments', () => {
  const raw = [
    '---',
    'name: demo-skill # trailing comment',
    "description: 'It''s a \"quoted\" # value' # trailing comment",
    'whenToUse: "Say \\"hi\\"\\nbye"',
    'metadata:',
    '  owner: team',
    '  nested:',
    '    deep: true',
    'unknownKey: whatever',
    'user-invocable: "false"',
    '---',
    '',
    '# Heading',
    '',
    'Body line.',
  ].join('\n')
  const parsed = parseSkillMarkdown(raw, '/tmp/SKILL.md')
  assert.equal(parsed.name, 'demo-skill')
  assert.equal(parsed.description, "It's a \"quoted\" # value")
  assert.equal(parsed.whenToUse, 'Say "hi"\nbye')
  assert.deepEqual(parsed.invocation, { modelInvocable: true, userInvocable: false })
  // Body: everything after the closing --- line, with a single leading blank line removed.
  assert.equal(parsed.body, '# Heading\n\nBody line.')
  assert.equal(Object.hasOwn(parsed, 'metadata'), false)
  assert.equal(Object.hasOwn(parsed, 'unknownKey'), false)

  // Defaults and optional whenToUse.
  const minimal = parseSkillMarkdown('---\nname: minimal\ndescription: Plain description\n---\nBody\n')
  assert.deepEqual(minimal, {
    name: 'minimal',
    description: 'Plain description',
    invocation: { modelInvocable: true, userInvocable: true },
    body: 'Body\n',
  })

  // No leading blank line: body starts immediately.
  assert.equal(parseSkillMarkdown('---\nname: x\ndescription: d\n---\nBody\n').body, 'Body\n')
  // Only a single leading blank line is removed; trailing newlines are preserved.
  assert.equal(parseSkillMarkdown('---\nname: x\ndescription: d\n---\n\n\nBody\n').body, '\nBody\n')
  // A blank line later in the body is untouched.
  assert.equal(parseSkillMarkdown('---\nname: x\ndescription: d\n---\nA\n\nB\n').body, 'A\n\nB\n')
  // `---` inside the body is ordinary content.
  assert.equal(parseSkillMarkdown('---\nname: x\ndescription: d\n---\nA\n---\nB\n').body, 'A\n---\nB\n')

  // Double-quoted escapes and Windows-ish paths.
  const quoted = parseSkillMarkdown(
    '---\nname: quoted\ndescription: "Path C:\\\\Tools\\\\bin"\nwhenToUse: "Tab\\there"\n---\n',
  )
  assert.equal(quoted.description, 'Path C:\\Tools\\bin')
  assert.equal(quoted.whenToUse, 'Tab\there')

  // Plain scalars may be continued on indented lines (folded with spaces).
  const continued = parseSkillMarkdown(
    '---\nname: continued\ndescription: First line\n  second line\nwhenToUse: Use when\n  something happens\n---\n',
  )
  assert.equal(continued.description, 'First line second line')
  assert.equal(continued.whenToUse, 'Use when something happens')

  // Legacy camelCase keys inside metadata are metadata, not invocation fields.
  const nestedLegacy = parseSkillMarkdown(
    '---\nname: nested-legacy\ndescription: d\nmetadata:\n  disableModelInvocation: true\n  userInvocable: false\n---\n',
  )
  assert.deepEqual(nestedLegacy.invocation, { modelInvocable: true, userInvocable: true })
})

test('frontmatter: block scalars |, >, chomping and indentation', () => {
  const literal = parseSkillMarkdown(
    '---\nname: literal\ndescription: |\n  line one\n  line two\n---\n',
  )
  assert.equal(literal.description, 'line one\nline two')

  const literalInternalBlank = parseSkillMarkdown(
    '---\nname: literal-blank\ndescription: |\n  first\n\n  second\n---\n',
  )
  assert.equal(literalInternalBlank.description, 'first\n\nsecond')

  const folded = parseSkillMarkdown(
    '---\nname: folded\ndescription: >-\n  first line\n  second line\nwhenToUse: >\n  when folded\n  across lines\n---\n',
  )
  assert.equal(folded.description, 'first line second line')
  assert.equal(folded.whenToUse, 'when folded across lines')

  const foldedBlank = parseSkillMarkdown(
    '---\nname: folded-blank\ndescription: >\n  first\n\n  second\n---\n',
  )
  assert.equal(foldedBlank.description, 'first\nsecond')

  // Chomping indicators parse; surrounding whitespace is trimmed from string fields.
  for (const indicator of ['|', '|-', '|+', '>', '>-', '>+']) {
    const parsed = parseSkillMarkdown(
      `---\nname: chomp\ndescription: ${indicator}\n  hello\n  world\n---\n`,
    )
    assert.ok(parsed.description.startsWith('hello'), `indicator ${indicator}`)
  }

  // Block scalars may contain template expressions and comments/hashes verbatim.
  const withTemplate = parseSkillMarkdown(
    '---\nname: templated\ndescription: >-\n  Uses {{workspace}} and\n  a # hash and {{tool:node}}.\n---\n',
  )
  assert.equal(withTemplate.description, 'Uses {{workspace}} and a # hash and {{tool:node}}.')

  // More-indented lines keep their extra indentation in literal blocks.
  const indented = parseSkillMarkdown(
    '---\nname: indented\ndescription: |\n  top\n    nested\n  back\n---\n',
  )
  assert.equal(indented.description, 'top\n  nested\nback')
})

test('frontmatter: strict boolean grammar for invocation keys', () => {
  const cases = [
    ['true', true, true],
    ['false', true, false],
    ['yes', true, true],
    ['no', true, false],
    ['on', true, true],
    ['off', true, false],
    ['1', true, true],
    ['0', true, false],
    ['TRUE', true, true],
    ['False', true, false],
    ['YES', true, true],
    ['Off', true, false],
    ['"yes"', true, true],
    ["'0'", true, false],
  ]
  for (const [rawDisable, _value, expected] of cases) {
    const parsed = parseSkillMarkdown(
      `---\nname: bool-skill\ndescription: d\ndisable-model-invocation: ${rawDisable}\n---\n`,
    )
    assert.equal(parsed.invocation.modelInvocable, !expected, `disable-model-invocation: ${rawDisable}`)
    assert.equal(parsed.invocation.userInvocable, true, `disable-model-invocation: ${rawDisable}`)
  }

  const userCases = [
    ['true', true],
    ['false', false],
    ['yes', true],
    ['no', false],
    ['on', true],
    ['off', false],
    ['1', true],
    ['0', false],
    ['"no"', false],
  ]
  for (const [rawUser, expected] of userCases) {
    const parsed = parseSkillMarkdown(
      `---\nname: bool-skill\ndescription: d\nuser-invocable: ${rawUser}\n---\n`,
    )
    assert.equal(parsed.invocation.userInvocable, expected, `user-invocable: ${rawUser}`)
    assert.equal(parsed.invocation.modelInvocable, true)
  }

  // Both keys together.
  const both = parseSkillMarkdown(
    '---\nname: bool-skill\ndescription: d\ndisable-model-invocation: true\nuser-invocable: true\n---\n',
  )
  assert.deepEqual(both.invocation, { modelInvocable: false, userInvocable: true })

  // Anything else drops the skill.
  const invalid = ['maybe', '2', '-1', 'truthy', 'enabled', '"ok"', '0.0', '1.0']
  for (const value of invalid) {
    assert.throws(
      () => parseSkillMarkdown(`---\nname: bool-skill\ndescription: d\ndisable-model-invocation: ${value}\n---\n`),
      /must be a boolean/,
      `disable-model-invocation: ${value}`,
    )
    assert.throws(
      () => parseSkillMarkdown(`---\nname: bool-skill\ndescription: d\nuser-invocable: ${value}\n---\n`),
      /must be a boolean/,
      `user-invocable: ${value}`,
    )
  }
  // Empty value is not a boolean either.
  assert.throws(
    () => parseSkillMarkdown('---\nname: bool-skill\ndescription: d\nuser-invocable:\n---\n'),
    /must be a boolean/,
  )
})

test('frontmatter: legacy invocation keys are rejected', () => {
  const legacy = [
    ['disableModelInvocation', 'disable-model-invocation'],
    ['modelInvocable', 'disable-model-invocation'],
    ['userInvocable', 'user-invocable'],
  ]
  for (const [key, canonical] of legacy) {
    assert.throws(
      () => parseSkillMarkdown(`---\nname: legacy\ndescription: d\n${key}: true\n---\n`),
      (error) => {
        assert.match(error.message, /invalid invocation frontmatter/)
        assert.match(error.message, new RegExp(key))
        assert.match(error.message, new RegExp(canonical))
        return true
      },
    )
  }
})

test('frontmatter: invalid documents, names, descriptions and YAML fail with clear errors', () => {
  const invalid = [
    ['empty', ''],
    ['plain text without delimiters', 'just some markdown\n'],
    ['leading blank line before ---', '\n---\nname: x\ndescription: d\n---\n'],
    ['unterminated frontmatter', '---\nname: x\ndescription: d\n'],
    ['single line document', '---'],
    ['missing description', '---\nname: only-name\n---\nBody\n'],
    ['missing name', '---\ndescription: only description\n---\n'],
    ['empty description', '---\nname: x\ndescription: ""\n---\n'],
    ['whitespace description', '---\nname: x\ndescription: "   "\n---\n'],
    ['empty description block', '---\nname: x\ndescription: |\n---\n'],
    ['invalid name uppercase', '---\nname: Bad_Name\ndescription: d\n---\n'],
    ['invalid name leading dash', '---\nname: -bad\ndescription: d\n---\n'],
    ['invalid name trailing dash', '---\nname: bad-\ndescription: d\n---\n'],
    ['invalid name double dash', '---\nname: bad--name\ndescription: d\n---\n'],
    ['invalid name spaces', '---\nname: "bad name"\ndescription: d\n---\n'],
    ['invalid name underscore', '---\nname: bad_name\ndescription: d\n---\n'],
    ['duplicate name', '---\nname: first\nname: second\ndescription: d\n---\n'],
    ['duplicate description', '---\nname: x\ndescription: one\ndescription: two\n---\n'],
    ['unterminated single quote', "---\nname: x\ndescription: 'oops\n---\n"],
    ['unterminated double quote', '---\nname: x\ndescription: "oops\n---\n'],
    ['junk after quoted scalar', '---\nname: x\ndescription: "ok" junk\n---\n'],
    ['malformed top-level line', '---\nname: x\ndescription: d\nnot a key value line\n---\n'],
    ['name is a YAML boolean', '---\nname: true\ndescription: d\n---\n'],
    ['name is a YAML number', '---\nname: 123\ndescription: d\n---\n'],
    ['description is a YAML number', '---\nname: x\ndescription: 123\n---\n'],
    ['description is a nested mapping', '---\nname: x\ndescription:\n  nested: value\n---\n'],
  ]
  for (const [label, source] of invalid) {
    assert.throws(() => parseSkillMarkdown(source, '/tmp/SKILL.md'), Error, label)
  }

  // Valid kebab-case boundaries.
  for (const name of ['a', 'a-b', 'a1', '1-a', 'x1-y2-z3', '123']) {
    const source = name === '123'
      ? '---\nname: "123"\ndescription: d\n---\n'
      : `---\nname: ${name}\ndescription: d\n---\n`
    assert.equal(parseSkillMarkdown(source).name, name)
  }
})

test('frontmatter: BOM and CRLF files parse; body keeps its line endings', () => {
  const raw = '\uFEFF---\r\nname: crlf-skill\r\ndescription: "CRLF description"\r\n---\r\n\r\nLine one\r\nLine two\r\n'
  const parsed = parseSkillMarkdown(raw)
  assert.equal(parsed.name, 'crlf-skill')
  assert.equal(parsed.description, 'CRLF description')
  // A single leading blank line (CRLF) is removed; the rest keeps CRLF as written.
  assert.equal(parsed.body, 'Line one\r\nLine two\r\n')

  const blockCrlf = parseSkillMarkdown(
    '---\r\nname: crlf-block\r\ndescription: |\r\n  first\r\n  second\r\nwhenToUse: >\r\n  folded\r\n  text\r\n---\r\nBody\r\n',
  )
  assert.equal(blockCrlf.description, 'first\nsecond')
  assert.equal(blockCrlf.whenToUse, 'folded text')
  assert.equal(blockCrlf.body, 'Body\r\n')
})

// ═══════════════════════════════════════════════════════════════════════════
// Discovery
// ═══════════════════════════════════════════════════════════════════════════

test('discovery: findProjectRoot finds the nearest .git ancestor (directory or file), else cwd', async (t) => {
  const tmp = await tempDir(t)
  const repo = path.join(tmp, 'repo')
  await mkdir(path.join(repo, '.git'), { recursive: true })
  const deep = path.join(repo, 'packages', 'app')
  await mkdir(deep, { recursive: true })
  assert.equal(await findProjectRoot(deep), repo)
  assert.equal(await findProjectRoot(repo), repo)

  const noGit = path.join(tmp, 'nogit', 'nested')
  await mkdir(noGit, { recursive: true })
  assert.equal(await findProjectRoot(noGit), noGit)

  // A `.git` file (worktree/submodule) also marks the project root.
  const worktree = path.join(tmp, 'worktree')
  await mkdir(path.join(worktree, 'sub'), { recursive: true })
  await writeFile(path.join(worktree, '.git'), 'gitdir: ../repo/.git\n')
  assert.equal(await findProjectRoot(path.join(worktree, 'sub')), worktree)
})

test('discovery: DSH-compatible roots, ranks, order, custom dirs and flat/bundle layout', async (t) => {
  const tmp = await tempDir(t)
  const home = path.join(tmp, 'home')
  const dshHome = path.join(tmp, 'dsh-home')
  const agentsHome = path.join(tmp, 'agents-home')
  const repo = path.join(tmp, 'repo')
  const cwd = path.join(repo, 'packages', 'app')
  await mkdir(path.join(repo, '.git'), { recursive: true })
  await mkdir(cwd, { recursive: true })
  await mkdir(home, { recursive: true })

  const env = { DSH_HOME: dshHome, DSH_AGENTS_HOME: agentsHome }
  const projectSkillRoot = path.join(repo, '.dsh', 'skills')
  await writeAt(projectSkillRoot, 'alpha/SKILL.md', skillMarkdown('alpha', 'Alpha {{workspace}}', { body: 'Alpha body {{env:X}}' }))
  await writeAt(projectSkillRoot, 'beta.md', skillMarkdown('beta', 'Beta static', { body: 'Beta body' }))
  await writeAt(projectSkillRoot, 'bad.md', '---\nname: Bad Name\ndescription: nope\n---\n')
  await writeAt(projectSkillRoot, 'flat.txt', 'not markdown')
  await writeAt(projectSkillRoot, 'no-skill-dir/readme.md', 'not a skill')
  await writeAt(projectSkillRoot, 'outer/inner/SKILL.md', skillMarkdown('inner', 'Nested bundle should be ignored'))
  await writeAt(repo, '.agents/skills/agents-project.md', skillMarkdown('agents-project', 'Agents project skill'))
  // Custom roots: one relative to home, one absolute with env expansion.
  const customRel = path.join(home, 'custom-rel')
  await writeAt(customRel, 'custom-a/SKILL.md', skillMarkdown('custom-a', 'Custom {{env:X}}', { whenToUse: 'When {{os}}' }))
  const customAbsBase = path.join(tmp, 'custom-abs')
  const customAbs = path.join(customAbsBase, 'skills')
  await writeAt(customAbs, 'custom-b.md', skillMarkdown('custom-b', 'Custom absolute'))
  // User roots.
  await writeAt(path.join(dshHome, 'skills'), 'user-dsh.md', skillMarkdown('user-dsh', 'User DSH skill'))
  await writeAt(path.join(dshHome, 'skills'), '.system/SKILL.md', skillMarkdown('user-system', 'System skill must be skipped'))
  await writeAt(path.join(agentsHome, 'skills'), 'user-agents/SKILL.md', skillMarkdown('user-agents', 'User agents skill'))

  const config = {
    includeDefaultRoots: true,
    customSkillDirs: ['custom-rel', '%CUSTOM_BASE%/skills'],
    bindings: [],
    scanTools: [],
    scanRoots: [],
    scanDepth: 2,
    scanMaxEntries: 2000,
    scanTimeoutMs: 3000,
    probeTimeoutMs: 5000,
    cacheTtlMs: 30000,
    unresolvedMode: 'keep',
  }
  const discovered = await discoverSkills({ cwd, config, env: { ...env, CUSTOM_BASE: customAbsBase }, home })

  assert.equal(discovered.cwd, cwd)
  assert.equal(discovered.projectRoot, repo)

  assert.deepEqual(discovered.roots.map((root) => [root.source, root.rank, root.kind, root.exists]), [
    ['project-dsh', 90, 'default', true],
    ['project-agents', 190, 'default', true],
    ['custom', 290, 'custom', true],
    ['custom', 290, 'custom', true],
    ['user-dsh', 390, 'default', true],
    ['user-agents', 490, 'default', true],
  ])
  assert.deepEqual(discovered.roots.map((root) => root.path), [
    path.join(repo, '.dsh', 'skills'),
    path.join(repo, '.agents', 'skills'),
    customRel,
    customAbs,
    path.join(dshHome, 'skills'),
    path.join(agentsHome, 'skills'),
  ])
  for (const root of discovered.roots) {
    assert.equal('error' in root, false)
  }
  assert.deepEqual(SOURCE_RANKS, {
    'project-dsh': 90,
    'project-agents': 190,
    custom: 290,
    'user-dsh': 390,
    'user-agents': 490,
  })

  assert.deepEqual(discovered.skills.map((skill) => skill.name), [
    'alpha',
    'beta',
    'agents-project',
    'custom-a',
    'custom-b',
    'user-dsh',
    'user-agents',
  ])

  const byName = Object.fromEntries(discovered.skills.map((skill) => [skill.name, skill]))
  const alpha = byName.alpha
  assert.equal(alpha.path, path.join(projectSkillRoot, 'alpha', 'SKILL.md'))
  assert.equal(alpha.directory, path.join(projectSkillRoot, 'alpha'))
  assert.equal(alpha.root, projectSkillRoot)
  assert.equal(alpha.source, 'project-dsh')
  assert.equal(alpha.rank, 90)
  assert.equal(alpha.description, 'Alpha {{workspace}}')
  assert.equal(alpha.whenToUse, undefined)
  assert.equal('whenToUse' in alpha, false)
  assert.equal(alpha.body, 'Alpha body {{env:X}}\n')
  assert.equal(alpha.dynamic, true)
  assert.equal(alpha.raw, skillMarkdown('alpha', 'Alpha {{workspace}}', { body: 'Alpha body {{env:X}}' }))
  assert.deepEqual(alpha.invocation, { modelInvocable: true, userInvocable: true })

  // Flat skill: directory is the root, path is the file.
  const beta = byName.beta
  assert.equal(beta.path, path.join(projectSkillRoot, 'beta.md'))
  assert.equal(beta.directory, projectSkillRoot)
  assert.equal(beta.root, projectSkillRoot)
  assert.equal(beta.dynamic, false)

  assert.equal(byName['agents-project'].source, 'project-agents')
  assert.equal(byName['agents-project'].rank, 190)
  assert.equal(byName['custom-a'].source, 'custom')
  assert.equal(byName['custom-a'].rank, 290)
  assert.equal(byName['custom-a'].whenToUse, 'When {{os}}')
  assert.equal(byName['custom-a'].dynamic, true)
  assert.equal(byName['custom-b'].source, 'custom')
  assert.equal(byName['custom-b'].directory, customAbs)
  assert.equal(byName['user-dsh'].source, 'user-dsh')
  assert.equal(byName['user-dsh'].rank, 390)
  assert.equal(byName['user-agents'].source, 'user-agents')
  assert.equal(byName['user-agents'].rank, 490)

  // One-level discovery: nested SKILL.md ignored; directory without SKILL.md ignored; non-.md ignored.
  assert.equal(byName.inner, undefined)
  assert.equal(byName['user-system'], undefined)

  // Malformed file: skipped with exactly one warning; nothing else warns.
  assert.equal(discovered.warnings.length, 1)
  assert.equal(discovered.warnings[0].path, path.join(projectSkillRoot, 'bad.md'))
  assert.match(discovered.warnings[0].message, /invalid skill name/)

  // includeDefaultRoots: false scans only custom roots.
  const isolated = await discoverSkills({
    cwd,
    config: { ...config, includeDefaultRoots: false, customSkillDirs: ['custom-rel'] },
    env: { ...env, CUSTOM_BASE: customAbsBase },
    home,
  })
  assert.deepEqual(isolated.roots.map((root) => root.source), ['custom'])
  assert.deepEqual(isolated.skills.map((skill) => skill.name), ['custom-a'])
  assert.equal(isolated.projectRoot, repo)
})

test('discovery: .system is skipped only in the user DSH root; other dotfiles are skipped', async (t) => {
  const tmp = await tempDir(t)
  const home = path.join(tmp, 'home')
  const dshHome = path.join(tmp, 'dsh-home')
  const repo = path.join(tmp, 'repo')
  await mkdir(path.join(repo, '.git'), { recursive: true })
  await mkdir(home, { recursive: true })
  const projectRoot = path.join(repo, '.dsh', 'skills')
  await writeAt(projectRoot, '.system/SKILL.md', skillMarkdown('project-system', 'Project system skill'))
  await writeAt(projectRoot, '.hidden/SKILL.md', skillMarkdown('project-hidden', 'Hidden skill'))
  await writeAt(projectRoot, '.dotfile.md', skillMarkdown('dotfile', 'Dotfile skill'))
  await writeAt(projectRoot, 'visible.md', skillMarkdown('visible', 'Visible skill'))
  await writeAt(path.join(dshHome, 'skills'), '.system/SKILL.md', skillMarkdown('user-system', 'User system skill'))
  await writeAt(path.join(dshHome, 'skills'), '.hidden/SKILL.md', skillMarkdown('user-hidden', 'User hidden skill'))
  await writeAt(path.join(dshHome, 'skills'), 'user-visible.md', skillMarkdown('user-visible', 'User visible skill'))

  const discovered = await discoverSkills({
    cwd: repo,
    config: { includeDefaultRoots: true, customSkillDirs: [] },
    env: { DSH_HOME: dshHome, DSH_AGENTS_HOME: path.join(tmp, 'agents-home') },
    home,
  })
  assert.deepEqual(discovered.skills.map((skill) => skill.name), ['project-system', 'visible', 'user-visible'])
  assert.equal(discovered.warnings.length, 0)
})

test('discovery: missing roots and file-shaped roots are normal empty state; unreadable files warn', async (t) => {
  const tmp = await tempDir(t)
  const home = path.join(tmp, 'home')
  const repo = path.join(tmp, 'repo')
  await mkdir(path.join(repo, '.git'), { recursive: true })
  await mkdir(home, { recursive: true })
  const notADir = path.join(tmp, 'not-a-dir')
  await writeFile(notADir, 'i am a file')

  const discovered = await discoverSkills({
    cwd: repo,
    config: { includeDefaultRoots: true, customSkillDirs: ['does-not-exist', notADir] },
    env: { DSH_HOME: path.join(tmp, 'no-dsh'), DSH_AGENTS_HOME: path.join(tmp, 'no-agents') },
    home,
  })
  assert.equal(discovered.skills.length, 0)
  assert.equal(discovered.warnings.length, 0)
  assert.equal(discovered.roots.length, 6)
  assert.ok(discovered.roots.every((root) => root.exists === false))
  assert.ok(discovered.roots.every((root) => !('error' in root)))
  // Root order is preserved even when a root is missing.
  assert.deepEqual(discovered.roots.map((root) => root.source), [
    'project-dsh',
    'project-agents',
    'custom',
    'custom',
    'user-dsh',
    'user-agents',
  ])
  assert.equal(discovered.roots[1].path, path.join(repo, '.agents', 'skills'))
})

test('discovery: malformed, binary, non-UTF-8 and oversized skill files are skipped with warnings', async (t) => {
  const tmp = await tempDir(t)
  const home = path.join(tmp, 'home')
  const repo = path.join(tmp, 'repo')
  await mkdir(path.join(repo, '.git'), { recursive: true })
  await mkdir(home, { recursive: true })
  const root = path.join(repo, '.dsh', 'skills')
  await writeAt(root, 'good.md', skillMarkdown('good-skill', 'Good description', { body: 'Good body' }))
  await writeAt(root, 'no-frontmatter.md', 'just text without frontmatter\n')
  await writeAt(root, 'unterminated.md', '---\nname: unterminated\ndescription: x\n')
  await writeAt(root, 'bad-name.md', '---\nname: Bad_Name\ndescription: x\n---\n')
  await writeAt(root, 'bad-bool.md', '---\nname: bad-bool\ndescription: x\nuser-invocable: maybe\n---\n')
  await writeAt(root, 'legacy.md', '---\nname: legacy\ndescription: x\ndisableModelInvocation: true\n---\n')
  await writeAt(root, 'missing-desc.md', '---\nname: missing-desc\n---\n')
  await writeAt(root, 'duplicate.md', '---\nname: duplicate\nname: duplicate2\ndescription: x\n---\n')
  await writeAt(root, 'bad-quote.md', '---\nname: bad-quote\ndescription: "unterminated\n---\n')
  await writeAt(root, 'binary.md', Buffer.from([0xff, 0xfe, 0x00, 0x01, 0x02, 0x80]))
  await writeAt(root, 'nul.md', Buffer.from('---\nname: nul\ndescription: d\n---\nbody\u0000with nul\n', 'utf8'))
  await writeAt(root, 'huge.md', `${skillMarkdown('huge', 'Too big')}${'a'.repeat(1024 * 1024 + 16)}`)
  // A dotfile .md inside the root is skipped entirely (no warning).
  await writeAt(root, '.hidden.md', '---\nname: hidden\ndescription: x\n---\n')

  const discovered = await discoverSkills({
    cwd: repo,
    config: { includeDefaultRoots: true, customSkillDirs: [] },
    env: { DSH_HOME: path.join(tmp, 'no-dsh'), DSH_AGENTS_HOME: path.join(tmp, 'no-agents') },
    home,
  })

  assert.deepEqual(discovered.skills.map((skill) => skill.name), ['good-skill'])
  const warningsByName = new Map(discovered.warnings.map((warning) => [path.basename(warning.path), warning.message]))
  assert.equal(warningsByName.size, 11)
  assert.deepEqual([...warningsByName.keys()].sort(), [
    'bad-bool.md',
    'bad-name.md',
    'bad-quote.md',
    'binary.md',
    'duplicate.md',
    'huge.md',
    'legacy.md',
    'missing-desc.md',
    'no-frontmatter.md',
    'nul.md',
    'unterminated.md',
  ])
  assert.match(warningsByName.get('no-frontmatter.md'), /missing YAML frontmatter/)
  assert.match(warningsByName.get('unterminated.md'), /unterminated YAML frontmatter/)
  assert.match(warningsByName.get('bad-name.md'), /invalid skill name/)
  assert.match(warningsByName.get('bad-bool.md'), /must be a boolean/)
  assert.match(warningsByName.get('legacy.md'), /unsupported/)
  assert.match(warningsByName.get('missing-desc.md'), /requires name and description/)
  assert.match(warningsByName.get('duplicate.md'), /duplicate field/)
  assert.match(warningsByName.get('bad-quote.md'), /invalid YAML frontmatter/)
  assert.match(warningsByName.get('binary.md'), /not valid UTF-8/)
  assert.match(warningsByName.get('nul.md'), /binary/)
  assert.match(warningsByName.get('huge.md'), /1 MiB/)
  for (const warning of discovered.warnings) {
    assert.equal(typeof warning.path, 'string')
    assert.ok(warning.path.startsWith(root))
    assert.equal(typeof warning.message, 'string')
    assert.ok(warning.message.length > 0)
  }
  // Missing user roots stay quiet.
  assert.equal(discovered.warnings.some((warning) => warning.path.includes('no-dsh')), false)
})

test('discovery: dynamic flag is computed from description, whenToUse, and body; escapes do not count', async (t) => {
  const tmp = await tempDir(t)
  const home = path.join(tmp, 'home')
  const repo = path.join(tmp, 'repo')
  await mkdir(path.join(repo, '.git'), { recursive: true })
  await mkdir(home, { recursive: true })
  const root = path.join(repo, '.dsh', 'skills')
  await writeAt(root, 'desc.md', skillMarkdown('desc-dynamic', 'Hello {{workspace}}'))
  await writeAt(root, 'when.md', skillMarkdown('when-dynamic', 'Static description', { whenToUse: 'When {{os}}', body: 'plain body' }))
  await writeAt(root, 'body.md', skillMarkdown('body-dynamic', 'Static description', { body: 'Body {{tool:node}}' }))
  await writeAt(root, 'escaped.md', skillMarkdown('escaped-static', 'Literal \\{{workspace}} only', { body: 'Also \\{{env:X}}' }))
  await writeAt(root, 'unclosed.md', skillMarkdown('unclosed-static', 'Unclosed {{workspace', { body: 'Unclosed {{ too' }))
  await writeAt(root, 'plain.md', skillMarkdown('plain-static', 'No templates here', { body: 'Nothing to render' }))

  const discovered = await discoverSkills({
    cwd: repo,
    config: { includeDefaultRoots: true, customSkillDirs: [] },
    env: { DSH_HOME: path.join(tmp, 'no-dsh'), DSH_AGENTS_HOME: path.join(tmp, 'no-agents') },
    home,
  })
  const dynamic = Object.fromEntries(discovered.skills.map((skill) => [skill.name, skill.dynamic]))
  assert.deepEqual(dynamic, {
    'body-dynamic': true,
    'desc-dynamic': true,
    'escaped-static': false,
    'plain-static': false,
    'unclosed-static': false,
    'when-dynamic': true,
  })
  assert.equal(discovered.warnings.length, 0)
})

test('discovery: custom dirs expand ~, %VAR% and ${VAR}, and relative paths resolve against home', async (t) => {
  const tmp = await tempDir(t)
  const home = path.join(tmp, 'home')
  const repo = path.join(tmp, 'repo')
  await mkdir(path.join(repo, '.git'), { recursive: true })
  await mkdir(home, { recursive: true })
  const envBase = path.join(tmp, 'env-base')
  await writeAt(path.join(home, 'tilde-skills'), 'tilde.md', skillMarkdown('tilde-skill', 'Tilde root'))
  await writeAt(path.join(envBase, 'skills'), 'env.md', skillMarkdown('env-skill', 'Env root'))
  await writeAt(path.join(home, 'relative'), 'rel.md', skillMarkdown('rel-skill', 'Relative root'))

  const discovered = await discoverSkills({
    cwd: repo,
    config: {
      includeDefaultRoots: false,
      customSkillDirs: ['~/tilde-skills', '%ENV_BASE%/skills', '${ENV_BASE}/skills', 'relative'],
    },
    env: { ENV_BASE: envBase },
    home,
  })
  assert.deepEqual(discovered.roots.map((root) => root.path), [
    path.join(home, 'tilde-skills'),
    path.join(envBase, 'skills'),
    path.join(envBase, 'skills'),
    path.join(home, 'relative'),
  ])
  assert.deepEqual(discovered.skills.map((skill) => skill.name), ['tilde-skill', 'env-skill', 'env-skill', 'rel-skill'])
})

// ═══════════════════════════════════════════════════════════════════════════
// Resolver: builtins, bindings, prefixes
// ═══════════════════════════════════════════════════════════════════════════

test('resolver: builtins use skill context, nearest project root, injected clock and env overrides', async (t) => {
  const tmp = await tempDir(t)
  const home = path.join(tmp, 'home')
  const dshHome = path.join(tmp, 'dsh-home')
  const repo = path.join(tmp, 'repo')
  const cwd = path.join(repo, 'packages', 'app')
  const skillDir = path.join(repo, 'skills', 'demo')
  await mkdir(path.join(repo, '.git'), { recursive: true })
  await mkdir(cwd, { recursive: true })
  await mkdir(home, { recursive: true })
  await mkdir(skillDir, { recursive: true })
  const skillPath = path.join(skillDir, 'SKILL.md')
  await writeFile(skillPath, skillMarkdown('demo-skill', 'Demo'))

  const fixed = new Date(2024, 0, 2, 3, 4, 5).getTime()
  const env = { ...WIN_ENV, PATH: '', DSH_HOME: dshHome, USER: 'tester' }
  const config = baseConfig({ cacheTtlMs: 0 })
  const resolver = createResolver({
    config,
    cwd,
    projectRoot: repo,
    skill: { name: 'demo-skill', path: skillPath, directory: skillDir },
    env,
    home,
    now: fixed,
  })

  const expectBuiltin = async (expr, value) => {
    assert.deepEqual(await resolver.evaluate(expr), { ok: true, value, source: 'builtin' }, expr)
  }
  const osName = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : process.platform === 'linux' ? 'Linux' : process.platform
  await expectBuiltin('workspace', cwd)
  await expectBuiltin('cwd', cwd)
  await expectBuiltin('project', repo)
  await expectBuiltin('skillDir', skillDir)
  await expectBuiltin('skillName', 'demo-skill')
  await expectBuiltin('skillPath', skillPath)
  await expectBuiltin('home', home)
  await expectBuiltin('dshHome', dshHome)
  await expectBuiltin('platform', process.platform)
  await expectBuiltin('os', osName)
  await expectBuiltin('arch', process.arch)
  await expectBuiltin('hostname', os.hostname())
  await expectBuiltin('user', 'tester')
  await expectBuiltin('date', '2024-01-02')
  await expectBuiltin('time', '03:04:05')
  await expectBuiltin('datetime', '2024-01-02 03:04:05')
  await expectBuiltin('timestamp', String(fixed))

  // Without a skill: skillDir falls back to the effective cwd; skillName/skillPath are unresolved.
  // Without projectRoot: the resolver finds the nearest .git itself; dshHome defaults to ~/.dsh.
  const bare = createResolver({
    config,
    cwd,
    env: { ...WIN_ENV, PATH: '', USER: 'tester' },
    home,
    now: fixed,
  })
  assert.deepEqual(await bare.evaluate('skillDir'), { ok: true, value: cwd, source: 'builtin' })
  assert.deepEqual(await bare.evaluate('project'), { ok: true, value: repo, source: 'builtin' })
  assert.deepEqual(await bare.evaluate('dshHome'), { ok: true, value: path.join(home, '.dsh'), source: 'builtin' })
  assert.equal((await bare.evaluate('skillName')).ok, false)
  assert.equal((await bare.evaluate('skillPath')).ok, false)
  assert.match((await bare.evaluate('skillName')).reason, /No skill/)

  // A skill without an explicit directory derives it from the instruction file path.
  const pathOnly = createResolver({
    config,
    cwd,
    projectRoot: repo,
    skill: { name: 'demo-skill', path: skillPath },
    env,
    home,
    now: fixed,
  })
  assert.deepEqual(await pathOnly.evaluate('skillDir'), { ok: true, value: skillDir, source: 'builtin' })

  // `now` accepts a Date and a function as well as a number.
  const dateNow = createResolver({ config, cwd, env, home, now: new Date(fixed) })
  assert.deepEqual(await dateNow.evaluate('timestamp'), { ok: true, value: String(fixed), source: 'builtin' })
  const fnNow = createResolver({ config, cwd, env, home, now: () => fixed })
  assert.deepEqual(await fnNow.evaluate('date'), { ok: true, value: '2024-01-02', source: 'builtin' })
})

test('resolver: binding kinds, BindingStatus shape, and explicit-vs-auto prefix rules', async (t) => {
  const tmp = await tempDir(t)
  const home = path.join(tmp, 'home')
  const cwd = path.join(tmp, 'proj')
  const fakeBin = path.join(tmp, 'bin')
  const toolsDir = path.join(tmp, 'tools')
  await mkdir(home, { recursive: true })
  await mkdir(cwd, { recursive: true })
  await mkdir(toolsDir, { recursive: true })
  const fakeToolPath = await makeFakeTool(fakeBin, 'pathtool')

  const env = {
    ...WIN_ENV,
    PATH: fakeBin,
    SET_VAR: 'set-value',
    EMPTY_VAR: '',
    TOOLS_DIR: toolsDir,
    greeting: 'env-greeting',
  }
  const bindings = [
    { name: 'greeting', kind: 'text', value: 'hi {{workspace}}', args: [], description: 'literal text' },
    { name: 'pathbind', kind: 'path', value: '%TOOLS_DIR%', args: [], description: 'env dir' },
    { name: 'relpath', kind: 'path', value: '.', args: [], description: 'cwd' },
    { name: 'missingpath', kind: 'path', value: 'no/such/file', args: [], description: '' },
    { name: 'envbind', kind: 'env', value: 'SET_VAR', args: [], description: '' },
    { name: 'emptyenv', kind: 'env', value: 'EMPTY_VAR', args: [], description: '' },
    { name: 'unsetenv', kind: 'env', value: 'NOT_A_VAR', args: [], description: '' },
    { name: 'toolbind', kind: 'tool', value: 'pathtool', args: [], description: 'bare tool' },
    { name: 'toolabs', kind: 'tool', value: fakeToolPath, args: [], description: 'absolute tool' },
    { name: 'toolmissing', kind: 'tool', value: 'definitely-missing-tool-xyz', args: [], description: '' },
    { name: 'emptyval', kind: 'tool', value: '', args: [], description: '' },
    { name: 'probeone', kind: 'probe', value: process.execPath, args: ['-e', 'console.log("  from-probe  ")'], description: 'probe' },
    { name: 'weird', kind: 'weird', value: 'x', args: [], description: '' },
  ]
  const config = baseConfig({ bindings, cacheTtlMs: 0 })
  const resolver = createResolver({ config, cwd, env, home })

  // text is literal: no expansion, and template rendering does not re-parse its value.
  assert.deepEqual(await resolver.evaluate('greeting'), { ok: true, value: 'hi {{workspace}}', source: 'binding' })
  const literal = await renderTemplate('{{greeting}}', (expr) => resolver.evaluate(expr))
  assert.equal(literal.text, 'hi {{workspace}}')
  assert.equal(literal.tokens.length, 1)

  // path / env / tool bindings resolve to absolute paths, env values and tool paths.
  assert.deepEqual(await resolver.evaluate('pathbind'), { ok: true, value: toolsDir, source: 'binding' })
  assert.deepEqual(await resolver.evaluate('relpath'), { ok: true, value: cwd, source: 'binding' })
  assert.deepEqual(await resolver.evaluate('envbind'), { ok: true, value: 'set-value', source: 'binding' })
  assert.deepEqual(await resolver.evaluate('env:envbind'), { ok: true, value: 'set-value', source: 'binding' })
  assert.deepEqual(await resolver.evaluate('tool:toolbind'), { ok: true, value: fakeToolPath, source: 'binding' })
  assert.deepEqual(await resolver.evaluate('tool:toolabs'), { ok: true, value: fakeToolPath, source: 'binding' })
  assert.deepEqual(await resolver.evaluate('var:pathbind'), { ok: true, value: toolsDir, source: 'binding' })
  assert.deepEqual(await resolver.evaluate('var:probeone'), { ok: true, value: 'from-probe', source: 'probe' })
  assert.deepEqual(await resolver.evaluate('probe:probeone'), { ok: true, value: 'from-probe', source: 'probe' })
  // Explicit-binding prefixes only honor a binding of the matching kind.
  assert.equal((await resolver.evaluate('path:greeting')).ok, false) // text binding is ignored for path:
  assert.equal((await resolver.evaluate('tool:greeting')).ok, false) // ... and for tool:
  assert.deepEqual(await resolver.evaluate('env:greeting'), { ok: true, value: 'env-greeting', source: 'env' }) // ... env: falls back to the env var
  assert.equal((await resolver.evaluate('probe:greeting')).ok, false)

  // Failures stay failures: an explicit binding never silently falls through to auto lookup.
  const toolFail = await resolver.evaluate('tool:toolmissing')
  assert.equal(toolFail.ok, false)
  assert.match(toolFail.reason, /Binding "toolmissing" \(tool\)/)
  const emptyFail = await resolver.evaluate('tool:emptyval')
  assert.equal(emptyFail.ok, false)
  assert.match(emptyFail.reason, /has no value/)
  const missingPath = await resolver.evaluate('path:missingpath')
  assert.equal(missingPath.ok, false)
  assert.match(missingPath.reason, /Binding "missingpath" \(path\)/)
  const missingEnv = await resolver.evaluate('env:unsetenv')
  assert.equal(missingEnv.ok, false)
  assert.match(missingEnv.reason, /Binding "unsetenv" \(env\)/)
  const emptyEnv = await resolver.evaluate('env:emptyenv')
  assert.equal(emptyEnv.ok, false)
  assert.match(emptyEnv.reason, /is not set or is empty/)
  assert.match((await resolver.evaluate('var:nope')).reason, /No binding named "nope"/)
  assert.match((await resolver.evaluate('probe:nope')).reason, /No probe binding named "nope"/)
  assert.match((await resolver.evaluate('weird')).reason, /unsupported kind "weird"/)
  assert.match((await resolver.evaluate('unknown:thing')).reason, /Unsupported expression "unknown:thing"/)
  assert.match((await resolver.evaluate('tool:')).reason, /Missing tool name/)
  assert.match((await resolver.evaluate('   ')).reason, /Empty expression/)

  // Unqualified: builtin wins over a same-named binding; var: reaches the binding.
  const shadowConfig = baseConfig({
    bindings: [{ name: 'workspace', kind: 'text', value: 'shadow', args: [], description: '' }],
    cacheTtlMs: 0,
  })
  const shadow = createResolver({ config: shadowConfig, cwd, env, home })
  assert.deepEqual(await shadow.evaluate('workspace'), { ok: true, value: cwd, source: 'builtin' })
  assert.deepEqual(await shadow.evaluate('var:workspace'), { ok: true, value: 'shadow', source: 'binding' })
  // A plain unknown name resolves as a tool (PATH/scanRoots), never as a binding-like value.
  assert.match((await shadow.evaluate('no-such-name')).reason, /not found on PATH/)

  // BindingStatus shape and status fields.
  const textStatus = await resolver.resolveBinding(bindings[0])
  assert.deepEqual(textStatus, {
    name: 'greeting',
    kind: 'text',
    value: 'hi {{workspace}}',
    args: [],
    description: 'literal text',
    resolved: true,
    resolvedValue: 'hi {{workspace}}',
    source: 'binding',
  })
  const probeStatus = await resolver.resolveBinding(bindings.find((binding) => binding.name === 'probeone'))
  assert.deepEqual(probeStatus, {
    name: 'probeone',
    kind: 'probe',
    value: process.execPath,
    args: ['-e', 'console.log("  from-probe  ")'],
    description: 'probe',
    resolved: true,
    resolvedValue: 'from-probe',
    source: 'probe',
  })
  const failStatus = await resolver.resolveBinding(bindings.find((binding) => binding.name === 'toolmissing'))
  assert.equal(failStatus.resolved, false)
  assert.equal('resolvedValue' in failStatus, false)
  assert.equal(typeof failStatus.error, 'string')
  assert.ok(failStatus.error.length <= 300)
  assert.match(failStatus.error, /Binding "toolmissing" \(tool\)/)
  assert.equal(failStatus.args.length, 0)
  assert.equal(JSON.parse(JSON.stringify(failStatus)).resolved, false)
  // Binding objects are never mutated by resolution.
  assert.deepEqual(bindings[0], { name: 'greeting', kind: 'text', value: 'hi {{workspace}}', args: [], description: 'literal text' })
})

// ═══════════════════════════════════════════════════════════════════════════
// Resolver: PATH, path:, scan roots
// ═══════════════════════════════════════════════════════════════════════════

test('resolver: manual PATH lookup, PATHEXT/executable-bit rules, path-like tools and scan-root fallback', async (t) => {
  const tmp = await tempDir(t)
  const home = path.join(tmp, 'home')
  const cwd = path.join(tmp, 'proj')
  const fakeBin1 = path.join(tmp, 'bin1')
  const fakeBin2 = path.join(tmp, 'bin2')
  const scanRoot = path.join(tmp, 'scanroot')
  await mkdir(home, { recursive: true })
  await mkdir(cwd, { recursive: true })
  const dup1 = await makeFakeTool(fakeBin1, 'dup-tool')
  await makeFakeTool(fakeBin2, 'dup-tool')
  const second = await makeFakeTool(fakeBin2, 'second-tool')
  const scanOnly = await makeFakeTool(path.join(scanRoot, 'bin'), 'scan-only')
  const localTool = await makeFakeTool(cwd, 'local-tool')

  const env = { ...WIN_ENV, PATH: [fakeBin1, fakeBin2].join(path.delimiter) }
  const config = baseConfig({ scanRoots: [scanRoot], scanDepth: 2, cacheTtlMs: 0 })
  const resolver = createResolver({ config, cwd, env, home })

  // PATH order decides between duplicates; later entries still resolve.
  assert.deepEqual(await resolver.evaluate('tool:dup-tool'), { ok: true, value: dup1, source: 'path' })
  assert.deepEqual(await resolver.evaluate('tool:second-tool'), { ok: true, value: second, source: 'path' })
  // PATH wins over scan roots.
  assert.deepEqual(await resolver.evaluate('tool:scan-only'), { ok: true, value: scanOnly, source: 'scan' })
  // A relative path with a separator resolves against cwd and is checked to exist.
  assert.deepEqual(await resolver.evaluate('tool:./local-tool'), { ok: true, value: localTool, source: 'path' })
  const missing = await resolver.evaluate('tool:definitely-missing-tool')
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /not found on PATH or under scan roots/)
  assert.match((await resolver.evaluate('tool:./no-such-local')).reason, /was not found|does not exist/)

  // Direct (non-PATH) path-like tool values also work through bindings.
  const directConfig = baseConfig({
    bindings: [
      { name: 'rel', kind: 'tool', value: './local-tool', args: [], description: '' },
      { name: 'abs', kind: 'tool', value: dup1, args: [], description: '' },
      { name: 'bad', kind: 'tool', value: './no-such-tool', args: [], description: '' },
    ],
    cacheTtlMs: 0,
  })
  const direct = createResolver({ config: directConfig, cwd, env, home })
  assert.deepEqual(await direct.evaluate('tool:rel'), { ok: true, value: localTool, source: 'binding' })
  assert.deepEqual(await direct.evaluate('tool:abs'), { ok: true, value: dup1, source: 'binding' })
  assert.equal((await direct.evaluate('tool:bad')).ok, false)

  if (IS_WIN) {
    // Windows uses PATHEXT case-insensitively and searches extensions in PATHEXT order.
    const dir = path.join(tmp, 'pathext-bin')
    await makeFakeTool(dir, 'ext-pick') // creates ext-pick.cmd
    await writeFile(path.join(dir, 'ext-pick.bat'), '@echo off\r\necho bat\r\n')
    await makeFakeTool(dir, 'Case-Tool') // Case-Tool.cmd
    const winEnv = { ...WIN_ENV, PATH: dir }
    const winResolver = createResolver({ config: baseConfig({ cacheTtlMs: 0 }), cwd, env: winEnv, home })
    const batPick = await winResolver.evaluate('tool:ext-pick')
    assert.equal(batPick.ok, true)
    assert.match(batPick.value, /ext-pick\.bat$/i)
    // Overriding PATHEXT changes which extension wins and which is considered executable.
    const cmdOnly = createResolver({
      config: baseConfig({ cacheTtlMs: 0 }),
      cwd,
      env: { PATH: dir, PATHEXT: '.CMD;.EXE' },
      home,
    })
    const cmdPick = await cmdOnly.evaluate('tool:ext-pick')
    assert.equal(cmdPick.ok, true)
    assert.match(cmdPick.value, /ext-pick\.cmd$/i)
    assert.equal('PATHEXT' in WIN_ENV, true)
    // Case-insensitive matching.
    const casePick = await winResolver.evaluate('tool:case-tool')
    assert.equal(casePick.ok, true)
    assert.match(casePick.value, /case-tool\.cmd$/i)
    // Quoted PATH entries (common on Windows) are tolerated.
    const spacedDir = path.join(tmp, 'dir with spaces', 'bin')
    const spacedTool = await makeFakeTool(spacedDir, 'spaced-tool')
    const spacedResolver = createResolver({
      config: baseConfig({ cacheTtlMs: 0 }),
      cwd,
      env: { ...WIN_ENV, PATH: `"${spacedDir}"` },
      home,
    })
    assert.deepEqual(await spacedResolver.evaluate('tool:spaced-tool'), { ok: true, value: spacedTool, source: 'path' })
  } else {
    // POSIX requires the executable bit for PATH and scan-root tool matches.
    const noExec = path.join(fakeBin1, 'noexec-tool')
    await writeFile(noExec, '#!/bin/sh\necho nope\n')
    await chmod(noExec, 0o644)
    assert.equal((await resolver.evaluate('tool:noexec-tool')).ok, false)
    const scanNoExec = path.join(scanRoot, 'scan-noexec')
    await writeFile(scanNoExec, '#!/bin/sh\necho nope\n')
    await chmod(scanNoExec, 0o644)
    assert.equal((await resolver.evaluate('tool:scan-noexec')).ok, false)
    // A scan-root file without the executable bit must not shadow a later executable match.
    const scanRoot2 = path.join(tmp, 'scanroot2')
    await mkdir(scanRoot2, { recursive: true })
    await writeFile(path.join(scanRoot2, 'shadow-tool'), 'not executable\n')
    await makeFakeTool(scanRoot2, 'shadow-tool2')
    const posixResolver = createResolver({
      config: baseConfig({ scanRoots: [scanRoot, scanRoot2], cacheTtlMs: 0 }),
      cwd,
      env,
      home,
    })
    assert.equal((await posixResolver.evaluate('tool:shadow-tool')).ok, false)
    assert.equal((await posixResolver.evaluate('tool:shadow-tool2')).ok, true)
  }
})

test('resolver: path: tries inline expansion first, then case-insensitive basename lookup under scan roots (roots included)', async (t) => {
  const tmp = await tempDir(t)
  const home = path.join(tmp, 'home')
  const cwd = path.join(tmp, 'proj')
  const scanRoot = path.join(home, 'shared-root')
  const envBase = path.join(tmp, 'envbase')
  await mkdir(home, { recursive: true })
  await mkdir(path.join(cwd, 'sub'), { recursive: true })
  await mkdir(scanRoot, { recursive: true })
  await mkdir(envBase, { recursive: true })
  await writeFile(path.join(cwd, 'inline-file'), 'inline')
  await writeFile(path.join(cwd, 'sub', 'nested-file'), 'nested')
  await writeFile(path.join(home, 'home-file'), 'home')
  await writeFile(path.join(envBase, 'env-file'), 'env')
  await mkdir(path.join(scanRoot, 'Scan-Dir'), { recursive: true })
  await writeFile(path.join(scanRoot, 'Scan-Dir', 'deep.txt'), 'deep')
  await writeFile(path.join(scanRoot, 'Find-Me.md'), 'found')

  const env = { ...WIN_ENV, PATH: '', HOME_DIR: home, ENV_BASE: envBase }
  // `scanRoots` is relative to the user's home directory (here: ~/shared-root).
  const config = baseConfig({ scanRoots: ['shared-root'], scanDepth: 2, cacheTtlMs: 0 })
  const resolver = createResolver({ config, cwd, env, home })

  // Inline relative path (cwd) and explicit ./relative.
  assert.deepEqual(await resolver.evaluate('path:inline-file'), { ok: true, value: path.join(cwd, 'inline-file'), source: 'path' })
  assert.deepEqual(await resolver.evaluate('path:sub/nested-file'), { ok: true, value: path.join(cwd, 'sub', 'nested-file'), source: 'path' })
  assert.deepEqual(await resolver.evaluate('path:./sub'), { ok: true, value: path.join(cwd, 'sub'), source: 'path' })
  // ~, %VAR% and ${VAR} expansion; relative paths resolve against cwd.
  assert.deepEqual(await resolver.evaluate('path:~'), { ok: true, value: home, source: 'path' })
  assert.deepEqual(await resolver.evaluate('path:~/home-file'), { ok: true, value: path.join(home, 'home-file'), source: 'path' })
  assert.deepEqual(await resolver.evaluate('path:%ENV_BASE%/env-file'), { ok: true, value: path.join(envBase, 'env-file'), source: 'path' })
  assert.deepEqual(await resolver.evaluate('path:${ENV_BASE}/env-file'), { ok: true, value: path.join(envBase, 'env-file'), source: 'path' })
  // Absolute inline path.
  assert.deepEqual(await resolver.evaluate(`path:${path.join(cwd, 'inline-file')}`), { ok: true, value: path.join(cwd, 'inline-file'), source: 'path' })

  // Not inline: scan roots, basename match is case-insensitive and finds files or dirs.
  assert.deepEqual(await resolver.evaluate('path:find-me.md'), { ok: true, value: path.join(scanRoot, 'Find-Me.md'), source: 'scan' })
  assert.deepEqual(await resolver.evaluate('path:SCAN-DIR'), { ok: true, value: path.join(scanRoot, 'Scan-Dir'), source: 'scan' })
  // A scan root itself matches its own basename.
  assert.deepEqual(await resolver.evaluate('path:shared-root'), { ok: true, value: scanRoot, source: 'scan' })
  // Missing entries fail.
  const missing = await resolver.evaluate('path:definitely-missing-entry')
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /no matching entry exists under scan roots/)

  // An explicit path binding wins; a binding of another kind is ignored.
  const bindingConfig = baseConfig({
    bindings: [
      { name: 'named', kind: 'path', value: 'inline-file', args: [], description: '' },
      { name: 'textone', kind: 'text', value: 'inline-file', args: [], description: '' },
    ],
    cacheTtlMs: 0,
  })
  const withBindings = createResolver({ config: bindingConfig, cwd, env, home })
  assert.deepEqual(await withBindings.evaluate('path:named'), { ok: true, value: path.join(cwd, 'inline-file'), source: 'binding' })
  // textone is a text binding, so path:textone falls back to auto resolution: cwd/textone does not exist.
  assert.equal((await withBindings.evaluate('path:textone')).ok, false)
})

test('resolver: scan-root search enforces depth, skips node_modules/.git, survives symlink loops, and respects the entry budget', async (t) => {
  const tmp = await tempDir(t)
  const home = path.join(tmp, 'home')
  const cwd = path.join(tmp, 'proj')
  const scanRoot = path.join(home, 'scanroot')
  await mkdir(home, { recursive: true })
  await mkdir(cwd, { recursive: true })
  const depthTwo = await makeFakeTool(path.join(scanRoot, 'bin'), 'depth-two')
  await makeFakeTool(path.join(scanRoot, 'bin', 'deeper'), 'depth-three')
  await makeFakeTool(path.join(scanRoot, 'node_modules'), 'hidden-tool')
  await makeFakeTool(path.join(scanRoot, '.git'), 'git-tool')
  const env = { ...WIN_ENV, PATH: '' }

  const config = baseConfig({ scanRoots: [scanRoot], scanDepth: 2, cacheTtlMs: 0 })
  const resolver = createResolver({ config, cwd, env, home })
  assert.deepEqual(await resolver.evaluate('tool:depth-two'), { ok: true, value: depthTwo, source: 'scan' })
  assert.equal((await resolver.evaluate('tool:depth-three')).ok, false)
  assert.equal((await resolver.evaluate('tool:hidden-tool')).ok, false, 'node_modules must be skipped')
  assert.equal((await resolver.evaluate('tool:git-tool')).ok, false, '.git must be skipped')
  // scanDepth 3 reaches root/bin/deeper/depth-three.
  const deeper = createResolver({ config: baseConfig({ scanRoots: [scanRoot], scanDepth: 3, cacheTtlMs: 0 }), cwd, env, home })
  const depthThree = await deeper.evaluate('tool:depth-three')
  assert.equal(depthThree.ok, true)
  assert.equal(depthThree.source, 'scan')

  // Entry budget: 60 entries, budget 50, target sorts last -> not found and flagged in the reason.
  const budgetRoot = path.join(home, 'budget-root')
  await mkdir(budgetRoot, { recursive: true })
  for (let i = 0; i < 60; i++) await makeFakeTool(budgetRoot, `f-${String(i).padStart(2, '0')}`)
  await makeFakeTool(budgetRoot, 'zz-needle')
  const budgetEnv = { ...WIN_ENV, PATH: '' }
  const budgetConfig = baseConfig({
    scanRoots: [budgetRoot],
    scanDepth: 1,
    scanMaxEntries: 50,
    cacheTtlMs: 0,
  })
  const budgetResolver = createResolver({ config: budgetConfig, cwd, env: budgetEnv, home })
  const tooLate = await budgetResolver.evaluate('tool:zz-needle')
  assert.equal(tooLate.ok, false)
  assert.match(tooLate.reason, /budget limit/)
  // Same root with enough entries finds it.
  const generous = createResolver({
    config: baseConfig({ scanRoots: [budgetRoot], scanDepth: 1, scanMaxEntries: 500, cacheTtlMs: 0 }),
    cwd,
    env: budgetEnv,
    home,
  })
  assert.equal((await generous.evaluate('tool:zz-needle')).ok, true)

  // Symlink cycle: root/loop -> root must not hang or recurse forever.
  const loopRoot = path.join(home, 'loop-root')
  await mkdir(loopRoot, { recursive: true })
  const loopTool = await makeFakeTool(loopRoot, 'loop-real-tool')
  let symlinkMade = false
  try {
    await symlink(loopRoot, path.join(loopRoot, 'loop'), IS_WIN ? 'junction' : 'dir')
    symlinkMade = true
  } catch {
    try {
      await symlink(loopRoot, path.join(loopRoot, 'loop'))
      symlinkMade = true
    } catch {
      symlinkMade = false
    }
  }
  const loopResolver = createResolver({
    config: baseConfig({ scanRoots: [loopRoot], scanDepth: 6, cacheTtlMs: 0 }),
    cwd,
    env: budgetEnv,
    home,
  })
  const real = await loopResolver.evaluate('tool:loop-real-tool')
  assert.equal(real.ok, true)
  const missing = await loopResolver.evaluate('tool:no-such-tool-at-all')
  assert.equal(missing.ok, false)
  if (symlinkMade) assert.equal(missing.ok, false)
})

// ═══════════════════════════════════════════════════════════════════════════
// Resolver: probes
// ═══════════════════════════════════════════════════════════════════════════

test('resolver: probes run without a shell, trim stdout, and report bounded failures', async (t) => {
  const tmp = await tempDir(t)
  const home = path.join(tmp, 'home')
  const cwd = path.join(tmp, 'proj')
  await mkdir(home, { recursive: true })
  await mkdir(cwd, { recursive: true })
  const argScript = await makeArgEchoScript(path.join(tmp, 'dir with spaces'))
  const env = { ...WIN_ENV, PATH: '', PROBE_MARK: 'marked' }
  const bindings = [
    { name: 'echo', kind: 'probe', value: process.execPath, args: ['-e', 'console.log("  hello probe  ")'], description: '' },
    { name: 'args', kind: 'probe', value: argScript, args: ['hello world', 'plain'], description: '' },
    { name: 'emptyout', kind: 'probe', value: process.execPath, args: ['-e', ''], description: '' },
    { name: 'exitfail', kind: 'probe', value: process.execPath, args: ['-e', 'console.error("boom happened"); process.exit(7)'], description: '' },
    { name: 'noisyfail', kind: 'probe', value: process.execPath, args: ['-e', 'console.error("e".repeat(5000)); process.exit(2)'], description: '' },
    { name: 'missing', kind: 'probe', value: 'definitely-missing-probe-command-xyz', args: [], description: '' },
    { name: 'missingpath', kind: 'probe', value: path.join(tmp, 'no-such-probe-script'), args: [], description: '' },
    { name: 'slow', kind: 'probe', value: process.execPath, args: ['-e', 'setTimeout(() => {}, 10000)'], description: '' },
    { name: 'big', kind: 'probe', value: process.execPath, args: ['-e', 'console.log("x".repeat(70000))'], description: '' },
    { name: 'envprobe', kind: 'probe', value: process.execPath, args: ['-e', 'console.log(process.env.PROBE_MARK || "unset")'], description: '' },
  ]
  const config = baseConfig({ bindings, probeTimeoutMs: 400, cacheTtlMs: 0 })
  const resolver = createResolver({ config, cwd, env, home })
  const statusOf = (name) => resolver.resolveBinding(bindings.find((binding) => binding.name === name))

  assert.deepEqual(await resolver.evaluate('probe:echo'), { ok: true, value: 'hello probe', source: 'probe' })
  const echoStatus = await statusOf('echo')
  assert.equal(echoStatus.resolved, true)
  assert.equal(echoStatus.resolvedValue, 'hello probe')
  assert.equal(echoStatus.source, 'probe')

  // Script path with spaces, non-shell execution, arguments with spaces (and .cmd route on Windows).
  assert.deepEqual(await resolver.evaluate('probe:args'), { ok: true, value: '[hello world] [plain]', source: 'probe' })
  if (process.platform === 'win32') {
    // .cmd shims go through cmd.exe; arguments cmd would expand or misquote are rejected.
    const unsafeCmd = await resolver.resolveBinding({ name: 'unsafe-cmd', kind: 'probe', value: argScript, args: ['bad%PATH%'], description: '' })
    assert.equal(unsafeCmd.resolved, false)
    assert.match(unsafeCmd.error, /cannot run through cmd\.exe/)
  }

  // Empty stdout still resolves (to the empty string).
  const emptyOut = await statusOf('emptyout')
  assert.equal(emptyOut.resolved, true)
  assert.equal(emptyOut.resolvedValue, '')

  // Non-zero exit: unresolved with exit code and a stderr snippet.
  const exitFail = await statusOf('exitfail')
  assert.equal(exitFail.resolved, false)
  assert.match(exitFail.error, /exited with code 7/)
  assert.match(exitFail.error, /boom happened/)
  assert.ok(exitFail.error.length <= 300)
  // Huge stderr is bounded to <= 300 chars.
  const noisyFail = await statusOf('noisyfail')
  assert.equal(noisyFail.resolved, false)
  assert.match(noisyFail.error, /exited with code 2/)
  assert.ok(noisyFail.error.length <= 300)
  assert.ok(noisyFail.error.length < 250)

  // Spawn failures.
  const missing = await statusOf('missing')
  assert.equal(missing.resolved, false)
  assert.match(missing.error, /failed to start|command not found/)
  assert.ok(missing.error.length <= 300)
  const missingPath = await statusOf('missingpath')
  assert.equal(missingPath.resolved, false)
  assert.match(missingPath.error, /command was not found/)

  // Timeout: unresolved, bounded reason, and it does not wait for the child's full lifetime.
  const startedAt = Date.now()
  const slow = await statusOf('slow')
  const elapsed = Date.now() - startedAt
  assert.equal(slow.resolved, false)
  assert.match(slow.error, /timed out after 400ms/)
  assert.ok(slow.error.length <= 300)
  assert.ok(elapsed >= 300, `timeout fired too early (${elapsed}ms)`)
  assert.ok(elapsed < 8000, `timeout did not kill the child promptly (${elapsed}ms)`)

  // Bounded output: over 64 KiB is an error, not an unbounded result.
  const big = await statusOf('big')
  assert.equal(big.resolved, false)
  assert.match(big.error, /64 KiB/)
  assert.ok(big.error.length <= 300)

  // The provided env overrides the inherited process env for the probe.
  assert.deepEqual(await resolver.evaluate('probe:envprobe'), { ok: true, value: 'marked', source: 'probe' })

  // Probe evaluation through expressions shares the same failure reasons.
  const probeFail = await resolver.evaluate('probe:exitfail')
  assert.equal(probeFail.ok, false)
  assert.match(probeFail.reason, /exited with code 7/)
})

// ═══════════════════════════════════════════════════════════════════════════
// Resolver: cache
// ═══════════════════════════════════════════════════════════════════════════

test('resolver: cache respects TTL, can be disabled, caches probes, and stays bounded', async (t) => {
  const tmp = await tempDir(t)
  const home = path.join(tmp, 'home')
  const cwd = path.join(tmp, 'proj')
  const fakeBin = path.join(tmp, 'bin')
  await mkdir(home, { recursive: true })
  await mkdir(cwd, { recursive: true })
  const fakeToolPath = await makeFakeTool(fakeBin, 'cache-tool')
  const env = { ...WIN_ENV, PATH: fakeBin }

  const cache = createResolverCache()
  assert.ok(cache.tools instanceof Map)
  assert.ok(cache.paths instanceof Map)
  assert.ok(cache.probes instanceof Map)
  assert.ok(cache.roots instanceof Map)

  let clock = 1_000_000
  const now = () => clock
  const makeResolver = (overrides = {}) => createResolver({
    config: baseConfig({ cacheTtlMs: 1000, ...overrides }),
    cwd,
    env,
    home,
    cache,
    now,
  })

  const first = await makeResolver().evaluate('tool:cache-tool')
  assert.deepEqual(first, { ok: true, value: fakeToolPath, source: 'path' })
  await rm(fakeToolPath)
  // Still cached: the deleted tool resolves from the cache.
  assert.deepEqual(await makeResolver().evaluate('tool:cache-tool'), first)
  assert.equal(cache.tools.size, 1)
  // Advance past the TTL: cache entry expires and the deleted tool is gone.
  clock += 5000
  const expired = await makeResolver().evaluate('tool:cache-tool')
  assert.equal(expired.ok, false)
  assert.match(expired.reason, /not found on PATH/)
  // The expired entry is replaced by a cached negative result for the same TTL.
  assert.equal(cache.tools.size, 1)

  // cacheTtlMs: 0 disables caching entirely.
  await makeFakeTool(fakeBin, 'cache-tool')
  const noCache = createResolverCache()
  const uncached = createResolver({
    config: baseConfig({ cacheTtlMs: 0 }),
    cwd,
    env,
    home,
    cache: noCache,
    now,
  })
  assert.equal((await uncached.evaluate('tool:cache-tool')).ok, true)
  await rm(fakeToolPath)
  assert.equal((await uncached.evaluate('tool:cache-tool')).ok, false)
  assert.equal(noCache.tools.size, 0)

  // Probe results are cached too (counter file proves the process does not rerun).
  const counter = path.join(tmp, 'counter.txt')
  const probeScript = [
    'const fs = require("node:fs")',
    `const p = ${JSON.stringify(counter)}`,
    'let n = 0',
    'try { n = Number(fs.readFileSync(p, "utf8")) || 0 } catch {}',
    'n += 1',
    'fs.writeFileSync(p, String(n))',
    'console.log(n)',
  ].join('; ')
  const probeConfig = baseConfig({
    cacheTtlMs: 5000,
    probeTimeoutMs: 5000,
    bindings: [{ name: 'counter', kind: 'probe', value: process.execPath, args: ['-e', probeScript], description: '' }],
  })
  const probeCache = createResolverCache()
  let probeClock = 2_000_000
  const probeNow = () => probeClock
  const probeResolver = () => createResolver({ config: probeConfig, cwd, env, home, cache: probeCache, now: probeNow })
  assert.deepEqual(await probeResolver().evaluate('probe:counter'), { ok: true, value: '1', source: 'probe' })
  assert.deepEqual(await probeResolver().evaluate('probe:counter'), { ok: true, value: '1', source: 'probe' })
  probeClock += 6000
  assert.deepEqual(await probeResolver().evaluate('probe:counter'), { ok: true, value: '2', source: 'probe' })

  // The cache is bounded at <= 500 entries per map (510 distinct negative lookups).
  const boundedCache = createResolverCache()
  const bounded = createResolver({
    config: baseConfig({ cacheTtlMs: 60000, scanRoots: [] }),
    cwd,
    env: { ...WIN_ENV, PATH: '' },
    home,
    cache: boundedCache,
    now,
  })
  for (let i = 0; i < 510; i++) {
    const result = await bounded.evaluate(`tool:bound-missing-${i}`)
    assert.equal(result.ok, false)
  }
  assert.equal(boundedCache.tools.size, 500)
  for (const name of ['tools', 'paths', 'probes', 'roots']) {
    assert.ok(boundedCache[name].size <= 500, `${name} cache must be bounded`)
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// renderSkill
// ═══════════════════════════════════════════════════════════════════════════

test('renderSkill: renders description, whenToUse and body in order with fielded tokens and unresolved records', async (t) => {
  const tmp = await tempDir(t)
  const home = path.join(tmp, 'home')
  const cwd = path.join(tmp, 'proj')
  const fakeBin = path.join(tmp, 'bin')
  await mkdir(home, { recursive: true })
  await mkdir(cwd, { recursive: true })
  const fakeTool = await makeFakeTool(fakeBin, 'path-tool')
  const skillDir = path.join(tmp, 'skills', 'demo')
  await mkdir(skillDir, { recursive: true })
  const skillPath = path.join(skillDir, 'SKILL.md')
  await writeFile(skillPath, [
    '---',
    'name: demo-skill',
    `description: ${JSON.stringify('Hello {{workspace}} from {{greet}}')}`,
    `whenToUse: ${JSON.stringify('Run on {{os}} at {{timestamp}}')}`,
    '---',
    '',
    'Body {{env:TOKEN}} tool {{tool:path-tool}} miss {{var:missing}} fb {{env:NONE|fallback}}.',
    'Escaped \\{{env:TOKEN}} and {{#if:os=Windows}}W{{else}}N{{/if}}.',
  ].join('\n') + '\n')

  const fixed = new Date(2024, 5, 7, 8, 9, 10).getTime()
  const env = { ...WIN_ENV, PATH: fakeBin, TOKEN: 'tok' }
  const config = baseConfig({
    bindings: [{ name: 'greet', kind: 'text', value: 'world', args: [], description: '' }],
    cacheTtlMs: 0,
  })
  const osName = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : process.platform === 'linux' ? 'Linux' : process.platform
  const expectedContent = `Body tok tool ${fakeTool} miss {{var:missing}} fb fallback.\nEscaped {{env:TOKEN}} and ${osName === 'Windows' ? 'W' : 'N'}.\n`

  // Extra fields on the skill object are ignored in favor of the file at skill.path.
  const skill = {
    name: 'demo-skill',
    path: skillPath,
    directory: skillDir,
    description: 'IGNORED {{workspace}}',
    whenToUse: 'IGNORED',
    body: 'IGNORED',
    raw: 'IGNORED',
    dynamic: true,
    source: 'project-dsh',
    rank: 90,
  }
  const rendered = await renderSkill({ config, cwd, projectRoot: cwd, skill, env, home, now: fixed })

  assert.equal(rendered.description, `Hello ${cwd} from world`)
  assert.equal(rendered.whenToUse, `Run on ${osName} at ${fixed}`)
  assert.equal(rendered.content, expectedContent)

  assert.deepEqual(rendered.tokens.map((token) => [token.field, token.role, token.expr, token.ok]), [
    ['description', 'placeholder', 'workspace', true],
    ['description', 'placeholder', 'greet', true],
    ['whenToUse', 'placeholder', 'os', true],
    ['whenToUse', 'placeholder', 'timestamp', true],
    ['content', 'placeholder', 'env:TOKEN', true],
    ['content', 'placeholder', 'tool:path-tool', true],
    ['content', 'placeholder', 'var:missing', false],
    ['content', 'placeholder', 'env:NONE', true],
    ['content', 'condition', 'os=Windows', true],
  ])
  assert.deepEqual(rendered.tokens[0], {
    raw: '{{workspace}}',
    expr: 'workspace',
    role: 'placeholder',
    ok: true,
    value: cwd,
    source: 'builtin',
    field: 'description',
  })
  const missingToken = rendered.tokens[6]
  assert.deepEqual(missingToken, {
    raw: '{{var:missing}}',
    expr: 'var:missing',
    role: 'placeholder',
    ok: false,
    reason: 'No binding named "missing"',
    field: 'content',
  })
  assert.deepEqual(rendered.unresolved, [missingToken])
  // Fallback-resolved token: ok, usedFallback, reason retained, not unresolved.
  assert.deepEqual(rendered.tokens[7], {
    raw: '{{env:NONE|fallback}}',
    expr: 'env:NONE',
    fallback: 'fallback',
    role: 'placeholder',
    ok: true,
    value: 'fallback',
    reason: 'Environment variable "NONE" is not set or is empty',
    usedFallback: true,
    field: 'content',
  })
  assert.equal(rendered.tokens[8].field, 'content')
  assert.equal(rendered.tokens[8].value, 'true')

  // unresolvedMode override and config default.
  const emptyOverride = await renderSkill({ config, cwd, projectRoot: cwd, skill, env, home, now: fixed, unresolvedMode: 'empty' })
  assert.equal(emptyOverride.content, expectedContent.replace('miss {{var:missing}}', 'miss '))
  assert.deepEqual(emptyOverride.unresolved.map((token) => token.expr), ['var:missing'])
  const emptyConfig = baseConfig({
    bindings: [{ name: 'greet', kind: 'text', value: 'world', args: [], description: '' }],
    cacheTtlMs: 0,
    unresolvedMode: 'empty',
  })
  const emptyDefault = await renderSkill({ config: emptyConfig, cwd, projectRoot: cwd, skill, env, home, now: fixed })
  assert.equal(emptyDefault.content, expectedContent.replace('miss {{var:missing}}', 'miss '))
  // ... and an explicit keep override wins over the config default.
  const keepOverride = await renderSkill({ config: emptyConfig, cwd, projectRoot: cwd, skill, env, home, now: fixed, unresolvedMode: 'keep' })
  assert.equal(keepOverride.content, expectedContent)

  // A condition whose resolution fails is a token but never an unresolved entry.
  const condSkillPath = path.join(tmp, 'skills', 'cond', 'SKILL.md')
  await mkdir(path.dirname(condSkillPath), { recursive: true })
  await writeFile(condSkillPath, '---\nname: cond-skill\ndescription: Cond {{#if:env:NOPE}}Y{{else}}N{{/if}}\n---\nBody {{var:also-missing}}\n')
  const condRendered = await renderSkill({
    config: baseConfig({ cacheTtlMs: 0 }),
    cwd,
    projectRoot: cwd,
    skill: { name: 'cond-skill', path: condSkillPath, directory: path.dirname(condSkillPath) },
    env: { ...WIN_ENV, PATH: '' },
    home,
  })
  assert.equal(condRendered.description, 'Cond N')
  assert.equal(condRendered.content, 'Body {{var:also-missing}}\n')
  assert.deepEqual(condRendered.tokens.map((token) => [token.field, token.role, token.ok]), [
    ['description', 'condition', false],
    ['content', 'placeholder', false],
  ])
  assert.deepEqual(condRendered.unresolved.map((token) => token.expr), ['var:also-missing'])
})

test('renderSkill: whenToUse is optional, static skills produce no tokens, skill builtins use the skill context', async (t) => {
  const tmp = await tempDir(t)
  const home = path.join(tmp, 'home')
  const cwd = path.join(tmp, 'proj')
  await mkdir(home, { recursive: true })
  await mkdir(cwd, { recursive: true })
  const skillDir = path.join(tmp, 'skills', 'plain')
  await mkdir(skillDir, { recursive: true })
  const skillPath = path.join(skillDir, 'SKILL.md')
  await writeFile(skillPath, '---\nname: plain-skill\ndescription: Static description\n---\nStatic body with \\{{not-a-token}}.\n')
  const env = { ...WIN_ENV, PATH: '' }
  const config = baseConfig({ cacheTtlMs: 0 })

  const rendered = await renderSkill({
    config,
    cwd,
    projectRoot: cwd,
    skill: { name: 'plain-skill', path: skillPath, directory: skillDir },
    env,
    home,
  })
  assert.equal(rendered.description, 'Static description')
  assert.equal('whenToUse' in rendered, false)
  // The escaped literal is unescaped by rendering, but it is not a token.
  assert.equal(rendered.content, 'Static body with {{not-a-token}}.\n')
  assert.deepEqual(rendered.tokens, [])
  assert.deepEqual(rendered.unresolved, [])

  // Skill-scoped builtins come from the supplied skill context.
  const contextPath = path.join(tmp, 'skills', 'ctx-skill', 'SKILL.md')
  await mkdir(path.dirname(contextPath), { recursive: true })
  await writeFile(contextPath, '---\nname: ctx-skill\ndescription: "{{skillName}}|{{skillDir}}|{{skillPath}}|{{cwd}}"\n---\n{{skillDir}}\n')
  const contextRendered = await renderSkill({
    config,
    cwd,
    projectRoot: cwd,
    skill: { name: 'ctx-skill', path: contextPath, directory: path.dirname(contextPath) },
    env,
    home,
  })
  assert.equal(contextRendered.description, `ctx-skill|${path.dirname(contextPath)}|${contextPath}|${cwd}`)
  assert.equal(contextRendered.content, `${path.dirname(contextPath)}\n`)

  // skill.directory omitted: it is derived from the instruction file path.
  const derived = await renderSkill({
    config,
    cwd,
    projectRoot: cwd,
    skill: { name: 'ctx-skill', path: contextPath },
    env,
    home,
  })
  assert.equal(derived.description, `ctx-skill|${path.dirname(contextPath)}|${contextPath}|${cwd}`)
})

test('renderSkill: in-memory fallback when the path is unreadable; missing everything rejects', async (t) => {
  const tmp = await tempDir(t)
  const home = path.join(tmp, 'home')
  const cwd = path.join(tmp, 'proj')
  await mkdir(home, { recursive: true })
  await mkdir(cwd, { recursive: true })
  const env = { ...WIN_ENV, PATH: '', TOKEN: 'tok' }
  const config = baseConfig({ cacheTtlMs: 0 })

  // No file at skill.path: description/whenToUse/body supplied in memory are rendered,
  // which is also what makes auto-scan work with hand-built SkillDoc objects.
  const missingPath = path.join(tmp, 'does-not-exist', 'SKILL.md')
  const inMemory = await renderSkill({
    config,
    cwd,
    projectRoot: cwd,
    skill: {
      name: 'mem-skill',
      path: missingPath,
      directory: path.dirname(missingPath),
      description: 'Mem {{workspace}}',
      whenToUse: 'When {{os}}',
      body: 'Body {{env:TOKEN}}',
    },
    env,
    home,
  })
  assert.equal(inMemory.description, `Mem ${cwd}`)
  assert.equal(inMemory.whenToUse, `When ${process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : process.platform === 'linux' ? 'Linux' : process.platform}`)
  assert.equal(inMemory.content, 'Body tok')
  assert.deepEqual(inMemory.tokens.map((token) => [token.field, token.expr, token.ok]), [
    ['description', 'workspace', true],
    ['whenToUse', 'os', true],
    ['content', 'env:TOKEN', true],
  ])
  assert.deepEqual(inMemory.unresolved, [])

  // A raw SKILL.md string can stand in for the file as well.
  const fromRaw = await renderSkill({
    config,
    cwd,
    projectRoot: cwd,
    skill: {
      name: 'raw-skill',
      path: missingPath,
      directory: path.dirname(missingPath),
      raw: '---\nname: raw-skill\ndescription: Raw {{workspace}}\n---\nRaw body {{env:TOKEN}}\n',
    },
    env,
    home,
  })
  assert.equal(fromRaw.description, `Raw ${cwd}`)
  assert.equal(fromRaw.content, 'Raw body tok\n')
  assert.equal(fromRaw.tokens.length, 2)

  // Nothing readable and no in-memory fields: renderSkill rejects.
  await assert.rejects(
    () => renderSkill({
      config,
      cwd,
      projectRoot: cwd,
      skill: { name: 'empty-skill', path: missingPath, directory: path.dirname(missingPath) },
      env,
      home,
    }),
    /ENOENT|no such file|readable skill file/i,
  )
})

// ═══════════════════════════════════════════════════════════════════════════
// runAutoScan
// ═══════════════════════════════════════════════════════════════════════════

test('auto-scan: end-to-end discovery -> render -> unresolved/candidates aggregation', async (t) => {
  const tmp = await tempDir(t)
  const home = path.join(tmp, 'home')
  const dshHome = path.join(tmp, 'dsh-home')
  const agentsHome = path.join(tmp, 'agents-home')
  const repo = path.join(tmp, 'repo')
  const cwd = path.join(repo, 'work')
  const fakeBin = path.join(tmp, 'bin')
  const scanRoot = path.join(home, 'scanroot')
  await mkdir(home, { recursive: true })
  await mkdir(path.join(repo, '.git'), { recursive: true })
  await mkdir(cwd, { recursive: true })
  const pathTool = await makeFakeTool(fakeBin, 'path-tool')
  const scanTool = await makeFakeTool(scanRoot, 'scan-tool')
  const inlineFile = path.join(cwd, 'inline-file')
  await writeFile(inlineFile, 'inline')
  const scanName = path.join(scanRoot, 'Scan-Name')
  await writeFile(scanName, 'scan-name')

  const root = path.join(repo, '.dsh', 'skills')
  const dynADesc = 'Greet {{greet}} at {{workspace}} with {{tool:path-tool}} and {{tool:scan-tool|fallback-tool}} and {{tool:missing-tool}}.'
  const dynAWhen = 'Use {{path:inline-file}} or {{path:scan-name}}; env {{env:SET_VAR}}.'
  const dynA = [
    '---',
    'name: dyn-a',
    `description: ${JSON.stringify(dynADesc)}`,
    `whenToUse: ${JSON.stringify(dynAWhen)}`,
    '---',
    '',
    '# dyn-a',
    'Tool {{tool:path-tool}} again.',
    'Fallback {{env:UNSET_VAR|not-set}} and {{var:missing-a}}.',
    'Empty {{env:EMPTY_VAR}} and bound {{env:greet}}.',
  ].join('\n') + '\n'
  const dynB = [
    '---',
    'name: dyn-b',
    'description: "Duplicate {{var:missing-a}} and {{env:UNSET_VAR2}}"',
    '---',
    '',
    '{{#if:env:SET_VAR}}set {{env:SET_VAR}}{{else}}unset{{/if}} {{tool:path-tool}} {{path:inline-file}}',
  ].join('\n') + '\n'
  await writeAt(root, 'dyn-a/SKILL.md', dynA)
  await writeAt(root, 'dyn-b/SKILL.md', dynB)
  await writeAt(root, 'escaped.md', "---\nname: escaped-skill\ndescription: 'Escaped \\{{tool:path-tool}} only.'\n---\nBody with \\{{env:SET_VAR}}.\n")
  await writeAt(root, 'static.md', skillMarkdown('static-skill', 'Static description without placeholders.', { body: 'Static body.' }))
  await writeAt(root, 'broken.md', '---\nname: Broken Name\ndescription: nope\n---\n')

  const config = {
    includeDefaultRoots: true,
    customSkillDirs: [],
    bindings: [
      { name: 'greet', kind: 'text', value: 'Hello', args: [], description: 'greeting' },
      { name: 'boundpath', kind: 'path', value: 'inline-file', args: [], description: 'cwd file' },
      { name: 'missingbind', kind: 'env', value: 'NOPE_BIND_VAR', args: [], description: '' },
    ],
    scanTools: ['scan-tool', 'missing-tool', 'greet'],
    scanRoots: [scanRoot],
    scanDepth: 2,
    scanMaxEntries: 2000,
    scanTimeoutMs: 3000,
    probeTimeoutMs: 5000,
    cacheTtlMs: 30000,
    unresolvedMode: 'keep',
  }
  const env = {
    ...WIN_ENV,
    PATH: fakeBin,
    SET_VAR: 'yes',
    EMPTY_VAR: '',
    greet: 'env-greet',
    DSH_HOME: dshHome,
    DSH_AGENTS_HOME: agentsHome,
  }
  const discovered = await discoverSkills({ cwd, config, env, home })
  assert.deepEqual(discovered.skills.map((skill) => skill.name), ['dyn-a', 'dyn-b', 'escaped-skill', 'static-skill'])
  assert.equal(discovered.warnings.length, 1)

  const scan = await runAutoScan({
    config,
    cwd,
    projectRoot: discovered.projectRoot,
    skills: discovered.skills,
    warnings: discovered.warnings,
    env,
    home,
    cache: createResolverCache(),
  })

  // Top-level shape.
  assert.equal(scan.cwd, cwd)
  assert.equal(scan.projectRoot, repo)
  assert.equal(typeof scan.durationMs, 'number')
  assert.ok(scan.durationMs >= 0)
  assert.deepEqual(scan.warnings, discovered.warnings)
  assert.match(scan.warnings[0].message, /invalid skill name/)

  // Bindings are resolved in base context (cwd, no skill).
  assert.deepEqual(scan.bindings, [
    {
      name: 'greet',
      kind: 'text',
      value: 'Hello',
      args: [],
      description: 'greeting',
      resolved: true,
      resolvedValue: 'Hello',
      source: 'binding',
    },
    {
      name: 'boundpath',
      kind: 'path',
      value: 'inline-file',
      args: [],
      description: 'cwd file',
      resolved: true,
      resolvedValue: inlineFile,
      source: 'binding',
    },
    {
      name: 'missingbind',
      kind: 'env',
      value: 'NOPE_BIND_VAR',
      args: [],
      description: '',
      resolved: false,
      error: 'Binding "missingbind" (env): environment variable "NOPE_BIND_VAR" is not set or is empty',
    },
  ])

  // Skills: every discovered skill (dynamic and static).
  assert.deepEqual(scan.skills.map((skill) => skill.name), ['dyn-a', 'dyn-b', 'escaped-skill', 'static-skill'])
  const byName = Object.fromEntries(scan.skills.map((skill) => [skill.name, skill]))
  const dynAStatus = byName['dyn-a']
  assert.equal(dynAStatus.dynamic, true)
  assert.equal(dynAStatus.source, 'project-dsh')
  assert.equal(dynAStatus.rank, 90)
  assert.equal(dynAStatus.path, path.join(root, 'dyn-a', 'SKILL.md'))
  assert.equal(dynAStatus.directory, path.join(root, 'dyn-a'))
  assert.equal('error' in dynAStatus, false)
  assert.equal(dynAStatus.description, `Greet Hello at ${cwd} with ${pathTool} and ${scanTool} and {{tool:missing-tool}}.`)
  assert.deepEqual(dynAStatus.tokens.map((token) => token.field), [
    'description', 'description', 'description', 'description', 'description',
    'whenToUse', 'whenToUse', 'whenToUse',
    'content', 'content', 'content', 'content', 'content',
  ])
  assert.equal(dynAStatus.unresolvedCount, 3)
  const fallbackToken = dynAStatus.tokens.find((token) => token.expr === 'env:UNSET_VAR')
  assert.deepEqual(fallbackToken, {
    raw: '{{env:UNSET_VAR|not-set}}',
    expr: 'env:UNSET_VAR',
    fallback: 'not-set',
    role: 'placeholder',
    ok: true,
    value: 'not-set',
    reason: 'Environment variable "UNSET_VAR" is not set or is empty',
    usedFallback: true,
    field: 'content',
  })
  // Unqualified `{{env:greet}}` skips the text binding named greet and reads the env var.
  const envGreetToken = dynAStatus.tokens.find((token) => token.expr === 'env:greet')
  assert.equal(envGreetToken.value, 'env-greet')
  assert.equal(envGreetToken.source, 'env')

  const dynBStatus = byName['dyn-b']
  assert.equal(dynBStatus.dynamic, true)
  assert.equal(dynBStatus.description, 'Duplicate {{var:missing-a}} and {{env:UNSET_VAR2}}')
  assert.equal(dynBStatus.unresolvedCount, 2)
  assert.equal(dynBStatus.tokens.length, 6)
  assert.deepEqual(dynBStatus.tokens.map((token) => [token.role, token.expr, token.ok]), [
    ['placeholder', 'var:missing-a', false],
    ['placeholder', 'env:UNSET_VAR2', false],
    ['condition', 'env:SET_VAR', true],
    ['placeholder', 'env:SET_VAR', true],
    ['placeholder', 'tool:path-tool', true],
    ['placeholder', 'path:inline-file', true],
  ])
  assert.equal(dynBStatus.tokens[2].value, 'true')
  assert.equal(dynBStatus.tokens[2].field, 'content')

  const escapedStatus = byName['escaped-skill']
  assert.equal(escapedStatus.dynamic, false)
  assert.deepEqual(escapedStatus.tokens, [])
  assert.equal(escapedStatus.unresolvedCount, 0)
  // Static skills are served verbatim by the filesystem provider, so the scan
  // reports their raw fields (the escaped `\{{` stays literal) and no tokens.
  assert.equal(escapedStatus.description, 'Escaped \\{{tool:path-tool}} only.')

  const staticStatus = byName['static-skill']
  assert.equal(staticStatus.dynamic, false)
  assert.deepEqual(staticStatus.tokens, [])
  assert.equal(staticStatus.unresolvedCount, 0)
  assert.equal(staticStatus.description, 'Static description without placeholders.')

  // Unresolved aggregation: placeholders only, deduped by (expr, reason), usedBy in discovery order.
  assert.deepEqual(scan.unresolved, [
    {
      expr: 'tool:missing-tool',
      reason: 'Tool "missing-tool" was not found on PATH or under scan roots',
      usedBy: ['dyn-a'],
    },
    {
      expr: 'var:missing-a',
      reason: 'No binding named "missing-a"',
      usedBy: ['dyn-a', 'dyn-b'],
    },
    {
      expr: 'env:EMPTY_VAR',
      reason: 'Environment variable "EMPTY_VAR" is not set or is empty',
      usedBy: ['dyn-a'],
    },
    {
      expr: 'env:UNSET_VAR2',
      reason: 'Environment variable "UNSET_VAR2" is not set or is empty',
      usedBy: ['dyn-b'],
    },
  ])
  // The fallback token, the condition token, and the escaped static text never appear as unresolved.
  assert.equal(scan.unresolved.some((entry) => entry.expr === 'env:UNSET_VAR'), false)
  assert.equal(scan.unresolved.some((entry) => entry.expr === 'env:SET_VAR'), false)
  assert.equal(scan.unresolved.some((entry) => entry.expr === 'tool:scan-tool'), false)

  // Candidates: tool PATH -> tool scan, path inline -> path scan, env set; sorted, deduped, bound names skipped.
  assert.deepEqual(scan.candidates, [
    { name: 'path-tool', kind: 'tool', value: pathTool, source: 'path', detail: 'Found on PATH' },
    { name: 'scan-tool', kind: 'tool', value: scanTool, source: 'scan', detail: `Found under ${scanRoot}` },
    { name: 'inline-file', kind: 'path', value: inlineFile, source: 'inline', detail: 'Resolved from path' },
    { name: 'scan-name', kind: 'path', value: scanName, source: 'scan', detail: `Found under ${scanRoot}` },
    { name: 'SET_VAR', kind: 'env', value: 'SET_VAR', source: 'env', detail: 'Set in the Host environment' },
  ])
  assert.deepEqual(scan.scan, { tools: 3, roots: 1, timedOut: false })

  assert.deepEqual(scan.environment, {
    platform: process.platform,
    arch: process.arch,
    hostname: os.hostname(),
    node: process.version,
    home,
    dshHome,
  })

  // The whole result is JSON-serializable without loss.
  assert.deepEqual(JSON.parse(JSON.stringify(scan)), scan)
})

test('auto-scan: in-memory skills, render errors, static skills and condition-only failures', async (t) => {
  const tmp = await tempDir(t)
  const home = path.join(tmp, 'home')
  const cwd = path.join(tmp, 'proj')
  await mkdir(home, { recursive: true })
  await mkdir(cwd, { recursive: true })
  const env = { ...WIN_ENV, PATH: '' }
  const config = baseConfig({ cacheTtlMs: 0 })
  const missing = (name) => path.join(tmp, 'missing', `${name}.md`)
  const skills = [
    {
      name: 'mem-dynamic',
      description: 'Mem {{workspace}}',
      whenToUse: 'When {{os}}',
      body: 'Body {{env:NOPE}} {{var:absent}}',
      path: missing('mem-dynamic'),
      directory: path.join(tmp, 'missing'),
      source: 'custom',
      rank: 290,
      dynamic: true,
    },
    {
      name: 'mem-static',
      description: 'Plain static',
      body: 'Static body',
      path: missing('mem-static'),
      directory: path.join(tmp, 'missing'),
      source: 'custom',
      rank: 290,
      dynamic: false,
    },
    {
      name: 'cond-only',
      description: 'Cond {{#if:env:NOPE}}Y{{else}}N{{/if}}',
      body: '',
      path: missing('cond-only'),
      directory: path.join(tmp, 'missing'),
      source: 'custom',
      rank: 290,
      dynamic: true,
    },
    {
      name: 'err-skill',
      path: missing('err-skill'),
      directory: path.join(tmp, 'missing'),
      source: 'custom',
      rank: 290,
      dynamic: true,
    },
  ]

  const scan = await runAutoScan({ config, cwd, projectRoot: cwd, skills, warnings: [], env, home })
  const byName = Object.fromEntries(scan.skills.map((skill) => [skill.name, skill]))

  // In-memory fields render when the path is unreadable (cwd is the base context, no skill for bindings).
  assert.equal(byName['mem-dynamic'].description, `Mem ${cwd}`)
  assert.equal(byName['mem-dynamic'].dynamic, true)
  assert.deepEqual(byName['mem-dynamic'].tokens.map((token) => [token.field, token.expr, token.ok]), [
    ['description', 'workspace', true],
    ['whenToUse', 'os', true],
    ['content', 'env:NOPE', false],
    ['content', 'var:absent', false],
  ])
  assert.equal(byName['mem-dynamic'].unresolvedCount, 2)
  assert.equal(byName['mem-dynamic'].path, missing('mem-dynamic'))
  assert.equal(byName['mem-dynamic'].source, 'custom')
  assert.equal(byName['mem-dynamic'].rank, 290)

  assert.equal(byName['mem-static'].dynamic, false)
  assert.deepEqual(byName['mem-static'].tokens, [])
  assert.equal(byName['mem-static'].description, 'Plain static')
  assert.equal(byName['mem-static'].unresolvedCount, 0)

  // A failing condition produces a token (ok:false) but zero unresolved entries.
  assert.equal(byName['cond-only'].description, 'Cond N')
  assert.equal(byName['cond-only'].dynamic, true)
  assert.equal(byName['cond-only'].unresolvedCount, 0)
  assert.deepEqual(byName['cond-only'].tokens.map((token) => [token.role, token.expr, token.ok, token.value]), [
    ['condition', 'env:NOPE', false, 'false'],
  ])

  // A skill with no readable file and no in-memory fields reports an error instead of throwing.
  assert.equal(byName['err-skill'].dynamic, true)
  assert.equal(byName['err-skill'].description, '')
  assert.deepEqual(byName['err-skill'].tokens, [])
  assert.equal(byName['err-skill'].unresolvedCount, 0)
  assert.equal(typeof byName['err-skill'].error, 'string')
  assert.match(byName['err-skill'].error, /ENOENT|no such file|readable skill file/i)

  // Condition tokens are never aggregated; only placeholder failures are.
  assert.deepEqual(scan.unresolved, [
    {
      expr: 'env:NOPE',
      reason: 'Environment variable "NOPE" is not set or is empty',
      usedBy: ['mem-dynamic'],
    },
    {
      expr: 'var:absent',
      reason: 'No binding named "absent"',
      usedBy: ['mem-dynamic'],
    },
  ])
  assert.deepEqual(scan.candidates, [])
  assert.deepEqual(scan.bindings, [])
  assert.deepEqual(scan.scan, { tools: 0, roots: 0, timedOut: false })
  assert.deepEqual(scan.warnings, [])
  assert.deepEqual(JSON.parse(JSON.stringify(scan)), scan)
})

test('auto-scan: candidate ordering, dedupe, bound-name skipping and env value privacy', async (t) => {
  const tmp = await tempDir(t)
  const home = path.join(tmp, 'home')
  const cwd = path.join(tmp, 'proj')
  const fakeBin = path.join(tmp, 'bin')
  const scanRoot = path.join(home, 'scanroot')
  await mkdir(home, { recursive: true })
  await mkdir(cwd, { recursive: true })
  const zTool = await makeFakeTool(fakeBin, 'z-tool')
  const aTool = await makeFakeTool(fakeBin, 'a-tool')
  const pInline = path.join(cwd, 'p-inline')
  await writeFile(pInline, 'inline')
  const pScan = path.join(scanRoot, 'p-scan')
  await mkdir(scanRoot, { recursive: true })
  await writeFile(pScan, 'scan')
  const env = { ...WIN_ENV, PATH: fakeBin, E_SET: 'secret-value', E_EMPTY: '', E_BOUND: 'secret-bound' }
  const config = baseConfig({
    bindings: [
      { name: 'bound-tool', kind: 'text', value: 'bound-text', args: [], description: '' },
      { name: 'bound-path', kind: 'path', value: '.', args: [], description: '' },
      { name: 'E_BOUND', kind: 'env', value: 'E_BOUND', args: [], description: '' },
    ],
    scanTools: ['z-tool', 'bound-tool'],
    scanRoots: [scanRoot],
    scanDepth: 2,
    cacheTtlMs: 0,
  })
  const skill = {
    name: 'scan-skill',
    description: [
      '{{tool:z-tool}} {{tool:a-tool}} {{bound-tool}}',
      '{{path:p-inline}} {{path:p-scan}} {{path:bound-path}}',
      '{{env:E_SET}} {{env:E_EMPTY}} {{env:E_BOUND}}',
      '{{tool:z-tool}}',
    ].join(' '),
    body: '',
    path: path.join(tmp, 'missing', 'SKILL.md'),
    directory: path.join(tmp, 'missing'),
    source: 'custom',
    rank: 290,
    dynamic: true,
  }

  const scan = await runAutoScan({ config, cwd, projectRoot: cwd, skills: [skill], warnings: [], env, home })

  assert.deepEqual(scan.candidates, [
    { name: 'a-tool', kind: 'tool', value: aTool, source: 'path', detail: 'Found on PATH' },
    { name: 'z-tool', kind: 'tool', value: zTool, source: 'path', detail: 'Found on PATH' },
    { name: 'p-inline', kind: 'path', value: pInline, source: 'inline', detail: 'Resolved from path' },
    { name: 'p-scan', kind: 'path', value: pScan, source: 'scan', detail: `Found under ${scanRoot}` },
    { name: 'E_SET', kind: 'env', value: 'E_SET', source: 'env', detail: 'Set in the Host environment' },
  ])
  // scan.tools counts distinct attempted tool names; bound names are skipped, not attempted.
  assert.deepEqual(scan.scan, { tools: 2, roots: 1, timedOut: false })
  // Candidates never carry env values, and bound names are absent from candidates.
  const candidateJson = JSON.stringify(scan.candidates)
  assert.equal(candidateJson.includes('secret-value'), false)
  assert.equal(candidateJson.includes('secret-bound'), false)
  assert.equal(scan.candidates.some((candidate) => candidate.name === 'E_BOUND'), false)
  assert.equal(scan.candidates.some((candidate) => candidate.name === 'bound-tool'), false)
  assert.equal(scan.candidates.some((candidate) => candidate.name === 'bound-path'), false)
  // The bound E_BOUND env reference itself resolved via its binding.
  assert.equal(scan.unresolved.length, 1)
  assert.equal(scan.unresolved[0].expr, 'env:E_EMPTY')
  assert.equal(scan.skills[0].description.includes('secret-value'), true)
})

test('auto-scan: shared scan budget, timedOut reporting, and no-root behavior', async (t) => {
  const tmp = await tempDir(t)
  const home = path.join(tmp, 'home')
  const cwd = path.join(tmp, 'proj')
  const budgetRoot = path.join(home, 'budget-root')
  await mkdir(home, { recursive: true })
  await mkdir(cwd, { recursive: true })
  for (let i = 0; i < 60; i++) await makeFakeTool(budgetRoot, `f-${String(i).padStart(2, '0')}`)
  const needle = await makeFakeTool(budgetRoot, 'zz-needle')
  const env = { ...WIN_ENV, PATH: '' }
  const base = {
    includeDefaultRoots: true,
    customSkillDirs: [],
    bindings: [],
    scanTools: ['zz-needle'],
    scanRoots: [budgetRoot],
    scanDepth: 1,
    scanTimeoutMs: 3000,
    probeTimeoutMs: 5000,
    cacheTtlMs: 0,
    unresolvedMode: 'keep',
  }

  // Budget of 50 entries cannot reach the 61st entry.
  const starved = await runAutoScan({
    config: { ...base, scanMaxEntries: 50 },
    cwd,
    projectRoot: cwd,
    skills: [],
    warnings: [],
    env,
    home,
  })
  assert.deepEqual(starved.scan, { tools: 1, roots: 1, timedOut: true })
  assert.deepEqual(starved.candidates, [])

  // Same root with enough entries resolves and reports the root in the candidate detail.
  const generous = await runAutoScan({
    config: { ...base, scanMaxEntries: 500 },
    cwd,
    projectRoot: cwd,
    skills: [],
    warnings: [],
    env,
    home,
  })
  assert.deepEqual(generous.scan, { tools: 1, roots: 1, timedOut: false })
  assert.deepEqual(generous.candidates, [
    { name: 'zz-needle', kind: 'tool', value: needle, source: 'scan', detail: `Found under ${budgetRoot}` },
  ])

  // No scan roots: the budget is untouched and PATH-only resolution still works.
  const fakeBin = path.join(tmp, 'bin')
  const pathTool = await makeFakeTool(fakeBin, 'path-tool')
  const pathOnly = await runAutoScan({
    config: { ...base, scanRoots: [], scanTools: ['path-tool', 'missing-tool'] },
    cwd,
    projectRoot: cwd,
    skills: [],
    warnings: [],
    env: { ...WIN_ENV, PATH: fakeBin },
    home,
  })
  assert.deepEqual(pathOnly.scan, { tools: 2, roots: 0, timedOut: false })
  assert.deepEqual(pathOnly.candidates, [
    { name: 'path-tool', kind: 'tool', value: pathTool, source: 'path', detail: 'Found on PATH' },
  ])
  assert.equal(pathOnly.warnings.length, 0)
})
