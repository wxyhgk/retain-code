import { useEffect, useRef, useState } from 'react'
import {
  Cancel01Icon,
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  HierarchyFilesIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { CONTROL_GRANT_MINUTES, type ControlChange } from '@shared/control-tree'
import type { SettingsChangeEntry } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { PermissionRequest } from '@renderer/components/affect/permission-request'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { containsActiveElement } from '@renderer/lib/protected-surface'
import { emitAppEvent } from '@renderer/app/events'
import { host } from '@renderer/lib/host'
import { isMac } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { hostScope, LOCAL_SCOPE } from '@renderer/stores/host-scope'
import { revealWaiting } from './helpers'
import { useSessionHost } from './session-host'
import { useAnswering } from './use-answering'

/** A `settings_change` entry that came through the control tree. */
export type ControlEntry = SettingsChangeEntry & { control: ControlChange }

interface Props {
  sessionId: string
  entry: ControlEntry
  className?: string
}

/** Where "allow for a while" counts from a card: what is beside a value, or the action alone. */
function grantPrefix({ kind, path }: ControlChange): string {
  const parent = path.slice(0, path.lastIndexOf('/'))
  return kind === 'write' && parent.lastIndexOf('/') > 0 ? parent : path
}

/**
 * An agent's change or action through Kettu's control tree: the card shows the path and all of what
 * would be written, shaped and answered as a settings change's.
 */
export function ControlChangeCard({
  sessionId,
  entry,
  agentName,
  className,
}: Props & { agentName: string }) {
  const { t } = useTranslation('session')
  const { answering, error, away, send } = useAnswering(sessionId, undefined, true)
  const { hostId, name } = useSessionHost(sessionId)
  const card = useRef<HTMLDivElement>(null)
  const [working, setWorking] = useState(false)
  const { control } = entry
  const item = entry.items[0]
  const minutes = CONTROL_GRANT_MINUTES[0]
  const prefix = grantPrefix(control)

  useEffect(() => {
    revealWaiting(card.current)
  }, [])

  const answer = async (decision: 'change' | 'keep', allowFor = false): Promise<void> => {
    if (away || answering !== null || working) return
    const focused = containsActiveElement(card.current)
    const sent = await send(decision, async () => {
      if (allowFor) {
        const scope = hostId === null ? LOCAL_SCOPE : hostScope(hostId)
        await scope.request('controlTree.grant', { prefix, for: { session: sessionId }, minutes })
      }
      await host('settings.answerChange', { sessionId, entryId: entry.id, decision })
    })
    if (sent && decision === 'change') setWorking(true)
    if (sent && focused) emitAppEvent({ kind: 'focus-composer' })
  }

  const who =
    name !== null
      ? t('controlChange.whoOther', { agent: agentName, computer: name })
      : isMac
        ? t('controlChange.whoMac', { agent: agentName })
        : t('controlChange.whoComputer', { agent: agentName })
  const title = t(`controlChange.title_${control.kind}`)

  return (
    <div ref={card} data-entry-id={entry.id} className={cn('min-w-0', className)}>
      <ProtectedSurface surface="permission" scope="thread" elevated>
        <PermissionRequest
          className="ks-permission ks-settings-card"
          agent={{ name: agentName, avatar: <Icon icon={HierarchyFilesIcon} size={16} /> }}
          action={title}
          target={who}
          risk="risky"
          scopes={['once']}
          decision={null}
          onDecisionChange={(next) => {
            if (next) void answer(next.allow ? 'change' : 'keep')
          }}
          revocable={false}
          disabled={answering !== null || working || away}
          actions={
            control.grantable && (
              <button
                type="button"
                className="ui-prc__btn ks-permission__other ks-settings-card__view"
                disabled={answering !== null || working || away}
                onClick={() => void answer('change', true)}
              >
                {t('controlChange.allowFor', { prefix, minutes })}
              </button>
            )
          }
          labels={{
            title: () => <b>{title}</b>,
            risk: () => t('status.needsApproval'),
            allow: () => (
              <>
                <Icon icon={Tick02Icon} size={14} />
                {working ? t('controlChange.working') : t(`controlChange.allow_${control.kind}`)}
              </>
            ),
            deny: (
              <>
                <Icon icon={Cancel01Icon} size={14} />
                {t('controlChange.deny')}
              </>
            ),
          }}
        >
          <div
            className="ks-settings-rows ks-control-change"
            role="group"
            aria-label={t('controlChange.rows')}
            data-selectable=""
          >
            <dl className="kbh-facts">
              <dt>{t('controlChange.path')}</dt>
              <dd className="kbh-facts__block">
                <code>{control.path}</code>
                {control.description && <span>{control.description}</span>}
              </dd>
              {control.kind === 'write' && (
                <>
                  <dt>{t('controlChange.from')}</dt>
                  <dd className="kbh-facts__block">
                    <pre>{item?.from.text}</pre>
                  </dd>
                </>
              )}
              <dt>{t(control.kind === 'write' ? 'controlChange.to' : 'controlChange.input')}</dt>
              <dd className="kbh-facts__block">
                <pre>{item?.to.text}</pre>
              </dd>
            </dl>
          </div>
        </PermissionRequest>
        {error && (
          <p role="alert" className="ks-card-error">
            {error}
          </p>
        )}
      </ProtectedSurface>
    </div>
  )
}

/** What came of it, as one muted line. It has no undo: an action may have none. */
export function ControlChangeLine({ sessionId, entry, className }: Props) {
  const { t } = useTranslation('session')
  const { name } = useSessionHost(sessionId)
  const outcome = entry.outcome!
  const done = outcome.kind === 'changed'
  const item = entry.items[0]
  const { kind, path } = entry.control
  const notes = [
    name,
    done && !entry.asked ? t('controlChange.granted') : null,
    entry.device ? t('settingsChange.answeredOn', { device: entry.device.name }) : null,
    outcome.kind === 'expired' ? t('settingsChange.noAnswer') : null,
    outcome.kind === 'failed' ? outcome.message : null,
  ].filter((note): note is string => !!note)
  return (
    <div data-entry-id={entry.id} className={cn('min-w-0', className)}>
      <div className="ks-settings-line">
        <HugeiconsIcon
          icon={done ? CheckmarkCircle02Icon : CancelCircleIcon}
          strokeWidth={1.9}
          aria-hidden
          className={cn('size-3.5 shrink-0', done && 'ks-settings-line__done')}
        />
        <span className="min-w-0 truncate">
          <Trans
            t={t}
            i18nKey={`controlChange.${done ? 'done' : 'notDone'}_${kind}`}
            values={{ path, from: item?.from.text, to: item?.to.text }}
            components={{ b: <b /> }}
          />
        </span>
        {notes.map((note) => (
          <span key={note} className="ks-settings-line__note">
            · {note}
          </span>
        ))}
      </div>
    </div>
  )
}
