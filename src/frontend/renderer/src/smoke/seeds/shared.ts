// The shared parts with more than fits: a gallery of them in place of the app, several toasts with
// long words, and Network topology with many devices and relays.
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { RemoteStatus } from '@shared/remote/status'
import { dismissToast, showToast, undoToast } from '@renderer/components/ui/toast'
import { useRemoteStore } from '@renderer/stores/remote'
import { openSettingsItem } from '@renderer/stores/view'
import { seedTopology } from '../seed'
import { Gallery, LONG, WORDS } from './shared-gallery'

let root: Root | null = null
let shown: (string | number)[] = []
let crowded: RemoteStatus | null = null
let held = false

/** Shows one part of the gallery in place of the app, or the app again without a name. */
export function seedGallery(part?: string): void {
  const app = document.getElementById('root')
  if (app) app.style.display = part ? 'none' : ''
  if (!root) {
    const host = document.createElement('div')
    host.dataset.sharedGallery = ''
    document.body.append(host)
    root = createRoot(host)
  }
  root.render(part ? createElement(Gallery, { part }) : null)
}

export function seedToasts(): void {
  if (shown.length > 0) return
  const nothing = () => {}
  const forever = { duration: Infinity }
  undoToast(
    { title: LONG, description: WORDS },
    { label: 'Undo', onClick: nothing },
    { id: 'shared-undo', ...forever },
  )
  shown = [
    showToast(WORDS, undefined, { ...forever, tone: 'success', description: LONG }),
    showToast(
      `${WORDS} ${LONG}`,
      { label: `Open ${LONG}`, onClick: nothing },
      { ...forever, tone: 'warning', description: `${LONG}/${LONG}` },
    ),
    showToast(
      LONG,
      { label: 'Restart every one of them now', onClick: nothing },
      {
        ...forever,
        tone: 'info',
        description: WORDS,
        secondaryAction: { label: 'Remind me about it tomorrow', onClick: nothing },
      },
    ),
  ]
}

export function clearToasts(): void {
  for (const id of shown) dismissToast(id)
  dismissToast('shared-undo')
  shown = []
}

/** Network topology with many devices, relays and unbroken names. */
export function seedCrowdedTopology(): void {
  seedTopology()
  const status = useRemoteStore.getState().status as RemoteStatus
  const relay = status.relay
  const sessions = status.sessions ?? []
  const devices = Array.from({ length: 24 }, (_, i) => ({
    ...status.devices[i % status.devices.length],
    id: `many-${i}`,
    name: i % 3 === 0 ? `${LONG}-${i}` : i % 3 === 1 ? `${WORDS} ${i}` : `Phone ${i}`,
  }))
  const relays =
    relay && 'relays' in relay
      ? Array.from({ length: 6 }, (_, i) => ({
          ...relay.relays[i % relay.relays.length],
          id: `relay-${i}`,
          url: `https://${LONG}-${i}.relay.example`,
          name: i % 2 === 0 ? LONG : WORDS,
        }))
      : []
  crowded = {
    ...status,
    hostName: LONG,
    systemName: LONG,
    devices,
    online: devices.slice(0, 18).map((it) => it.id),
    sessions: devices.slice(0, 18).map((it, i) => ({
      ...sessions[i % sessions.length],
      device: it.id,
      ...(i % 3 === 0 && { relay: relays[i % relays.length]?.url }),
      ...(i % 3 === 1 && { address: `fd7a:115c:a1e0:ab12:4843:cd96:6258:${1000 + i}` }),
      rtt: 123_456,
      bytesIn: 987_654_321_000,
      bytesOut: 987_654_321_000,
    })),
    relay: { ...relay, relays },
  } as RemoteStatus
  if (!held) {
    // The app reports its own state, with remote access off, every now and then.
    held = true
    useRemoteStore.subscribe(({ status: now }) => {
      if (now !== crowded) useRemoteStore.setState({ status: crowded })
    })
  }
  useRemoteStore.setState({ status: crowded })
}

/** Settings' Remote section, whose card shows the topology. */
export function openRemoteSettings(): void {
  seedCrowdedTopology()
  openSettingsItem('remote', null)
}
