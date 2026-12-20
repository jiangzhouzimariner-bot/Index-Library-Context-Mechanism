/**
 * Browser half of `dsh-plugin-index-library-context-mechanism`:
 * - the `索引库` view tab in the Conversation view tab row;
 * - the configuration page on the dsh Plugins page (bundle config slot), and
 * - the same configuration form in the dsh Settings panel (`settings.section`),
 *   backed by the Host `index-library-context-mechanism` settings namespace.
 *
 * The client host serves this bundle at `exports["./client"]`; the package
 * declares `dsh.client` in package.json.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { ConfigPage } from './ConfigPage.tsx'
import { INDEX_LIBRARY_CONTEXT_MECHANISM_NAMESPACE, IndexContextFormController } from './config-form.ts'
import { ContextView } from './ContextView.tsx'

/** Cordis plugin name used in client diagnostics. */
export const name = 'index-library-context-mechanism-client'

/** Required client services: the slot registry (`ctx.slots`). */
export const inject = ['slots']

/** Package name the Plugins page keys this bundle's configuration under. */
const BUNDLE_NAME = 'dsh-plugin-index-library-context-mechanism'

/**
 * Register the context view tab and, when the Settings client service is
 * available, the plugin's configuration page on the Plugins page.
 * @param ctx - client root context.
 */
export function apply(ctx: Context): void {
  ctx.slots.inject('conversation.view', () => ctx.slots.register({
    name: 'conversation.view',
    id: 'context',
    order: 20,
    label: '索引库',
  }, ContextView))

  // Optional child: a host without the settings client still gets the view tab.
  ctx.inject(['configForms'], (scope) => {
    const controller = new IndexContextFormController(scope.configForms.get(INDEX_LIBRARY_CONTEXT_MECHANISM_NAMESPACE))
    scope.effect(() => () => { controller.dispose() }, 'index-library-context-mechanism: config form subscription')
    const registerConfigPages = (): (() => void) => {
      const disposeBundlePage = scope.slots.inject('plugins.bundle.config', () => scope.slots.register({
        name: 'plugins.bundle.config',
        key: BUNDLE_NAME,
        inject: () => controller.inject(),
      }, ConfigPage))
      const disposeSettingsSection = scope.slots.inject('settings.section', () => scope.slots.register({
        name: 'settings.section',
        id: 'index-library-context-mechanism',
        order: 30,
        label: '索引库',
        inject: () => controller.inject(),
      }, ConfigPage))
      return () => {
        disposeSettingsSection()
        disposeBundlePage()
      }
    }
    scope.effect(() => scope.configForms.whileServed([INDEX_LIBRARY_CONTEXT_MECHANISM_NAMESPACE], registerConfigPages), 'index-library-context-mechanism: config pages')
  })
}
