// The streams an ACP connection runs over: a process's stdio, or an agent in this process.

import { Readable, Writable } from 'node:stream'
import {
  type AgentApp,
  type AnyMessage,
  ndJsonStream,
  type Stream,
} from '@agentclientprotocol/sdk/unstable'
import type { AgentTransport, MessageTransport } from '../../driver'

/** A message-level stream to an agent, from a process's stdio or an in-process agent. */
export interface AcpTransport {
  readonly stream: Stream
  close(): void
}

export function processTransport(
  stdin: NodeJS.WritableStream,
  stdout: NodeJS.ReadableStream,
): AcpTransport {
  const stream = ndJsonStream(
    Writable.toWeb(stdin as Writable) as WritableStream<Uint8Array>,
    Readable.toWeb(stdout as Readable) as ReadableStream<Uint8Array>,
  )
  return { stream, close: () => {} }
}

/** Minimal connector accepted by `inProcessTransport`: v1/v2 `AgentApp` or `AgentProtocolRouter`. */
export interface InProcessAgentConnector {
  connect(stream: Stream): { close?(): void; readonly closed: Promise<void> }
}

/** Connects an SDK `AgentApp` or `AgentProtocolRouter` through an in-memory stream pair, for tests and development. */
export function inProcessTransport(
  app: AgentApp | InProcessAgentConnector,
): AcpTransport & MessageTransport {
  const toAgent = new TransformStream<AnyMessage, AnyMessage>()
  const toClient = new TransformStream<AnyMessage, AnyMessage>()
  const agentConnection = app.connect({ readable: toAgent.readable, writable: toClient.writable })
  return {
    kind: 'messages',
    stream: { readable: toClient.readable, writable: toAgent.writable },
    close: () => {
      if (typeof agentConnection.close === 'function') {
        agentConnection.close()
      } else {
        void toAgent.writable.close().catch(() => {})
      }
    },
  }
}

/** The ACP messages over what the launcher gave the driver. */
export function acpTransport(transport: AcpTransport | AgentTransport): AcpTransport {
  if ('kind' in transport && transport.kind === 'stdio') {
    return processTransport(transport.stdin, transport.stdout)
  }
  return { stream: transport.stream as Stream, close: () => transport.close() }
}
