// The receiver's side: what the file holds, where its code goes and who goes on with it.

import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { HandoffOffer, HandoffPlace } from '@shared/handoff'
import type { SessionSummary } from '@shared/agent-host'
import { Button } from '@renderer/components/ui/button'
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { AgentModelPicker } from '@renderer/features/agents'
import { canStart, resolveHostDefaultAgent } from '@renderer/features/session'
import type { BotAgentChoice } from '@renderer/lib/bot-ui-state'
import { basename, fullTime, storageBytes } from '@renderer/lib/format'
import { errorMessage, host } from '@renderer/lib/host'
import { agentName, menuAgents, useAgentsStore } from '@renderer/stores/agents'
import {
  chooseHandoff,
  closeHandoffDialog,
  dropHandoff,
  newHandoffId,
} from '@renderer/stores/handoff'
import { useHostDefaultAgent } from '@renderer/stores/host-scope'
import { openSession } from '@renderer/stores/view'
import { useCodeText } from './code-text'
import { Fact, LeftOut, Problem, Rows, Working } from './parts'

type Step =
  | { at: 'reading' }
  | { at: 'locked'; wrong: boolean }
  | { at: 'offer'; offer: HandoffOffer }
  | { at: 'failed'; error: string }

export function TakeForm({ path }: { path: string }) {
  const { t } = useTranslation('share')
  const [id] = useState(newHandoffId)
  const [step, setStep] = useState<Step>({ at: 'reading' })
  const live = useRef(0)

  const read = async (password: string | null, run: number): Promise<void> => {
    try {
      const found = await host('handoff.inspect', { id, path, password })
      if (live.current !== run) return
      setStep(
        found.locked ? { at: 'locked', wrong: found.wrong } : { at: 'offer', offer: found.offer },
      )
    } catch (caught) {
      if (live.current === run) setStep({ at: 'failed', error: errorMessage(caught) })
    }
  }
  const begin = useRef(read)
  useEffect(() => {
    void begin.current(null, ++live.current)
    return () => dropHandoff(id)
  }, [id])

  if (step.at === 'offer') return <Offer id={id} offer={step.offer} />
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('handoff.take.title')}</DialogTitle>
        <DialogDescription className="wrap-anywhere">{basename(path)}</DialogDescription>
      </DialogHeader>
      {step.at === 'reading' && (
        <>
          <Working id={id} />
          <Cancel />
        </>
      )}
      {step.at === 'locked' && (
        <Password
          wrong={step.wrong}
          open={(password) => {
            setStep({ at: 'reading' })
            void read(password, ++live.current)
          }}
        />
      )}
      {step.at === 'failed' && (
        <>
          <Problem>{step.error}</Problem>
          <DialogFooter>
            <Button variant="ghost" size="md" onClick={closeHandoffDialog}>
              {t('handoff.cancel')}
            </Button>
            <Button size="md" onClick={() => void chooseHandoff()}>
              {t('handoff.take.another')}
            </Button>
          </DialogFooter>
        </>
      )}
    </>
  )
}

function Cancel() {
  const { t } = useTranslation('share')
  return (
    <DialogFooter>
      <Button variant="ghost" size="md" onClick={closeHandoffDialog}>
        {t('handoff.cancel')}
      </Button>
    </DialogFooter>
  )
}

function Password({ wrong, open }: { wrong: boolean; open: (password: string) => void }) {
  const { t } = useTranslation('share')
  const [text, setText] = useState('')
  const submit = (event: FormEvent): void => {
    event.preventDefault()
    if (text !== '') open(text)
  }
  return (
    <form className="contents" onSubmit={submit}>
      <label className="flex min-w-0 flex-col gap-1.5">
        <span className="text-small text-secondary">{t('handoff.take.locked')}</span>
        <Input
          type="password"
          dir="ltr"
          autoFocus
          autoComplete="off"
          aria-label={t('handoff.password')}
          aria-invalid={wrong || undefined}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      {wrong && <Problem>{t('handoff.take.wrong')}</Problem>}
      <DialogFooter>
        <Button type="button" variant="ghost" size="md" onClick={closeHandoffDialog}>
          {t('handoff.cancel')}
        </Button>
        <Button type="submit" size="md" disabled={text === ''}>
          {t('handoff.take.unlock')}
        </Button>
      </DialogFooter>
    </form>
  )
}

/** The value of a new folder in the select of places; a project's is its absolute path. */
const NEW_FOLDER = 'new'

function Offer({ id, offer }: { id: string; offer: HandoffOffer }) {
  const { t } = useTranslation('share')
  const codeText = useCodeText()
  const [project, setProject] = useState(offer.matches[0]?.path ?? NEW_FOLDER)
  const [folder, setFolder] = useState(offer.folder)
  const [picked, setPicked] = useState<BotAgentChoice | null>(null)
  const [taking, setTaking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const hostDefault = useHostDefaultAgent(null)
  const order = useAgentsStore((s) => s.order)
  const byId = useAgentsStore((s) => s.byId)
  const agents = useMemo(() => menuAgents(order, byId).filter(canStart), [order, byId])
  const fallback = useAgentsStore((s) => {
    const same = s.byId[offer.agentId]
    if (same && canStart(same) && !same.hidden) return offer.agentId
    return resolveHostDefaultAgent(null, s, hostDefault)
  })
  const agentId = fallback ?? agents[0]?.id ?? null
  const choice = picked ?? (agentId && { agentId, model: null, effort: null })
  const sender = offer.from || t('handoff.take.someone')

  const take = async (): Promise<void> => {
    if (!choice) return
    const place: HandoffPlace | null = !offer.code
      ? null
      : project === NEW_FOLDER
        ? { kind: 'folder', path: folder }
        : { kind: 'project', path: project }
    setTaking(true)
    setError(null)
    let made: SessionSummary
    try {
      made = await host('handoff.take', { id, place, ...choice })
    } catch (caught) {
      setTaking(false)
      setError(errorMessage(caught))
      return
    }
    closeHandoffDialog()
    openSession(made.id, made.projectPath)
  }
  const change = async (): Promise<void> => {
    const parent = await window.kettu.dialogs.choosePath('folder', folder)
    if (parent !== null) setFolder(within(parent, basename(offer.folder)))
  }

  const places = [
    ...offer.matches.map(({ path, name }) => ({
      value: path,
      label: t('handoff.take.beside', { name }),
    })),
    { value: NEW_FOLDER, label: t('handoff.take.newFolder') },
  ]
  return (
    <>
      <DialogHeader>
        <DialogTitle>{offer.title || t('untitled')}</DialogTitle>
        <DialogDescription>
          {t('handoff.take.from', { name: sender, time: fullTime(offer.madeAt) })}
        </DialogDescription>
      </DialogHeader>
      {taking ? (
        <>
          <Working id={id} label={t('handoff.stage.place')} />
          <Cancel />
        </>
      ) : (
        <>
          <div className="flex min-w-0 flex-col gap-4">
            <Rows>
              <Fact
                title={t('handoff.talk')}
                text={[t('handoff.turns', { count: offer.turns }), agentName(offer.agentId)].join(
                  t('handoff.comma'),
                )}
              />
              <Fact
                title={t('handoff.code.title')}
                text={offer.code ? codeText(offer.code) : t('handoff.code.none')}
              />
              <Fact title={t('handoff.size')} text={storageBytes(offer.bytes)} />
            </Rows>
            <LeftOut files={offer.leftOut} count={offer.leftOut.length} />
            {offer.code && (
              <section className="flex min-w-0 flex-col gap-1.5">
                <h3 className="text-small font-medium text-secondary">{t('handoff.take.where')}</h3>
                {offer.matches.length > 0 && (
                  <Select
                    value={project}
                    items={places}
                    onValueChange={(next) => next !== null && setProject(next)}
                  >
                    <SelectTrigger aria-label={t('handoff.take.where')} className="w-full">
                      <SelectValue className="min-w-0 truncate" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {places.map(({ value, label }) => (
                          <SelectItem key={value} value={value}>
                            {label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                )}
                {project === NEW_FOLDER ? (
                  <div className="flex min-w-0 items-center gap-2">
                    <Input
                      dir="ltr"
                      className="min-w-0 flex-1 text-small"
                      aria-label={t('handoff.take.newFolder')}
                      spellCheck={false}
                      value={folder}
                      onChange={(event) => setFolder(event.target.value)}
                    />
                    <Button variant="outline" size="md" onClick={() => void change()}>
                      {t('handoff.take.change')}
                    </Button>
                  </div>
                ) : (
                  <p className="text-small text-pretty text-tertiary">
                    {t('handoff.take.besideText')}
                  </p>
                )}
              </section>
            )}
            <section className="flex min-w-0 flex-col gap-1.5">
              <h3 className="text-small font-medium text-secondary">{t('handoff.take.who')}</h3>
              {choice ? (
                <div className="flex min-w-0">
                  <AgentModelPicker
                    surface="assign"
                    hostId={null}
                    agentId={choice.agentId}
                    agents={agents}
                    botChoice={choice}
                    onBotChange={setPicked}
                    side="top"
                    align="start"
                  />
                </div>
              ) : (
                <p className="text-small text-pretty text-secondary">{t('handoff.take.noAgent')}</p>
              )}
            </section>
            {error && <Problem>{error}</Problem>}
          </div>
          <DialogFooter>
            <Button variant="ghost" size="md" onClick={closeHandoffDialog}>
              {t('handoff.cancel')}
            </Button>
            <Button
              size="md"
              disabled={!choice || (project === NEW_FOLDER && folder.trim() === '')}
              onClick={() => void take()}
            >
              {t('handoff.take.start')}
            </Button>
          </DialogFooter>
        </>
      )}
    </>
  )
}

/** A folder in another, by the separator the other's path uses. */
function within(parent: string, name: string): string {
  const separator = parent.includes('\\') ? '\\' : '/'
  return parent.endsWith(separator) ? parent + name : parent + separator + name
}
