import type { Resource, ResourceLanguage } from 'i18next'
import type { Locale } from '@shared/locale'

// Both languages are bundled: from the disk together they are small, and loading one on demand
// would hold the first paint. Main, the hosts, the artifact type viewers and the menu bar panel
// translate their own namespaces. The web client's build puts `web/locale-messages` in place of
// this module, which fetches a language when it is first shown.
const files = import.meta.glob<ResourceLanguage>(
  ['@shared/locales/*/*.json', '!@shared/locales/*/{main,host,hosts,island,viewers,tray}.json'],
  { eager: true, import: 'default' },
)

/** The messages there as the interface starts, by language and namespace. */
export function startMessages(): Resource {
  const out: Resource = {}
  for (const [path, messages] of Object.entries(files)) {
    const [, locale, ns] = /\/([^/]+)\/([^/]+)\.json$/.exec(path)!
    ;(out[locale!] ??= {})[ns!] = messages
  }
  return out
}

/** The language the interface starts in, before the settings are read. */
export function startLocale(system: Locale): Locale {
  return system
}

/** Loads the messages showing `locale` needs, or null when they are there. */
export function loadMessages(locale: Locale): Promise<void> | null {
  void locale
  return null
}

/** Hears of each language that loads after the start. */
export function onMessages(listener: (locale: Locale, messages: ResourceLanguage) => void): void {
  void listener
}
