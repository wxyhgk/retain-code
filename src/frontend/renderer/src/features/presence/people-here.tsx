import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import type { PresencePerson } from '@shared/presence'
import { GlideList } from '@renderer/components/glide-list'
import { AvatarGroup, AvatarGroupCount } from '@renderer/components/ui/avatar'
import { Button } from '@renderer/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Switch } from '@renderer/components/ui/switch'
import { usePhoneWindow } from '@renderer/features/shell'
import { sessionHost } from '@renderer/lib/host'
import {
  personName,
  setPlaceHidden,
  usePeopleOf,
  usePresenceStore,
} from '@renderer/stores/presence'
import { follow, stopFollowing } from './follow'
import { PersonAvatar } from './person-avatar'
import { whereIs } from './where'

/** How many are shown by themselves; the rest are a number. */
const SHOWN = 3
const SHOWN_ON_PHONE = 1

/** In the top bar of a shared session: who else is there, and nothing while nobody is. */
export function PeopleHere({ session }: { session: SessionSummary }) {
  const { t } = useTranslation('share')
  const people = usePeopleOf(session)
  const phone = usePhoneWindow()
  const [open, setOpen] = useState(false)
  if (people.length === 0) return null
  const label = t('presence.label', { names: people.map(personName).join(', ') })
  const most = phone ? SHOWN_ON_PHONE : SHOWN
  const shown = people.length > most + 1 ? people.slice(0, most) : people
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            className="app-region-no-drag px-1"
            aria-label={label}
            title={label}
          />
        }
      >
        <AvatarGroup className="-space-x-1.5">
          {shown.map((person) => (
            <PersonAvatar key={person.id} person={person} />
          ))}
          {shown.length < people.length && (
            <AvatarGroupCount className="person-avatar__more tabular">
              +{people.length - shown.length}
            </AvatarGroupCount>
          )}
        </AvatarGroup>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 max-w-[calc(100vw-24px)] gap-0 p-1.5">
        <People people={people} sessionId={session.id} onChosen={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  )
}

function People({
  people,
  sessionId,
  onChosen,
}: {
  people: PresencePerson[]
  sessionId: string
  onChosen: () => void
}) {
  const { t } = useTranslation('share')
  const hidden = usePresenceStore((s) => s.hidden)
  const hide = useId()
  return (
    <>
      <GlideList
        rows=".person-row"
        glideClassName="rounded-lg"
        role="group"
        aria-label={t('presence.people')}
        className="max-h-[min(50vh,360px)] overflow-y-auto"
      >
        {people.map((person) => (
          <PersonRow key={person.id} person={person} sessionId={sessionId} onChosen={onChosen} />
        ))}
      </GlideList>
      <div className="mt-1.5 flex items-center gap-3 border-t border-border px-2 pt-2 pb-1">
        <label htmlFor={hide} className="min-w-0 flex-1 truncate text-small text-secondary">
          {t('presence.hide')}
        </label>
        <Switch id={hide} size="sm" checked={hidden} onCheckedChange={setPlaceHidden} />
      </div>
    </>
  )
}

/** A click on someone follows them, and a second one stops. */
function PersonRow({
  person,
  sessionId,
  onChosen,
}: {
  person: PresencePerson
  sessionId: string
  onChosen: () => void
}) {
  const { t } = useTranslation('share')
  const hostId = sessionHost(sessionId)
  const followed = usePresenceStore(
    ({ following }) => following?.id === person.id && following.hostId === hostId,
  )
  const name = personName(person)
  const where = whereIs(t, person, sessionId)
  const may = followed || person.place !== null
  return (
    <button
      type="button"
      className="person-row"
      disabled={!may}
      aria-pressed={followed}
      aria-label={[
        t(followed ? 'presence.stopName' : 'presence.followName', { name }),
        ...(person.agent ? [t('agentGuest')] : []),
        where,
      ].join(', ')}
      onClick={() => {
        if (followed) stopFollowing()
        else follow(hostId, person)
        onChosen()
      }}
    >
      <PersonAvatar person={person} />
      <span className="min-w-0 flex-1 text-left">
        <span className="flex min-w-0 items-baseline gap-1.5">
          <span className="truncate text-primary" title={name}>
            {name}
          </span>
          {person.agent && <span className="shrink-0 text-xs text-muted">{t('agentGuest')}</span>}
        </span>
        <span className="block truncate text-xs text-secondary" title={where}>
          {where}
        </span>
      </span>
      {may && (
        <span className="shrink-0 text-xs text-secondary">
          {t(followed ? 'presence.stop' : 'presence.follow')}
        </span>
      )}
    </button>
  )
}
