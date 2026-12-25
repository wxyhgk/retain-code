import type { CSSProperties } from 'react'
import { RoboticIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import type { PresencePerson } from '@shared/presence'
import { Avatar, AvatarFallback } from '@renderer/components/ui/avatar'
import { personColor, personName } from '@renderer/stores/presence'

/** A short name in Han characters, without the number of a name that was taken. */
const HAN_NAME = /^\p{Script=Han}{2,4}(?= \(\d+\)$|$)/u

/** Of a Chinese name the end, since the family name and a leading `xiao` are often the same. */
function letterOf(person: PresencePerson): string {
  const name = personName(person).trim()
  const han = person.role === 'guest' ? HAN_NAME.exec(name)?.[0] : undefined
  const [first = ''] = han ? [...han].slice(-1) : name
  return first.toLocaleUpperCase()
}

/** A person as a small disc: their letter in their own color, or a robot for an agent. */
export function PersonAvatar({ person }: { person: PresencePerson }) {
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
          letterOf(person)
        )}
      </AvatarFallback>
    </Avatar>
  )
}
