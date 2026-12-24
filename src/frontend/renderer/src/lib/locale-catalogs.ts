import type { Resource, ResourceLanguage } from 'i18next'
import type { Locale } from '@shared/locale'

/** The catalogs there from the start: none in the app; the tests put every language here. */
export const BUNDLED_CATALOGS: Resource = {}

/** The strings a page starts with before the whole catalog is read: the web client's alone. */
export function startCatalog(): Resource {
  return {}
}

/** The language a page has already started in, or null. */
export function startLocale(): Locale | null {
  return null
}

/** Reads one language's strings, a chunk of its own of about 1 MB. */
export async function loadCatalog(locale: Locale): Promise<ResourceLanguage> {
  const { default: catalog } = await (locale === 'zh-CN'
    ? import('./catalogs/zh-cn')
    : import('./catalogs/en'))
  return catalog
}
