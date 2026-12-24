import type { AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'

const ONE_MARK = 20

/** An agent's brand mark with a small warning dot at its corner for sign-in notices. */
export function SignInAgentMark({ agentId, size = ONE_MARK }: { agentId: AgentId; size?: number }) {
  return (
    <span className="relative flex shrink-0">
      <AgentMark agent={agentId} size={size} dot={null} />
      <span
        aria-hidden
        className="absolute -right-0.5 -bottom-0.5 size-1.75 rounded-full bg-warning shadow-[0_0_0_1.5px_var(--shell-card)]"
      />
    </span>
  )
}
