import type { CSSProperties } from 'react'
import { RoboticIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import type { PresencePerson } from '@shared/presence'
import { Avatar, AvatarFallback } from '@renderer/components/ui/avatar'
import { personColor, personName } from '@renderer/stores/presence'

/** A person as a small disc: their initial in their own color, or a robot for an agent. */
export function PersonAvatar({ person }: { person: PresencePerson }) {
  const [initial = ''] = personName(person).trim()
  return (
    <Avatar
      size="sm"
      aria-hidden
      className="person-avatar"
      data-owner={person.role === 'owner' || undefined}
      data-away={person.away || undefined}
      style={{ '--person': personColor(person.id) } as CSSProperties}
    >
      <AvatarFallback className="person-avatar__face">
        {person.agent ? (
          <HugeiconsIcon icon={RoboticIcon} strokeWidth={1.9} className="size-3.5" />
        ) : (
          initial.toLocaleUpperCase()
        )}
      </AvatarFallback>
    </Avatar>
  )
}
