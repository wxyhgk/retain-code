// Orca plugins in Kettu (https://github.com/stablyai/orca, MIT). A package with Orca's
// `orca-plugin.json` and no `plugin.json` installs as a Kettu plugin whose file editors are its
// custom editors. Such an editor's entry is an ES module, often TypeScript, that imports others
// in the package: the host strips their types, points every import at a module of the package,
// and puts them all into the editor's page, which loads them from `blob:` URLs behind an import
// map and gives them Orca's `window.orca` over Kettu's editor bridge. Nothing in the graph may
// come from outside the package, and the page stays as offline as any other editor's.

import { stripTypeScriptTypes } from 'node:module'
import path from 'node:path'
import { parse as parseImports } from 'es-module-lexer/js'
import { FILE_EDITOR_ID, FILE_EDITOR_LIMITS, type FileEditorDecl } from '@shared/file-editors'
import { PLUGIN_NAME } from '@shared/plugins'
import { safeInlineJson } from '@shared/sandbox-html-inject'
import { t } from '../i18n'
import { refusal } from './manifest'

export const ORCA_MANIFEST_FILE = 'orca-plugin.json'
const MANIFEST_BYTES = 256 * 1024
const MANIFEST_SCHEMA = 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json'

/** The modules of one editor's graph, and their bytes in all. */
export const ORCA_GRAPH_LIMITS = { modules: 1_000, bytes: FILE_EDITOR_LIMITS.html } as const

/** The scheme an editor's modules are named by in its import map. */
const MODULE_SCHEME = 'kettu-plugin:'
const MODULE_FILE = /\.(?:m?ts|m?js)$/i
const TYPESCRIPT_FILE = /\.m?ts$/i

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Why an Orca package is refused, by its message. */
type OrcaReason =
  | 'notJson'
  | 'field'
  | 'execution'
  | 'noEditors'
  | 'outside'
  | 'missing'
  | 'notModule'
  | 'attributes'
  | 'module'
  | 'tooLarge'

const say = (key: OrcaReason, values: Record<string, unknown> = {}): never => {
  throw refusal(t(`plugins.orca.${key}`, values))
}

/** A string field of the Orca manifest, or the default when it is left out. */
function field(raw: Record<string, unknown>, key: string, fallback?: string): string {
  const value = raw[key]
  if (value === undefined && fallback !== undefined) return fallback
  if (typeof value !== 'string' || value.trim() === '' || value.length > 2_000) {
    return say('field', { field: key })
  }
  return value
}

/**
 * The Kettu manifest an Orca manifest installs as: its custom editors, which `parseManifest`
 * checks as it checks any plugin's, and what Kettu leaves out of it as warnings.
 */
export function orcaManifest(text: string): { manifest: string; warnings: string[] } {
  if (Buffer.byteLength(text) > MANIFEST_BYTES) say('notJson')
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return say('notJson')
  }
  if (!isRecord(raw)) return say('notJson')
  const warnings: string[] = []
  const id = field(raw, 'id')
  if (!PLUGIN_NAME.test(id)) say('field', { field: 'id' })
  const execution = raw.execution
  if (execution !== undefined && execution !== 'sandboxed-ui') {
    say('execution', { execution: String(execution).slice(0, 60) })
  }
  const contributes = isRecord(raw.contributes) ? raw.contributes : {}
  for (const key of Object.keys(contributes)) {
    if (key !== 'customEditors')
      warnings.push(t('plugins.orca.leftOut', { what: key.slice(0, 60) }))
  }
  if (Array.isArray(raw.capabilities) && raw.capabilities.length > 0) {
    warnings.push(t('plugins.orca.capabilities'))
  }
  const declared = contributes.customEditors
  if (!Array.isArray(declared) || declared.length === 0) return say('noEditors')
  const editors = declared.map((item: unknown, index) => {
    const at = `contributes.customEditors[${index}]`
    if (!isRecord(item)) return say('field', { field: at })
    const editorId = typeof item.id === 'string' ? item.id.toLowerCase() : ''
    if (!FILE_EDITOR_ID.test(editorId)) say('field', { field: `${at}.id` })
    const extensions = Array.isArray(item.extensions)
      ? item.extensions.map((extension: unknown) =>
          typeof extension === 'string' && !extension.startsWith('.')
            ? `.${extension}`.toLowerCase()
            : typeof extension === 'string'
              ? extension.toLowerCase()
              : extension,
        )
      : item.extensions
    const entry = typeof item.entry === 'string' ? item.entry.replace(/^\.\//, '') : ''
    return {
      id: editorId,
      title: typeof item.title === 'string' ? item.title : editorId,
      extensions,
      ...(Array.isArray(item.filenames) ? { filenames: item.filenames } : {}),
      entry: `./${entry}`,
      priority: item.priority === 'default' ? 'default' : 'option',
      content: item.contentKind === 'bytes' ? 'bytes' : 'text',
      runtime: 'orca',
    }
  })
  const description = typeof raw.description === 'string' ? raw.description : undefined
  const manifest = {
    $schema: MANIFEST_SCHEMA,
    name: id,
    displayName: typeof raw.name === 'string' ? raw.name : id,
    version: field(raw, 'version', '0.0.0'),
    ...(description ? { description } : {}),
    extensions: {
      'sh.kettu': { format: 1, permissions: ['files.editors'], editors },
    },
  }
  return { manifest: JSON.stringify(manifest), warnings }
}

/** An editor's modules by their name in its import map, and the name of the one it starts. */
export interface OrcaGraph {
  entry: string
  modules: Record<string, string>
}

const moduleName = (file: string): string =>
  MODULE_SCHEME + '/' + file.split('/').map(encodeURIComponent).join('/')

/** The file of the package an import names, or why it names none. */
function resolveImport(
  from: string,
  specifier: string,
  has: (file: string) => boolean,
): { file: string } | { problem: string } {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    return { problem: t('plugins.orca.outside', { specifier: specifier.slice(0, 200) }) }
  }
  const joined = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier))
  if (joined === '..' || joined.startsWith('../') || path.posix.isAbsolute(joined)) {
    return { problem: t('plugins.orca.outside', { specifier: specifier.slice(0, 200) }) }
  }
  const candidates = [
    joined,
    // TypeScript names a module by the file it compiles to.
    ...(joined.endsWith('.js') ? [joined.slice(0, -3) + '.ts'] : []),
    ...(joined.endsWith('.mjs') ? [joined.slice(0, -4) + '.mts'] : []),
    ...['.ts', '.mts', '.js', '.mjs', '/index.ts', '/index.js'].map((end) => joined + end),
  ]
  const file = candidates.find(has)
  if (!file) return { problem: t('plugins.orca.missing', { specifier: specifier.slice(0, 200) }) }
  if (!MODULE_FILE.test(file) || /\.d\.m?ts$/i.test(file)) {
    return { problem: t('plugins.orca.notModule', { specifier: specifier.slice(0, 200) }) }
  }
  return { file }
}

/**
 * The modules an Orca editor's entry starts, read with `read`: each one's types stripped and
 * its imports pointed at the others by name. Throws why when an import leaves the package, names
 * no module of it, or the graph is past its limits.
 */
export function orcaModules(entry: string, read: (file: string) => Buffer | undefined): OrcaGraph {
  const has = (file: string): boolean => read(file) !== undefined
  const modules: Record<string, string> = {}
  const queue = [entry]
  const seen = new Set(queue)
  let bytes = 0
  if (!has(entry)) say('missing', { specifier: entry })
  while (queue.length > 0) {
    const file = queue.shift()!
    const data = read(file)!
    const fail = (reason: string): never => say('module', { path: file, reason })
    let code = data.toString('utf8')
    if (TYPESCRIPT_FILE.test(file)) {
      try {
        code = stripTypeScriptTypes(code, { mode: 'strip' })
      } catch (error) {
        fail(String((error as Error)?.message ?? error).slice(0, 300))
      }
    }
    let imports: ReturnType<typeof parseImports>[0]
    try {
      imports = parseImports(code)[0]
    } catch (error) {
      return fail(String((error as Error)?.message ?? error).slice(0, 300))
    }
    const edits: { start: number; end: number; text: string }[] = []
    for (const found of imports) {
      // `import.meta`, and an import whose specifier is worked out as it runs.
      if (found.d === -2 || found.n === undefined) continue
      if (found.a > -1) fail(t('plugins.orca.attributes', { specifier: found.n.slice(0, 200) }))
      const target = resolveImport(file, found.n, has)
      if ('problem' in target) return fail(target.problem)
      if (!seen.has(target.file)) {
        seen.add(target.file)
        queue.push(target.file)
      }
      const name = moduleName(target.file)
      // A static import's span is the specifier inside its quotes, a dynamic one's the literal.
      edits.push({
        start: found.s,
        end: found.e,
        text: found.d === -1 ? name : JSON.stringify(name),
      })
    }
    for (const edit of edits.sort((a, b) => b.start - a.start)) {
      code = code.slice(0, edit.start) + edit.text + code.slice(edit.end)
    }
    bytes += Buffer.byteLength(code)
    if (seen.size > ORCA_GRAPH_LIMITS.modules || bytes > ORCA_GRAPH_LIMITS.bytes) {
      say('tooLarge', { mb: ORCA_GRAPH_LIMITS.bytes / (1024 * 1024) })
    }
    modules[moduleName(file)] = code
  }
  return { entry: moduleName(entry), modules }
}

// Orca's colours by the names its plugins use, from Kettu's theme the bridge paints.
const ORCA_STYLE =
  ':root{--orca-background:var(--bg-surface);--orca-foreground:var(--text-primary);' +
  '--orca-muted:var(--bg-subtle);--orca-muted-foreground:var(--text-secondary);' +
  '--orca-border:var(--border-default);--orca-accent:var(--bg-hover);' +
  '--orca-primary:var(--primary-from);--orca-primary-foreground:var(--primary-foreground);' +
  '--orca-destructive:var(--danger);--orca-ring:var(--focus)}'

// `window.orca` of an Orca custom editor, over Kettu's `window.kettuEditor`. What Kettu has no
// counterpart for rejects, so a plugin can tell and carry on.
const ORCA_SHIM = `(function (EXTENSIONS) {
  var k = window.kettuEditor;
  if (!k) return;
  var root = document.documentElement;
  function paint() {
    var dark = k.theme() === 'dark';
    root.classList.toggle('dark', dark);
    root.classList.toggle('light', !dark);
  }
  paint();
  function failure(code, message) { var error = new Error(message); error.code = code; return error; }
  function unavailable(area) {
    return new Proxy({}, { get: function (_, name) {
      if (typeof name !== 'string' || name === 'then') return undefined;
      return function () {
        return Promise.reject(failure('unsupported', 'orca.' + area + '.' + name + ' is not available in RetainCode'));
      };
    } });
  }
  function listen(list, item) {
    list.push(item);
    return { dispose: function () { var at = list.indexOf(item); if (at >= 0) list.splice(at, 1); } };
  }
  function call(handler, value) {
    try {
      var result = handler(value);
      if (result && typeof result.then === 'function') result.then(null, function (error) { console.error(error); });
      return result;
    } catch (error) { console.error(error); }
  }
  function fileType(name) {
    name = String(name || '').toLowerCase();
    var best = '';
    EXTENSIONS.forEach(function (end) {
      if (name.length > end.length && name.slice(-end.length) === end && end.length > best.length) best = end;
    });
    return best ? best.slice(1) : undefined;
  }
  var current = null, version = 0, locale = navigator.language || 'en';
  var waiting = [], documents = [], themes = [], flushes = [], sessions = [];
  k.onOpen(function (file) {
    version += 1;
    if (file.locale) locale = file.locale;
    current = Object.freeze({
      version: version,
      readOnly: !!file.readOnly,
      content: file.bytes ? { kind: 'bytes', bytes: file.bytes } : { kind: 'text', text: String(file.text || '') },
      fileType: fileType(file.name)
    });
    var first = waiting.length > 0;
    waiting.splice(0).forEach(function (resolve) { resolve(current); });
    if (!first) sessions.slice().forEach(function (session) { session.outside(current); });
    documents.slice().forEach(function (handler) { call(handler, current); });
  });
  k.onTheme(function () {
    paint();
    var payload = { colorScheme: k.theme() };
    themes.slice().forEach(function (handler) { call(handler, payload); });
  });
  function get() {
    return current ? Promise.resolve(current) : new Promise(function (resolve) { waiting.push(resolve); });
  }
  function applyEdit(edit) {
    if (!current) return Promise.reject(failure('conflict', 'There is no document yet'));
    if (current.readOnly) return Promise.reject(failure('not_permitted', 'The file is read-only'));
    if (!edit || edit.baseVersion !== current.version) return Promise.reject(failure('conflict', 'The document changed'));
    var content = edit.content;
    if (!content || content.kind !== 'text' || typeof content.text !== 'string') {
      return Promise.reject(failure('not_permitted', 'RetainCode saves text edits only'));
    }
    current = Object.freeze({ version: current.version, readOnly: false, content: { kind: 'text', text: content.text }, fileType: current.fileType });
    k.change(content.text);
    return Promise.resolve(null);
  }
  function session(options) {
    options = options || {};
    var decode = options.decode || function (content) {
      return content.kind === 'text' ? content.text : new TextDecoder().decode(content.bytes);
    };
    var encode = options.encode || function (value) { return { kind: 'text', text: String(value) }; };
    var wait = typeof options.debounceMs === 'number' && options.debounceMs >= 0 ? options.debounceMs : 250;
    return get().then(function (doc) {
      var base = decode(doc.content), value = base, dirty = false, timer = null, live = true, replaced = [];
      function send() {
        if (timer) { clearTimeout(timer); timer = null; }
        if (!dirty || !live) return Promise.resolve();
        dirty = false;
        var sent = value;
        return applyEdit({ baseVersion: current.version, content: encode(sent) }).then(function () { base = sent; });
      }
      var entry = {
        flush: send,
        outside: function (doc) {
          if (!live) return;
          var outside = decode(doc.content);
          if (dirty && options.merge) {
            value = options.merge(base, outside, value);
            base = outside;
            send().catch(function (error) { console.error(error); });
          } else {
            if (timer) { clearTimeout(timer); timer = null; }
            dirty = false;
            value = base = outside;
          }
          replaced.slice().forEach(function (handler) { call(handler, value); });
        }
      };
      sessions.push(entry);
      return Object.freeze({
        get value() { return value; },
        get readOnly() { return !!(current && current.readOnly); },
        change: function (next) {
          if (!live || (current && current.readOnly)) return;
          value = next;
          dirty = true;
          if (timer) clearTimeout(timer);
          timer = setTimeout(function () { send().catch(function (error) { console.error(error); }); }, wait);
        },
        flush: function () { return send(); },
        onReplace: function (handler) { return listen(replaced, handler); },
        dispose: function () {
          live = false;
          if (timer) clearTimeout(timer);
          var at = sessions.indexOf(entry);
          if (at >= 0) sessions.splice(at, 1);
        }
      });
    });
  }
  // Edits go out before Kettu saves or the focus leaves, which the bridge reports after these.
  function flushAll() {
    flushes.slice().forEach(function (handler) { call(handler, undefined); });
    sessions.slice().forEach(function (entry) { entry.flush().catch(function (error) { console.error(error); }); });
  }
  addEventListener('keydown', function (event) {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's') flushAll();
  }, true);
  addEventListener('blur', flushAll, true);
  window.orca = Object.freeze({
    api: Object.freeze({ version: 1 }),
    host: unavailable('host'),
    plugin: unavailable('plugin'),
    storage: unavailable('storage'),
    settings: unavailable('settings'),
    secrets: unavailable('secrets'),
    get locale() { return locale; },
    on: function (event, handler) {
      if (event === 'theme') return listen(themes, handler);
      if (event === 'editor.document') return listen(documents, handler);
      if (event === 'editor.flush') return listen(flushes, handler);
      return { dispose: function () {} };
    },
    document: Object.freeze({
      get: get,
      onDidChange: function (handler) {
        if (current) call(handler, current);
        return listen(documents, handler);
      },
      applyEdit: applyEdit,
      session: session
    })
  });
})`

// Loads the graph: each module at a `blob:` URL, named in an import map, then the entry.
const LOADER = `(function (MODULES, ENTRY) {
  var imports = {};
  Object.keys(MODULES).forEach(function (name) {
    imports[name] = URL.createObjectURL(new Blob([MODULES[name]], { type: 'text/javascript' }));
  });
  var map = document.createElement('script');
  map.type = 'importmap';
  map.textContent = JSON.stringify({ imports: imports });
  document.head.appendChild(map);
  import(ENTRY).catch(function (error) {
    console.error(error);
    var shown = document.createElement('pre');
    shown.style.cssText = 'margin:16px;white-space:pre-wrap;color:var(--danger)';
    shown.textContent = String((error && error.stack) || error);
    document.body.appendChild(shown);
  });
})`

/** The page of an Orca editor: Orca's API, then its modules. */
export function orcaEditorPage(
  graph: OrcaGraph,
  editor: Pick<FileEditorDecl, 'extensions'>,
): string {
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    `<style>${ORCA_STYLE}</style></head><body>` +
    `<script>${ORCA_SHIM}(${safeInlineJson(editor.extensions)})</script>` +
    `<script>${LOADER}(${safeInlineJson(graph.modules)}, ${safeInlineJson(graph.entry)})</script>` +
    '</body></html>'
  )
}

/** An Orca editor's page from the package `read` gives, or why it cannot have one. */
export function orcaPage(
  editor: Pick<FileEditorDecl, 'entry' | 'extensions'>,
  read: (file: string) => Buffer | undefined,
): string {
  const page = orcaEditorPage(orcaModules(editor.entry, read), editor)
  if (Buffer.byteLength(page) > FILE_EDITOR_LIMITS.html) {
    say('tooLarge', { mb: FILE_EDITOR_LIMITS.html / (1024 * 1024) })
  }
  return page
}
