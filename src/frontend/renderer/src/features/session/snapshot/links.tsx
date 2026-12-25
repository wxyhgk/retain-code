// The links to snapshots: what a new one is like, the one just made, and those the owner has.

import { useState, type ReactNode } from 'react'
import { Copy01Icon, Delete02Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { SNAPSHOT_DAYS, type SnapshotDays, type SnapshotLink } from '@shared/snapshot-link'
import { Button } from '@renderer/components/ui/button'
import { Cells } from '@renderer/components/ui/cells'
import { InputGroup, InputGroupInput } from '@renderer/components/ui/input-group'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { Switch } from '@renderer/components/ui/switch'
import { copyOrTell } from '@renderer/lib/clipboard'
import { calendarDate, monthDayTime } from '@renderer/lib/format'

export function Section({
  title,
  end,
  children,
}: {
  title: string
  end?: ReactNode
  children: ReactNode
}) {
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 items-center gap-2">
        <h3 className="min-w-0 flex-1 truncate text-small font-medium text-secondary">{title}</h3>
        {end}
      </div>
      {children}
    </section>
  )
}

/** Settings rows on one ground, as the share dialog's. */
export function Rows({ children }: { children: ReactNode }) {
  return <div className="flex min-w-0 flex-col rounded-lg bg-subtle px-3">{children}</div>
}

export function SwitchRow({
  title,
  text,
  on,
  disabled,
  change,
}: {
  title: string
  text?: string
  on: boolean
  disabled: boolean
  change: (on: boolean) => void
}) {
  return (
    <label className="flex min-w-0 items-center gap-4 border-t py-2.5 first:border-t-0">
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-ui font-medium">{title}</span>
        {text && <span className="text-small text-pretty text-secondary">{text}</span>}
      </span>
      <Switch className="shrink-0" checked={on} disabled={disabled} onCheckedChange={change} />
    </label>
  )
}

export interface LinkChoice {
  days: SnapshotDays
  password: boolean
}

export function LinkOptions({
  choice,
  busy,
  change,
}: {
  choice: LinkChoice
  busy: boolean
  change: (choice: LinkChoice) => void
}) {
  const { t } = useTranslation('share')
  const items = SNAPSHOT_DAYS.map((days) => ({
    value: String(days ?? 'never'),
    label: t(`snapshot.days.${days ?? 'never'}`),
    days,
  }))
  return (
    <Section title={t('snapshot.linkTitle')}>
      <Rows>
        <div className="flex min-w-0 items-center gap-4 py-2">
          <span className="min-w-0 flex-1 text-ui font-medium">{t('snapshot.ends')}</span>
          <Select
            items={items}
            value={String(choice.days ?? 'never')}
            disabled={busy}
            onValueChange={(value) => {
              const item = items.find((one) => one.value === value)
              if (item) change({ ...choice, days: item.days })
            }}
          >
            <SelectTrigger size="sm" className="shrink-0" aria-label={t('snapshot.ends')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {items.map(({ value, label }) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <SwitchRow
          title={t('snapshot.password')}
          on={choice.password}
          disabled={busy}
          change={(password) => change({ ...choice, password })}
        />
      </Rows>
      <p className="text-small text-pretty text-tertiary">{t('snapshot.linkMeans')}</p>
    </Section>
  )
}

/** The link just made, and its password, each copied on its own. */
export function MadeLink({ link, password }: { link: string; password: string | null }) {
  const { t } = useTranslation('share')
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <CopyRow title={t('snapshot.linkTitle')} copy={t('copyLink')} text={link} />
      {password !== null && (
        <CopyRow title={t('made.password')} copy={t('copyPassword')} text={password} />
      )}
      <p className="text-small text-pretty text-tertiary">
        {t(password === null ? 'snapshot.made' : 'snapshot.madeLocked')}
      </p>
    </div>
  )
}

function CopyRow({ title, copy, text }: { title: string; copy: string; text: string }) {
  const { t } = useTranslation('share')
  const [copied, setCopied] = useState(false)
  return (
    <Section title={title}>
      <div className="flex min-w-0 items-center gap-2">
        <InputGroup className="min-w-0 flex-1">
          <InputGroupInput
            readOnly
            dir="ltr"
            className="font-mono text-small text-ellipsis"
            aria-label={title}
            value={text}
            onFocus={(event) => event.currentTarget.select()}
          />
        </InputGroup>
        <Button
          variant="outline"
          size="md"
          className="shrink-0"
          aria-label={copy}
          onClick={() => void copyOrTell(text, () => setCopied(true))}
          onBlur={() => setCopied(false)}
        >
          <HugeiconsIcon icon={copied ? Tick02Icon : Copy01Icon} strokeWidth={1.9} aria-hidden />
          {t(copied ? 'copied' : 'copy')}
        </Button>
      </div>
    </Section>
  )
}

export function LinkList({
  links,
  remove,
}: {
  links: readonly SnapshotLink[]
  remove: (id: string) => Promise<void>
}) {
  const { t } = useTranslation('share')
  return (
    <Section title={t('snapshot.links')}>
      <ul className="flex max-h-48 min-w-0 flex-col overflow-y-auto rounded-lg bg-subtle px-3">
        {links.map((link) => (
          <LinkRow key={link.id} link={link} remove={remove} />
        ))}
      </ul>
    </Section>
  )
}

function LinkRow({ link, remove }: { link: SnapshotLink; remove: (id: string) => Promise<void> }) {
  const { t } = useTranslation('share')
  const [copied, setCopied] = useState(false)
  // A deleted link is gone for whoever has it, so the first click only asks.
  const [asked, setAsked] = useState(false)
  const [busy, setBusy] = useState(false)
  const name = link.title || t('untitled')
  const facts = [
    t('snapshot.madeAt', { date: calendarDate(link.createdAt) }),
    link.expiresAt === null
      ? t('snapshot.endsNever')
      : t('snapshot.endsAt', { date: monthDayTime(link.expiresAt) }),
    ...(link.password ? [t('snapshot.locked')] : []),
  ].join(' \u00b7 ')
  const text = link.link && link.password ? `${link.link}\n${link.password}` : link.link
  return (
    <li className="border-t first:border-t-0">
      <Cells
        className="min-h-12 gap-x-2 py-2"
        keep={['end']}
        center={
          <span className="flex min-w-0 flex-col">
            <b className="min-w-0 truncate text-ui font-medium" dir="auto" title={name}>
              {name}
            </b>
            <span className="truncate text-small text-tertiary">
              {link.link === null ? t('snapshot.notOurs') : facts}
            </span>
          </span>
        }
        end={
          <span className="flex items-center gap-1">
            {text !== null && (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t('snapshot.copyName', { name })}
                title={t(copied ? 'copied' : 'copy')}
                onClick={() => void copyOrTell(text, () => setCopied(true))}
                onBlur={() => setCopied(false)}
              >
                <HugeiconsIcon
                  icon={copied ? Tick02Icon : Copy01Icon}
                  strokeWidth={1.9}
                  aria-hidden
                />
              </Button>
            )}
            <Button
              variant={asked ? 'destructive' : 'ghost'}
              size={asked ? 'sm' : 'icon-sm'}
              disabled={busy}
              aria-label={asked ? t('snapshot.removeSure') : t('snapshot.removeName', { name })}
              title={t('snapshot.remove')}
              onBlur={() => setAsked(false)}
              onClick={() => {
                if (!asked) return setAsked(true)
                setBusy(true)
                void remove(link.id).finally(() => setBusy(false))
              }}
            >
              {asked ? (
                t('snapshot.removeSure')
              ) : (
                <HugeiconsIcon icon={Delete02Icon} strokeWidth={1.9} aria-hidden />
              )}
            </Button>
          </span>
        }
      />
    </li>
  )
}
