/**
 * Integration harness: runs the Host half in a fake Cordis context against a
 * temporary workspace, then exercises the provider and the RPC route handler.
 * Run with the Electron Node (to read @deepseek-ai/schemastery from app.asar).
 */
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import path from 'node:path'

const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const installRoot = path.resolve(process.env.DSH_INSTALL_DIR ?? '', '..', '..', '..')
const schemastery = path.join(installRoot, 'node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.mjs')
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/schemastery') return { url: pathToFileURL(schemastery).href, shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

const schema = await import(pathToFileURL(path.join(pluginDir, 'lib/host/schema.js')).href)
const entry = await import(pathToFileURL(path.join(pluginDir, 'index.js')).href)

let failures = 0
function check(name, condition, detail) {
  if (condition) {
    console.log('  ok   ' + name)
  } else {
    failures += 1
    console.log('  FAIL ' + name + (detail === undefined ? '' : ' :: ' + detail))
  }
}
function section(name) {
  console.log('\n' + name)
}

const tempRoot = await mkdtemp(path.join(tmpdir(), 'dsk-harness-'))
const workspace = path.join(tempRoot, 'workspace')
const dshHome = path.join(tempRoot, 'dsh-home')
const agentsHome = path.join(tempRoot, 'agents-home')
const toolsDir = path.join(workspace, 'tools')
const skillDir = path.join(workspace, '.dsh', 'skills', 'demo')

// Isolate user roots and set up a project workspace with one dynamic skill.
process.env.DSH_HOME = dshHome
process.env.DSH_AGENTS_HOME = agentsHome
await mkdir(path.join(workspace, '.git'), { recursive: true })
await mkdir(toolsDir, { recursive: true })
await mkdir(skillDir, { recursive: true })
await mkdir(dshHome, { recursive: true })
await mkdir(agentsHome, { recursive: true })
const fixtureTool = path.join(toolsDir, 'fake-tool.bin')
await writeFile(fixtureTool, 'x')
await writeFile(path.join(skillDir, 'SKILL.md'), `---
name: harness-demo
description: 'Harness demo at {{workspace}} with {{greeting}} and {{tool:node|missing}}.'
whenToUse: 'Use to test the harness.'
---

# Harness demo

- Workspace: {{workspace}}
- Greeting: {{greeting}}
- Project: {{project}}
- Skill dir: {{skillDir}}
- Tool: {{tool:node|missing}}
- Env: {{env:HARNESS_ENV|unset}}
- Probe: {{probe:node-version|probe-failed}}
- Path: {{path:toolchain|no-toolchain}}
- Unknown: {{missing:thing|fallback}}
{{#if:os=Windows}}
WINDOWS-BRANCH
{{else}}
OTHER-BRANCH
{{/if}}
Escaped: \\{{greeting}}
`)

// Fake Cordis context.
const disposers = []
let provider
let control
let route
let invalidations = 0
let settingsPresentation
const listeners = new Map()
const fakeCtx = {
  logger: { warn: (...args) => console.log('  [warn]', ...args), error: (...args) => console.log('  [error]', ...args) },
  fiber: { id: 'fake-fiber' },
  effect(fn, label) {
    const cleanup = fn()
    if (typeof cleanup === 'function') disposers.push(cleanup)
    return cleanup
  },
  on(name, fn) {
    const list = listeners.get(name) ?? []
    list.push(fn)
    listeners.set(name, list)
    return () => {}
  },
  inject(deps, callback) {
    if (deps.includes('settings')) {
      callback({
        effect(fn) {
          const cleanup = fn()
          if (typeof cleanup === 'function') disposers.push(cleanup)
          return cleanup
        },
        settings: {
          configure(presentation) {
            settingsPresentation = presentation
            return () => {}
          },
        },
      })
    }
    if (deps.includes('webServer')) {
      callback({
        effect(fn) {
          const cleanup = fn()
          if (typeof cleanup === 'function') disposers.push(cleanup)
          return cleanup
        },
        webServer: {
          register(input) {
            route = input
            return () => {}
          },
        },
      })
    }
  },
  get(name) {
    if (name === 'workingDirectory') return { defaultDirectory: workspace }
    if (name === 'workspaceRegistry') return { list: () => [{ path: workspace, title: 'Harness' }, { path: path.join(workspace, 'older'), title: 'Older' }] }
    if (name === 'toolExecHosts') return { localAlias: 'local' }
    return undefined
  },
  skills: {
    registerProvider(factory) {
      control = {
        signal: new AbortController().signal,
        invalidate() {
          invalidations += 1
        },
      }
      provider = factory(control)
      return () => {}
    },
  },
}

const config = schema.Config({
  bindings: [
    { name: 'greeting', kind: 'text', value: 'hello from binding' },
    { name: 'toolchain', kind: 'path', value: toolsDir },
    { name: 'node-version', kind: 'probe', value: 'node', args: ['--version'] },
  ],
  scanTools: ['node', 'definitely-not-a-real-tool-xyz'],
})
entry.apply(fakeCtx, config)

section('Plugin wiring')
check('provider registered', provider?.name === 'dynamic-skills', provider?.name)
check('settings auto page disabled', settingsPresentation?.auto === false, JSON.stringify(settingsPresentation))
check('RPC route registered', route?.path === '/dynamic-skills/api/rpc' && route?.auth === 'required', JSON.stringify({ path: route?.path, auth: route?.auth }))
check('route handler is a function', typeof route?.handler === 'function')

section('Provider list/get')
const listed = await provider.list({ cwd: workspace })
check('one candidate listed', Array.isArray(listed) && listed.length === 1, JSON.stringify(listed))
const candidate = listed[0]
check('candidate name', candidate?.name === 'harness-demo')
check('candidate description rendered', candidate?.description?.includes(workspace) && !candidate.description.includes('{{'), candidate?.description)
check('candidate rank is dynamic rank', candidate?.rank === 90, String(candidate?.rank))
check('candidate provider', candidate?.provider === 'dynamic-skills')
const localHostList = await provider.list({ cwd: workspace, host: 'local' })
check('local alias host is served', localHostList.length === 1 && localHostList[0]?.name === candidate?.name, JSON.stringify(localHostList.map((item) => item.name)))
const remoteHostList = await provider.list({ cwd: workspace, host: 'remote' })
check('non-local host is skipped', remoteHostList.length === 0, JSON.stringify(remoteHostList.map((item) => item.name)))
check('candidate path', candidate?.path === path.join(skillDir, 'SKILL.md'))
const definition = await provider.get(candidate, { cwd: workspace })
check('definition returned', definition?.name === 'harness-demo')
check('definition content rendered', definition?.content?.includes(workspace) && definition.content.includes('hello from binding') && /node(\.exe)?["`\s]/i.test(definition.content) && definition.content.includes(toolsDir) && !definition.content.includes('{{tool:node'), definition?.content)
check('probe output resolved', definition?.content?.includes('v') && !definition.content.includes('probe-failed'), definition?.content)
check('windows branch chosen', definition?.content?.includes('WINDOWS-BRANCH') && !definition.content.includes('OTHER-BRANCH'))
check('fallback used', definition?.content?.includes('fallback') && definition?.content?.includes('unset'))
check('escaped token preserved', definition?.content?.includes('{{greeting}}'))
check('resource base is skill dir', definition?.resourceBase?.kind === 'directory' && definition?.resourceBase?.path === skillDir)
check('definition invocation', definition?.invocation?.modelInvocable === true && definition?.invocation?.userInvocable === true)

section('Static skill is not shadowed')
const staticDir = path.join(workspace, '.dsh', 'skills', 'static-demo')
await mkdir(staticDir, { recursive: true })
await writeFile(path.join(staticDir, 'SKILL.md'), `---\nname: static-demo\ndescription: 'A plain static skill with \\{{tool:node}} escaped.'\n---\n\nNothing dynamic; escaped \\{{tool:node}}.\n`)
const listed2 = await provider.list({ cwd: workspace })
check('still one dynamic candidate', listed2.length === 1, String(listed2.length))
check('static skill skipped by provider', !listed2.some((item) => item.name === 'static-demo'))

section('RPC scan')
function makeReq(body, method = 'POST') {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  req.method = method
  req.headers = body === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(JSON.stringify(body))) }
  return req
}
async function callRoute(body, method = 'POST') {
  const req = makeReq(body, method)
  let status
  let headers
  let text = ''
  const res = {
    headersSent: false,
    writeHead(code, h) { status = code; headers = h; this.headersSent = true },
    end(chunk) { if (chunk !== undefined) text += chunk; this.finished = true },
  }
  await route.handler(req, res)
  let json
  try { json = JSON.parse(text) } catch { /* leave undefined */ }
  return { status, headers, json, text }
}
const scan = await callRoute({ action: 'scan', cwd: workspace })
check('scan 200', scan.status === 200, String(scan.status) + ' ' + scan.text.slice(0, 300))
check('scan envelope', scan.json?.ok === true)
const scanDefault = await callRoute({ action: 'scan' })
check('scan defaults to newest workspace', scanDefault.status === 200 && scanDefault.json?.result?.cwd === workspace, JSON.stringify({ status: scanDefault.status, cwd: scanDefault.json?.result?.cwd }))
const scanResult = scan.json?.result
check('scan includes skills', Array.isArray(scanResult?.skills) && scanResult.skills.some((s) => s.name === 'harness-demo'), JSON.stringify(scanResult?.skills?.map((s) => s.name)))
const scannedDemo = scanResult?.skills?.find((s) => s.name === 'harness-demo')
check('scan skill marked dynamic', scannedDemo?.dynamic === true)
check('scan skill has token diagnostics', Array.isArray(scannedDemo?.tokens) && scannedDemo.tokens.length > 0, JSON.stringify(scannedDemo?.tokens?.length))
check('scan reports static skill too', scanResult?.skills?.some((s) => s.name === 'static-demo' && s.dynamic === false && s.tokens?.length === 0 && s.description?.includes('\\{{tool:node}}')), JSON.stringify(scanResult?.skills?.find((s) => s.name === 'static-demo')))
check('scan candidates include node', scanResult?.candidates?.some((c) => c.kind === 'tool' && c.name === 'node'), JSON.stringify(scanResult?.candidates))
check('scan binds statuses', Array.isArray(scanResult?.bindings) && scanResult.bindings.length === 3, JSON.stringify(scanResult?.bindings?.map((b) => [b.name, b.resolved])))
const nodeBinding = scanResult?.bindings?.find((b) => b.name === 'node-version')
check('probe binding resolved', nodeBinding?.resolved === true && typeof nodeBinding?.resolvedValue === 'string' && nodeBinding.resolvedValue.length > 0, JSON.stringify(nodeBinding))
check('scan stats present', scanResult?.scan?.tools >= 2 && scanResult?.scan?.roots === 0, JSON.stringify(scanResult?.scan))
check('scan environment present', scanResult?.environment?.platform === process.platform)

section('RPC preview')
const preview = await callRoute({ action: 'preview', skillPath: path.join(skillDir, 'SKILL.md'), cwd: workspace })
check('preview 200', preview.status === 200, String(preview.status) + ' ' + preview.text.slice(0, 320))
check('preview rendered content', preview.json?.result?.content?.includes('hello from binding'), preview.json?.result?.content?.slice(0, 200))
check('preview tokens', Array.isArray(preview.json?.result?.tokens) && preview.json.result.tokens.length > 0)
check('preview token fields', preview.json?.result?.tokens?.some((tok) => tok.field === 'description') && preview.json?.result?.tokens?.some((tok) => tok.field === 'content'))
check('preview unresolved fallback not reported', Array.isArray(preview.json?.result?.unresolved))
const staticPreview = await callRoute({ action: 'preview', skillPath: path.join(staticDir, 'SKILL.md'), cwd: workspace })
check('static preview 200', staticPreview.status === 200, String(staticPreview.status) + ' ' + staticPreview.text.slice(0, 300))
check('static preview raw fields', staticPreview.json?.result?.dynamic === false && staticPreview.json?.result?.tokens?.length === 0 && staticPreview.json?.result?.description?.includes('\\{{tool:node}}') && staticPreview.json?.result?.content?.includes('\\{{tool:node}}'), JSON.stringify(staticPreview.json?.result))

section('RPC refresh and errors')
const before = invalidations
const refreshed = await callRoute({ action: 'refresh' })
check('refresh 200', refreshed.status === 200 && refreshed.json?.result?.refreshed === true)
check('refresh invalidates provider', invalidations > before, String(invalidations))
const unknown = await callRoute({ action: 'nope' })
check('unknown action 400', unknown.status === 400 && unknown.json?.ok === false, String(unknown.status))
const getReq = makeReq(undefined, 'GET')
const getRes = { headersSent: false, writeHead(code, h) { this.status = code; this.headers = h; this.headersSent = true }, end() {} }
await route.handler(getReq, getRes)
check('GET returns 405', getRes.status === 405, String(getRes.status))
const missing = await callRoute({ action: 'preview', skillPath: path.join(workspace, 'nope.md') })
check('missing skill 404', missing.status === 404 && missing.json?.error?.code === 'skill_not_found', JSON.stringify(missing.json))
const badCwd = await callRoute({ action: 'scan', cwd: path.join(workspace, 'does-not-exist') })
check('missing cwd 400', badCwd.status === 400 && badCwd.json?.error?.code === 'cwd_not_found', JSON.stringify(badCwd.json))

section('Cleanup')
for (const cleanup of disposers.reverse()) {
  try { await cleanup() } catch (error) { console.log('  cleanup error:', error.message) }
}
await rm(tempRoot, { recursive: true, force: true })
console.log('\n' + (failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'))
process.exit(failures === 0 ? 0 : 1)
