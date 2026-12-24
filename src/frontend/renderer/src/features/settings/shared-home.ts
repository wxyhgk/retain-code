import type { HarnessId } from '@shared/agents'

/** The folder an added Claude Code or Codex account shares, as the user knows it. */
export const sharedHomeFolder = (harness: HarnessId): string =>
  harness === 'codex' ? '~/.codex' : '~/.claude'
