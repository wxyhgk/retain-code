// The interface's messages in the web client, in place of `lib/locale-messages`: each language is
// two files, what the pages before the app show and the rest, so a page fetches only what it
// shows. English goes with every other language once the app opens, since it stands in for a
// message a language lacks and the search matches it.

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

const loaded: Resource = {}
/** The languages there whole. */
const whole = new Set<Locale>()
const loading = new Map<Part, Promise<void>>()
const listeners: ((locale: Locale, messages: ResourceLanguage) => void)[] = []
let start: Locale | null = null

function load(locale: Locale, part: Part): Promise<void> {
  let request = loading.get(part)
  if (!request) {
    request = part().then(
      ({ messages }) => {
        loaded[locale] = { ...loaded[locale], ...messages }
        for (const listener of listeners) listener(locale, messages)
      },
      (error: unknown) => {
        // The next try asks again.
        loading.delete(part)
        throw error
      },
    )
    loading.set(part, request)
  }
  return request
}

async function loadWhole(locale: Locale): Promise<void> {
  const { start, app } = PARTS[locale]
  await Promise.all([load(locale, start), load(locale, app)])
  whole.add(locale)
}

/** Loads what the pages before the app show, which has to be there before anything is rendered. */
export function loadStart(locale: Locale): Promise<void> {
  start = locale
  return load(locale, PARTS[locale].start)
}

/** Loads everything the app shows in the language the page started in. */
export async function loadApp(): Promise<void> {
  await loadMessages(start ?? 'en')
}

/** Starts on what `loadApp` loads, beside the app's code; `loadApp` says what went wrong. */
export function preloadApp(): void {
  loadApp().catch(() => {})
}

export function startMessages(): Resource {
  return { ...loaded }
}

export function startLocale(system: Locale): Locale {
  return start ?? system
}

/** Loads the messages showing `locale` needs, English included, or null when they are there. */
export function loadMessages(locale: Locale): Promise<void> | null {
  if (whole.has(locale) && whole.has('en')) return null
  return Promise.all([loadWhole(locale), loadWhole('en')]).then(() => {})
}

export function onMessages(listener: (locale: Locale, messages: ResourceLanguage) => void): void {
  listeners.push(listener)
}
