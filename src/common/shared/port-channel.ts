// How a host is reached, whatever carries it: a utility process's MessagePorts in the desktop app,
// the IPC of `child_process.fork` and a local socket under Node.js.

/** One client's port to a host, carrying plain JSON values both ways. */
export interface PortChannel<Out = unknown> {
  /** Returns the message's length as JSON in UTF-8, where the port makes it and it holds no binary. */
  send(message: Out): number | void
  /** Messages that arrive before a listener is set wait for it. */
  /** `json` is what `data` was parsed from, where the port has it, so it can go on as it came. */
  onMessage(listener: (data: unknown, json?: string) => void): void
  onClose(listener: () => void): void
  close(): void
}

/** A host's link to the process that started it: that process's messages in, the host's out. */
export interface ControlChannel<In, Out> {
  send(message: Out): void
  onMessage(listener: (message: In) => void): void
}
