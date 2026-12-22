import i18next from 'i18next'
import { initReactI18next } from 'react-i18next'
import {
  addLocaleFormats,
  i18nOptions,
  resolveLocale,
  type LanguageSetting,
  type Locale,
} from '@shared/locale'
import { withProductNames } from '@shared/product'
import { loadMessages, onMessages, startLocale, startMessages } from '@renderer/lib/locale-messages'

// Tests run without the preload.
export const systemLocale: Locale = globalThis.window?.kettu?.systemLocale ?? 'en'

void i18next
  .use(initReactI18next)
  .init(i18nOptions(startLocale(systemLocale), startMessages(), 'common'))
onMessages((locale, messages) => {
  for (const [ns, resources] of Object.entries(messages)) {
    i18next.addResourceBundle(locale, ns, withProductNames(ns, resources))
  }
})
addLocaleFormats(i18next)

export const i18n = i18next

/** The language the interface shows now. */
export function currentLocale(): Locale {
  return i18next.language as Locale
}

/** The language asked for last, so one that loads late never takes the place of a newer choice. */
let wanted: Locale | null = null

/** Switches every `useTranslation` component, the Intl formats and `<html lang>`. */
export function applyLanguage(language: LanguageSetting): void {
  const locale = resolveLocale(language, systemLocale)
  wanted = locale
  const show = (): void => {
    if (wanted !== locale) return
    // lang also picks the Han glyphs from the font stack.
    if (typeof document !== 'undefined') document.documentElement.lang = locale
    if (i18next.language !== locale) void i18next.changeLanguage(locale)
  }
  const loading = i18next.language === locale ? null : loadMessages(locale)
  if (!loading) return show()
  loading.then(show, (error: unknown) => {
    console.error(`The messages in ${locale} failed to load:`, error)
  })
}
