// Where a new app starts: one field for what it should do, the computer it goes on when there are
// several, and Let AI make it.

import { useEffect, useRef, useState } from 'react'
import { AiMagicIcon, ComputerIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/affect/button'
import { toast } from '@renderer/components/ui/toast'
import { Select } from '@renderer/features/routines/kit'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage } from '@renderer/lib/host'
import { useHostName } from '@renderer/stores/window-host'
import { openAppDialog, useAppDialog } from './dialogs-store'
import { makeApp } from './hand-off'

const IDEAS = ['timer', 'csv', 'links'] as const
const DESCRIPTION_CHARS = 4_000

/** A pick from several computers, this one as ''. */
export function HostChoice({
  hosts,
  value,
  onChange,
}: {
  hosts: readonly (string | null)[]
  value: string | null
  onChange: (hostId: string | null) => void
}) {
  const { t } = useTranslation('apps')
  const hostName = useHostName()
  return (
    <Select
      label={t('make.on')}
      icon={ComputerIcon}
      value={value ?? ''}
      options={hosts.map((id) => ({ value: id ?? '', label: hostName(id) }))}
      onChange={(id) => onChange(id || null)}
    />
  )
}

export function Maker({ hosts, first }: { hosts: readonly (string | null)[]; first: boolean }) {
  const { t } = useTranslation('apps')
  const [text, setText] = useState('')
  const [picked, setPicked] = useState<string | null | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const field = useRef<HTMLTextAreaElement>(null)
  const newAsked = useAppDialog((s) => s.newAsked)
  const hostId = picked !== undefined && hosts.includes(picked) ? picked : (hosts[0] ?? null)
  const ready = text.trim() !== '' && hosts.length > 0

  useEffect(() => {
    if (newAsked > 0) field.current?.focus()
  }, [newAsked])

  const make = () => {
    if (!ready || busy) return
    setBusy(true)
    makeApp(hostId, text)
      .catch((error: unknown) =>
        toast(t('make.failed', { error: errorMessage(error) }), undefined, { tone: 'warning' }),
      )
      .finally(() => setBusy(false))
  }

  return (
    <section className="k-app-maker" data-first={first || undefined}>
      {first && (
        <header className="k-app-maker__first">
          <h2>{t('make.firstTitle')}</h2>
          <p>{t('make.firstHint')}</p>
        </header>
      )}
      <form
        className="k-app-maker__card"
        onSubmit={(event) => {
          event.preventDefault()
          make()
        }}
      >
        <textarea
          ref={field}
          rows={2}
          aria-label={t('make.label')}
          placeholder={t(first ? 'make.placeholder' : 'make.label')}
          maxLength={DESCRIPTION_CHARS}
          value={text}
          disabled={busy || hosts.length === 0}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key !== 'Enter' || event.shiftKey) return
            event.preventDefault()
            make()
          }}
        />
        <div className="k-app-maker__row">
          {hosts.length > 1 && <HostChoice hosts={hosts} value={hostId} onChange={setPicked} />}
          <span className="k-app-maker__hint">{t('make.hint')}</span>
          <Button
            variant="ghost"
            disabled={busy || hosts.length === 0}
            onClick={() => openAppDialog({ kind: 'create', hostId })}
          >
            {t('make.empty')}
          </Button>
          <Button
            type="submit"
            disabled={!ready}
            loading={busy}
            icon={<Glyph icon={AiMagicIcon} size={15} />}
          >
            {t('make.go')}
          </Button>
        </div>
      </form>
      {first && (
        <div className="k-app-maker__ideas">
          <span>{t('make.ideas.label')}</span>
          {IDEAS.map((idea) => (
            <Button
              key={idea}
              size="sm"
              variant="secondary"
              onClick={() => {
                setText(t(`make.ideas.${idea}.text`))
                field.current?.focus()
              }}
            >
              {t(`make.ideas.${idea}.name`)}
            </Button>
          ))}
        </div>
      )}
    </section>
  )
}
