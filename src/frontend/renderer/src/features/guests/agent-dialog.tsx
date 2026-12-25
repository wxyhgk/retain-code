// How someone's own coding agent joins a share: one command for the terminal, which fetches the
// program from this very host, asks for the password there and names the program to the agent.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AGENT_KINDS, AGENT_NAMES, agentSetup, type AgentKind } from '@shared/share-agent'
import { CommandLine } from '@renderer/components/command-line'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Tabs, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { guestSeat } from '@renderer/lib/guest'
import { isWindows } from '@renderer/lib/platform'
import { setAgentDialog, useAgentDialogStore } from '@renderer/stores/agent-dialog'

/** The guest's own, with the invitation this page was opened by. */
export function OwnAgentDialog() {
  const open = useAgentDialogStore((s) => s.open)
  return (
    <AgentDialog
      link={location.href}
      owner={guestSeat()?.name}
      open={open}
      onOpenChange={setAgentDialog}
    />
  )
}

export function AgentDialog({
  link,
  owner,
  open,
  onOpenChange,
}: {
  link: string
  /** Whose agent it is, for its name; without one the terminal asks for the name. */
  owner?: string
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation('share')
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="form">
        <DialogHeader>
          <DialogTitle>{t('agent.title')}</DialogTitle>
          <DialogDescription>{t('agent.may')}</DialogDescription>
        </DialogHeader>
        <Setup link={link} owner={owner} />
      </DialogContent>
    </Dialog>
  )
}

function Setup({ link, owner }: { link: string; owner: string | undefined }) {
  const { t } = useTranslation('share')
  const [kind, setKind] = useState<AgentKind>('claude')
  const [windows, setWindows] = useState(isWindows)
  const label = (item: AgentKind): string =>
    item === 'agent' ? t('agent.other') : AGENT_NAMES[item]
  const setup = agentSetup({
    link,
    kind,
    windows,
    ...(owner && {
      name:
        kind === 'agent'
          ? t('agent.nameOfOther', { name: owner })
          : t('agent.nameOf', { name: owner, agent: AGENT_NAMES[kind] }),
    }),
  })
  if (!setup) return <p className="text-ui text-danger">{t('guest.badLink')}</p>
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <Tabs value={kind} onValueChange={(next) => setKind(next as AgentKind)}>
          <TabsList aria-label={t('agent.which')}>
            {AGENT_KINDS.map((item) => (
              <TabsTrigger key={item} value={item}>
                {label(item)}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <Button variant="link" size="sm" className="px-0" onClick={() => setWindows(!windows)}>
          {t(windows ? 'agent.forUnix' : 'agent.forWindows')}
        </Button>
      </div>
      <p className="text-small text-secondary">{t('agent.run')}</p>
      <CommandLine wrap command={setup.command} label={t('agent.copyCommand')} />
      {setup.configuration && (
        <>
          <p className="text-small text-secondary">{t('agent.configuration')}</p>
          <CommandLine wrap command={setup.configuration} label={t('agent.copyConfiguration')} />
        </>
      )}
      <p className="text-small text-tertiary">{t('agent.then')}</p>
    </div>
  )
}
