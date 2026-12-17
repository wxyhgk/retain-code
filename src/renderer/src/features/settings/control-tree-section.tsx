// Settings > Control tree: which parts of Kettu agents see, what the user allowed for a while, and the
// record of what agents did with it.

import { useState } from 'react'
import { RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type {
  ControlAuditRecord,
  ControlGrant,
  ControlRoot,
  ControlTreeState,
} from '@shared/control-tree'
import { Icon } from '@renderer/components/affect/app-shell'
import { longAgo, shortDuration } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useNow } from '@renderer/lib/use-now'
import { controlRequest } from '@renderer/stores/control-tree'
import { useHostScope } from '@renderer/stores/host-scope'
import { useOtherHosts } from '@renderer/stores/hosts'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { ControlError, Pill, SetButton, SettingSwitch } from './controls'
import { EmptyCard, Notice, PendingCard, RowLine, RowShell, RowText } from './rows'
import type { TreeData } from './use-control-tree'
import './control-tree.css'

export function PartSwitch({
  root,
  enabled,
  onState,
}: {
  root: ControlRoot
  enabled: boolean
  onState: (state: ControlTreeState) => void
}) {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={t(`controlTree.roots.${root}.name`)}
        checked={enabled}
        disabled={busy}
        onChange={(next) => {
          setBusy(true)
          setError(null)
          controlRequest(hostId, 'controlTree.setRoot', { root, enabled: next })
            .then(onState, (reason: unknown) => setError(errorMessage(reason)))
            .finally(() => setBusy(false))
        }}
      />
    </>
  )
}

/** Ends one grant, or with none given all of them. */
export function EndGrant({ grant }: { grant: ControlGrant | null }) {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  return (
    <>
      <ControlError error={error} />
      <SetButton
        loading={busy}
        onClick={() => {
          setBusy(true)
          setError(null)
          // The host says the grants changed, which reads them again.
          controlRequest(hostId, 'controlTree.endGrant', grant ? { id: grant.id } : {})
            .catch((reason: unknown) => setError(errorMessage(reason)))
            .finally(() => setBusy(false))
        }}
      >
        {t(grant ? 'controlTree.grants.end' : 'controlTree.grants.endAll')}
      </SetButton>
    </>
  )
}

/** A session by its title, or a paired computer by its name. */
function useWho(): (sessionId: string | undefined, computer: string | undefined) => string {
  const { t } = useTranslation('settings')
  const byId = useSessionsStore((s) => s.byId)
  const hosts = useOtherHosts()
  return (sessionId, computer) => {
    if (computer) {
      return hosts.find((host) => host.id === computer)?.name ?? t('controlTree.otherComputer')
    }
    const session = sessionId ? byId[sessionId] : undefined
    return session ? sessionTitle(session) : t('controlTree.aSession')
  }
}

export function GrantList({ grants }: { grants: readonly ControlGrant[] }) {
  const { t } = useTranslation('settings')
  const now = useNow()
  const who = useWho()
  if (grants.length === 0) {
    return (
      <EmptyCard
        title={t('controlTree.grants.emptyTitle')}
        hint={t('controlTree.grants.emptyHint')}
      />
    )
  }
  return (
    <div className="ui-sg-card">
      {grants.map((grant) => (
        <RowShell key={grant.id}>
          <RowLine
            text={
              <RowText
                name={<code className="k-ct-path">{grant.prefix}</code>}
                description={t('controlTree.grants.line', {
                  who:
                    'session' in grant.for
                      ? who(grant.for.session, undefined)
                      : who(undefined, grant.for.computer),
                  left: shortDuration(Math.max(0, grant.expiresAt - now)),
                })}
              />
            }
          >
            <EndGrant grant={grant} />
          </RowLine>
        </RowShell>
      ))}
    </div>
  )
}

export function RecordList({
  records,
  more,
  loadMore,
}: {
  records: readonly ControlAuditRecord[]
  more: boolean
  loadMore: () => Promise<void>
}) {
  const { t } = useTranslation('settings')
  const now = useNow()
  const who = useWho()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (records.length === 0) {
    return (
      <EmptyCard
        title={t('controlTree.record.emptyTitle')}
        hint={t('controlTree.record.emptyHint')}
      />
    )
  }
  return (
    <>
      <div className="ui-sg-card">
        {records.map((record, i) => (
          <RowShell key={`${record.at}:${i}`}>
            <RowLine
              text={
                <RowText
                  name={
                    <>
                      <span className="k-ct-kind">{t(`controlTree.kinds.${record.kind}`)}</span>
                      <code className="k-ct-path">{record.path}</code>
                    </>
                  }
                  description={`${who(record.sessionId, record.computer)} · ${longAgo(record.at, now)}`}
                />
              }
            >
              {record.granted && <Pill>{t('controlTree.record.granted')}</Pill>}
              {record.outcome !== 'ok' && (
                <Pill tone="warning">{t(`controlTree.outcomes.${record.outcome}`)}</Pill>
              )}
            </RowLine>
          </RowShell>
        ))}
      </div>
      {more && (
        <div className="k-ct-more">
          <ControlError error={error} />
          <SetButton
            loading={busy}
            onClick={() => {
              setBusy(true)
              setError(null)
              loadMore()
                .catch((reason: unknown) => setError(errorMessage(reason)))
                .finally(() => setBusy(false))
            }}
          >
            {t('controlTree.record.more')}
          </SetButton>
        </div>
      )}
    </>
  )
}

/** In place of the groups while they are read, or when they could not be. */
export function ControlTreePending({ data }: { data: TreeData }) {
  const { t } = useTranslation('settings')
  if (data.unsupported) {
    return <EmptyCard title={t('controlTree.oldTitle')} hint={t('controlTree.oldHint')} />
  }
  if (data.error) {
    return (
      <Notice
        variant="error"
        className="k-pending"
        title={t('controlTree.loadFailed', { error: data.error })}
        action={
          <SetButton icon={<Icon icon={RefreshIcon} size={14} />} onClick={data.retry}>
            {t('controlTree.retry')}
          </SetButton>
        }
      />
    )
  }
  return <PendingCard label={t('controlTree.loading')} />
}
