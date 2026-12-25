// What a guest's row in the sidebar opens: who they are here, their own agent, and the way out.

import { AiChat02Icon, Logout01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { LEAST_RIGHTS } from '@shared/remote/share'
import { Icon } from '@renderer/components/affect/app-shell'
import { ProfileMenu } from '@renderer/components/affect/profile-menu'
import { guestSeat } from '@renderer/lib/guest'
import { setAgentDialog } from '@renderer/stores/agent-dialog'
import { useOverlayPresence } from '@renderer/stores/overlays'
import { useRightsWords } from './rights-words'

export function GuestMenu({ close }: { close: () => void }) {
  const { t } = useTranslation('share')
  const guest = guestSeat()
  const may = useRightsWords(guest?.rights ?? LEAST_RIGHTS)
  useOverlayPresence(true, { dismissible: true })
  if (!guest) return null
  return (
    <div role="presentation" className="kettu-account">
      <ProfileMenu
        className="kettu-account__card"
        name={guest.name}
        email={may}
        items={[
          {
            id: 'agent',
            label: t('agent.add'),
            icon: <Icon icon={AiChat02Icon} size={16} />,
            onSelect: () => {
              close()
              setAgentDialog(true)
            },
          },
          {
            id: 'leave',
            label: t('guest.leave'),
            icon: <Icon icon={Logout01Icon} size={16} />,
            onSelect: guest.leave,
          },
        ]}
      />
    </div>
  )
}
