// What the handoff dialogs share: rows of facts and choices, the work under way, and what stays
// behind.

import { useEffect, useId, useState, type ReactNode } from 'react'
import { ArrowRight01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { HandoffLeftOut } from '@shared/handoff'
import { Bar } from '@renderer/components/ui/bar'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@renderer/components/ui/collapsible'
import { Switch } from '@renderer/components/ui/switch'
import { useHandoffProgress, useHandoffStore } from '@renderer/stores/handoff'

export function Rows({ children }: { children: ReactNode }) {
  return <div className="flex min-w-0 flex-col rounded-lg bg-subtle px-3">{children}</div>
}

const ROW = 'flex min-w-0 items-center gap-4 border-t py-2.5 first:border-t-0'

function Words({ title, text }: { title: ReactNode; text: ReactNode }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="text-ui font-medium">{title}</span>
      {text && <span className="text-small text-pretty wrap-anywhere text-secondary">{text}</span>}
    </span>
  )
}

export function Fact({ title, text, end }: { title: string; text: ReactNode; end?: ReactNode }) {
  return (
    <div className={ROW}>
      <Words title={title} text={text} />
      {end}
    </div>
  )
}

export function Choice({
  title,
  text,
  checked,
  disabled,
  onChange,
}: {
  title: string
  text: ReactNode
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
}) {
  return (
    <label className={ROW}>
      <Words title={title} text={text} />
      <Switch
        className="shrink-0"
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
      />
    </label>
  )
}

/** The work of that id, and a mark on the dialog that it runs. */
export function Working({ id, label }: { id: string; label?: string }) {
  const { t } = useTranslation('share')
  const { stage, percent } = useHandoffProgress(id)
  useEffect(() => {
    useHandoffStore.setState({ busy: true })
    return () => useHandoffStore.setState({ busy: false })
  }, [])
  return <Progress label={label ?? t(`handoff.stage.${stage}`)} percent={percent} />
}

export function Progress({ label, percent }: { label: string; percent: number | null }) {
  return (
    <div className="flex min-w-0 flex-col gap-2 py-1">
      <p role="status" className="text-small text-secondary">
        {label}
      </p>
      <Bar value={percent} least={2} label={label} />
    </div>
  )
}

export function Problem({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="text-small text-pretty wrap-anywhere text-danger">
      {children}
    </p>
  )
}

/** Names of files, folded away until someone wants to see them. */
export function FileNames({
  title,
  names,
  tone = 'quiet',
}: {
  title: string
  names: { path: string; why?: string }[]
  tone?: 'quiet' | 'warning'
}) {
  const [open, setOpen] = useState(false)
  const label = useId()
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="flex min-w-0 flex-col gap-1.5">
      <CollapsibleTrigger
        id={label}
        className={`flex min-w-0 items-start gap-1 rounded-sm text-left text-small text-pretty focus-ring ${tone === 'warning' ? 'text-warning' : 'text-secondary'}`}
      >
        <HugeiconsIcon
          icon={ArrowRight01Icon}
          strokeWidth={1.9}
          aria-hidden
          className={`mt-0.5 size-3.5 shrink-0 transition-transform motion-reduce:transition-none ${open ? 'rotate-90' : ''}`}
        />
        <span className="min-w-0">{title}</span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul
          aria-labelledby={label}
          className="flex max-h-40 min-w-0 flex-col gap-1 overflow-y-auto rounded-lg bg-subtle px-3 py-2 text-small"
        >
          {names.map(({ path, why }) => (
            <li key={path} className="flex min-w-0 gap-3">
              <span dir="ltr" className="min-w-0 flex-1 truncate font-mono" title={path}>
                {path}
              </span>
              {why && <span className="shrink-0 text-tertiary">{why}</span>}
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  )
}

export function LeftOut({ files, count }: { files: HandoffLeftOut[]; count: number }) {
  const { t } = useTranslation('share')
  if (count === 0) return null
  return (
    <FileNames
      title={t('handoff.leftOut', { count })}
      names={files.map(({ path, reason }) => ({ path, why: t(`handoff.why.${reason}`) }))}
    />
  )
}
