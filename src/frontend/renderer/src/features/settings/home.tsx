// What Settings opens on: the few things people set themselves, each a row with its state. The rest
// is found by the search, changed by an agent, or listed under All settings.

import type { ReactNode } from 'react'
import { ArrowRight01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { Platform } from '@shared/platform'
import type { SettingsFile } from '@shared/settings'
import {
  CATALOG,
  changedRows,
  defaultValue,
  optionWords,
  sameValue,
  type SettingId,
} from '@shared/settings-catalog'
import { Icon } from '@renderer/components/affect/app-shell'
import { i18n } from '@renderer/lib/i18n'
import { platform } from '@renderer/lib/platform'
import { useAccountStore } from '@renderer/stores/account'
import { usableAgents } from '@renderer/stores/agents'
import {
  HostScopeContext,
  LOCAL_SCOPE,
  useHostScope,
  type HostScope,
} from '@renderer/stores/host-scope'
import { useOtherHosts } from '@renderer/stores/hosts'
import { useSettingsStore } from '@renderer/stores/settings-store'
import type { SettingsPart } from '@renderer/stores/view'
import { SetButton } from './controls'
import { HOST_SECTIONS } from '@renderer/stores/host-sections'
import { rowText, type RowDef, type SectionDef } from './model'
import { openSettingsList } from './settings-lists'
import { EmptyCard, ItemRow, PageHeader, Row, RowGroup, RowShell } from './rows'
import { useApply } from './use-apply'

const OURS: readonly SettingsPart[] = ['account', 'hosts', 'updates']
const ON_HOST: readonly SettingsPart[] = ['agents', 'providers', 'permissions', 'remote', 'storage']
const LOOKS: readonly SettingsPart[] = ['appearance', 'notifications']

function named(sections: readonly SectionDef[], ids: readonly SettingsPart[]): SectionDef[] {
  return ids.flatMap((id) => sections.filter((section) => section.id === id))
}

function useStates(scope: HostScope): Partial<Record<SettingsPart, string>> {
  const { t } = useTranslation('settings')
  const account = useAccountStore((s) => s.status?.state)
  const hosts = useOtherHosts()
  const agents = scope.useAgentsStore((s) => usableAgents(s.order, s.byId).length)
  const online = 1 + hosts.filter((host) => host.connection.state === 'online').length
  return {
    ...(account === 'signed-in' ? { account: t('home.account.signedIn') } : {}),
    ...(hosts.length > 0
      ? { hosts: t('home.computers.state', { count: hosts.length + 1, online }) }
      : {}),
    ...(agents > 0 ? { agents: t('home.agents.state', { count: agents }) } : {}),
  }
}

function Links({
  sections,
  states = {},
  onChoose,
}: {
  sections: readonly SectionDef[]
  states?: Partial<Record<SettingsPart, string>>
  onChoose: (id: SettingsPart) => void
}) {
  return sections.map((section) => (
    <RowShell key={section.id}>
      <ItemRow
        item={section.id}
        label={section.title}
        tile={<Icon icon={section.icon} size={18} />}
        name={section.title}
        right={
          section.mark ? (
            <span
              className="kettu-settings__state"
              data-tone={section.markTone ?? 'attention'}
              title={section.mark}
            >
              {section.mark}
            </span>
          ) : (
            states[section.id] && (
              <span className="kettu-settings__state">{states[section.id]}</span>
            )
          )
        }
        onOpen={() => onChoose(section.id)}
      />
    </RowShell>
  ))
}

/** How many rows no longer hold their default, over this client's and the shown host's. */
function useChanged(sections: readonly SectionDef[], scope: HostScope) {
  const own = useSettingsStore((s) => s.settings)
  const theirs = scope.useSettingsStore((s) => s.settings)
  const loaded = scope.useSettingsStore((s) => s.loaded)
  const ownIds = new Set(changedRows(own))
  const hostIds = scope.hostId === null ? ownIds : new Set(loaded ? changedRows(theirs) : [])
  const seen = new Set<SettingId>()
  return sections.flatMap((section) => {
    const onHost = HOST_SECTIONS.has(section.id)
    return section.rows.flatMap((row) => {
      if (seen.has(row.setting) || !(onHost ? hostIds : ownIds).has(row.setting)) return []
      seen.add(row.setting)
      return [{ row, section, onHost }]
    })
  })
}

export function SettingsHome({
  sections,
  scope,
  picker,
  onChoose,
}: {
  sections: readonly SectionDef[]
  scope: HostScope
  picker: ReactNode
  onChoose: (id: SettingsPart) => void
}) {
  const { t } = useTranslation('settings')
  const states = useStates(scope)
  const changed = useChanged(sections, scope).length
  const inline = (section: SettingsPart, id: string): RowDef[] =>
    named(sections, [section]).flatMap(({ rows }) => rows.filter((row) => row.id === id))
  return (
    <div className="k-groups kettu-settings__rows">
      <section className="k-group">
        <RowGroup>
          <Links sections={named(sections, OURS)} states={states} onChoose={onChoose} />
        </RowGroup>
      </section>
      <section className="k-group">
        {picker}
        <RowGroup>
          <Links sections={named(sections, ON_HOST)} states={states} onChoose={onChoose} />
        </RowGroup>
      </section>
      <section className="k-group">
        <RowGroup>
          {[...inline('general', 'language'), ...inline('appearance', 'color-mode')].map((row) => (
            <Row key={row.id} row={{ ...row, description: null }} />
          ))}
          <Links sections={named(sections, LOOKS)} onChoose={onChoose} />
        </RowGroup>
      </section>
      <footer className="kettu-settings__foot">
        <p>{t('home.rest')}</p>
        <button type="button" onClick={() => openSettingsList('changed')}>
          {t('changed.title')}
          {changed > 0 && <span className="k-num">{changed}</span>}
        </button>
        <button type="button" onClick={() => openSettingsList('all')}>
          {t('home.all')}
        </button>
      </footer>
    </div>
  )
}

/** Every section, for who would rather look through them than search. */
export function AllSettings({
  groups,
  onChoose,
}: {
  groups: readonly (readonly SectionDef[])[]
  onChoose: (id: SettingsPart) => void
}) {
  const { t } = useTranslation('settings')
  return (
    <>
      <PageHeader id="settings-all" title={t('home.all')} />
      <div className="k-groups">
        {groups.map((group) => (
          <div key={group[0]?.id} className="ui-sg-card kettu-settings__all">
            {group.map((section) => (
              <button
                key={section.id}
                type="button"
                data-settings-section={section.id}
                onClick={() => onChoose(section.id)}
              >
                <Icon icon={section.icon} size={16} />
                <span>{section.title}</span>
                <Icon icon={ArrowRight01Icon} size={12} />
              </button>
            ))}
          </div>
        ))}
      </div>
    </>
  )
}

/** What no longer holds its default, each to change or set back where it stands. */
export function ChangedSettings({
  sections,
  scope,
}: {
  sections: readonly SectionDef[]
  scope: HostScope
}) {
  const { t } = useTranslation('settings')
  const changed = useChanged(sections, scope)
  return (
    <>
      <PageHeader id="settings-changed" title={t('changed.title')}>
        {t('changed.line')}
      </PageHeader>
      {changed.length === 0 ? (
        <EmptyCard title={t('changed.none')} />
      ) : (
        <RowGroup>
          {changed.map(({ row, section, onHost }) => (
            <HostScopeContext.Provider key={row.setting} value={onHost ? scope : LOCAL_SCOPE}>
              <ChangedRow row={row} section={section} />
            </HostScopeContext.Provider>
          ))}
        </RowGroup>
      )}
    </>
  )
}

/** A changed row's value in words, when it has some: a switch, or a choice written in the catalog. */
function useValueText(id: SettingId, settings: SettingsFile): string {
  const entry = CATALOG[id]
  const value = entry.get?.(settings, null) ?? null
  if (entry.kind === 'number' || entry.kind === 'text') return value === null ? '' : String(value)
  const label = (typeof entry.options === 'function' ? [] : (entry.options ?? [])).find((option) =>
    sameValue(option.value, value),
  )?.label
  if (!label) return ''
  const words = i18n.getFixedT(null, 'settings') as unknown as (
    key: string,
    params?: Record<string, unknown>,
  ) => string
  return (
    optionWords(label, platform as Platform) ??
    ('key' in label ? words(label.key, label.params) : '')
  )
}

function ChangedRow({ row, section }: { row: RowDef; section: SectionDef }) {
  const { t } = useTranslation('settings')
  const [apply, error] = useApply()
  const settings = useHostScope().useSettingsStore((s) => s.settings)
  const value = useValueText(row.setting, settings)
  const reset = () => {
    const patch = CATALOG[row.setting].patch?.(defaultValue(row.setting) ?? null, settings, null)
    if (patch) apply(patch)
  }
  return (
    <RowShell>
      <div className="ui-sg-row">
        <span className="ui-sg-label">
          <b>{rowText(row).name}</b>
          <small>{error ?? [section.title, value].filter(Boolean).join(' · ')}</small>
        </span>
        <span className="ui-sg-control">
          <SetButton onClick={reset}>{t('changed.reset')}</SetButton>
        </span>
      </div>
    </RowShell>
  )
}
