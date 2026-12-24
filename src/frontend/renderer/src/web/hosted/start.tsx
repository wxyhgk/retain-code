// The hosted web client's start. Nothing of Kettu shows until the browser is signed in to a Kettu
// account: then it pairs with a host over the relay, or opens the host it showed last. The account's
// hosts are kept apart from any other account's that signed in on the same browser.

import type { AccountStatus, SignedOutReason } from '@shared/account'
import type { KettuApi } from '@shared/ipc'
import { generateKeyPair, type KeyPair } from '@shared/remote/noise'
import { BROWSER_PAIRING_PATH, type PairingPayload } from '@shared/remote/pairing'
import type { RelayProblem } from '@shared/remote/hosts'
import { encodeRelayBytes, isOwnRelay, type HostRelay } from '@shared/remote/relay'
import type { Hello } from '@shared/remote/protocol'
import { useWebHostStore } from '@renderer/stores/web-host'
import { bootStep } from '../boot'
import { installStaleChunkReload, stripRefreshQueryParam } from '../cache-refresh'
import { deviceName, type BrowserDevice } from '../device-name'
import { hello, HostLink, type Dial, type LinkRoute } from '@shared/remote/link'
import type { Paired, PairFailure, PairProgress } from '@shared/remote/pair'
import { readPairingLink } from '../pairing-controller'
import { browserPeers } from '../peers'
import type { DiscoveryPairController, PairingNotice } from '../pairing-page'
import { leavePage } from '@renderer/stores/back-layers'
import type { WebSettings } from '../settings'
import { preloadApp } from '../locale-catalogs'
import { keepStorage, loadDevice, saveDevice, type WebDevice } from '../storage'
import { registerWebTeardown } from '../lock-lifecycle'
import { HostedAccount } from './account'
import { accountUrl, ownService, regionListKeys, relayUrl } from './config'
import { HOSTED_FEATURES, HostedRelay } from './relay-regions'
import { clearBrowser } from './clear'
import {
  shouldShowHostedPairing,
  type DiscoveryPairProgress,
  type DiscoveryPairSession,
  type HostedDiscoveredHost,
} from './discovery'
import { HostJoiner, keptHost, listHosts, pairListed, type JoinContext } from './join'
import { OtherHosts } from './other-hosts'
import { handPushToOthers } from './push-hosts'
import {
  currentHost,
  foldedHosted,
  loadHosts,
  namedRelays,
  prioritizeRelays,
  relayDial,
  RelayMiss,
  saveHosts,
  withHost,
  withoutHost,
  type AccountHosts,
  type HostedHost,
} from './hosts'
import { showProblems } from './problems'

export interface HostedBase {
  settings: WebSettings
  browser: BrowserDevice
  client: Hello['client']
  root: HTMLElement
}

/** Why the page went back to pairing, for the page it reloads into. */
const NOTICE_KEY = 'kettu.notice'
/** Why the service ended the sign-in, for the sign-in page it reloads into. */
const SIGNED_OUT_KEY = 'kettu.signedOut'

const SIGNED_OUT_REASONS: readonly SignedOutReason[] = [
  'account-page',
  'admin',
  'disabled',
  'reused',
  'expired',
  'invalid',
]

function takeSignedOutReason(): SignedOutReason | null {
  try {
    const reason = sessionStorage.getItem(SIGNED_OUT_KEY)
    sessionStorage.removeItem(SIGNED_OUT_KEY)
    return SIGNED_OUT_REASONS.find((known) => known === reason) ?? null
  } catch {
    return null
  }
}

function takeNotice(): PairingNotice {
  try {
    const notice = sessionStorage.getItem(NOTICE_KEY) === 'removed' ? 'removed' : null
    sessionStorage.removeItem(NOTICE_KEY)
    return notice
  } catch {
    return null
  }
}

function localStore(): Storage | null {
  try {
    return localStorage
  } catch {
    return null
  }
}

const PAIR_FAILURES: Record<RelayProblem, PairFailure> = {
  host_offline: 'host_offline',
  wrong_account: 'wrong_account',
  unreachable: 'unreachable',
  signed_out: 'unreachable',
}

let hostedRelay: HostedRelay | null = null

/** The relay regions and tokens, once per page, for the account signed in. */
function relaysOf(account: HostedAccount): HostedRelay {
  if (!hostedRelay) {
    hostedRelay = new HostedRelay(account, relayUrl, accountUrl, regionListKeys)
    void hostedRelay.start()
  }
  return hostedRelay
}

const joinContext = (base: HostedBase, account: HostedAccount): JoinContext => ({
  account,
  relays: relaysOf(account),
  client: base.client,
  device: { name: deviceName(base.browser), model: base.browser.browser },
})

/** How often the page looks for more of the account's computers: without any, and beside one. */
const LOOK_MS = 10_000
const LOOK_MORE_MS = 60_000

/** The account's page, which the app's and the daemon's links open; a service of one's own has it. */
const ACCOUNT_PATH = /^(?:\/zh-CN)?\/account(?:\/|$)/

/** The host's regions a browser races and compares: the best few, as the whole path ranks them. */
const MAX_ROUTES = 3

export async function startHosted(base: HostedBase): Promise<void> {
  stripRefreshQueryParam()
  installStaleChunkReload()
  const account = new HostedAccount({
    accountUrl,
    client: {
      name: deviceName(base.browser),
      os: base.browser.platform,
      version: __KETTU_VERSION__,
    },
    locale: () => (document.documentElement.lang.startsWith('zh') ? 'zh-CN' : 'en'),
  })
  const back = await account.load().catch((error: unknown) => {
    console.error('Could not read the sign-in', error)
    return null
  })
  if (back !== null) history.replaceState(null, '', back)
  // Another tab signed out or in: this one starts again from what is kept.
  account.onOtherTab(() => location.reload())
  const payload = readPairingLink(location)
  const status = account.status()
  if (status.state === 'signed-out') {
    const reason = status.reason ?? takeSignedOutReason()
    return showSignIn(base, account, { ...status, reason }, payload !== null)
  }
  if (status.state !== 'signed-in') return
  if (ACCOUNT_PATH.test(location.pathname)) return showAccount(base, account)
  // A sign-in the service ends while the page is open starts it over, at the sign-in page.
  account.onChanged((next) => {
    // Signing out here goes on once it is done, since leaving now would cut the revocation off.
    if (next.state !== 'signed-out' || account.leaving) return
    try {
      if (next.reason) sessionStorage.setItem(SIGNED_OUT_KEY, next.reason)
    } catch {
      // The sign-in page then says nothing of why.
    }
    location.replace('/')
  })
  const accountId = account.accountId!
  const [device, hosts] = await Promise.all([
    loadDevice().catch(() => null),
    loadHosts(accountId).catch((): AccountHosts => ({ hosts: [], current: null })),
  ])
  const host = currentHost(hosts)
  if (shouldShowHostedPairing(location.pathname, host !== null, device !== null)) {
    const asked = payload !== null || location.pathname === BROWSER_PAIRING_PATH
    if (!asked && account.pairingKey) return joinFirst(base, account, device, hosts)
    return showPairing(base, account, device, hosts)
  }
  return showApp(base, account, device!, hosts, host!, null)
}

/** Adds the account's computers by its key and opens the first; without any online, says so. */
async function joinFirst(
  base: HostedBase,
  account: HostedAccount,
  device: WebDevice | null,
  hosts: AccountHosts,
): Promise<void> {
  bootStep('find')
  // The computer this very page comes from opens before the account's others.
  const server = await account.service?.passwordService().catch(() => null)
  const kept: WebDevice = device ?? { key: await generateKeyPair(), host: null }
  if (!device) await saveDevice(kept)
  let known = hosts
  let first: { host: HostedHost; paired: Paired } | null = null
  const joiner = new HostJoiner(
    joinContext(base, account),
    kept.key,
    () => known,
    (host, paired) => {
      known = { ...known, hosts: [...known.hosts, host], current: known.current ?? host.relay.id }
      if (first && encodeRelayBytes(host.hostKey) !== server?.computer) {
        return paired.opened.channel.close()
      }
      first?.paired.opened.channel.close()
      first = { host, paired }
      known = { ...known, current: host.relay.id }
    },
  )
  await joiner.look()
  // Assigned in the callback, which the compiler does not follow.
  const joined = first as { host: HostedHost; paired: Paired } | null
  if (!joined) return showPairing(base, account, kept, hosts)
  await saveHosts(account.accountId!, known)
  void keepStorage()
  return showApp(base, account, kept, known, joined.host, joined.paired)
}

/** Who is signed in where, and the password: for an account of a service of one's own. */
async function showAccount(base: HostedBase, account: HostedAccount): Promise<void> {
  const [{ createRoot }, { AccountPage }, { initSettings }] = await Promise.all([
    import('react-dom/client'),
    import('./account-page'),
    import('@renderer/stores/settings'),
  ])
  await initSettings()
  account.onChanged((next) => {
    if (next.state === 'signed-out') location.reload()
  })
  createRoot(base.root).render(<AccountPage account={account} email={accountEmail(account)} />)
}

async function showSignIn(
  base: HostedBase,
  account: HostedAccount,
  status: Extract<AccountStatus, { state: 'signed-out' }>,
  pairing: boolean,
): Promise<void> {
  const [{ createRoot }, { SignInPage }, { initSettings }] = await Promise.all([
    import('react-dom/client'),
    import('./sign-in-page'),
    import('@renderer/stores/settings'),
  ])
  await initSettings()
  const password = await account.service?.passwordService().catch(() => null)
  // Signed out, the page needs no media worker, and one a clear left behind goes now; the app
  // registers it again once signed in.
  void navigator.serviceWorker
    ?.getRegistrations()
    .then((workers) => Promise.all(workers.map((worker) => worker.unregister())))
    .catch(() => {})
  const page = createRoot(base.root)
  registerWebTeardown(() => page.unmount())
  page.render(
    <SignInPage
      status={status}
      pairing={pairing}
      password={password ?? null}
      onPassword={async (form) => {
        const next = await account.signInWithPassword(form)
        if (next.state === 'signed-in') location.reload()
        return next
      }}
      onSignIn={() => void account.signIn(`${location.pathname}${location.hash}`)}
    />,
  )
}

/** Signs out and goes to the sign-in, the website's or this page's, coming back to this page. */
async function switchAccount(account: HostedAccount): Promise<void> {
  const back = `${location.pathname}${location.hash}`
  const own = account.pairingKey !== null
  await account.signOut()
  if (own) return location.reload()
  await account.signIn(back)
}

async function showPairing(
  base: HostedBase,
  account: HostedAccount,
  device: WebDevice | null,
  hosts: AccountHosts,
): Promise<void> {
  const [{ createRoot }, { PairingPage }, { pair }, { initSettings }] = await Promise.all([
    import('react-dom/client'),
    import('../pairing-page'),
    import('@shared/remote/pair'),
    import('@renderer/stores/settings'),
  ])
  await initSettings()
  const accountId = account.accountId!
  const name = deviceName(base.browser)
  const page = createRoot(base.root)
  const stopTeardown = registerWebTeardown(() => page.unmount())
  let generatedKey: KeyPair | null = null
  /** A computer is being paired here, so none is added beside it. */
  let byHand = false
  const deviceKey = async (): Promise<KeyPair> => {
    if (device?.key) return device.key
    generatedKey ??= await generateKeyPair()
    return generatedKey
  }
  const finishPairing = async (
    key: KeyPair,
    hostKey: Uint8Array,
    fallbackRelay: HostRelay,
    paired: Paired,
  ): Promise<true> => {
    const added = keptHost(hostKey, fallbackRelay, paired)
    const next = withHost(hosts, added)
    const kept: WebDevice = { key, host: null }
    await saveDevice(kept)
    await saveHosts(accountId, next)
    void keepStorage()
    // The code is spent; the address alone opens the app from now on.
    history.replaceState(null, '', '/')
    stopTeardown()
    page.unmount()
    await showApp(base, account, kept, next, added, paired)
    return true
  }
  const onPair = async (
    code: PairingPayload,
    progress: (state: PairProgress) => void,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    if (signal?.aborted) return false
    byHand = true
    if (!code.relay) {
      progress({ state: 'failed', reason: 'relay_off' })
      return false
    }
    // A relay the computer's owner runs has its own web client; this page never dials it.
    if (isOwnRelay(code.relay, relayUrl)) {
      progress({ state: 'failed', reason: 'own_relay' })
      return false
    }
    const key = await deviceKey()
    if (signal?.aborted) return false
    const relays = relaysOf(account)
    const paired = await pair(
      {
        dial: relayDial(
          code.relay,
          () => relays.token(),
          () => {},
          prioritizeRelays(relays, code.relay.urls),
          signal,
        ),
        payload: code,
        key,
        client: base.client,
        device: { name, model: base.browser.browser },
        account: accountId,
        dialFailure: (error) => (error instanceof RelayMiss ? PAIR_FAILURES[error.problem] : null),
        ...(signal ? { signal } : {}),
      },
      progress,
    )
    if (!paired || signal?.aborted) {
      paired?.opened.channel.close()
      return false
    }
    return finishPairing(key, code.hostKey, code.relay, paired)
  }
  const context = joinContext(base, account)
  const pairHost = (
    target: HostedDiscoveredHost,
    progress: (state: DiscoveryPairProgress) => void,
  ): DiscoveryPairController => {
    let cancelled = false
    byHand = true
    let active: DiscoveryPairSession | null = null
    const done = (async (): Promise<boolean> => {
      progress({ state: 'connecting' })
      const key = await deviceKey()
      if (cancelled) return false
      active = pairListed(context, key, target, progress)
      const paired = await active.done
      if (!paired || cancelled) {
        paired?.opened.channel.close()
        return false
      }
      return finishPairing(key, target.hostKey, { id: target.relayId, urls: target.relays }, paired)
    })()
    return {
      confirm: () => active?.confirm(),
      cancel: () => {
        cancelled = true
        active?.cancel()
      },
      done,
    }
  }
  if (account.pairingKey && device && hosts.hosts.length === 0 && !readPairingLink(location)) {
    // The first computer to come online opens by itself, unless one is being paired by hand.
    const joiner = new HostJoiner(
      context,
      device.key,
      () => hosts,
      (host, paired) => {
        if (!byHand) void finishPairing(device.key, host.hostKey, host.relay, paired)
        else paired.opened.channel.close()
        byHand = true
      },
    )
    const timer = setInterval(() => {
      if (byHand) return clearInterval(timer)
      if (document.visibilityState === 'visible') void joiner.look()
    }, LOOK_MS)
  }
  const shown = device ? currentHost(hosts) : null
  page.render(
    <PairingPage
      initial={readPairingLink(location)}
      notice={takeNotice()}
      deviceName={name}
      hosted={{
        email: account.status().state === 'signed-in' ? accountEmail(account) : '',
        onSwitchAccount: () => void switchAccount(account),
        onBack: shown ? () => location.replace('/') : null,
        accountBase: accountUrl,
        ownService,
        discovery: { list: (signal) => listHosts(context, hosts, signal), pair: pairHost },
      }}
      onPair={onPair}
    />,
  )
}

function accountEmail(account: HostedAccount): string {
  const status = account.status()
  return status.state === 'signed-in' ? status.account.email : ''
}

async function showApp(
  base: HostedBase,
  account: HostedAccount,
  device: WebDevice,
  hosts: AccountHosts,
  host: HostedHost,
  paired: Paired | null,
): Promise<void> {
  const accountId = account.accountId!
  let kept = hosts
  let shown = host
  const keep = (next: AccountHosts): Promise<void> => {
    kept = next
    return saveHosts(accountId, next).catch((error: unknown) =>
      console.error('Could not keep the hosts', error),
    )
  }
  const without = (): AccountHosts => withoutHost(kept, shown.relay.id)
  const problems = showProblems({
    name: () => shown.name,
    others: () =>
      kept.hosts.filter((h) => h.relay.id !== shown.relay.id && !foldedHosted(h, accountId)),
    open: (id) => open(id),
    switchAccount: () => void switchAccount(account),
  })
  const open = (id: string): void => {
    leavePage()
    void keep({ ...kept, current: id }).then(() => location.replace('/'))
  }
  const accountApi: KettuApi['account'] = {
    status: async () => account.status(),
    check: () => account.check(),
    signIn: () => account.signIn('/'),
    cancelSignIn: async () => account.status(),
    signOut: async () => {
      const status = await account.signOut()
      location.replace('/')
      return status
    },
    signOutAndClear: async () => {
      clearing = true
      await clearBrowser({
        link: linked,
        others: kept.hosts.filter((h) => h.relay.id !== shown.relay.id),
        account,
        relays: relaysOf(account),
        key: device.key,
        client: base.client,
      })
      location.replace('/')
    },
    onChanged: (listener) => account.onChanged(listener),
  }
  let linked: HostLink | null = null
  // The host closes this browser's connection as it removes it; nothing more is kept then.
  let clearing = false
  const relays = relaysOf(account)
  // The computer the page opened on is off, and never connected since: one that is on takes over.
  let away = false
  let met = paired !== null
  const stepAside = (): void => {
    const other = away && !met ? others.connected() : null
    if (other) open(other.relay.id)
  }
  // A try that fails while connected compared another region, which is no problem of the page's.
  const missed = (problem: RelayProblem | null): void => {
    if (problem !== null && linked?.state.kind === 'connected') return
    problems.report(problem)
    away = problem === 'host_offline'
    stepAside()
    // The relay refuses a sign-in the service ended as it does another account's.
    if (problem === 'wrong_account') void account.check()
  }
  /** How a link reaches a computer: through each of its regions, or the one chosen. */
  const reach = (
    relay: () => HostRelay,
    link: () => HostLink | null,
    missed: (problem: RelayProblem | null) => void,
  ): {
    dial: Dial
    routes: () => LinkRoute[]
    preferredRelay: () => string | null
    onRouteFailed: (route: LinkRoute) => void
  } => {
    /** The route through the host's region at `url` alone. */
    const routeTo = (url: string): LinkRoute => {
      const key = `relay ${url}`
      return {
        key,
        relay: true,
        penaltyMs: relays.regionPenalty(url),
        dial: relayDial(relay(), () => relays.token(), missed, {
          // Asked after the token, so a region it may not go to is never dialed.
          endpoints: (hostId, named) =>
            relays.endpoints(hostId, named).filter((endpoint) => endpoint.url === url),
          dialed: (dialed, outcome) => relays.dialed(dialed, outcome),
          drained: (drained, leave) =>
            relays.drained(drained, () => {
              const on = link()
              if (on) on.drained(key, leave)
              else leave()
            }),
        }),
      }
    }
    return {
      dial: relayDial(relay(), () => relays.token(), missed, relays),
      routes: () =>
        relays
          .endpoints(relay().id, namedRelays(relay()))
          .slice(0, MAX_ROUTES)
          .map(({ url }) => routeTo(url)),
      preferredRelay: () => relays.preferredRouteKey(relay().id, namedRelays(relay())),
      onRouteFailed: (route) => {
        if (route.relay && route.key.startsWith('relay ')) {
          relays.failed(route.key.slice('relay '.length))
        }
      },
    }
  }
  const currentRelayUrl = (): string | null => {
    const key = linked?.currentRoute?.key ?? null
    return key?.startsWith('relay ') ? key.slice('relay '.length) : null
  }
  const syncRelayNodes = (): void => {
    useWebHostStore.setState({ relayNodes: relays.snapshot(currentRelayUrl()) })
  }
  preloadApp()
  const { launchApp, withFeatures } = await import('../launch')
  const others: OtherHosts = new OtherHosts({
    ownRelay: ownService,
    connect: (other, missed) => {
      const link: HostLink = new HostLink({
        ...reach(
          () => other.relay,
          () => link,
          missed,
        ),
        hostKey: other.hostKey,
        key: device.key,
        hello: withFeatures(hello(base.client, undefined, accountId), HOSTED_FEATURES),
        peers: browserPeers(() => relays.stun()),
        punched: (opened, reason) => relays.punched(opened, reason),
        visible: () => document.visibilityState === 'visible',
      })
      relays.attach(link, other.relay)
      return link
    },
    self: () => {
      const { host } = useWebHostStore.getState()
      return {
        name: host?.name ?? shown.name,
        platform: host?.platform ?? shown.platform ?? 'linux',
        version: host?.version ?? '',
        model: '',
      }
    },
    changed: (other) => {
      if (clearing) return
      const now = { ...other }
      delete now.otherAccount
      replace(now)
      stepAside()
    },
    turnedAway: (other, reason) => {
      if (clearing) return
      if (reason === 'other_account') replace({ ...other, otherAccount: true })
      else void keep({ ...withoutHost(kept, other.relay.id), current: shown.relay.id })
      showOthers()
    },
  })
  /** Keeps what changed of one of the computers. */
  const replace = (host: HostedHost): void => {
    const same = (known: HostedHost): boolean =>
      encodeRelayBytes(known.hostKey) === encodeRelayBytes(host.hostKey)
    void keep({ ...kept, hosts: kept.hosts.map((known) => (same(known) ? host : known)) })
    useWebHostStore.setState(othersOf(kept, shown, accountId))
  }
  /** Connects to the computers kept now, and to no other. */
  const showOthers = (): void => {
    const rest = kept.hosts.filter((h) => h.relay.id !== shown.relay.id)
    const ours = rest.filter((h) => !foldedHosted(h, accountId))
    useWebHostStore.setState(othersOf(kept, shown, accountId))
    void others.update(ours, rest.length - ours.length)
  }
  await launchApp(
    {
      ...reach(
        () => shown.relay,
        () => linked,
        missed,
      ),
      onRoute: () => syncRelayNodes(),
      otherHosts: others,
      features: HOSTED_FEATURES,
      key: device.key,
      hostKey: shown.hostKey,
      relayId: shown.relay.id,
      others: {
        has: (id) => id !== shown.relay.id && kept.hosts.some((h) => h.relay.id === id),
        open,
      },
      pushSynced: () =>
        void handPushToOthers({
          shown,
          others: kept.hosts.filter((h) => h.relay.id !== shown.relay.id),
          relays,
          key: device.key,
          client: base.client,
          settings: base.settings.current(),
        }),
      known: { name: shown.name, deviceName: shown.deviceName },
      paired,
      client: base.client,
      account: accountId,
      settings: base.settings,
      address: null,
      peers: browserPeers(() => relays.stun()),
      punched: (opened, reason) => relays.punched(opened, reason),
      officialRelayOnly: true,
      storage: localStore(),
      forget: async (link) => {
        link.stop()
        void keep(without())
        location.replace('/')
      },
      removed: () => {
        if (clearing) return
        void keep(without())
        try {
          sessionStorage.setItem(NOTICE_KEY, 'removed')
        } catch {
          // The notice is only a courtesy.
        }
        location.replace('/')
      },
      remember: (names, welcome) => {
        shown = { ...shown, ...names }
        if (welcome) {
          if (welcome.relay) shown.relay = welcome.relay
          shown.account = welcome.account ?? null
          shown.platform = welcome.host.platform
          shown.version = welcome.host.version
          shown.lastOnlineAt = Date.now()
          delete shown.otherAccount
        }
        void keep({
          ...kept,
          hosts: kept.hosts.map((h) => (h.relay.id === shown.relay.id ? shown : h)),
        })
        useWebHostStore.setState(othersOf(kept, shown, accountId))
        others.notify()
      },
      virtualFrames: true,
      overrides: (link) => {
        linked = link
        relays.attach(link, shown.relay)
        problems.follow(link)
        relays.onChanged(() => syncRelayNodes())
        // Kept, folded away, until a welcome under this account brings it back.
        link.onState((state) => {
          syncRelayNodes()
          if (state.kind === 'connected') met = true
          if (state.kind !== 'stopped' || state.reason !== 'other_account') return
          shown = { ...shown, otherAccount: true }
          void keep({
            ...kept,
            hosts: kept.hosts.map((h) => (h.relay.id === shown.relay.id ? shown : h)),
          })
          problems.report('other_account')
        })
        useWebHostStore.setState({
          ...othersOf(kept, shown, accountId),
          relayNodes: relays.snapshot(currentRelayUrl()),
          setRelayPreference: (preference) => {
            relays.setPreference(preference)
            link.recheckRoutes()
          },
          measureRelays: () => relays.refreshSpeeds(),
        })
        return {
          hosted: true,
          account: accountApi,
        }
      },
      ready: () => {
        showOthers()
        if (account.pairingKey) {
          // The account's other computers, so the list of them is the same in every browser.
          const joiner = new HostJoiner(
            joinContext(base, account),
            device.key,
            () => kept,
            (added, joined) => {
              joined.opened.channel.close()
              if (clearing) return
              void keep({ ...kept, hosts: [...kept.hosts, added] })
              showOthers()
            },
          )
          void joiner.look()
          setInterval(() => {
            if (document.visibilityState === 'visible') void joiner.look()
          }, LOOK_MORE_MS)
        }
        useWebHostStore.setState((state) => ({
          actions: state.actions && {
            ...state.actions,
            open,
            add: () => {
              leavePage()
              location.assign(BROWSER_PAIRING_PATH)
            },
          },
        }))
      },
    },
    base.root,
  )
}

/** The account's other hosts to open, and how many are folded away as another account's. */
function othersOf(
  hosts: AccountHosts,
  shown: HostedHost,
  accountId: string,
): { others: { id: string; name: string }[]; otherAccount: number } {
  const rest = hosts.hosts.filter((h) => h.relay.id !== shown.relay.id)
  return {
    others: rest
      .filter((h) => !foldedHosted(h, accountId))
      .map((h) => ({ id: h.relay.id, name: h.name })),
    otherAccount: rest.filter((h) => foldedHosted(h, accountId)).length,
  }
}
