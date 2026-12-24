// RetainNote's page over the Notes page: one view the window keeps, so a note stays open and
// scrolled where it was while other pages show. It has no preload and a storage of its own.

import { liveContents } from '../live-contents'
import {
  session as electronSession,
  WebContentsView,
  type BrowserWindow,
  type Input,
  type Session,
  type WebContents,
} from 'electron'
import { isNotesPage, type NotesBounds, type NotesPageState } from '@shared/notes'
import type { CustomShortcutOverrides } from '@shared/shortcuts'
import { createLogger } from '../../../common/node/log'
import { forwardedKey } from '../artifacts/guards'
import { encodeNativeImageToDataUrl } from '../browser/png-encoder'
import { isForbiddenRequest } from '../browser/policy'
import { sendEvent } from '../events'
import { refuseRequests } from '../request-filter'
import { openIfExternal } from '../window'
import { notifyWindowChildBlur, notifyWindowChildFocus } from '../window-focus'
import { notesNavigation, notesPermission, withoutDevices } from './policy'

const log = createLogger('notes')
const PARTITION = 'persist:retainnote'
const STILL_MS = 1_500
/** Back, forward and bold, which are the notes' own with the platform's command key. */
const NOTES_KEYS: ReadonlySet<string> = new Set(['BracketLeft', 'BracketRight', 'KeyB'])
/** A load given up for the next one, which is no failure. */
const ABORTED = -3

export interface NotesViewDeps {
  shortcuts(): CustomShortcutOverrides
  send(state: NotesPageState): void
}

export class NotesView {
  private view: WebContentsView | null = null
  private host: BrowserWindow | null = null
  private page: string | null = null
  private shown = false
  private frozen = false
  private state: NotesPageState = 'loading'
  private ports: number[] = []
  private session: Session | null = null
  /** Tabs the page opened that went nowhere yet, held here or they would be collected. */
  private readonly emptyTabs = new Set<WebContentsView>()

  constructor(private readonly deps: NotesViewDeps) {}

  /** The ports of Kettu's own services, which the page never reaches. */
  setServicePorts(ports: readonly (number | null | undefined)[]): void {
    this.ports = ports.filter((port): port is number => typeof port === 'number')
  }

  /** Shows the notes at `url`; a page already there stays as it is unless `reload` is set. */
  show(window: BrowserWindow, url: string, bounds: NotesBounds, reload: boolean): void {
    if (!isNotesPage(url)) throw new Error('Not a RetainNote page')
    const view = this.attached(window)
    this.shown = true
    this.frozen = false
    this.setBounds(window, bounds)
    const moved = this.page === null || new URL(this.page).origin !== new URL(url).origin
    if (moved || reload || this.state === 'failed') {
      this.page = url
      this.tell('loading')
      // A reload keeps the note that is open, whose address the page writes itself.
      const now = view.webContents.getURL()
      void view.webContents.loadURL(!moved && isNotesPage(now) ? now : url).catch(() => {})
    } else {
      this.tell(this.state)
    }
    this.present()
  }

  setBounds(window: BrowserWindow, { x, y, width, height, radius }: NotesBounds): void {
    if (!this.view || this.host !== window) return
    this.view.setBounds({ x, y, width, height })
    this.view.setBorderRadius(radius)
  }

  /** Hides the page where `window` has it: its Notes page was left, or the window reloads. */
  hide(window: BrowserWindow): void {
    if (this.host !== window) return
    this.shown = false
    this.frozen = false
    this.present()
  }

  /** A still for menus and dialogs to lie over, the view hidden behind it. */
  async freeze(window: BrowserWindow): Promise<string | null> {
    const contents = this.host === window ? this.view?.webContents : undefined
    if (!contents || !this.shown || this.state !== 'ready') return null
    const image = await Promise.race([
      contents.capturePage().catch(() => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), STILL_MS)),
    ])
    if (!image || image.isEmpty() || !this.shown) return null
    const still = await encodeNativeImageToDataUrl(image)
    if (!this.shown) return null
    this.frozen = true
    this.present()
    return still
  }

  thaw(window: BrowserWindow): void {
    if (this.host !== window) return
    this.frozen = false
    this.present()
  }

  private present(): void {
    this.view?.setVisible(this.shown && !this.frozen && this.state !== 'failed')
  }

  private tell(state: NotesPageState): void {
    this.state = state
    this.deps.send(state)
  }

  private attached(window: BrowserWindow): WebContentsView {
    if (this.view?.webContents.isDestroyed()) this.view = null
    const view = this.view ?? this.make()
    if (this.host !== window) {
      window.contentView.addChildView(view)
      this.host = window
      window.once('closed', () => {
        if (this.host !== window) return
        this.host = null
        this.shown = false
      })
    }
    return view
  }

  private make(): WebContentsView {
    this.session ??= this.prepareSession()
    const view = new WebContentsView({
      webPreferences: {
        session: this.session,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    })
    this.view = view
    this.host = null
    this.page = null
    const contents = view.webContents
    contents.setWindowOpenHandler(({ url }) => {
      // The page opens an empty tab and gives it the note's address only then.
      if (url === 'about:blank') {
        return { action: 'allow', createWindow: (options) => this.emptyTab(options) }
      }
      if (notesNavigation(url, this.page) !== 'refuse') openIfExternal(url)
      return { action: 'deny' }
    })
    contents.on('before-input-event', (event, input) => {
      if (this.appShortcut(input)) event.preventDefault()
    })
    const guard = (event: { url: string; isMainFrame: boolean; preventDefault(): void }): void => {
      if (!event.isMainFrame) return
      const answer = notesNavigation(event.url, this.page)
      if (answer === 'allow') return
      event.preventDefault()
      if (answer === 'outside') openIfExternal(event.url)
    }
    contents.on('will-frame-navigate', guard)
    contents.on('will-redirect', guard)
    contents.on('did-finish-load', () => {
      if (this.state === 'failed') return
      this.tell('ready')
      this.present()
    })
    contents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
      if (!isMainFrame || code === ABORTED) return
      this.failed(`it did not load: ${description}`)
    })
    contents.on('render-process-gone', (_event, { reason }) => this.failed(`it ended: ${reason}`))
    contents.on('focus', () => this.host && notifyWindowChildFocus(this.host))
    contents.on('blur', () => this.host && notifyWindowChildBlur(this.host))
    return view
  }

  /** A tab the page opened empty: where it goes first opens in the system's browser instead. */
  private emptyTab(options: Electron.BrowserWindowConstructorOptions): WebContents {
    const { webContents } = options as { webContents?: WebContents }
    const tab = new WebContentsView(
      webContents ? { webContents } : { webPreferences: options.webPreferences },
    )
    const contents = tab.webContents
    this.emptyTabs.add(tab)
    contents.once('destroyed', () => this.emptyTabs.delete(tab))
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-frame-navigate', (event) => {
      event.preventDefault()
      openIfExternal(event.url)
      setImmediate(() => {
        if (!contents.isDestroyed()) contents.close()
      })
    })
    return contents
  }

  /** The app's shortcuts work while the page has the keyboard; NOTES_KEYS stay the notes'. */
  private appShortcut(input: Input): boolean {
    if (!this.host || (NOTES_KEYS.has(input.code) && !input.shift)) return false
    const key = forwardedKey(input, process.platform, this.deps.shortcuts())
    const contents = key ? liveContents(this.host) : null
    if (key && contents) sendEvent(contents, 'app:shortcut', key)
    return key !== null
  }

  private failed(why: string): void {
    log.warn(`RetainNote's page: ${why}`)
    this.tell('failed')
    this.present()
  }

  private prepareSession(): Session {
    const session = electronSession.fromPartition(PARTITION)
    session.setPermissionRequestHandler((_contents, permission, callback, details) =>
      callback(
        notesPermission(permission, {
          url: details.requestingUrl,
          isMainFrame: details.isMainFrame,
        }),
      ),
    )
    session.setPermissionCheckHandler((_contents, permission, origin, details) =>
      notesPermission(permission, {
        url: details.requestingUrl ?? origin,
        isMainFrame: details.isMainFrame,
      }),
    )
    session.setDevicePermissionHandler(() => false)
    // macOS asks the user for the microphone before the handlers above are asked, so the page is
    // told ahead that it may not use one.
    session.webRequest.onHeadersReceived(({ responseHeaders, resourceType }, callback) =>
      callback(
        resourceType === 'mainFrame' || resourceType === 'subFrame'
          ? { responseHeaders: withoutDevices(responseHeaders) }
          : {},
      ),
    )
    refuseRequests(session, ({ url }) => isForbiddenRequest(url, null, this.ports))
    return session
  }
}
