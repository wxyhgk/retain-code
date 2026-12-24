// The Apps page: where a new app starts, then every app made in Kettu as a card.

import { useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { AppSummary } from '@shared/mini-apps'
import { SearchField, SectionHead } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Cells } from '@renderer/components/ui/cells'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Notice, SettingsStyles } from '@renderer/features/routines/kit'
import { AwayContent, WindowHostAway } from '@renderer/features/shell/window-host-away'
import { Glyph } from '@renderer/features/shell/glyph'
import { PAGE_TITLE, PageHead } from '@renderer/features/shell/top-bar'
import { shortAgo } from '@renderer/lib/format'
import { loadApps, useWindowApps } from '@renderer/stores/apps'
import { openApp } from '@renderer/stores/view'
import { useHostName, useNamesHosts, useWindowHostAway } from '@renderer/stores/window-host'
import { Alert02Icon } from '@hugeicons/core-free-icons'
import { AppTile } from './app-icon'
import { AppMenuButton } from './app-menu-button'
import { useAppActions } from './app-menu'
import { openAppDialog } from './dialogs-store'
import { Maker } from './maker'
import { ErrorBadge, StateMark } from './state-mark'
import './apps.css'

export default function AppsPage() {
  const { t } = useTranslation('apps')
  const { hosts, apps, loaded, failed, old } = useWindowApps()
  const away = useWindowHostAway() !== null
  const hostName = useHostName()
  const namesHosts = useNamesHosts()
  const [query, setQuery] = useState('')
  const words = query.trim().toLocaleLowerCase()
  const shown = useMemo(
    () =>
      apps.filter(({ hostId, app }) =>
        [app.manifest.name, app.manifest.description ?? '', namesHosts ? hostName(hostId) : '']
          .join('\n')
          .toLocaleLowerCase()
          .includes(words),
      ),
    [apps, words, namesHosts, hostName],
  )
  const makeOn = useMemo(() => hosts.filter((hostId) => !old.includes(hostId)), [hosts, old])
  const first = loaded && !away && apps.length === 0 && failed.length === 0 && makeOn.length > 0

  return (
    <div className="k-apps-shell">
      <SettingsStyles />
      <PageHead page="apps" title={t('page.title')} />
      <div className="k-scroll">
        <div className="ui-as-page k-apps">
          <h1 className={PAGE_TITLE}>{t('page.title')}</h1>
          <p className="ui-as-page-sub">{t('page.description')}</p>
          <div className="k-apps__notices">
            <WindowHostAway read={apps.length > 0} />
            {!away &&
              failed.map(({ hostId, error }) => (
                <Notice
                  key={hostId ?? ''}
                  tone="red"
                  mark={<Glyph icon={Alert02Icon} />}
                  title={
                    namesHosts ? t('page.failedOn', { host: hostName(hostId) }) : t('page.failed')
                  }
                  action={
                    <Button variant="secondary" onClick={() => void loadApps(hostId)}>
                      {t('page.retry')}
                    </Button>
                  }
                >
                  {error}
                </Notice>
              ))}
            {old.map((hostId) => (
              <Notice key={hostId ?? ''} tone="amber" mark={<Glyph icon={Alert02Icon} />}>
                {hostId === null ? t('page.oldHere') : t('page.old', { host: hostName(hostId) })}
              </Notice>
            ))}
          </div>
          <AwayContent away={away}>
            {makeOn.length > 0 && <Maker hosts={makeOn} first={first} />}
            {!loaded && !away && (
              <div className="k-apps__grid" role="status" aria-label={t('page.loading')}>
                {[0, 1, 2].map((n) => (
                  <Skeleton key={n} className="k-app-card-pending" />
                ))}
              </div>
            )}
            {apps.length > 0 && (
              <>
                <SectionHead
                  title={t('page.count')}
                  count={shown.length}
                  right={
                    <SearchField
                      placeholder={t('page.search')}
                      width={200}
                      value={query}
                      onChange={setQuery}
                    />
                  }
                />
                {shown.length > 0 ? (
                  <ul className="k-apps__grid">
                    {shown.map(({ hostId, app }) => (
                      <AppCard
                        key={`${hostId ?? ''}/${app.id}`}
                        hostId={hostId}
                        app={app}
                        host={namesHosts ? hostName(hostId) : null}
                      />
                    ))}
                  </ul>
                ) : (
                  <div className="k-apps__none">
                    <b>{t('page.none', { query: query.trim() })}</b>
                    <p>{t('page.noneHint')}</p>
                    <Button variant="secondary" onClick={() => setQuery('')}>
                      {t('page.clear')}
                    </Button>
                  </div>
                )}
              </>
            )}
          </AwayContent>
        </div>
      </div>
    </div>
  )
}

function AppCard({
  hostId,
  app,
  host,
}: {
  hostId: string | null
  app: AppSummary
  /** The computer it is on, when there are several. */
  host: string | null
}) {
  const { t } = useTranslation('apps')
  const actions = useAppActions(hostId, app)
  const { name, description } = app.manifest
  const factsId = useId()
  const facts = [t(`kind.${app.kind}`), host, shortAgo(app.updatedAt)].filter(Boolean).join(' · ')
  return (
    <li className="k-app-card">
      <button
        type="button"
        className="k-app-card__open"
        aria-describedby={factsId}
        onClick={() => openApp(hostId, app.id)}
      >
        <AppTile app={app} />
        <span className="k-app-card__text">
          <b>{name}</b>
          {description && <small>{description}</small>}
        </span>
      </button>
      <Cells
        className="k-app-card__foot"
        center={
          <span id={factsId} className="k-app-card__facts">
            {facts}
          </span>
        }
        end={
          <>
            <ErrorBadge
              app={app}
              onOpen={() => openAppDialog({ kind: 'errors', hostId, appId: app.id })}
            />
            <StateMark app={app} />
          </>
        }
      />
      <span className="k-app-card__more">
        <AppMenuButton hostId={hostId} app={app} actions={actions} />
      </span>
    </li>
  )
}
