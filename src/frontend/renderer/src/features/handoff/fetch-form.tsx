// A guest's side: the owner's computer makes the file, and the page fetches it part by part.

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/ui/button'
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { storageBytes } from '@renderer/lib/format'
import { guestSeat } from '@renderer/lib/guest'
import { errorMessage, host } from '@renderer/lib/host'
import {
  closeHandoffDialog,
  connectionLost,
  dropHandoff,
  fetchHandoff,
  newHandoffId,
  useHandoffStore,
} from '@renderer/stores/handoff'
import { Choice, Problem, Progress, Rows, Working } from './parts'

type Step =
  | { at: 'choose' }
  | { at: 'making'; id: string }
  | { at: 'fetching'; done: number; total: number }
  | { at: 'done'; name: string }

export function FetchForm({ sessionId, name }: { sessionId: string; name: string }) {
  const { t } = useTranslation('share')
  const [step, setStep] = useState<Step>({ at: 'choose' })
  const [code, setCode] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const running = useRef<{ id: string; stop: AbortController } | null>(null)

  const stop = (): void => {
    const run = running.current
    if (!run) return
    running.current = null
    run.stop.abort()
    dropHandoff(run.id)
  }
  useEffect(() => stop, [])

  const start = async (): Promise<void> => {
    const run = { id: newHandoffId(), stop: new AbortController() }
    running.current = run
    setError(null)
    setStep({ at: 'making', id: run.id })
    try {
      const made = await host('handoff.make', {
        id: run.id,
        sessionId,
        choice: { code, secretHistory: false, notes: false },
        from: null,
        password: null,
        target: null,
      })
      if (running.current !== run) return
      setStep({ at: 'fetching', done: 0, total: made.bytes })
      useHandoffStore.setState({ busy: true })
      const file = await fetchHandoff(run.id, run.stop.signal, (done, total) => {
        if (running.current === run) setStep({ at: 'fetching', done, total })
      })
      guestSeat()?.save(file, made.name)
      setStep({ at: 'done', name: made.name })
    } catch (caught) {
      if (running.current !== run) return
      setError(connectionLost(caught) ? t('handoff.fetch.dropped') : errorMessage(caught))
      setStep({ at: 'choose' })
    } finally {
      if (running.current === run) stop()
      useHandoffStore.setState({ busy: false })
    }
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('handoff.fetch.title', { name })}</DialogTitle>
        <DialogDescription>
          {t(step.at === 'done' ? 'handoff.fetch.doneText' : 'handoff.fetch.intro')}
        </DialogDescription>
      </DialogHeader>
      <div className="flex min-w-0 flex-col gap-4">
        {step.at === 'choose' && (
          <Rows>
            <Choice
              title={t('handoff.give.code')}
              text={t('handoff.fetch.codeText')}
              checked={code}
              onChange={setCode}
            />
          </Rows>
        )}
        {step.at === 'making' && <Working id={step.id} />}
        {step.at === 'fetching' && (
          <Progress
            label={t('handoff.fetch.fetching', {
              done: storageBytes(step.done),
              total: storageBytes(step.total),
            })}
            percent={(step.done / Math.max(1, step.total)) * 100}
          />
        )}
        {step.at === 'done' && (
          <p role="status" className="text-ui wrap-anywhere">
            {t('handoff.fetch.done', { file: step.name })}
          </p>
        )}
        {error && <Problem>{error}</Problem>}
      </div>
      <DialogFooter>
        {step.at === 'done' ? (
          <Button size="md" onClick={closeHandoffDialog}>
            {t('close')}
          </Button>
        ) : (
          <>
            <Button
              variant="ghost"
              size="md"
              onClick={() => {
                if (step.at === 'choose') return closeHandoffDialog()
                stop()
                setStep({ at: 'choose' })
              }}
            >
              {t('handoff.cancel')}
            </Button>
            {step.at === 'choose' && (
              <Button size="md" onClick={() => void start()}>
                {t(error ? 'handoff.retry' : 'handoff.fetch.start')}
              </Button>
            )}
          </>
        )}
      </DialogFooter>
    </>
  )
}
