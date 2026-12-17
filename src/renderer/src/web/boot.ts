// What shows while Kettu opens in a browser: `index.html` draws it, so it is there before any
// script, and this moves its bar and its line along the steps of the start. Between two steps the
// bar creeps on by itself, and it goes the moment the page has something to show: nothing waits
// for it.

import type { Locale } from '@shared/locale'

/** The steps of a start, with how far the bar gets in each. */
const STEPS = { wake: 0.45, app: 0.7, find: 0.6, connect: 0.94 } as const
export type BootStep = keyof typeof STEPS

// Here rather than in the locale files, which are still on their way when the first line shows.
const LINES: Record<Locale, Record<BootStep | 'slow', string>> = {
  en: {
    wake: 'AI is thinking…',
    app: 'AI is thinking about your workspace…',
    find: 'AI is thinking about where your computers are…',
    connect: 'AI is thinking, and connecting to your computer…',
    slow: 'AI is still thinking. This is taking longer than usual…',
  },
  'zh-CN': {
    wake: 'AI 正在思考…',
    app: 'AI 正在思考，布置工作台…',
    find: 'AI 正在思考，寻找你的电脑…',
    connect: 'AI 正在思考，连接你的电脑…',
    slow: 'AI 还在思考，这次久一点…',
  },
}

/** After this long in one step, the line says that it is slow. */
const SLOW_MS = 12_000
/** How long the bar creeps on within one step, and how fast it fills at the end. */
const CREEP_MS = 14_000
const FILL_MS = 120
/** The end of the fade in `index.html`, with a frame to spare. */
const FADE_MS = 280

interface Boot {
  locale: Locale
  box: HTMLElement
  bar: HTMLElement
  line: HTMLElement
  reached: number
  slow: ReturnType<typeof setTimeout> | undefined
}

let boot: Boot | null = null

export interface BootLook {
  locale: Locale
  theme: 'system' | 'light' | 'dark'
  still: boolean
}

/** Takes over the start `index.html` shows, until `root` has something in it. */
export function startBoot(root: HTMLElement, { locale, theme, still }: BootLook): void {
  const box = document.getElementById('boot')
  const bar = box?.querySelector<HTMLElement>('.boot-bar > i')
  const line = box?.querySelector<HTMLElement>('.boot-line')
  if (!box || !bar || !line) return
  if (theme !== 'system') box.dataset.theme = theme
  if (still) box.dataset.still = ''
  boot = { locale, box, bar, line, reached: 0, slow: undefined }
  bootStep('wake')
  const shown = new MutationObserver(() => {
    if (root.childElementCount === 0) return
    shown.disconnect()
    endBoot()
  })
  shown.observe(root, { childList: true })
}

/** Turns on the page's style sheet, which the build keeps from holding back the first paint. */
export async function startStyles(): Promise<void> {
  const sheets = [...document.querySelectorAll<HTMLLinkElement>('link[data-start-styles]')]
  await Promise.all(
    sheets.map(async (sheet) => {
      if (!sheet.sheet) {
        await new Promise<void>((resolve, reject) => {
          sheet.addEventListener('load', () => resolve(), { once: true })
          sheet.addEventListener('error', () => reject(new Error('No style sheet')), { once: true })
        })
      }
      sheet.media = 'all'
    }),
  )
}

/** Says what the start does now. The bar never goes back. */
export function bootStep(step: BootStep): void {
  if (!boot) return
  const { bar, line, locale } = boot
  line.textContent = LINES[locale][step]
  clearTimeout(boot.slow)
  boot.slow = setTimeout(() => {
    line.textContent = LINES[locale].slow
  }, SLOW_MS)
  if (STEPS[step] <= boot.reached) return
  boot.reached = STEPS[step]
  move(bar, STEPS[step], CREEP_MS)
}

/** Fills the bar and uncovers the page. */
export function endBoot(): void {
  if (!boot) return
  const { box, bar, slow } = boot
  boot = null
  clearTimeout(slow)
  move(bar, 1, FILL_MS)
  box.dataset.done = ''
  setTimeout(() => box.remove(), FADE_MS)
}

/**
 * Sends the bar on from wherever it has got to. An animation of its own rather than a transition,
 * since the app turns every transition off while it puts its theme on.
 */
function move(bar: HTMLElement, to: number, duration: number): void {
  // A browser cannot glide from a matrix without any width, so it is never zero.
  const from = Math.max(new DOMMatrix(getComputedStyle(bar).transform).a, 0.01)
  for (const running of bar.getAnimations()) running.cancel()
  bar.style.transform = `scaleX(${to})`
  bar.animate([{ transform: `scaleX(${from})` }, { transform: `scaleX(${to})` }], {
    duration,
    easing: 'cubic-bezier(0.1, 0.6, 0.3, 1)',
  })
}
