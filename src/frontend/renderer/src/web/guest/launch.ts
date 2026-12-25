// The app for a guest: the owner's own interface, in the owner's looks, over the guest's link.

import type { GuestLook, GuestWelcome } from '@shared/guest'
import type { GuestLink } from '@shared/remote/guest-link'
import type { HostLink } from '@shared/remote/link'
import { matchLocale } from '@shared/locale'
import { PRODUCT_NAME } from '@shared/product'
import { webApi } from '../api'
import { bootStep } from '../boot'
import { downloadFile, startMediaWorker } from '../media'
import mediaWorker from '../media-worker.ts?worker&url'
import { WebSettings } from '../settings'
import type { GuestClient } from './client'
import { GuestHost } from './host'
import { scopedStorage } from './storage'

const SETTINGS_KEY = 'kettu.settings'

export async function launchGuest(
  client: GuestClient,
  link: GuestLink,
  welcome: GuestWelcome,
  root: HTMLElement,
  /** Called as the app takes over the page. */
  ready?: () => void,
): Promise<void> {
  bootStep('app')
  const { id, name, rights, kind } = welcome
  const host = new GuestHost(link, welcome)
  client.show(host)
  const storage = scopedStorage(window.localStorage, `${client.record}:`)
  // Before the app's modules are read, some of which take what they kept as they load.
  Object.defineProperty(window, 'localStorage', { value: storage, configurable: true })
  const look = (await host.request('guests.look', undefined).catch((error: unknown) => {
    console.warn("Could not read how the owner's app looks", error)
    return null
  })) as GuestLook | null
  if (look) storage.setItem(SETTINGS_KEY, JSON.stringify(look))
  const settings = new WebSettings(storage)
  settings.attach(host)
  Object.assign(
    window.kettu,
    // The app's API reads no more of its link than `GuestHost` has.
    webApi(host as unknown as HostLink, settings, {
      id,
      address: null,
      known: { name: '', deviceName: name },
      forget: () => client.leave(),
      storage,
    }),
    { guest: { id, name, rights, kind, leave: () => void client.leave(), save: downloadFile } },
  )
  startMediaWorker(mediaWorker)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') link.wake()
  })
  window.addEventListener('online', () => link.wake())

  const [{ bootstrap }, { renderApp }, { loadLanguage }] = await Promise.all([
    import('@renderer/app/bootstrap'),
    import('@renderer/app/render'),
    import('@renderer/lib/i18n'),
  ])
  // The page started with only the part of the strings the invitation needs.
  await loadLanguage(matchLocale(navigator.languages))
  bootStep('connect')
  await bootstrap()
  document.title = PRODUCT_NAME
  ready?.()
  renderApp(root)
}
