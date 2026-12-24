// One app filling the main area, under a bar with the way back, its errors and its menu.

import { NoDrag } from '@renderer/features/shell/no-drag'
import { useState } from 'react'
import { AiMagicIcon, ArrowLeft01Icon, RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/affect/button'
import { Glyph } from '@renderer/features/shell/glyph'
import { useNarrowWindow, usePhoneWindow } from '@renderer/features/shell/narrow'
import { PanelButton } from '@renderer/features/shell/panel-button'
import { TopBar } from '@renderer/features/shell/top-bar'
import { useHostApps } from '@renderer/stores/apps'
import { openApps } from '@renderer/stores/view'
import { useHostName, useNamesHosts } from '@renderer/stores/window-host'
import { AppBody } from './app-body'
import { AppIcon } from './app-icon'
import { AppMenuButton } from './app-menu-button'
import { useAppActions } from './app-menu'
import { openAppDialog } from './dialogs-store'
import { ErrorBadge, StateMark } from './state-mark'
import './apps.css'

export default function AppPage({ hostId, appId }: { hostId: string | null; appId: string }) {
  const { t } = useTranslation('apps')
  const own = useHostApps(hostId)
  const app = own?.list?.find((other) => other.id === appId) ?? null
  const [reloadSeq, setReloadSeq] = useState(0)
  const reload = () => setReloadSeq((n) => n + 1)
  const actions = useAppActions(hostId, app, reload)
  const hostName = useHostName()
  const namesHosts = useNamesHosts()
  const narrow = useNarrowWindow()
  const phone = usePhoneWindow()
  const tight = narrow || phone
  return (
    <div className="k-app-page">
      <TopBar className="k-app-bar">
        {/* A phone's corner has Back already. */}
        {!phone && (
          <NoDrag className="k-app-bar__lead">
            <PanelButton label={t('open.back')} onClick={openApps}>
              <Glyph icon={ArrowLeft01Icon} size={16} />
            </PanelButton>
          </NoDrag>
        )}
        {app && (
          <>
            <AppIcon app={app} size={18} />
            <h1 className="k-app-bar__name" title={app.manifest.name}>
              {app.manifest.name}
            </h1>
            {namesHosts && !tight && <span className="k-app-bar__host">{hostName(hostId)}</span>}
            {!tight && <StateMark app={app} />}
            <span className="k-app-bar__gap" />
            <NoDrag className="k-app-bar__tools">
              <ErrorBadge
                app={app}
                onOpen={() => openAppDialog({ kind: 'errors', hostId, appId })}
              />
              <PanelButton label={t('open.reload')} onClick={reload}>
                <Glyph icon={RefreshIcon} size={15} />
              </PanelButton>
              {!tight && (
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<Glyph icon={AiMagicIcon} size={14} />}
                  loading={actions.busy}
                  onClick={actions.change}
                >
                  {t('open.change')}
                </Button>
              )}
              <AppMenuButton hostId={hostId} app={app} actions={actions} />
            </NoDrag>
          </>
        )}
      </TopBar>
      <div className="k-app-page__body">
        <AppBody hostId={hostId} own={own} app={app} actions={actions} reloadSeq={reloadSeq} />
      </div>
    </div>
  )
}
