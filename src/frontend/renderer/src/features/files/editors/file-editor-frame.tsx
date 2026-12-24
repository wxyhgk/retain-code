import { randomId } from '@shared/random-id'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { SANDBOX_FRAME_PATHS } from '@shared/artifact-policy'
import {
  buildFileEditorDoc,
  FILE_EDITOR_LIMITS,
  parseFileEditorMessage,
  type FileEditorContent,
  type FileEditorHostMessage,
} from '@shared/file-editors'
import type { FileContent } from '@shared/files'
import type { GenUiHostTheme } from '@shared/genui'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { PaneEmpty } from '@renderer/features/shell/panel-button'
import { readFileBytes } from '@renderer/lib/file-bytes'
import { bytes as formatBytes } from '@renderer/lib/format'
import { readFrameTheme, THEME_COLOR_TOKENS } from '@renderer/lib/frame-theme'
import { errorMessage } from '@renderer/lib/host'
import { watchFrameTheme } from '@renderer/lib/watch-frame-theme'
import type { FileEditor } from '@renderer/stores/file-editors'
import { autoSaveFile, getBuffer, saveFile, type OpenFile } from '@renderer/stores/files'
import { holdLiveDoc, liveKey } from '../kept-docs'
import { nameOf } from '../paths'

function readHostTheme(): GenUiHostTheme {
  const { mode, tokens } = readFrameTheme(THEME_COLOR_TOKENS)
  return { mode, vars: tokens }
}

/** How long a page may take to start before the pane says it did not. */
const START_MS = 10_000
/** How long after the focus left the page its last edit, sent as a field closes, still counts. */
const LEAVING_MS = 1_000

type TextContent = Extract<FileContent, { kind: 'text' }>

const editBuffer = () => import('../code-editor').then((module) => module.editBufferText)

/** The file's text as the page should show it: with the unsaved edits, when there are any. */
function shownText(projectPath: string, file: OpenFile, content: TextContent): string {
  const buffer = file.dirty ? getBuffer(projectPath, file.path) : undefined
  return buffer ? buffer.state.sliceDoc() : content.text
}

/**
 * A file in a plugin's editor, or in one of Kettu's own: the editor's page in an offline sandbox.
 * It gets the file and gives back text, which becomes the file's unsaved edits like any typing;
 * only while the user works in it, so a page cannot change a file on its own.
 */
export default function FileEditorFrame({
  projectPath,
  file,
  content,
  editor,
  title,
  onLeave,
}: {
  projectPath: string
  file: OpenFile
  content: FileContent
  editor: FileEditor
  title: string
  /** Shows the file in Kettu's own viewer or text editor instead. */
  onLeave: () => void
}) {
  const { t, i18n } = useTranslation(['files', 'common'])
  const frame = useRef<HTMLIFrameElement>(null)
  const [token] = useState(() => randomId())
  const [source, setSource] = useState<{ url: string; html: string | null } | null>(null)
  const [ready, setReady] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  /** The text the page has, its own edits included; null until it got the file. */
  const pageText = useRef<string | null>(null)
  const leftAt = useRef(0)

  useEffect(() => holdLiveDoc(liveKey(projectPath, file.path)), [projectPath, file.path])

  // The page starts once, in a document of its own: main's isolated one, or on the web the empty
  // sandboxed page its server has, which is given the HTML to become.
  const loadPage = useEffectEvent(() => editor.page())
  useEffect(() => {
    let gone = false
    let opened: string | null = null
    const frames = window.kettu.genui
    void (async () => {
      const html = buildFileEditorDoc(await loadPage(), token, readHostTheme())
      if (gone) return
      if (!frames) return setSource({ url: `${SANDBOX_FRAME_PATHS.strict}#${token}`, html })
      const url = await frames.openEditorFrame(html)
      if (gone) return void frames.closeFrame(url).catch(() => undefined)
      opened = url
      setSource({ url, html: null })
    })().catch((error: unknown) => {
      if (!gone) setProblem(errorMessage(error))
    })
    return () => {
      gone = true
      if (opened) void frames?.closeFrame(opened).catch(() => undefined)
    }
  }, [token])

  const post = useEffectEvent((message: FileEditorHostMessage, transfer: Transferable[] = []) => {
    frame.current?.contentWindow?.postMessage(message, '*', transfer)
  })

  const relPath = file.relativePath ?? file.path
  const readOnly =
    editor.content === 'bytes' || !!file.agent || content.kind !== 'text' || !content.editable
  const open = useEffectEvent((what: FileEditorContent) => {
    pageText.current = 'text' in what ? what.text : null
    post(
      {
        channel: 'kettu-editor-host',
        token,
        type: 'open',
        file: { name: nameOf(relPath), path: relPath, readOnly, locale: i18n.language },
        ...what,
      },
      'bytes' in what ? [what.bytes] : [],
    )
  })

  // Gives the page the file once it is ready, and again when the file is not what the page has:
  // it changed on disk, or its edits were dropped.
  useEffect(() => {
    if (!ready || editor.content !== 'text' || content.kind !== 'text') return
    const text = shownText(projectPath, file, content)
    if (text !== pageText.current) open({ text })
  }, [ready, editor.content, content, projectPath, file])

  const root = file.root ?? projectPath
  useEffect(() => {
    if (!ready || editor.content !== 'bytes') return
    let gone = false
    readFileBytes(root, relPath, () => gone).then(
      ({ bytes, size }) => {
        if (gone) return
        if (bytes) return open({ bytes })
        const limit = FILE_EDITOR_LIMITS.bytes
        setProblem(
          t('preview.tooLargeDescription', { size: formatBytes(size), limit: formatBytes(limit) }),
        )
      },
      (error: unknown) => {
        if (!gone) setProblem(errorMessage(error))
      },
    )
    return () => {
      gone = true
    }
    // A new `content` is a new read of the file, after it changed on disk.
  }, [ready, editor.content, content, root, relPath, t])

  const change = useEffectEvent(async (text: string) => {
    const inPage =
      document.activeElement === frame.current || Date.now() - leftAt.current < LEAVING_MS
    if (readOnly || content.kind !== 'text' || !inPage) return
    pageText.current = text
    const edit = await editBuffer()
    edit(projectPath, file.path, content, text, relPath)
  })
  // One after another, so a save takes the edit sent just before it.
  const queue = useRef(Promise.resolve())
  const receive = useEffectEvent((event: MessageEvent) => {
    if (!frame.current || event.source !== frame.current.contentWindow) return
    const shell = event.data as { kettuSandbox?: unknown; nonce?: unknown } | null
    if (source?.html && shell?.kettuSandbox === 'ready' && shell.nonce === token) {
      frame.current.contentWindow?.postMessage(
        { kettuSandbox: 'render', nonce: token, html: source.html },
        '*',
      )
      return
    }
    const message = parseFileEditorMessage(event.data, token)
    if (!message) return
    if (message.type === 'ready') {
      pageText.current = null
      setReady(true)
      return
    }
    queue.current = queue.current
      .then(async () => {
        if (message.type === 'change') await change(message.text)
        else if (message.type === 'save') await saveFile(projectPath, file.path)
        else await autoSaveFile(projectPath, file.path)
      })
      .catch((error: unknown) => console.error('A file editor’s edit failed', error))
  })

  useEffect(() => {
    const onMessage = (event: MessageEvent) => receive(event)
    const onFocus = () => {
      leftAt.current = Date.now()
    }
    window.addEventListener('message', onMessage)
    window.addEventListener('focus', onFocus)
    const stop = watchFrameTheme(() =>
      post({ channel: 'kettu-editor-host', token, type: 'theme', theme: readHostTheme() }),
    )
    return () => {
      window.removeEventListener('message', onMessage)
      window.removeEventListener('focus', onFocus)
      stop()
    }
  }, [token])

  useEffect(() => {
    if (ready || problem !== null) return
    const timer = setTimeout(() => setProblem(t('editors.noStart')), START_MS)
    return () => clearTimeout(timer)
  }, [ready, problem, t])

  if (problem !== null) {
    return (
      <PaneEmpty title={t('editors.failed', { editor: title })} text={problem}>
        <button type="button" className="kp-btn" onClick={onLeave}>
          {t('editors.openDefault')}
        </button>
      </PaneEmpty>
    )
  }
  return (
    <div className="absolute inset-0" data-file-editor="">
      {!ready && (
        <div className="absolute inset-0 flex flex-col gap-2 p-4">
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-4 w-3/5" />
        </div>
      )}
      {source && (
        <iframe
          ref={frame}
          title={title}
          className="size-full border-0"
          style={{ visibility: ready ? 'visible' : 'hidden' }}
          sandbox="allow-scripts"
          allow=""
          referrerPolicy="no-referrer"
          src={source.url}
        />
      )}
    </div>
  )
}
