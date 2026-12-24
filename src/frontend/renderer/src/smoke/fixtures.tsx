// What the render smoke tests mount views with: stores holding a lived-in state, a boundary and a
// console watch that catch any crash, and a wait that lets effects and their follow-up renders run.
import { act, type RenderOptions } from '@testing-library/react'
import { Component, type ReactNode } from 'react'
import { vi } from 'vitest'

export { seedStores, seedTopology } from './seed'

// Console messages React writes when a component cannot settle, sometimes without throwing.
const FATAL_CONSOLE = [
  /Maximum update depth exceeded/i,
  /getSnapshot should be cached/i,
  /Too many re-renders/i,
  /Cannot update a component .* while rendering a different component/i,
]

/** Lets lazy views load, effects run and the renders they cause finish. */
/** Opens what a Settings page keeps under its More button, if it has one. */
export async function openMore(): Promise<void> {
  const more = document.querySelector<HTMLButtonElement>(
    '.kettu-settings__more[aria-expanded=false]',
  )
  if (!more) return
  act(() => more.click())
  await settle()
}

export async function settle(): Promise<void> {
  for (let round = 0; round < 3; round += 1) {
    await act(async () => {
      await vi.dynamicImportSettled()
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
  }
}

class Boundary extends Component<
  { onError: (error: Error) => void; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  override componentDidCatch(error: Error) {
    this.props.onError(error)
  }
  override render() {
    return this.state.failed ? null : this.props.children
  }
}

/** An error with the first frames of its stack that are the app's own, to find what threw. */
function crashText(error: Error): string {
  const frames = (error.stack ?? '')
    .split('\n')
    .filter((line) => line.includes('/src/') && !line.includes('node_modules'))
    .slice(0, 4)
    .map((line) =>
      line
        .trim()
        .replace(/^at /, '')
        .replace(/\(.*\/src\//, '(src/'),
    )
  return [error.message, ...frames].join(' <- ').slice(0, 900)
}

/** A console message on one line, its `%s` and `%o` filled in as the console would. */
function consoleText(args: unknown[]): string {
  const show = (arg: unknown): string => (arg instanceof Error ? arg.message : String(arg))
  const [first, ...rest] = args
  const head =
    typeof first === 'string'
      ? first.replace(/%[sdioOc]/g, (directive) => {
          if (rest.length === 0) return directive
          const arg = rest.shift()
          return directive === '%c' ? '' : show(arg)
        })
      : show(first)
  return [head, ...rest.map(show)].join(' ').replace(/\s+/g, ' ').trim()
}

/**
 * Watches one mount: errors a render throws (caught by a boundary around the view) and console
 * messages that mean an update loop. `expectNoCrash` fails the test with the first one seen.
 */
export function mountGuard() {
  const crashes: string[] = []
  const original = console.error
  console.error = (...args: unknown[]) => {
    const text = consoleText(args)
    if (FATAL_CONSOLE.some((pattern) => pattern.test(text))) crashes.push(text.slice(0, 600))
  }
  const rootOptions: RenderOptions = {
    wrapper: ({ children }) => (
      <Boundary onError={(error) => crashes.push(crashText(error))}>{children}</Boundary>
    ),
  }
  return {
    rootOptions,
    expectNoCrash(where: string) {
      // The app's own boundaries catch what a pane or panel throws and show their fallback.
      const fallback = document.querySelector('[data-error-boundary]')
      if (fallback) crashes.push(`error boundary: ${fallback.textContent?.trim().slice(0, 300)}`)
      if (crashes.length > 0) throw new Error(`${where} crashed: ${crashes.join(' | ')}`)
    },
    restore() {
      console.error = original
    },
  }
}
