/**
 * Smoke-test the built browser half without a browser:
 * - the bundle is wrapped in `window.__ModuleLoader__.load({ id, factory })`
 * - the factory materializes a Cordis plugin (`apply`, `inject`)
 * - applying it registers the `conversation.view` slot entry `context`
 * - when the settings client service is present, it also registers the
 *   `plugins.bundle.config` entry keyed by the package name and exposes a
 *   staged form face (store + actions)
 * - the view fetches its data from the Host routes
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
const clientRel = typeof pkg.exports?.['./client'] === 'string'
  ? pkg.exports['./client']
  : pkg.exports?.['./client']?.default
if (clientRel === undefined) throw new Error('package.json exports["./client"] is missing')
if (pkg.dsh?.client?.platform !== 'web') throw new Error('package.json dsh.client.platform must be "web"')

const source = readFileSync(resolve(root, clientRel), 'utf8')
let registration
vm.runInNewContext(source, {
  window: { __ModuleLoader__: { load(value) { registration = value } } },
}, { filename: clientRel })
if (registration === undefined) throw new Error('client bundle did not call window.__ModuleLoader__.load')
if (registration.id !== pkg.name) throw new Error(`client bundle id ${String(registration.id)} !== ${pkg.name}`)

// The page's shared module table provides the UI primitives; stub the small
// surface the bundle touches so this smoke test needs no DOM.
class FakeSettingsFormModel {
  constructor(scope, specs) {
    this.scope = scope
    this.specs = specs
  }

  bind(project) {
    return { getSnapshot: () => project(), subscribe: () => () => {} }
  }

  shell() {
    return { available: true, writable: true, dirty: false, invalid: false, saving: false, failed: false }
  }

  field() {
    return { text: '', overridden: false, invalid: false }
  }

  actions() {
    return { edit() {}, resetField() {}, save() {}, discard() {} }
  }

  dispose() {}
}

const primitivesStub = {
  SettingsFormModel: FakeSettingsFormModel,
  settingsTextField: field => ({
    field,
    format: value => typeof value === 'string' ? value : '',
    parse: text => text.trim() === '' ? { kind: 'clear' } : { kind: 'set', value: text.trim() },
  }),
  SettingsForm: () => null,
  SettingsValueField: () => null,
  Switch: () => null,
}

const realRequire = createRequire(import.meta.url)
const plugin = registration.factory((specifier) => {
  if (specifier === '@deepseek-ai/dsh-client-ui-primitives/client') return primitivesStub
  return realRequire(specifier)
})
if (typeof plugin.apply !== 'function') throw new Error('client plugin exports no apply()')
if (!Array.isArray(plugin.inject) || !plugin.inject.includes('slots')) throw new Error('client plugin must inject "slots"')

function makeSlots(entries) {
  return {
    inject(_key, callback) {
      const dispose = callback()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    register(options, component) {
      entries.push({ options, component })
      return () => {}
    },
  }
}

function makeScope(services) {
  return {
    ...services,
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    inject(deps, callback) {
      if (deps.includes('configForms') && services.configForms !== undefined) {
        callback(makeScope(services))
      }
      return () => {}
    },
  }
}

// 1. A host without the settings client still gets the conversation view tab.
const bareEntries = []
const bareSlots = makeSlots(bareEntries)
plugin.apply(makeScope({ slots: bareSlots }))
const bareView = bareEntries.find(entry => entry.options.name === 'conversation.view' && entry.options.id === 'context')
if (bareView === undefined) throw new Error('client plugin registered no conversation.view entry with id "context"')
if (bareEntries.some(entry => entry.options.name === 'plugins.bundle.config')) {
  throw new Error('config page registered without the settings client service')
}

// 2. With configForms present, the bundle config page is registered while the
//    Host serves the `index-library-context-mechanism` settings namespace.
const entries = []
const slots = makeSlots(entries)
const requestedNamespaces = []
const fakeForm = {
  getSnapshot: () => ({ status: 'ready', value: {}, base: undefined, user: undefined, revision: 0, writable: true }),
  subscribe: () => () => {},
  mutate: async () => true,
  set: async () => true,
  unset: async () => true,
}
const configForms = {
  get(namespace) {
    requestedNamespaces.push(namespace)
    return fakeForm
  },
  whileServed(namespaces, register) {
    const dispose = register(new Set(namespaces))
    return () => { if (typeof dispose === 'function') dispose() }
  },
}
plugin.apply(makeScope({ slots, configForms }))

const view = entries.find(entry => entry.options.name === 'conversation.view' && entry.options.id === 'context')
if (view === undefined) throw new Error('client plugin registered no conversation.view entry with id "context"')
if (view.options.label !== '索引库') throw new Error(`unexpected view tab label: ${String(view.options.label)}`)
if (typeof view.component !== 'function') throw new Error('client view has no component')

if (requestedNamespaces[0] !== 'index-library-context-mechanism') throw new Error(`config form requested unexpected namespace: ${String(requestedNamespaces[0])}`)
const config = entries.find(entry => entry.options.name === 'plugins.bundle.config' && entry.options.key === pkg.name)
if (config === undefined) throw new Error('client plugin registered no plugins.bundle.config entry keyed by the package name')
if (typeof config.component !== 'function') throw new Error('config page has no component')
if (typeof config.options.inject !== 'function') throw new Error('config page registration has no inject face')
const face = config.options.inject()
if (typeof face.edit !== 'function' || typeof face.resetField !== 'function' || typeof face.save !== 'function' || typeof face.discard !== 'function') {
  throw new Error('config page inject face is missing form actions')
}
if (typeof face.hooks?.indexContextForm?.getSnapshot !== 'function') {
  throw new Error('config page inject face is missing the indexContextForm hook store')
}

for (const route of ['api/index-library-context-mechanism/state', 'api/index-library-context-mechanism/turn', 'api/index-library-context-mechanism/archive']) {
  if (!source.includes(route)) throw new Error(`client view does not call ${route}`)
}
console.log('client bundle OK:', pkg.name, '/', view.options.id, '/ label', view.options.label, '/ config', config.options.key)
