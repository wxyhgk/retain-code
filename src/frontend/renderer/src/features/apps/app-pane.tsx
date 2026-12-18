// An app in a tab of the side panel, beside the conversation that makes or changes it.

import { useState } from 'react'
import { RefreshIcon, SquareArrowExpand01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Glyph } from '@renderer/features/shell/glyph'
import { PaneBody, PaneContext, PanelButton } from '@renderer/features/shell/panel-button'
import { useHostApps } from '@renderer/stores/apps'
import { appTabId, openApp, shownDoc, useViewStore } from '@renderer/stores/view'
import { AppBody } from './app-body'
import { AppMenuButton } from './app-menu-button'
import { useAppActions } from './app-menu'
import { openAppDialog } from './dialogs-store'
import { ErrorBadge, StateMark } from './state-mark'
import './apps.css'

export default function AppPane({ panel }: { panel: string }) {
  const tab = useViewStore((s) => shownDoc(s, panel))
  if (tab?.kind !== 'app') return null
  return <AppTab key={appTabId(tab.hostId, tab.appId)} hostId={tab.hostId} appId={tab.appId} />
}

function AppTab({ hostId, appId }: { hostId: string | null; appId: string }) {
  const { t } = useTranslation('apps')
  const own = useHostApps(hostId)
  const app = own?.list?.find((other) => other.id === appId) ?? null
  const [reloadSeq, setReloadSeq] = useState(0)
  const reload = () => setReloadSeq((n) => n + 1)
  const actions = useAppActions(hostId, app, reload)
  return (
    <PaneBody>
      <PaneContext
        tools={
          app && (
            <>
              <ErrorBadge
                app={app}
                onOpen={() => openAppDialog({ kind: 'errors', hostId, appId })}
              />
              <PanelButton label={t('open.reload')} onClick={reload}>
                <Glyph icon={RefreshIcon} size={14} />
              </PanelButton>
              <PanelButton label={t('open.openPage')} onClick={() => openApp(hostId, appId)}>
                <Glyph icon={SquareArrowExpand01Icon} size={14} />
              </PanelButton>
              <AppMenuButton hostId={hostId} app={app} actions={actions} />
            </>
          )
        }
      >
        {app && (
          <span className="kp-ctx__place">
            <b>{app.manifest.name}</b>
            <StateMark app={app} />
          </span>
        )}
      </PaneContext>
      <div className="k-app-page__body">
        <AppBody hostId={hostId} own={own} app={app} actions={actions} reloadSeq={reloadSeq} />
      </div>
    </PaneBody>
  )
}
