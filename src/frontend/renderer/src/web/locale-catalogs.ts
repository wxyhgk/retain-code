// The interface's strings in the web client, in place of `lib/locale-catalogs`: each language is two
// files, what the pages before the app show and the rest, so a page fetches only what it shows.

import type { Resource, ResourceLanguage } from 'i18next'
import type { Locale } from '@shared/locale'

type Part = () => Promise<{ messages: ResourceLanguage }>

const PARTS: Record<Locale, { start: Part; app: Part }> = {
  en: {
    start: () => import('./messages/en-start'),
    app: () => import('./messages/en-app'),
  },
  'zh-CN': {
    start: () => import('./messages/zh-cn-start'),
    app: () => import('./messages/zh-cn-app'),
  },
}

export const BUNDLED_CATALOGS: Resource = {}

let started: { locale: Locale; messages: ResourceLanguage } | null = null

/** Loads what the pages before the app show, which has to be there before anything is rendered. */
export async function loadStart(locale: Locale): Promise<void> {
  const { messages } = await PARTS[locale].start()
  started = { locale, messages }
}

export function startCatalog(): Resource {
  return started ? { [started.locale]: started.messages } : {}
}

export function startLocale(): Locale | null {
  return started?.locale ?? null
}

export async function loadCatalog(locale: Locale): Promise<ResourceLanguage> {
  const { start, app } = PARTS[locale]
  const parts = await Promise.all([start(), app()])
  return { ...parts[0].messages, ...parts[1].messages }
}

/** Starts on what the app shows, beside its code; the launch says what went wrong. */
export function preloadApp(): void {
  if (started) loadCatalog(started.locale).catch(() => {})
}
