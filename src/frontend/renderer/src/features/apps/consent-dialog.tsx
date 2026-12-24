// What an app asks to use, asked by Kettu outside the app's frame, where its page can neither
// draw over the question nor answer it.

import { useEffect, useMemo, useState } from 'react'
import {
  AiMagicIcon,
  Folder01Icon,
  Globe02Icon,
  ComputerTerminal01Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { nextAsk, type AppAsk, type ShownApp } from '@shared/app-ask'
import { useTranslation } from 'react-i18next'
import { snippet } from '@shared/artifact-runtime/page-messages'
import type { AppPermission } from '@shared/mini-apps'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Button } from '@renderer/components/ui/button'
import { toast } from '@renderer/components/ui/toast'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage } from '@renderer/lib/host'
import { useAppsStore } from '@renderer/stores/apps'
import { shownDoc, shownPanel, useViewStore } from '@renderer/stores/view'
import { useHostName } from '@renderer/stores/window-host'
import { answerAsk, useAskedPermission } from './consent'

export const PERMISSION_ICON: Record<AppPermission, IconSvgElement> = {
  'files.read': Folder01Icon,
  'files.write': Folder01Icon,
  run: ComputerTerminal01Icon,
  network: Globe02Icon,
  sample: AiMagicIcon,
}

/** A page that times its request to a click the user is making gets no answer from that click. */
const ALLOW_AFTER_MS = 700
const NAME_CHARS = 60

/** The apps on screen in this window: the one filling it and the one its side panel shows. */
function useShownApps(): ShownApp[] {
  const main = useViewStore((s) => s.main)
  const side = useViewStore((s) => shownDoc(s, shownPanel(s)))
  return useMemo(() => {
    const shown: ShownApp[] = main.kind === 'app' ? [main] : []
    if (side?.kind === 'app') shown.push(side)
    return shown
  }, [main, side])
}

const askKey = (ask: AppAsk | null): string | null =>
  ask && `${ask.hostId ?? ''}/${ask.app.id}/${ask.permission}`

export function AppConsentDialog() {
  const { t } = useTranslation('apps')
  const shown = useShownApps()
  const byHost = useAppsStore((s) => s.byHost)
  const asked = useAskedPermission((s) => s.asked)
  const hostName = useHostName()
  const ask = nextAsk(shown, byHost, asked)
  const key = askKey(ask)
  const [busy, setBusy] = useState(false)
  const [settled, setSettled] = useState<string | null>(null)

  useEffect(() => {
    if (key === null) return
    const timer = setTimeout(() => setSettled(key), ALLOW_AFTER_MS)
    return () => {
      clearTimeout(timer)
      setSettled(null)
    }
  }, [key])

  const answer = (allow: boolean): void => {
    if (!ask || busy || (allow && settled !== key)) return
    setBusy(true)
    answerAsk(ask, allow)
      .catch((error: unknown) =>
        toast(t('consent.failed', { error: errorMessage(error) }), undefined, { tone: 'warning' }),
      )
      .finally(() => setBusy(false))
  }

  const values = ask && {
    // The app names itself, so its name is one short line and always in quotes.
    name: snippet(ask.app.manifest.name, NAME_CHARS),
    host: hostName(ask.hostId),
  }
  const dev = ask?.permission === 'run' ? ask.app.manifest.dev : undefined
  const commands = [dev?.build?.command, dev?.command, dev?.backend?.command].filter(
    (command) => command !== undefined,
  )
  return (
    <AlertDialog
      protected
      surface="permission"
      open={ask !== null}
      onOpenChange={(open) => !open && answer(false)}
    >
      <AlertDialogContent>
        {ask && values && (
          <>
            <AlertDialogHeader>
              <AlertDialogMedia>
                <Glyph icon={PERMISSION_ICON[ask.permission]} />
              </AlertDialogMedia>
              <AlertDialogTitle>{t(`consent.${ask.permission}.title`, values)}</AlertDialogTitle>
              <AlertDialogDescription>
                {t(`consent.${ask.permission}.body`, values)}
              </AlertDialogDescription>
            </AlertDialogHeader>
            {commands.length > 0 && (
              <div className="grid min-w-0 gap-1.5 text-hint text-(--shell-muted)">
                <span>{t('consent.command')}</span>
                {commands.map((command) => (
                  <code
                    key={command.join(' ')}
                    className="max-h-24 overflow-y-auto rounded-md bg-subtle px-2 py-1.5 font-mono text-xs break-all text-primary"
                  >
                    {command.join(' ')}
                  </code>
                ))}
              </div>
            )}
            <p className="text-hint text-(--shell-muted)">{t('consent.later')}</p>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>{t('consent.deny')}</AlertDialogCancel>
              <Button size="dialog" disabled={busy || settled !== key} onClick={() => answer(true)}>
                {t('consent.allow')}
              </Button>
            </AlertDialogFooter>
          </>
        )}
      </AlertDialogContent>
    </AlertDialog>
  )
}
