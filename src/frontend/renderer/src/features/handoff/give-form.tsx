// The owner's side: what a file of the session would hold, what goes along, and where it is saved.

import { useEffect, useRef, useState } from 'react'
import { Copy01Icon, RefreshIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { HANDOFF_LIMITS, type HandoffPreview } from '@shared/handoff'
import { isSharePassword, newSharePassword } from '@shared/remote/share'
import { Button } from '@renderer/components/ui/button'
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@renderer/components/ui/input-group'
import { Input } from '@renderer/components/ui/input'
import { copyOrTell } from '@renderer/lib/clipboard'
import { basename, storageBytes } from '@renderer/lib/format'
import { errorMessage, host } from '@renderer/lib/host'
import { closeHandoffDialog, dropHandoff, newHandoffId } from '@renderer/stores/handoff'
import { useCodeText } from './code-text'
import { Choice, Fact, FileNames, LeftOut, Problem, Rows, Working } from './parts'

type Step =
  | { at: 'choose' }
  | { at: 'making'; id: string }
  | { at: 'done'; path: string; bytes: number; password: string | null }

export function GiveForm({ sessionId, name }: { sessionId: string; name: string }) {
  const { t } = useTranslation('share')
  const [step, setStep] = useState<Step>({ at: 'choose' })
  const [preview, setPreview] = useState<HandoffPreview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [code, setCode] = useState(true)
  const [secretHistory, setSecretHistory] = useState(false)
  const [notes, setNotes] = useState(false)
  const [locked, setLocked] = useState(true)
  const [password, setPassword] = useState(newSharePassword)
  const [from, setFrom] = useState<string | null>(null)
  const [round, setRound] = useState(0)
  const [looking, setLooking] = useState('')
  const making = useRef<string | null>(null)

  useEffect(() => {
    const id = newHandoffId()
    let left = false
    void (async () => {
      setLooking(id)
      try {
        const next = await host('handoff.preview', { id, sessionId, secretHistory })
        if (left) return
        setPreview(next)
        setError(null)
        setFrom((was) => was ?? next.from)
      } catch (caught) {
        if (!left) setError(errorMessage(caught))
      }
    })()
    return () => {
      left = true
      dropHandoff(id)
    }
  }, [sessionId, secretHistory, round])
  useEffect(
    () => () => {
      if (making.current) dropHandoff(making.current)
    },
    [],
  )

  const cancel = (): void => {
    if (making.current) dropHandoff(making.current)
    making.current = null
    setStep({ at: 'choose' })
  }
  const save = async (): Promise<void> => {
    setError(null)
    const key = locked ? password : null
    try {
      const target = await window.kettu.dialogs.saveHandoff(name.slice(0, HANDOFF_LIMITS.title))
      if (target === null) return
      const id = newHandoffId()
      making.current = id
      setStep({ at: 'making', id })
      const choice = { code: code && !!preview?.code, secretHistory, notes }
      const { bytes } = await host('handoff.make', {
        id,
        sessionId,
        choice,
        from: (from ?? '').trim(),
        password: key,
        target,
      })
      if (making.current !== id) return
      making.current = null
      setStep({ at: 'done', path: target, bytes, password: key })
    } catch (caught) {
      // A cancelled one says nothing: the user knows.
      if (making.current === null) return
      making.current = null
      setError(errorMessage(caught))
      setStep({ at: 'choose' })
    }
  }

  const head = (
    <DialogHeader>
      <DialogTitle>{t('handoff.give.title', { name })}</DialogTitle>
      <DialogDescription>
        {t(step.at === 'done' ? 'handoff.give.savedText' : 'handoff.give.intro')}
      </DialogDescription>
    </DialogHeader>
  )
  if (step.at === 'making') {
    return (
      <>
        {head}
        <Working id={step.id} />
        <DialogFooter>
          <Button variant="ghost" size="md" onClick={cancel}>
            {t('handoff.cancel')}
          </Button>
        </DialogFooter>
      </>
    )
  }
  if (step.at === 'done') return <Saved head={head} {...step} />
  const fits = !locked || isSharePassword(password)
  return (
    <>
      {head}
      <div className="flex min-w-0 flex-col gap-4">
        {preview ? (
          <Contents
            preview={preview}
            code={code}
            notes={notes}
            secretHistory={secretHistory}
            onCode={setCode}
            onNotes={setNotes}
            onSecretHistory={setSecretHistory}
          />
        ) : (
          !error && <Working id={looking} label={t('handoff.give.looking')} />
        )}
        {preview && (
          <Rows>
            <Choice
              title={t('handoff.give.lock')}
              text={t('handoff.give.lockText')}
              checked={locked}
              onChange={setLocked}
            />
            {locked && (
              <div className="pb-2.5">
                <PasswordField value={password} onChange={setPassword} />
              </div>
            )}
          </Rows>
        )}
        {preview && (
          <label className="flex min-w-0 flex-col gap-1.5">
            <span className="text-small font-medium text-secondary">{t('handoff.give.from')}</span>
            <Input
              value={from ?? ''}
              maxLength={HANDOFF_LIMITS.name}
              placeholder={t('handoff.give.fromHint')}
              onChange={(event) => setFrom(event.target.value)}
            />
          </label>
        )}
        {error && <Problem>{error}</Problem>}
      </div>
      <DialogFooter>
        <Button variant="ghost" size="md" onClick={closeHandoffDialog}>
          {t('handoff.cancel')}
        </Button>
        {!preview && error ? (
          <Button
            size="md"
            onClick={() => {
              setError(null)
              setRound(round + 1)
            }}
          >
            {t('handoff.retry')}
          </Button>
        ) : (
          <Button size="md" disabled={!preview || !fits} onClick={() => void save()}>
            {t('handoff.give.save')}
          </Button>
        )}
      </DialogFooter>
    </>
  )
}

function Contents({
  preview,
  code,
  notes,
  secretHistory,
  onCode,
  onNotes,
  onSecretHistory,
}: {
  preview: HandoffPreview
  code: boolean
  notes: boolean
  secretHistory: boolean
  onCode: (on: boolean) => void
  onNotes: (on: boolean) => void
  onSecretHistory: (on: boolean) => void
}) {
  const { t } = useTranslation('share')
  const codeText = useCodeText()
  const withCode = code && preview.code !== null
  const history = preview.code?.history
  return (
    <>
      <Rows>
        <Fact
          title={t('handoff.talk')}
          text={[
            t('handoff.turns', { count: preview.turns }),
            preview.hidden > 0 && t('handoff.give.hidden', { count: preview.hidden }),
          ]
            .filter(Boolean)
            .join(t('handoff.comma'))}
        />
        <Choice
          title={t('handoff.give.code')}
          text={
            preview.code ? (
              <>
                {codeText(preview.code)}
                {(history === 'size' || history === 'shallow') &&
                  ` ${t(`handoff.give.history.${history}`)}`}
              </>
            ) : (
              preview.noCode
            )
          }
          checked={withCode}
          disabled={preview.code === null}
          onChange={onCode}
        />
        {withCode && preview.secretHistory.length > 0 && (
          <Choice
            title={t('handoff.give.past')}
            text={t('handoff.give.pastText', {
              files: preview.secretHistory.slice(0, 3).join(t('handoff.comma')),
            })}
            checked={secretHistory}
            onChange={onSecretHistory}
          />
        )}
        {preview.notes > 0 && (
          <Choice
            title={t('handoff.give.notes')}
            text={t('handoff.give.notesText', { count: preview.notes })}
            checked={notes}
            onChange={onNotes}
          />
        )}
        <Fact
          title={t('handoff.size')}
          text={t('handoff.give.about', {
            size: storageBytes(preview.bytes + (withCode ? preview.code!.bytes : 0)),
          })}
        />
      </Rows>
      {withCode && preview.suspicious.length > 0 && (
        <FileNames
          tone="warning"
          title={t('handoff.give.suspicious', { count: preview.suspicious.length })}
          names={preview.suspicious.map((path) => ({ path }))}
        />
      )}
      {withCode && <LeftOut files={preview.leftOut} count={preview.leftOutCount} />}
    </>
  )
}

function PasswordField({ value, onChange }: { value: string; onChange?: (value: string) => void }) {
  const { t } = useTranslation('share')
  const [copied, setCopied] = useState(false)
  return (
    <InputGroup className="bg-card">
      <InputGroupInput
        dir="ltr"
        className="font-mono text-small"
        aria-label={t('handoff.password')}
        aria-invalid={onChange && !isSharePassword(value) ? true : undefined}
        readOnly={!onChange}
        spellCheck={false}
        autoComplete="off"
        value={value}
        onChange={(event) => onChange?.(event.target.value)}
      />
      <InputGroupAddon align="inline-end">
        {onChange && (
          <InputGroupButton
            size="icon-xs"
            aria-label={t('handoff.give.newPassword')}
            title={t('handoff.give.newPassword')}
            onClick={() => onChange(newSharePassword())}
          >
            <HugeiconsIcon icon={RefreshIcon} strokeWidth={1.9} aria-hidden />
          </InputGroupButton>
        )}
        <InputGroupButton
          size="icon-xs"
          aria-label={t('copyPassword')}
          title={t('copyPassword')}
          onClick={() => void copyOrTell(value, () => setCopied(true))}
          onBlur={() => setCopied(false)}
        >
          <HugeiconsIcon icon={copied ? Tick02Icon : Copy01Icon} strokeWidth={1.9} aria-hidden />
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  )
}

function Saved({
  head,
  path,
  bytes,
  password,
}: {
  head: React.ReactNode
  path: string
  bytes: number
  password: string | null
}) {
  const { t } = useTranslation('share')
  const [error, setError] = useState<string | null>(null)
  return (
    <>
      {head}
      <div className="flex min-w-0 flex-col gap-4">
        <Rows>
          <Fact
            title={t('handoff.give.saved')}
            text={
              <span dir="ltr" title={path}>
                {basename(path)}
              </span>
            }
            end={<span className="shrink-0 text-small text-tertiary">{storageBytes(bytes)}</span>}
          />
        </Rows>
        {password !== null && (
          <section className="flex min-w-0 flex-col gap-1.5">
            <h3 className="text-small font-medium text-secondary">{t('handoff.password')}</h3>
            <PasswordField value={password} />
            <p className="text-small text-tertiary">{t('handoff.give.apart')}</p>
          </section>
        )}
        {error && <Problem>{error}</Problem>}
      </div>
      <DialogFooter>
        <Button
          variant="outline"
          size="md"
          onClick={() =>
            void window.kettu.shell
              .showItem(path)
              .catch((caught: unknown) => setError(errorMessage(caught)))
          }
        >
          {t('handoff.give.show')}
        </Button>
        <Button size="md" onClick={closeHandoffDialog}>
          {t('close')}
        </Button>
      </DialogFooter>
    </>
  )
}
