/**
 * Client smoke test: loads client.js in a VM with a minimal React hook runtime,
 * runs apply() against a fake Client context, and renders the settings section
 * once with a ready ConfigForm snapshot. It cannot validate DOM/CSS/layout, but
 * it catches registration, locale, hook and initial-render failures.
 *
 * Run with any Node 22+ (`node test/client-smoke.mjs`).
 */
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import vm from 'node:vm'

const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const clientPath = path.join(pluginDir, 'client.js')

let failures = 0
function check(name, condition, detail) {
  console.log((condition ? '  ok   ' : '  FAIL ') + name + (condition || detail === undefined ? '' : ' :: ' + detail))
  if (!condition) failures += 1
}

// --- minimal React ---------------------------------------------------------
function createElement(type, props, ...children) {
  const flat = children.length === 0 ? undefined : children.length === 1 ? children[0] : children
  return { type, props: { ...(props || {}), ...(flat === undefined ? {} : { children: flat }) } }
}
const React = {
  createElement,
  Fragment: 'Fragment',
  useState(initial) {
    const value = typeof initial === 'function' ? initial() : initial
    return [value, () => {}]
  },
  useEffect() {},
  useLayoutEffect() {},
  useMemo(factory) { return factory() },
  useCallback(fn) { return fn },
  useRef(initial) { return { current: initial } },
  useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot() },
  useId() { return 'dsk-id' },
  useContext() { return undefined },
  createContext(value) { return { Provider: 'Provider', Consumer: 'Consumer', _value: value } },
  memo(component) { return component },
  forwardRef(component) { return component },
  Children: { toArray: (x) => Array.isArray(x) ? x : x === undefined ? [] : [x] },
}

// --- load registration ------------------------------------------------------
const registrations = []
const required = []
const sandbox = {
  console,
  URL,
  URLSearchParams,
  setTimeout,
  clearTimeout,
  queueMicrotask,
  window: {
    __ModuleLoader__: {
      load(registration) { registrations.push(registration) },
    },
    setTimeout,
    clearTimeout,
  },
  document: {
    baseURI: 'http://127.0.0.1:50064/',
    head: { appendChild() {}, querySelector() { return null } },
    querySelector() { return null },
    createElement() { return { dataset: {}, setAttribute() {}, appendChild() {} } },
  },
  fetch: async () => { throw new Error('fetch should not be called during apply/initial render') },
}
const code = await readFile(clientPath, 'utf8')
vm.runInNewContext(code, sandbox, { filename: clientPath })
check('one module registered', registrations.length === 1, String(registrations.length))
const registration = registrations[0]
check('module id matches package', registration?.id === '@local/dsh-dynamic-skills', registration?.id)
check('factory is a function', typeof registration?.factory === 'function')

const fakeRequire = (specifier) => {
  required.push(specifier)
  if (specifier === 'react') return React
  throw new Error('unexpected require: ' + specifier)
}
const exported = registration.factory(fakeRequire)
check('only react required', required.every((spec) => spec === 'react'), JSON.stringify(required))
check('exports inject array', Array.isArray(exported.inject), JSON.stringify(exported.inject))
check('inject includes slots/locale/configForms', ['slots', 'locale', 'configForms'].every((s) => exported.inject?.includes(s)), JSON.stringify(exported.inject))
check('apply is a function', typeof exported.apply === 'function')

// --- fake client context ----------------------------------------------------
const locales = {}
const sections = []
const icons = []
const cleanups = []
let configForm
const revision = 7
const configValue = {
  enabled: true,
  includeDefaultRoots: true,
  customSkillDirs: [],
  bindings: [],
  scanTools: ['python', 'python3', 'node', 'npm', 'pnpm', 'git', 'uv', 'ffmpeg'],
  scanRoots: [],
  scanDepth: 2,
  scanMaxEntries: 2000,
  scanTimeoutMs: 3000,
  probeTimeoutMs: 5000,
  cacheTtlMs: 30000,
  unresolvedMode: 'keep',
}
const form = {
  getSnapshot: () => ({ status: 'ready', value: configValue, base: {}, user: {}, revision, writable: true }),
  subscribe: () => () => {},
  mutate: async () => true,
  set: async () => true,
  unset: async () => true,
}
function effect(fn) {
  const disposable = fn()
  if (typeof disposable === 'function') cleanups.push(disposable)
  return disposable
}
const fakeCtx = {
  effect,
  locale: {
    register(namespace, arg1, arg2) {
      if (typeof arg1 === 'object') locales[namespace] = arg1
      else {
        locales[namespace] = locales[namespace] || {}
        locales[namespace][arg1] = arg2
      }
      return () => {}
    },
    bind(namespace) {
      const dicts = locales[namespace] || {}
      return (key, params) => {
        let text = dicts.en?.[key] ?? dicts.zh?.[key] ?? key
        if (params && typeof text === 'string') {
          for (const [name, value] of Object.entries(params)) text = text.replaceAll(`{${name}}`, String(value))
        }
        return text
      }
    },
    getSnapshot: () => ({ locale: 'en' }),
  },
  slots: {
    inject(name, callback) {
      const disposable = callback()
      if (typeof disposable === 'function') cleanups.push(disposable)
      return () => {}
    },
    register(options, component) {
      if (options.name === 'settings.section') sections.push({ options, component })
      else if (options.name === 'settings.section.icon') icons.push({ options, component })
      else sections.push({ options, component })
      return () => {}
    },
  },
  configForms: {
    get(id) {
      check('configForms entry id', id === 'dynamic-skills', id)
      configForm = form
      return form
    },
  },
  get() { return undefined },
  on() { return () => {} },
}
const warnings = []
fakeCtx.logger = { warn: (...args) => warnings.push(args.join(' ')), error: (...args) => warnings.push(args.join(' '))}
exported.apply(fakeCtx)

check('locale namespace registered', Boolean(locales.dynamicSkills), Object.keys(locales).join(','))
const en = locales.dynamicSkills?.en
const zh = locales.dynamicSkills?.zh
check('en dictionary non-empty', Boolean(en) && Object.keys(en).length > 0, String(Object.keys(en || {}).length))
check('zh dictionary non-empty', Boolean(zh) && Object.keys(zh).length > 0, String(Object.keys(zh || {}).length))
if (en && zh) {
  const enKeys = Object.keys(en).sort()
  const zhKeys = Object.keys(zh).sort()
  const missingZh = enKeys.filter((k) => !zhKeys.includes(k))
  const missingEn = zhKeys.filter((k) => !enKeys.includes(k))
  check('locale dictionaries have matching keys', missingZh.length === 0 && missingEn.length === 0, JSON.stringify({ missingZh, missingEn }))
}
check('config form requested', Boolean(configForm))
check('settings.section registered', sections.some((s) => s.options.id === 'dynamic-skills'), JSON.stringify(sections.map((s) => s.options.id)))
check('settings.section order', sections[0]?.options.order === 110, String(sections[0]?.options.order))
check('settings.section locale', sections[0]?.options.locale === 'dynamicSkills', sections[0]?.options.locale)
check('settings.section label is thunk', typeof sections[0]?.options.label === 'function')
check('settings icon registered', icons.some((s) => s.options.id === 'dynamic-skills'), JSON.stringify(icons.map((s) => s.options.id)))

// --- initial render with fake hooks ---------------------------------------
const section = sections.find((s) => s.options.id === 'dynamic-skills')
if (section) {
  const t = fakeCtx.locale.bind('dynamicSkills')
  const props = {
    t,
    close: () => {},
    form,
    useConfig: (selector) => selector(form.getSnapshot()),
    useTheme: (selector) => selector({ mode: 'light' }),
    useMediaQuery: () => false,
    useMobile: () => false,
  }
  try {
    const tree = section.component(props)
    const texts = []
    const walk = (node) => {
      if (node === null || node === undefined || typeof node === 'boolean') return
      if (typeof node === 'string' || typeof node === 'number') { texts.push(String(node)); return }
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (typeof node === 'object') {
        walk(node.props?.children)
        if (typeof node.props?.label === 'string') texts.push(node.props.label)
        if (typeof node.props?.title === 'string') texts.push(node.props.title)
        if (typeof node.props?.['aria-label'] === 'string') texts.push(node.props['aria-label'])
      }
    }
    walk(tree)
    const joined = texts.join(' | ')
    check('initial render returns a tree', tree !== null && tree !== undefined && typeof tree === 'object')
    check('initial render contains bindings heading', /bindings|绑定/i.test(joined), joined.slice(0, 300))
    check('initial render contains scan heading', /scan|扫描/i.test(joined), joined.slice(0, 300))
    check('initial render contains skills heading', /skills|技能/i.test(joined), joined.slice(0, 300))
    // Placeholder examples are intentionally visible in the syntax cheat sheet.
    check('initial render contains placeholder syntax cheat sheet', joined.includes('Placeholder syntax cheat sheet') && joined.includes('{{tool:python}}') && joined.includes('{{env:NAME}}'), joined.slice(0, 300))
    if (warnings.length > 0) console.log('  warnings during apply/render:', warnings.slice(0, 5))
  } catch (error) {
    check('initial render does not throw', false, error.stack || error.message)
  }
}

for (const cleanup of cleanups.reverse()) {
  try { cleanup() } catch { /* ignore */ }
}
console.log('\n' + (failures === 0 ? 'ALL CLIENT SMOKE CHECKS PASSED' : failures + ' CLIENT CHECK(S) FAILED'))
process.exit(failures === 0 ? 0 : 1)
