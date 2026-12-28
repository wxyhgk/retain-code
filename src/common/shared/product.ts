// This fork's name. The catalogs keep the original's, so fixes from Kettu still apply to them, and
// it is replaced as they load. What Kettu itself runs or makes keeps its name: its accounts, cloud,
// relay, marketplace and phone apps.

import type { Resource, ResourceLanguage } from 'i18next'

/** The app's name, as the interface shows it. */
export const PRODUCT_NAME = 'RetainCode'

/**
 * This release, named by its day; tools/release/set-date.mjs changes it. The app's version stays that
 * of the Kettu it is based on, which plugins, daemons and updates are matched against.
 */
export const PRODUCT_RELEASE = '2026.12.28.2'

/** This app's repository on GitHub: its releases, issues and source. */
export const PRODUCT_REPOSITORY = 'wxyhgk/retain-code'
export const PRODUCT_REPOSITORY_URL = `https://github.com/${PRODUCT_REPOSITORY}`

// What follows the name where it is Kettu's own service: an account, the cloud, a relay, the
// marketplace, something official, its browser extension and that one's tab group, or its publisher, in English and Chinese. Before or after it, part of a longer
// name, such as KettuAI/Kettu or X-Kettu-Key.
const SERVICE = [
  ' (?:[Aa]ccounts?|[Cc]loud|[Rr]elays?|[Mm]arketplace|[Oo]fficial|Pro|services)\\b',
  "['\u2019]s (?:official|account|cloud|relay|[Mm]arketplace|services?|download service)\\b",
  ' ?(?:\u8d26\u53f7|\u4e91|\u4e2d\u7ee7|\u5e02\u573a|\u5b98\u65b9)',
  ' Browser Connector\\b',
  '`? tab group\\b',
  ' ?\u6d4f\u89c8\u5668(?:\u8fde\u63a5\u5668|\u6269\u5c55)',
  "['\u2019]s own publisher\\b",
  ' ?\u81ea\u5df1\u7684\u53d1\u5e03\u8005',
  ' \u7684(?:\u670d\u52a1(?!\u5668)|\u4e2d\u7ee7|\u4e91)',
]
const OURS = new RegExp(`(?<![\\w/@-])Kettu(?![\\w/@]|${SERVICE.join('|')})`, 'g')
const OFFICIAL = /\b(?:official|Official) $|\u5b98\u65b9 ?$/

// Messages about Kettu's services, phone apps, browser extension or releases in other
// words, by key or the start of one.
const THEIRS = [
  'artifacts.history.publishedHere',
  'artifacts.share.',
  'artifacts.viewer.previewOnly.published',
  'artifacts.viewer.previewOnly.unpublished',
  'bots.manage.webhook',
  'host.marketPublish.check.takenDown',
  'host.marketPublish.failure.taken_down',
  'host.plugins.kettuVersion',
  'main.market.answeredStatus',
  'main.market.failure.takenDown',
  'marketplace.builtin.whileSignedIn',
  'marketplace.community.kettu',
  'marketplace.community.preview.takenDown',
  'marketplace.community.signedOut',
  'marketplace.published.dialogs.details.hint.public',
  'marketplace.published.listing.takenDown',
  'marketplace.redesign.publisher.',
  'marketplace.redesign.sections.communitySub',
  'marketplace.redesign.sections.featuredSub',
  'marketplace.redesign.signedOut.title',
  'marketplace.redesign.workflows.fromKettu',
  'onboarding.choose.account.note',
  'onboarding.choose.account.web',
  'onboarding.choose.selfHosted.',
  'onboarding.signIn.title',
  'onboarding.stage.caption',
  'session.marketPublish.visibilityHint.public',
  'settings.about.source.',
  'settings.about.updates.githubUnreachableDetail',
  'settings.about.version.basedOn',
  'settings.about.version.modes.hosted',
  'settings.account.note',
  'settings.account.reasons.admin',
  'settings.account.storage.',
  'settings.agentSettings.warning.cloud',
  'settings.browser.engine.connectionDescription',
  'settings.browser.engine.extension',
  'settings.general.cloud.',
  'settings.general.marketplaceCatalog.',
  'settings.hosts.connectPhone.',
  'settings.hosts.load.note',
  'settings.pages.sharing',
  'settings.remote.devices.emptyHint',
  'settings.remote.pair.scan',
  'settings.remote.relay.',
  'settings.sharing.',
  'settings.sync.backend.',
  'settings.sync.crypto.description',
  'settings.sync.dialogs.key.zeroKnowledgeWarn',
  'settings.sync.free.signInAction',
  'sidebar.account.signIn',
  'updates.beta.',
  'web.hosted.problem.unreachable',
  'web.hosted.signIn.reasons.admin',
]
// What this app itself does, among those.
const OWN = [
  'bots.manage.webhookCallback',
  'bots.manage.webhookSigningNone',
  'settings.remote.relay.choice.own.older',
  'settings.remote.relay.conflict',
  'settings.remote.relay.errorHint.',
  'settings.remote.relay.note.switch',
  'settings.remote.relay.own.problem.protocol',
  'settings.sharing.account.description',
  'settings.sharing.account.removeBody',
  'settings.sharing.none.body',
]
// Messages about the account a computer is signed in to and that account's relay, by key or the
// start of one: they may be the user's own server's as well as Kettu's, so they name neither.
const ANY_ACCOUNT = [
  'composer.crossHostDelegation.',
  'main.daemon.',
  'main.notifications.',
  'main.tray.relay',
  'settings.account.server.problems.',
  'settings.account.signInOnHost',
  'settings.agentSettings.warning.discoverable',
  'settings.hosts.account.',
  'settings.hosts.add.other_account',
  'settings.hosts.add.wrong_account',
  'settings.hosts.otherAccount.',
  'settings.hosts.page.other_account.',
  'settings.hosts.state.relay.',
  'settings.remote.device.',
  'settings.remote.discover',
  'settings.remote.pair.',
  'settings.sync.account.',
  'web.hosted.problem.',
  'web.hosted.signIn.intro',
  'web.pair.',
]
const ACCOUNT_NAMES: [RegExp, string][] = [
  [/ ?Kettu (?=\u8d26\u53f7|\u4e2d\u7ee7)/g, ''],
  [/\ba Kettu account\b/g, 'an account'],
  [/\bKettu (?=accounts?\b|relays?\b)/g, ''],
]
// The phone app is Kettu's, the computer after it runs this one.
const PHONE_THEN_COMPUTER = 'settings.remote.devices.emptyHint'

/** Text with the original's name replaced where it means this app. */
export function withProductName(text: string): string {
  if (!text.includes('Kettu')) return text
  return text.replace(OURS, (name: string, at: number) =>
    OFFICIAL.test(text.slice(0, at)) ? name : PRODUCT_NAME,
  )
}

function renamed(value: unknown, key: string): unknown {
  const under = (prefix: string): boolean => key.startsWith(prefix)
  if (typeof value === 'string') {
    if (!value.includes('Kettu')) return value
    if (ANY_ACCOUNT.some(under)) {
      return withProductName(ACCOUNT_NAMES.reduce((text, [is, to]) => text.replace(is, to), value))
    }
    if (under(PHONE_THEN_COMPUTER)) return value.replace(/Kettu(?!.*Kettu)/s, PRODUCT_NAME)
    return THEIRS.some(under) && !OWN.some(under) ? value : withProductName(value)
  }
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item, i) => renamed(item, `${key}.${i}`))
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, renamed(v, `${key}.${k}`)]))
}

/** A namespace's messages with this app's name in them; the catalog itself is left as it is. */
export function withProductNames<T>(namespace: string, messages: T): T {
  return renamed(messages, namespace) as T
}

/** The same for every language and namespace an i18next instance starts with. */
export function resourcesWithProductNames(resources: Resource): Resource {
  return Object.fromEntries(
    Object.entries(resources).map(([locale, namespaces]) => [
      locale,
      Object.fromEntries(
        Object.entries(namespaces).map(([ns, messages]) => [ns, withProductNames(ns, messages)]),
      ) as ResourceLanguage,
    ]),
  )
}
