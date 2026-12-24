import { act, cleanup, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { BotChat, BotView } from '@shared/bots'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { BotProfileColumn } from '@renderer/features/bots/bot-panel'
import { applyLanguage } from '@renderer/lib/i18n'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { mountGuard, seedStores, settle } from './fixtures'

const BOT_ID = 'release-bot'

function chat(id: string, sessionId: string | null, kind: BotChat['kind']): BotChat {
  return { id, kind, title: id, sessionId, createdAt: 1, updatedAt: 1, archived: false }
}

function patchBot(patch: Partial<BotView>): void {
  useBotsStore.setState((s) => ({ byId: { [BOT_ID]: { ...s.byId[BOT_ID]!, ...patch } } }))
}

function patchSession(id: string, patch: Partial<SessionSummary>): void {
  useSessionsStore.setState((s) => ({ byId: { ...s.byId, [id]: { ...s.byId[id]!, ...patch } } }))
}

function Profile({ offlineHost }: { offlineHost: string | null }) {
  const bot = useBotsStore((s) => s.byId[BOT_ID]!)
  return (
    <BotProfileColumn
      bot={bot}
      hostName="This Mac"
      offlineHost={offlineHost}
      floating={false}
      iconsOnly={false}
      onClose={() => {}}
    />
  )
}

async function mount(view: ReactNode) {
  const guard = mountGuard()
  const { container } = render(<TooltipProvider>{view}</TooltipProvider>, guard.rootOptions)
  await settle()
  guard.expectNoCrash('Bot icons')
  guard.restore()
  return container
}

beforeEach(() => {
  applyLanguage('en')
  seedStores()
})

afterEach(() => {
  cleanup()
  useBotsStore.setState({ pendingMain: {}, pendingChat: {} })
})

describe('Bot profile avatar', () => {
  it("follows the Bot's live status in the header and the compact bar (#8581)", async () => {
    patchBot({ chats: [chat('main', 'bot-main', 'main')] })
    const panel = await mount(<Profile offlineHost={null} />)
    const states = () =>
      ['.kbp-id', '.kbp-mini'].map((at) =>
        panel.querySelector(`${at} .kbf`)?.getAttribute('data-state'),
      )
    expect(states()).toEqual(['idle', 'idle'])

    act(() => patchSession('bot-main', { status: 'running' }))
    expect(states()).toEqual(['working', 'working'])

    act(() => patchSession('bot-main', { status: 'awaiting_permission', permissionCount: 1 }))
    expect(states()).toEqual(['needs', 'needs'])

    act(() => patchBot({ paused: true }))
    expect(states()).toEqual(['paused', 'paused'])

    act(() => {
      patchBot({ paused: false })
      patchSession('bot-main', { status: 'running', permissionCount: 0 })
    })
    act(() => patchSession('bot-main', { status: 'ready' }))
    expect(states()).toEqual(['done', 'done'])
  })

  it('rests while the computer of the Bot is offline', async () => {
    patchBot({ chats: [chat('main', 'bot-main', 'main')], status: 'running' })
    patchSession('bot-main', { status: 'running' })
    const panel = await mount(<Profile offlineHost="Build box" />)
    expect(panel.querySelector('.kbp-id .kbf')?.getAttribute('data-state')).toBe('idle')
  })
})
