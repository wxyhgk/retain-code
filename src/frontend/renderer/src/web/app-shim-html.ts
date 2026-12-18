// Puts Kettu's scripts first in a mini app's page.

import appShimScript from 'virtual:kettu-app-shim'
import { isHtmlPath } from '@shared/artifact-files'
import { withRuntime } from '@shared/artifact-page'
import { RUNTIME_VERSION } from '@shared/artifact-runtime/page-messages'
import type { AppShimConfig } from './app-frame-messages'

/** The page with Kettu's scripts first: the page runtime, then the app's. */
export function withAppShim(html: string, config: AppShimConfig): string {
  const json = JSON.stringify(config).replace(/</g, '\\u003c')
  const script =
    `<script>(()=>{${appShimScript};__kettuAppShim.start(${json});` +
    'document.currentScript?.remove()})()</script>'
  const at = /^(?:\s|<!--[\s\S]*?-->)*<!doctype[^>]*>/i.exec(html)?.[0].length ?? 0
  const path = decodeURIComponent(config.url.split('?')[0]!).slice(1)
  return withRuntime(html.slice(0, at) + script + html.slice(at), {
    v: RUNTIME_VERSION,
    transport: 'port',
    // A route of the page's own is its entry.
    path: isHtmlPath(path) ? path : `${path.endsWith('/') ? path : ''}index.html`,
    mark: '',
  })
}
