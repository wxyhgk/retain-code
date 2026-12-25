import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react'
import {
  AiMagicIcon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { popupOpen } from '@renderer/app/shortcuts'
import { AgentMarkHost } from '@renderer/components/agents/agent-mark-host'
import { Icon } from '@renderer/components/affect/app-shell'
import { css as modelsCss } from '@renderer/components/affect/settings-models'
import { css as prefsCss } from '@renderer/components/affect/settings-preferences'
import { usePhoneWindow } from '@renderer/features/shell/narrow'
import { useThemeLayout } from '@renderer/components/theme-components/hooks'
import { useHasEnglish } from '@renderer/lib/i18n'
import { usePersistentStyles, type PersistentStyleSheet } from '@renderer/lib/persistent-styles'
import { formatShortcut, isHosted, isMod, isWeb } from '@renderer/lib/platform'
import { isShortcutRecordingActive } from '@renderer/lib/shortcuts'
import {
  hostScope,
  HostScopeContext,
  LOCAL_SCOPE,
  retryHostScope,
  useSettingsHostStore,
  type HostScope,
} from '@renderer/stores/host-scope'
import { usableAgents } from '@renderer/stores/agents'
import { isAway, useOtherHost, useOtherHosts } from '@renderer/stores/hosts'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { sortAgentsForSettingsList } from '@shared/agent-availability'
import { FLEET_UPDATE_ROW } from '@shared/fleet-harness-updates'
import { CATALOG } from '@shared/settings-catalog'
import { arrange } from '@shared/theme-components/layout'
import { queryWords } from '@shared/word-match'
import {
  closeSettings,
  openProviderSettings,
  openSettings,
  openSettingsRow,
  settingsBack,
  useViewStore,
  type SettingsPart,
} from '@renderer/stores/view'
import { askAgent, lacksSettingsTools } from './ask-ai'
import { guardSettingsNavigation } from '@renderer/stores/unsaved-guard'
import { SetButton, Skel } from './controls'
import { AllSettings, ChangedSettings, SettingsHome } from './home'
import { HostPicker } from './host-picker'
import { HOST_SECTIONS } from '@renderer/stores/host-sections'
import {
  excerpt,
  FlashContext,
  highlight,
  matchesWords,
  rowText,
  type RowDef,
  type SectionDef,
} from './model'
import { ALL_SETTINGS, CHANGED_SETTINGS, HOME_NAMES } from './settings-lists'
import { splitRows } from './shown-rows'
import {
  GroupLabel,
  Notice,
  PageHeader,
  LaidRow,
  RowFrame,
  RowGroup,
  RowText,
  SectionBody,
} from './rows'
import { SettingsDialogFrame } from './settings-dialog'
import { attachCardGlide } from './settings-glide'
import { SETTINGS_CORE_STYLES } from './settings-styles'
import { webClusters } from './web-sections'
import { useClientParts, useSettingsSections, type ClientParts } from './pages'

const FLASH_MS = 1200

/**
 * Settings open as a modal over the app, which stays in view under the scrim: the
 * search on top, under it the home page or the page chosen from it. The view store opens and
 * closes it; Esc steps back from an item's page first.
 */
export default function SettingsPage() {
  const open = useViewStore((s) => s.settings.open)
  const title = useId()
  return (
    <SettingsDialogFrame open={open} titleId={title}>
      <SettingsContent titleId={title} />
    </SettingsDialogFrame>
  )
}

const SETTINGS_MODAL_STYLES: readonly PersistentStyleSheet[] = [
  ...SETTINGS_CORE_STYLES,
  { id: 'ui-settings-models', css: modelsCss },
  { id: 'ui-settings-preferences', css: prefsCss },
]

/** The sheets the settings screens are drawn with; mounted once persistently in document.head. */
function SettingsStyles() {
  usePersistentStyles(SETTINGS_MODAL_STYLES)
  return null
}

/**
 * The modal's content, for whatever holds it: the search and the shown page. It reads
 * and changes the view store itself, and its close button closes Settings. The element holding it
 * carries `ui-as kettu-settings`, which give it the box and the shell's variables.
 */
export function SettingsContent({ titleId }: { titleId?: string }) {
  const client = useClientParts()
  const hostId = useShownHost()
  const scope = useMemo(() => (hostId === null ? LOCAL_SCOPE : hostScope(hostId)), [hostId])
  return (
    <HostScopeContext.Provider value={scope}>
      <AgentMarkHost.Provider value={scope.hostId}>
        <SettingsStyles />
        <SettingsSectionsHost client={client} scope={scope} titleId={titleId} />
      </AgentMarkHost.Provider>
    </HostScopeContext.Provider>
  )
}

/**
 * Evaluates host-scoped section hooks above `SettingsLayout` so search typing, section switching,
 * and row flashing inside `SettingsLayout` never re-run the section definitions.
 */
function SettingsSectionsHost({
  client,
  scope,
  titleId,
}: {
  client: ClientParts
  scope: HostScope
  titleId?: string
}) {
  const all = useSettingsSections(client)
  return <SettingsLayout all={all} scope={scope} titleId={titleId} />
}

/**
 * The host the picker chose while it can be shown: known here, and not away. One that goes away
 * leaves the picker at this computer, so it does not come back by itself later.
 */
function useShownHost(): string | null {
  const chosen = useSettingsHostStore((s) => s.hostId)
  const host = useOtherHost(chosen)
  const shown = host && !isAway(host.connection) ? host.id : null
  useEffect(() => {
    if (chosen !== null && shown === null) {
      useSettingsHostStore.setState({ hostId: null })
      const { settings } = useViewStore.getState()
      if (settings.open && settings.section === 'providers' && settings.item !== null) {
        openProviderSettings(null)
      }
    }
  }, [chosen, shown])
  return shown
}

function SettingsLayout({
  all,
  scope,
  titleId,
}: {
  all: SectionDef[][]
  scope: HostScope
  titleId?: string
}) {
  const { t } = useTranslation('settings')
  // The home page, the list and the pages come from the same sections, so the web client shows
  // only its own. Another host's sections leave out what is this computer's own.
  const { sections, groups } = useMemo(() => {
    const listed = isWeb ? webClusters(all) : all
    const clusters = listed.map((cluster) =>
      cluster.map((section) => {
        const name = HOME_NAMES[section.id]
        return {
          ...section,
          ...(name ? { title: t(`home.${name}.name`), description: t(`home.${name}.line`) } : {}),
          ...(scope.hostId !== null && HOST_SECTIONS.has(section.id)
            ? { rows: section.rows.filter((row) => !row.here) }
            : {}),
        }
      }),
    )
    return { sections: clusters.flat(), groups: clusters }
  }, [all, scope.hostId, t])
  const listLayout = useThemeLayout('settings.nav')
  const arranged = useMemo(
    () =>
      groups.map((group) =>
        // Whatever a theme hides, the way to change the theme stays.
        arrange(
          group,
          (section) => section.id,
          listLayout?.hide
            ? { ...listLayout, hide: listLayout.hide.filter((id) => id !== 'appearance') }
            : listLayout,
        ),
      ),
    [groups, listLayout],
  )
  const others = useOtherHosts().length > 0
  const picker = !isWeb || (isHosted && others)
  const [query, setQuery] = useState('')
  const needle = query.trim()
  const searching = needle.length > 0
  const hasEnglish = useHasEnglish()
  // Outside search, the sections' rows are not filtered at all.
  const { hits, hitCount, spoken } = useMemo(() => {
    if (!searching) return { hits: [] as SectionDef[], hitCount: 0, spoken: false }
    const tokens = queryWords(needle)
    let count = 0
    const filtered = sections.map((s) => {
      const matched = s.rows.filter((r) => !r.unsearched && matchesWords(r, tokens))
      count += matched.length
      return { ...s, rows: matched }
    })
    if (count > 0) return { hits: filtered, hitCount: count, spoken: false }
    // A wish in a sentence matches no row as words, but may name one, as "code size a bit bigger".
    const said = needle.toLowerCase()
    const nameOf = (row: RowDef) => rowText(row).name.toLowerCase()
    const names = sections
      .flatMap((s) => s.rows.filter((r) => !r.unsearched).map(nameOf))
      .filter((name) => name.length > 1 && said.includes(name))
    // "Size" is not meant where the sentence says "Code size".
    const named = new Set(
      names.filter((name) => !names.some((other) => other !== name && other.includes(name))),
    )
    const meant = sections.map((s) => ({
      ...s,
      rows: s.rows.filter((r) => !r.unsearched && named.has(nameOf(r))),
    }))
    const found = meant.reduce((sum, s) => sum + s.rows.length, 0)
    return { hits: meant, hitCount: found, spoken: true }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the rows' words gain their English names
  }, [searching, needle, sections, hasEnglish])
  const active = useViewStore((s) => s.settings.section)
  const phone = usePhoneWindow()
  const page = active === null ? null : (sections.find((s) => s.id === active) ?? null)
  const hostPage = page !== null && HOST_SECTIONS.has(page.id)
  // Another host's values show once it sent them, never the defaults in their place.
  const waiting = scope.useSettingsStore((s) => !s.loaded) && hostPage && scope.hostId !== null
  const readError = scope.useSettingsStore((s) => s.error ?? null)
  const unread = hostPage && scope.hostId !== null ? readError : null
  const item = useViewStore((s) => s.settings.item)
  const scroller = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const [jump, setJump] = useState<string | null>(null)
  const [flash, setFlash] = useState<string | null>(null)
  // The row something led to on the page: More opens for it, and it shows even when quiet.
  const [led, setLed] = useState<{ page: string; row: string } | null>(null)
  const lastItem = useRef(item)
  // What the page showed when it last moved, so a flashed row's jump ending keeps its place.
  const lastShown = useRef({ active, item, searching })

  // Opening a section from elsewhere, such as the app menu, leaves the results behind.
  const [seen, setSeen] = useState(active)
  if (seen !== active) {
    setSeen(active)
    setQuery('')
  }

  const choose = (id: SettingsPart) => {
    const proceed = () => {
      setQuery('')
      setJump(null)
      setLed(null)
      openSettings(id)
    }
    const { settings } = useViewStore.getState()
    if (settings.open && (settings.section !== id || settings.item !== null)) {
      guardSettingsNavigation(proceed)
    } else {
      proceed()
    }
  }

  const go = (section: SectionDef, row: RowDef) => {
    guardSettingsNavigation(() => {
      setQuery('')
      if (row.open) row.open()
      else openSettings(section.id)
      setJump(row.id)
      setLed({ page: section.id, row: row.id })
    })
  }

  // An agent's open_settings, or View in Settings on its card: the row flashes as a result's does.
  const asked = useViewStore((s) => (s.settings.open ? (s.settings.row ?? null) : null))
  const [took, setTook] = useState<string | null>(null)
  if (asked !== took) {
    setTook(asked)
    if (asked !== null) {
      setQuery('')
      setJump(asked)
      if (active) setLed({ page: active, row: asked })
    }
  }
  useEffect(() => {
    if (!asked) return
    // Redirect legacy `fleet-update` jumps that previously targeted Settings › Remote access.
    if (asked === FLEET_UPDATE_ROW && active === 'remote') {
      openSettingsRow('updates', null, FLEET_UPDATE_ROW)
      return
    }
    // Redirect legacy `workflow-auto` jumps that previously targeted Settings › Agents.
    if (active === 'agents' && (asked === 'workflow-auto' || asked.startsWith('workflow-auto:'))) {
      openSettingsRow('workflows', null, asked)
      return
    }
    // Redirect legacy `user-roles` jumps that previously targeted Settings › Agents.
    if (asked === 'user-roles' && active === 'agents') {
      openSettingsRow('roles', null, 'roles-custom')
      return
    }
    // Redirect legacy Appearance sidebar/toolbar/window rows to Layout and General.
    if (active === 'appearance' && (asked.startsWith('sidebar-') || asked.startsWith('toolbar-'))) {
      openSettingsRow('layout', null, asked)
      return
    }
    if (active === 'appearance' && asked === 'always-on-top') {
      openSettingsRow('general', null, asked)
      return
    }
    // Redirect legacy Conversation prompt-cache rows to Notifications.
    if (
      active === 'conversation' &&
      (asked === 'prompt-cache-drop-notice' || asked === 'prompt-cache-expiry-notice')
    ) {
      openSettingsRow('notifications', null, asked)
      return
    }
    // Redirect legacy Agents session-title and conversation-helper rows to Conversation.
    if (
      active === 'agents' &&
      (asked === 'session-titles' ||
        asked === 'session-title-constraints' ||
        asked === 'localize-upstream-titles' ||
        asked === 'prompt-suggestions' ||
        asked === 'thinking-translation-model')
    ) {
      openSettingsRow('conversation', null, asked)
      return
    }
    // Redirect legacy Usage indicators row to Conversation.
    if (active === 'storage' && asked === 'indicators') {
      openSettingsRow('conversation', null, asked)
      return
    }
    // Redirect legacy Terminal font rows to Appearance › Text.
    if (active === 'devtools' && (asked === 'font-family' || asked === 'font-size')) {
      openSettingsRow('appearance', null, asked)
      return
    }
    // Redirect legacy Computers relay-nodes row to Remote control › Relay.
    if (active === 'hosts' && asked === 'relay-nodes') {
      openSettingsRow('remote', null, asked)
      return
    }
    // Redirect legacy General tray-icon row to Appearance › Menu bar icon.
    if (active === 'general' && asked === 'tray-icon') {
      openSettingsRow('appearance', null, asked)
      return
    }
    // Redirect legacy Browser / Permissions site & always-allow rows into Always allow sub-pages.
    if (
      (active === 'browser' || (active === 'permissions' && item === null)) &&
      (asked === 'allowed-sites' || asked === 'remembered-sites')
    ) {
      openSettingsRow('permissions', 'always-allow-sites', asked)
      return
    }
    if (active === 'permissions' && item === null && asked === 'allowed-devices') {
      openSettingsRow('permissions', 'always-allow-devices', asked)
      return
    }
    if (active === 'permissions' && item === null && asked === 'project-config-permissions') {
      openSettingsRow('permissions', 'always-allow-project-config', asked)
      return
    }
    // Redirect legacy lists that are now behind an Always allow row.
    if (active === 'permissions' && item === null && asked === 'no-allowed-apps') {
      openSettingsRow('permissions', null, 'always-allow-apps')
      return
    }
    if (active === 'permissions' && item === null && asked === 'page-permissions') {
      openSettingsRow('permissions', null, 'always-allow-artifacts')
      return
    }
    // Redirect legacy Browser proxy row to Advanced > Network.
    if (active === 'browser' && asked === 'proxy') {
      openSettingsRow('advanced', null, 'browser-proxy')
      return
    }
    // Custom model IDs are set on each agent's page, so a link that names no agent opens the first.
    if (
      asked === 'workflow-custom-models' &&
      (active === 'workflows' || (active === 'agents' && item === null))
    ) {
      const { order, byId } = scope.useAgentsStore.getState()
      const first = sortAgentsForSettingsList(usableAgents(order, byId)).find(
        (agent) => agent.id !== 'fake-agent',
      )
      if (first) {
        openSettingsRow('agents', first.id, asked)
        return
      }
    }
    useViewStore.setState((s) => ({ settings: { ...s.settings, row: null } }))
  }, [asked, active, item, scope])

  // Every page, and the results, start at the top; a search result starts at its row, and the
  // list, back from an item's page, at that item, which takes the focus.
  useLayoutEffect(() => {
    const view = scroller.current
    const left = lastItem.current
    lastItem.current = item
    const shown = lastShown.current
    const moved = shown.active !== active || shown.item !== item || shown.searching !== searching
    lastShown.current = { active, item, searching }
    if (!view) return
    const row = jump ? view.querySelector<HTMLElement>(`[data-setting-row="${jump}"]`) : null
    const found =
      left && !item && !searching
        ? view.querySelector<HTMLElement>(`[data-item-row="${left}"]`)
        : null
    if (row) {
      row.scrollIntoView({
        block: 'center',
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      })
      setFlash(jump)
      setJump(null)
    } else if (found) {
      found.scrollIntoView({ block: 'center' })
      found.focus({ preventScroll: true })
    } else if (moved && !jump) {
      view.scrollTop = 0
    }
  }, [active, item, searching, jump, scope.hostId, waiting, page])

  useEffect(() => {
    if (!flash) return
    const timer = setTimeout(() => setFlash(null), FLASH_MS)
    return () => clearTimeout(timer)
  }, [flash])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isShortcutRecordingActive()) return
      if (isMod(event) && !event.shiftKey && event.key.toLowerCase() === 'f') {
        // A dialog or menu over Settings keeps the focus: the search lies under it.
        if (popupOpen()) return
        event.preventDefault()
        search.current?.focus()
        search.current?.select()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const home = page === null && item !== ALL_SETTINGS && item !== CHANGED_SETTINGS
  const hostPicker = picker ? <HostPicker hostId={scope.hostId} /> : null
  const results = searching && (
    <SearchResults
      query={needle}
      hits={hits}
      count={hitCount}
      spoken={spoken}
      scope={scope}
      onGo={go}
      onAsk={() => void askAgent(needle, scope)}
    />
  )
  const body =
    page === null ? (
      item === ALL_SETTINGS ? (
        <AllSettings groups={arranged} onChoose={choose} />
      ) : item === CHANGED_SETTINGS ? (
        <ChangedSettings sections={sections} scope={scope} />
      ) : (
        <SettingsHome sections={sections} scope={scope} picker={hostPicker} onChoose={choose} />
      )
    ) : item && page.itemPage ? (
      waiting ? (
        <SettingsSkeleton />
      ) : unread !== null ? (
        <SettingsUnread hostId={scope.hostId!} error={unread} />
      ) : (
        page.itemPage(item)
      )
    ) : (
      <section aria-labelledby={`settings-${page.id}`}>
        {page.hero ?? <PageHeader id={`settings-${page.id}`} title={page.title} />}
        {hostPage && hostPicker}
        {waiting ? (
          <SettingsSkeleton />
        ) : unread !== null ? (
          <SettingsUnread hostId={scope.hostId!} error={unread} />
        ) : (
          <SectionRows section={page} led={led?.page === page.id ? led.row : null} />
        )}
        {!waiting && unread === null && page.footer}
      </section>
    )

  return (
    <>
      <header data-kettu-region="settings-nav" className="kettu-settings__top">
        {home && !searching ? (
          <h2 id={titleId} className="kettu-settings__title">
            {t('page.title')}
          </h2>
        ) : (
          <button
            type="button"
            id={titleId}
            className="kettu-settings__home"
            // On a phone the pages' own ways back are hidden, so this one takes one step.
            onClick={() => {
              if (searching) setQuery('')
              else if (phone) settingsBack()
              else openSettings()
            }}
          >
            <Icon icon={ArrowLeft01Icon} size={16} />
            {phone && item && page ? page.title : t('page.title')}
          </button>
        )}
        <SettingsSearch
          value={query}
          onChange={setQuery}
          inputRef={search}
          onEnter={() => {
            if (searching && (hitCount === 0 || spoken)) void askAgent(needle, scope)
          }}
        />
        <button
          type="button"
          className="ui-as-icon-btn"
          aria-label={t('page.close')}
          onClick={closeSettings}
        >
          <Icon icon={Cancel01Icon} size={16} />
        </button>
      </header>
      <div ref={scroller} data-kettu-region="settings-body" className="kettu-settings__page">
        <FlashContext.Provider value={flash}>
          {/* A client's section shows this computer's own, whichever host the picker chose. */}
          <HostScopeContext.Provider value={hostPage ? scope : LOCAL_SCOPE}>
            <AgentMarkHost.Provider value={hostPage ? scope.hostId : null}>
              <div
                key={`${page?.id ?? ''}/${item ?? ''}` + (hostPage ? `@${scope.hostId ?? ''}` : '')}
                className="ui-as-page ui-sg ui-ss ui-sm ui-spf kettu-settings__body"
                data-section={!searching && !item && page ? page.id : undefined}
              >
                {results}
                {/* The page stays mounted while the results show, so an unsaved draft survives. */}
                {(!searching || page !== null) && <div hidden={searching}>{body}</div>}
              </div>
            </AgentMarkHost.Provider>
          </HostScopeContext.Provider>
        </FlashContext.Provider>
      </div>
    </>
  )
}

/** A page's first rows, and the rest under More, open once something led to one of them. */
function SectionRows({ section, led }: { section: SectionDef; led: string | null }) {
  const { t } = useTranslation('settings')
  const { first, more } = splitRows(section, led)
  const inMore = led !== null && more.some((row) => row.id === led)
  const [open, setOpen] = useState(inMore)
  const shown = open || inMore
  return (
    <>
      <SectionBody section={{ ...section, rows: first }} />
      {more.length > 0 && (
        <>
          <button
            type="button"
            className="kettu-settings__more"
            aria-expanded={shown}
            disabled={inMore}
            onClick={() => setOpen(!open)}
          >
            <Icon icon={ArrowRight01Icon} size={14} />
            {t('page.more')}
            <span className="k-num">{more.length}</span>
          </button>
          {shown && <SectionBody section={{ ...section, rows: more }} />}
        </>
      )}
    </>
  )
}

/** Rows in place of another host's settings until it sent them. */
function SettingsSkeleton() {
  return (
    <div className="k-groups" aria-hidden>
      <section className="k-group">
        <RowGroup>
          {[0, 1, 2].map((row) => (
            <RowFrame
              key={row}
              text={
                <RowText
                  name={<Skel className="h-3.5 w-36" />}
                  description={<Skel className="mt-1.5 w-60" />}
                />
              }
            >
              <Skel shape="switch" />
            </RowFrame>
          ))}
        </RowGroup>
      </section>
    </div>
  )
}

/** In place of another host's settings when it did not send them: why, and trying again. */
function SettingsUnread({ hostId, error }: { hostId: string; error: string }) {
  const { t } = useTranslation(['settings', 'common'])
  const [busy, setBusy] = useState(false)
  const name = useOtherHost(hostId)?.name ?? ''
  const retry = () => {
    setBusy(true)
    void retryHostScope(hostId).finally(() => setBusy(false))
  }
  return (
    <Notice
      variant="error"
      title={t('page.hostUnread', { name })}
      action={
        <SetButton size="sm" loading={busy} onClick={retry}>
          {t('common:actions.retry')}
        </SetButton>
      }
    >
      {error}
    </Notice>
  )
}

function SettingsSearch({
  value,
  onChange,
  inputRef,
  onEnter,
}: {
  value: string
  onChange: (value: string) => void
  inputRef: RefObject<HTMLInputElement | null>
  onEnter: () => void
}) {
  const { t } = useTranslation('settings')
  return (
    <label className="kettu-settings__search">
      <Icon icon={Search01Icon} size={14} />
      <input
        ref={inputRef}
        value={value}
        placeholder={t('page.search')}
        aria-label={t('page.search')}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return
          if (event.key === 'Enter') return onEnter()
          // Esc clears the search, then steps back as it does on the page.
          if (event.key !== 'Escape') return
          event.stopPropagation()
          if (value) onChange('')
          else settingsBack()
        }}
      />
      {value ? (
        <button
          type="button"
          aria-label={t('page.clearSearch')}
          className="kettu-settings__clear"
          onClick={() => {
            onChange('')
            inputRef.current?.focus()
          }}
        >
          <Icon icon={Cancel01Icon} size={10} />
        </button>
      ) : (
        <kbd aria-hidden>{formatShortcut('Mod+F')}</kbd>
      )}
    </label>
  )
}

/** The kinds of row a result changes right there; the others lead to their page. */
const LIVE = new Set(['switch', 'choice', 'number'])

function isLive(row: RowDef): boolean {
  return !row.open && !row.searchOnly && LIVE.has(CATALOG[row.setting].kind)
}

function SearchResults({
  query,
  hits,
  count,
  spoken,
  scope,
  onGo,
  onAsk,
}: {
  query: string
  hits: SectionDef[]
  count: number
  /** The rows are those a sentence names, so the agent comes first. */
  spoken: boolean
  scope: HostScope
  onGo: (section: SectionDef, row: RowDef) => void
  onAsk: () => void
}) {
  const { t } = useTranslation('settings')
  const toolsOff = scope.useSettingsStore((s) => lacksSettingsTools(s.settings))
  const ask = (
    <div className="ui-sg-card kettu-settings__ask">
      <button type="button" className="ui-sg-row k-item k-result" onClick={onAsk}>
        <Icon icon={AiMagicIcon} size={18} />
        <RowText
          name={t('ask.title', { query })}
          description={t(toolsOff ? 'ask.lineOff' : 'ask.line')}
        />
        <span className="k-chevron">
          <Icon icon={ArrowRight01Icon} size={14} />
        </span>
      </button>
    </div>
  )
  return (
    <>
      <PageHeader id="settings-results" title={t('page.results')}>
        {spoken
          ? t(count > 0 ? 'page.named' : 'page.noMatch', { query })
          : t('page.resultsLine', { query, count })}
      </PageHeader>
      {(count === 0 || spoken) && ask}
      <div className="k-groups">
        {hits.map((section) => {
          if (section.rows.length === 0) return null
          const onHost = HOST_SECTIONS.has(section.id)
          return (
            <HostScopeContext.Provider key={section.id} value={onHost ? scope : LOCAL_SCOPE}>
              <section aria-label={section.title} className="k-group">
                <GroupLabel
                  group={{ id: section.id, label: section.title, count: section.rows.length }}
                />
                <div ref={attachCardGlide} className="ui-sg-card">
                  {section.rows.map((row) =>
                    isLive(row) ? (
                      <LaidRow key={row.id} row={row} />
                    ) : (
                      <div key={row.id} className="k-row">
                        <button
                          type="button"
                          onClick={() => onGo(section, row)}
                          className="ui-sg-row k-item k-result"
                        >
                          <span className="k-hit" aria-hidden />
                          <ResultText row={row} query={query} />
                          <span className="k-chevron">
                            <Icon icon={ArrowRight01Icon} size={14} />
                          </span>
                        </button>
                      </div>
                    ),
                  )}
                </div>
              </section>
            </HostScopeContext.Provider>
          )
        })}
      </div>
      {count > 0 && !spoken && ask}
    </>
  )
}

function ResultText({ row, query }: { row: RowDef; query: string }) {
  const { name, description } = rowText(row)
  return (
    <span className="ui-sg-label">
      <b>
        <Marked text={name} query={query} />
      </b>
      {description && (
        <small className="k-clamp">
          <Marked text={excerpt(description, query)} query={query} />
        </small>
      )}
    </span>
  )
}

function Marked({ text, query }: { text: string; query: string }) {
  return highlight(text, query).map((part, i) =>
    part.match ? (
      <mark key={i} className="k-hl">
        {part.text}
      </mark>
    ) : (
      <Fragment key={i}>{part.text}</Fragment>
    ),
  )
}
