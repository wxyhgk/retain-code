// The editors plugins give files in the Files pane: what a manifest declares, which editor a file
// opens with, and the document an editor's page runs in. The page is the plugin's own HTML in an
// offline sandbox of an opaque origin, which talks to the pane over checked messages only.
// The contribution follows Orca's `customEditors` (https://github.com/stablyai/orca, MIT).

import type { GenUiHostTheme } from './genui'
import type { PluginTexts } from './plugins'
import { injectSandboxedHtmlHead, safeInlineJson } from './sandbox-html-inject'

export const FILE_EDITORS_PERMISSION = 'files.editors'
export const FILE_EDITOR_ID = /^[a-z][a-z0-9-]{0,39}$/
/** An extension as a manifest writes it: with its dot, and more than one part, as `.test.csv`. */
export const FILE_EDITOR_EXTENSION = /^(?:\.[a-z0-9_+-]{1,32}){1,4}$/

export const FILE_EDITOR_LIMITS = {
  /** Editors one plugin declares. */
  editors: 16,
  /** Extensions, and file names, one editor takes. */
  patterns: 32,
  fileName: 120,
  title: 60,
  /** Bytes of an editor's page, which holds its scripts and styles. */
  html: 4 * 1024 * 1024,
  /** Bytes of a file handed to an editor that reads bytes, past what Kettu's text editor opens. */
  bytes: 32 * 1024 * 1024,
  /**
   * Bytes of one read of it. The whole file in base64 is past a paired device's longest message,
   * and one this long leaves room for other answers between the reads.
   */
  chunk: 4 * 1024 * 1024,
  /** Texts an editor looks for in a file, their length, and the bytes at its start they are in. */
  contains: 8,
  containsText: 120,
  head: 16 * 1024,
} as const

/** The page and the bridge put into it, as main serves it. */
export const FILE_EDITOR_FRAME_BYTES = FILE_EDITOR_LIMITS.html + 64 * 1024

/**
 * An editor page's policy: GenUI's offline one, with scripts at `blob:` URLs as well. An Orca
 * editor is a graph of ES modules, which load from URLs; its page makes them from its own inline
 * text, so this reaches nothing the inline scripts could not, and the page stays offline.
 */
export const FILE_EDITOR_CSP =
  "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; " +
  "img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; " +
  "base-uri 'none'; frame-src 'none'; object-src 'none'"

export interface FileEditorDecl {
  id: string
  title: PluginTexts
  /** Lower case and with the dot; the longest that fits the file's name counts. */
  extensions: string[]
  /** Whole file names in lower case. */
  filenames: string[]
  /** The page's file inside the package, without the leading `./`. */
  entry: string
  /** `default` opens its files by itself; `option` waits to be picked under "Open with". */
  priority: 'default' | 'option'
  /** `text` edits the file's text; `bytes` only shows the file, whatever it holds. */
  content: 'text' | 'bytes'
  /** Takes only files with one of these texts near their start, as a program's banner in a log. */
  contains?: string[]
  /**
   * `orca`: the entry is an ES module of an Orca custom editor, TypeScript or JavaScript, which
   * the host loads with its imports into a page that gives it Orca's `window.orca`. Left out for
   * an entry that is the page itself.
   */
  runtime?: 'orca'
}

const nameOf = (path: string): string =>
  path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1).toLowerCase()

/** How closely an editor fits a file: its whole name, else by the extension's length; 0 for none. */
export function editorFit(
  editor: Pick<FileEditorDecl, 'extensions' | 'filenames'>,
  path: string,
): number {
  const name = nameOf(path)
  if (editor.filenames.includes(name)) return 1_000
  return editor.extensions.reduce(
    // A name that is only the extension, as `.csv`, is a hidden file without one.
    (best, extension) =>
      name.length > extension.length && name.endsWith(extension)
        ? Math.max(best, extension.length)
        : best,
    0,
  )
}

/**
 * The editors that open a file, the closest fit first and otherwise in the order given. `head` is
 * the file's start; before it is read, editors that look for a text in it are left out.
 */
export function editorsFor<T extends Pick<FileEditorDecl, 'extensions' | 'filenames' | 'contains'>>(
  editors: readonly T[],
  path: string,
  head: string | null,
): T[] {
  const start = head?.slice(0, FILE_EDITOR_LIMITS.head) ?? ''
  return editors
    .filter(({ contains }) => !contains || contains.some((text) => start.includes(text)))
    .map((editor) => ({ editor, fit: editorFit(editor, path) }))
    .filter(({ fit }) => fit > 0)
    .sort((a, b) => b.fit - a.fit)
    .map(({ editor }) => editor)
}

/** What a choice of editor is kept by: the file's extension, or its name without one. */
export function fileTypeKey(path: string): string {
  const name = nameOf(path)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot) : name
}

/** What the pane tells an editor's page. */
export type FileEditorContent = { text: string } | { bytes: ArrayBuffer }
export interface FileEditorInfo {
  name: string
  path: string
  readOnly: boolean
  locale: string
}

export type FileEditorHostMessage = { channel: 'kettu-editor-host'; token: string } & (
  | ({ type: 'open'; file: FileEditorInfo } & FileEditorContent)
  | { type: 'theme'; theme: GenUiHostTheme }
)

/** What an editor's page may say, after the check of where it came from. */
export type FileEditorMessage =
  | { type: 'ready' | 'save' }
  /** The focus left the page, which saves its edits as leaving the text editor does. */
  | { type: 'leave' }
  | { type: 'change'; text: string }

/** Reads a message of the page that holds `token`; null for any other and for one that is none. */
export function parseFileEditorMessage(data: unknown, token: string): FileEditorMessage | null {
  if (!data || typeof data !== 'object') return null
  const message = data as Record<string, unknown>
  if (message.channel !== 'kettu-editor' || message.token !== token) return null
  if (message.type === 'ready' || message.type === 'save' || message.type === 'leave') {
    return { type: message.type }
  }
  if (message.type === 'change' && typeof message.text === 'string') {
    return { type: 'change', text: message.text }
  }
  return null
}

const BASE_STYLE =
  '<style data-kettu-editor-base>:root{font-family:-apple-system,BlinkMacSystemFont,"Inter","Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}' +
  'html,body{margin:0;height:100%;background:var(--bg-surface);color:var(--text-primary);font-size:13px;line-height:1.5}' +
  '*,*::before,*::after{box-sizing:border-box}</style>'

const BRIDGE = `(function () {
  var opened = null, opens = [], themes = [], theme = 'light';
  function post(type, extra) {
    parent.postMessage(Object.assign({ channel: 'kettu-editor', token: TOKEN, type: type }, extra), '*');
  }
  function paint(next) {
    theme = next.mode === 'dark' ? 'dark' : 'light';
    var root = document.documentElement;
    root.setAttribute('data-theme', theme);
    root.style.colorScheme = theme;
    Object.keys(next.vars || {}).forEach(function (name) {
      root.style.setProperty(name, String(next.vars[name]));
    });
  }
  function call(listeners, value) {
    listeners.forEach(function (listener) {
      try { listener(value); } catch (error) { console.error(error); }
    });
  }
  window.kettuEditor = Object.freeze({
    onOpen: function (listener) {
      opens.push(listener);
      if (opened) listener(opened);
    },
    onTheme: function (listener) { themes.push(listener); },
    theme: function () { return theme; },
    change: function (text) {
      if (opened && !opened.readOnly) post('change', { text: String(text) });
    },
    save: function () { post('save'); }
  });
  paint(THEME);
  addEventListener('message', function (event) {
    var data = event.data;
    if (event.source !== parent || !data || data.channel !== 'kettu-editor-host' || data.token !== TOKEN) return;
    if (data.type === 'theme') { paint(data.theme); call(themes, theme); return; }
    if (data.type !== 'open') return;
    opened = Object.assign({}, data.file, data.bytes ? { bytes: data.bytes } : { text: data.text });
    call(opens, opened);
  });
  addEventListener('keydown', function (event) {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
    if (event.key.toLowerCase() !== 's') return;
    event.preventDefault();
    var active = document.activeElement;
    if (active && active.blur) active.blur();
    post('save');
  });
  addEventListener('blur', function () { post('leave'); });
  addEventListener('DOMContentLoaded', function () { post('ready'); });
})();`

/** The page an editor runs in: the plugin's HTML behind the offline policy and the bridge. */
export function buildFileEditorDoc(html: string, token: string, theme: GenUiHostTheme): string {
  const bridge = BRIDGE.replaceAll('TOKEN', () => safeInlineJson(token)).replace('THEME', () =>
    safeInlineJson(theme),
  )
  return injectSandboxedHtmlHead(
    html,
    `<meta http-equiv="Content-Security-Policy" content="${FILE_EDITOR_CSP}">${BASE_STYLE}` +
      `<script>${bridge}</script>`,
    { fragmentHeadPrefix: '<meta charset="utf-8">' },
  )
}
