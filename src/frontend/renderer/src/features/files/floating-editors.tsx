import { Cancel01Icon, MinusSignIcon, SquareArrowDownLeftIcon } from '@hugeicons/core-free-icons'
import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { PartBoundary } from '@renderer/components/part-boundary'
import { lazyPart } from '@renderer/components/lazy-part'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { cn } from '@renderer/lib/utils'
import {
  chooseFileEditor,
  closeFloating,
  minimizeFloating,
  NO_EDITOR,
  raiseFloating,
  useFloatingEditorsStore,
  type FloatingEditor,
} from '@renderer/stores/file-editors'
import { holdOpenFile, openFile, useFilesStore } from '@renderer/stores/files'
import { useEditorTitle } from './editors/editor-title'
import { useEditorOf } from './editors/use-editor-of'
import { Lines } from './file-preview'
import { FileTypeIcon } from './file-type-icon'
import { nameOf } from './paths'

const FileEditorFrame = lazyPart(() => import('./editors/file-editor-frame'))

// Over the workbench and under menus and dialogs, which sit at z-50.
const WINDOW_LAYER = 40
const BUBBLE_LAYER = 45
const DRAG_LAYER = 46
const MIN_WIDTH = 280
const MIN_HEIGHT = 220
const START_WIDTH = 440
const START_HEIGHT = 520
/** How far from the window's edges a floating window starts, and stays when dragged. */
const MARGIN = 16
/** How far each further window starts from the one before it. */
const CASCADE = 28

interface Box {
  x: number
  y: number
  width: number
  height: number
}

const clampBox = (box: Box): Box => {
  const width = Math.max(MIN_WIDTH, Math.min(box.width, innerWidth - MARGIN * 2))
  const height = Math.max(MIN_HEIGHT, Math.min(box.height, innerHeight - MARGIN * 2))
  return {
    width,
    height,
    x: Math.max(MARGIN, Math.min(box.x, innerWidth - width - MARGIN)),
    y: Math.max(MARGIN, Math.min(box.y, innerHeight - height - MARGIN)),
  }
}

/** Files' page editors floating over the app, and the bubbles the minimized ones become. */
export default function FloatingEditors() {
  const floating = useFloatingEditorsStore((s) => s.floating)
  const order = [...floating].sort((a, b) => a.raised - b.raised)
  const minimized = floating.filter((item) => item.minimized)
  return (
    <>
      {floating.map((item, index) => (
        <FloatingWindow
          key={item.id}
          item={item}
          index={index}
          layer={WINDOW_LAYER + order.indexOf(item)}
        />
      ))}
      {minimized.length > 0 && (
        <div
          className="app-region-no-drag fixed top-1/2 right-3 flex -translate-y-1/2 flex-col gap-2"
          style={{ zIndex: BUBBLE_LAYER }}
        >
          {minimized.map((item) => (
            <FloatingBubble key={item.id} item={item} />
          ))}
        </div>
      )}
    </>
  )
}

function useFloatingFile(item: FloatingEditor) {
  return useFilesStore((s) => s.open[item.projectPath]?.find((file) => file.path === item.path))
}

function FloatingWindow({
  item,
  index,
  layer,
}: {
  item: FloatingEditor
  index: number
  layer: number
}) {
  const { t } = useTranslation(['files', 'common'])
  const titleOf = useEditorTitle()
  const file = useFloatingFile(item)
  const [box, setBox] = useState<Box>(() =>
    clampBox({
      width: START_WIDTH,
      height: START_HEIGHT,
      x: innerWidth - START_WIDTH - MARGIN * 2 - index * CASCADE,
      y: innerHeight - START_HEIGHT - MARGIN * 4 - index * CASCADE,
    }),
  )
  const [moving, setMoving] = useState<'move' | 'resize' | null>(null)
  const section = useRef<HTMLElement>(null)
  const stopMoving = useRef<(() => void) | null>(null)

  // The window keeps its file open after the pane shows another one or closes its tab; a file
  // removed from disk closes the window.
  useEffect(() => holdOpenFile(item.projectPath, item.path), [item.projectPath, item.path])
  const gone = !file
  useEffect(() => {
    if (gone) closeFloating(item.id)
  }, [gone, item.id])

  useEffect(() => {
    const onResize = () => setBox((current) => clampBox(current))
    addEventListener('resize', onResize)
    return () => {
      removeEventListener('resize', onResize)
      stopMoving.current?.()
    }
  }, [])

  // A drag writes the box straight to the element and hands it to React when it ends: a render
  // for every pointer move lands a frame late or not at all, which made the window trail the
  // pointer. The window's own listeners follow it, over a cover that keeps every page's frame
  // from taking the events while it moves.
  const start = (event: PointerEvent<HTMLElement>, resize: boolean) => {
    const node = section.current
    if (!node || event.button !== 0 || (event.target as HTMLElement).closest('button')) return
    event.preventDefault()
    stopMoving.current?.()
    const from = { x: event.clientX, y: event.clientY }
    const origin = box
    let next = box
    const move = (moved: globalThis.PointerEvent) => {
      const dx = moved.clientX - from.x
      const dy = moved.clientY - from.y
      next = clampBox(
        resize
          ? { ...origin, width: origin.width + dx, height: origin.height + dy }
          : { ...origin, x: origin.x + dx, y: origin.y + dy },
      )
      node.style.transform = `translate3d(${next.x}px, ${next.y}px, 0)`
      if (resize) {
        node.style.width = `${next.width}px`
        node.style.height = `${next.height}px`
      }
    }
    const end = () => {
      stopMoving.current = null
      removeEventListener('pointermove', move)
      removeEventListener('pointerup', end)
      removeEventListener('pointercancel', end)
      removeEventListener('blur', end)
      setMoving(null)
      setBox(next)
    }
    addEventListener('pointermove', move)
    addEventListener('pointerup', end)
    addEventListener('pointercancel', end)
    addEventListener('blur', end)
    stopMoving.current = end
    setMoving(resize ? 'resize' : 'move')
  }

  if (!file) return null
  const relPath = file.relativePath ?? file.path
  return (
    <section
      className={cn(
        'app-region-no-drag fixed top-0 left-0 flex flex-col overflow-hidden rounded-2xl border border-(--border-subtle) bg-(--bg-surface) text-ui shadow-(--shell-dialog-shadow)',
        'animate-in duration-(--duration-fast) ease-standard fade-in-0 zoom-in-95',
        moving && 'will-change-transform',
      )}
      ref={section}
      hidden={item.minimized}
      style={{
        zIndex: layer,
        width: box.width,
        height: box.height,
        transform: `translate3d(${box.x}px, ${box.y}px, 0)`,
      }}
      aria-label={nameOf(relPath)}
      onPointerDownCapture={() => raiseFloating(item.id)}
    >
      <header
        className="flex h-10 shrink-0 cursor-grab items-center gap-2 border-b border-(--border-subtle) bg-(--bg-subtle) pr-1.5 pl-3 select-none active:cursor-grabbing"
        onPointerDown={(event) => start(event, false)}
      >
        <FileTypeIcon path={relPath} projectPath={item.projectPath} className="size-4 shrink-0" />
        <span className="min-w-0 truncate font-medium text-primary">{nameOf(relPath)}</span>
        <FloatingTitle item={item} file={file} titleOf={titleOf} />
        <div className="ml-auto flex shrink-0 items-center">
          <WindowButton label={t('editors.minimize')} onClick={() => minimizeFloating(item.id)}>
            <PaneIcon icon={MinusSignIcon} />
          </WindowButton>
          <WindowButton
            label={t('editors.dock')}
            onClick={() => {
              // Shows the file in the pane again, in a tab of its own if its tab is gone.
              openFile(item.projectPath, file.relativePath ?? file.path, null, {
                ...(file.root && { root: file.root }),
                ...(file.agent && { agent: file.agent }),
              })
              closeFloating(item.id)
            }}
          >
            <PaneIcon icon={SquareArrowDownLeftIcon} />
          </WindowButton>
          <WindowButton label={t('common:actions.close')} onClick={() => closeFloating(item.id)}>
            <PaneIcon icon={Cancel01Icon} />
          </WindowButton>
        </div>
      </header>
      <div className="relative min-h-0 flex-1">
        <FloatingBody item={item} />
      </div>
      <div
        className="absolute right-0 bottom-0 size-4 cursor-nwse-resize"
        onPointerDown={(event) => start(event, true)}
      />
      {moving &&
        createPortal(
          <div
            className={cn(
              'fixed inset-0',
              moving === 'resize' ? 'cursor-nwse-resize' : 'cursor-grabbing',
            )}
            style={{ zIndex: DRAG_LAYER }}
          />,
          document.body,
        )}
    </section>
  )
}

function FloatingTitle({
  item,
  file,
  titleOf,
}: {
  item: FloatingEditor
  file: NonNullable<ReturnType<typeof useFloatingFile>>
  titleOf: ReturnType<typeof useEditorTitle>
}) {
  const { editors } = useEditorOf(item.projectPath, file)
  const editor = editors.find((other) => other.key === item.editorKey)
  return editor ? (
    <span className="min-w-0 truncate text-small text-tertiary">{titleOf(editor)}</span>
  ) : null
}

function FloatingBody({ item }: { item: FloatingEditor }) {
  const file = useFloatingFile(item)!
  const titleOf = useEditorTitle()
  const { editors, pending } = useEditorOf(item.projectPath, file)
  const editor = editors.find((other) => other.key === item.editorKey)
  // An editor no longer there, such as a plugin turned off, takes its window with it.
  const missing = !pending && !!file.content && !editor
  useEffect(() => {
    if (missing) closeFloating(item.id)
  }, [missing, item.id])
  if (!file.content || !editor) return <Lines />
  return (
    <PartBoundary fallback={<Lines />}>
      <FileEditorFrame
        key={`${editor.key}\0${editor.revision}`}
        projectPath={item.projectPath}
        file={file}
        content={file.content}
        editor={editor}
        title={titleOf(editor)}
        onLeave={() => {
          chooseFileEditor(file.relativePath ?? file.path, NO_EDITOR)
          closeFloating(item.id)
        }}
      />
    </PartBoundary>
  )
}

function FloatingBubble({ item }: { item: FloatingEditor }) {
  const { t } = useTranslation(['files', 'common'])
  const file = useFloatingFile(item)
  if (!file) return null
  const relPath = file.relativePath ?? file.path
  return (
    <div className="group relative">
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              className="flex size-11 items-center justify-center rounded-full border border-(--border-subtle) bg-(--bg-surface) shadow-(--shell-dialog-shadow) transition-transform duration-(--duration-fast) ease-standard hover:scale-105 focus-visible:ring-2 focus-visible:ring-(--focus) focus-visible:outline-none active:scale-95"
              aria-label={t('editors.restore', { name: nameOf(relPath) })}
              onClick={() => raiseFloating(item.id)}
            />
          }
        >
          <FileTypeIcon path={relPath} projectPath={item.projectPath} className="size-5" />
        </TooltipTrigger>
        <TooltipContent side="left">{nameOf(relPath)}</TooltipContent>
      </Tooltip>
      <button
        type="button"
        className="absolute -top-1 -left-1 flex size-4.5 items-center justify-center rounded-full bg-(--bg-subtle) text-secondary opacity-0 shadow-(--shell-dialog-shadow) transition-opacity duration-(--duration-fast) group-hover:opacity-100 hover:text-primary focus-visible:opacity-100"
        aria-label={t('common:actions.close')}
        onClick={() => closeFloating(item.id)}
      >
        <PaneIcon icon={Cancel01Icon} size={10} />
      </button>
    </div>
  )
}

function WindowButton({
  label,
  onClick,
  children,
}: {
  label: string
  onClick: () => void
  children: ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className="flex size-7 items-center justify-center rounded-md text-secondary hover:bg-(--bg-hover) hover:text-primary focus-visible:ring-2 focus-visible:ring-(--focus) focus-visible:outline-none"
            aria-label={label}
            onClick={onClick}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}
