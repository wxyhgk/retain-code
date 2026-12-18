// The rows of Settings › Agents › Sessions agents start.

import { useState, type KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import {
  isStartedLimit,
  STARTED_LIMIT_RANGES,
  type StartedLimitKey,
} from '@shared/started-sessions'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError, SetInput, SettingSwitch } from './controls'
import { useApply } from './use-apply'

const isComposing = (event: KeyboardEvent<HTMLInputElement>): boolean =>
  event.nativeEvent.isComposing || event.keyCode === 229

function parseLimit(limit: StartedLimitKey, text: string): number | null {
  const trimmed = text.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  return isStartedLimit(limit, value) ? value : null
}

/** One optional limit as a number field (empty = unlimited): applies on Enter or blur, Esc reverts. */
export function LimitField({ limit, label }: { limit: StartedLimitKey; label: string }) {
  const { t } = useTranslation('settings')
  const { useSettingsStore } = useHostScope()
  const range = STARTED_LIMIT_RANGES[limit]
  const value = useSettingsStore((s) => s.settings.startedSessions[limit])
  const [draft, setDraft] = useState<string | null>(null)
  const [apply, error] = useApply()
  const shown = value === null ? '' : String(value)
  const invalid = draft !== null && draft.trim() !== '' && parseLimit(limit, draft) === null
  const commit = (): void => {
    if (draft === null) return
    const trimmed = draft.trim()
    if (trimmed === '') {
      setDraft(null)
      if (value !== null) apply({ startedSessions: { [limit]: null } })
      return
    }
    const next = parseLimit(limit, trimmed)
    if (next === null) return
    setDraft(null)
    if (next !== value) apply({ startedSessions: { [limit]: next } })
  }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (isComposing(event)) return
    if (event.key === 'Enter') event.currentTarget.blur()
    else if (event.key === 'Escape') {
      event.stopPropagation()
      setDraft(null)
      event.currentTarget.blur()
    }
  }
  return (
    <>
      <ControlError error={invalid ? t('agents.started.invalid', range) : error} />
      <SetInput
        aria-label={label}
        aria-invalid={invalid || undefined}
        value={draft ?? shown}
        placeholder={t('agents.started.unlimited')}
        inputMode="numeric"
        maxLength={String(range.max).length}
        spellCheck={false}
        autoComplete="off"
        className="k-input--short"
        onFocus={() => setDraft((current) => current ?? shown)}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={onKeyDown}
      />
    </>
  )
}

/** Whether a task nearly identical to one still running is refused. */
export function RefuseRepeatsSwitch({ label }: { label: string }) {
  const { useSettingsStore } = useHostScope()
  const checked = useSettingsStore((s) => s.settings.startedSessions.refuseRepeats)
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(refuseRepeats) => apply({ startedSessions: { refuseRepeats } })}
      />
    </>
  )
}
