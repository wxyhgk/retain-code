// How the web client's build groups its modules into files. Left alone the bundler makes a file of
// each set of modules the same pages share, and the app then starts with hundreds of small ones.
// Here each stage of the start, the entry, the sign-in page, the pages before the app and the app
// itself, gets one file of what it statically imports and no earlier stage did. A module's imports
// are always of its own stage or an earlier one, so the files never import each other in a circle.

import path from 'node:path'
import { normalizePath } from 'vite'

export interface ModuleGraph {
  getModuleInfo(
    id: string,
  ): { importedIds: readonly string[]; dynamicallyImportedIds: readonly string[] } | null
}

interface Stage {
  name: string
  /** The files it starts from, below the renderer's sources; a build may lack some. */
  roots: readonly string[]
}

const STAGES: readonly Stage[] = [
  { name: 'core', roots: ['web/main.tsx'] },
  {
    name: 'start',
    roots: [
      'web/hosted/start.tsx',
      'web/hosted/sign-in-page.tsx',
      'web/relay/start.tsx',
      'stores/settings.ts',
    ],
  },
  {
    name: 'pages',
    roots: [
      'web/pairing-page.tsx',
      'web/hosted/account-page.tsx',
      '../../../common/shared/remote/pair.ts',
    ],
  },
  // The page of someone who was let into one session, which must not bring the app with it.
  { name: 'guest', roots: ['web/guest/start.tsx'] },
  {
    name: 'app',
    roots: [
      'web/launch.ts',
      'web/virtual-frames.ts',
      'web/runtime-relay.ts',
      'app/bootstrap.ts',
      'app/render.tsx',
    ],
  },
  // Loaded as soon as the app is idle, for the first conversation shown.
  {
    name: 'thread',
    roots: [
      'features/session/markdown/markdown-impl.tsx',
      'features/session/entries/sent-markdown.tsx',
    ],
  },
]

const APP_PACKAGES = 'app-packages'
const PACKAGE = /[\\/]node_modules[\\/]/
/**
 * A package's entry that only passes on what its other modules export. Following it would take the
 * whole package along for the one function a stage uses; left out, the bundler places that itself.
 */
const PASSING_ON = /[\\/]@pierre[\\/]diffs[\\/]dist[\\/]index\.js$/
/** React's renderer, which every page imports as it is about to show. */
const REACT = /[\\/]react-dom[\\/]client\.js$/

function readStages(renderer: string, graph: ModuleGraph): Map<string, string> {
  const stages = new Map<string, string>()
  for (const { name, roots } of STAGES) {
    const queue = roots.map((root) => normalizePath(path.resolve(renderer, root)))
    for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
      const info = stages.has(id) || PASSING_ON.test(id) ? null : graph.getModuleInfo(id)
      if (!info) continue
      stages.set(id, name)
      queue.push(...info.importedIds)
      if (name === 'start')
        queue.push(...info.dynamicallyImportedIds.filter((to) => REACT.test(to)))
    }
  }
  return stages
}

interface ChunkGroup {
  name: (id: string, graph: ModuleGraph) => string | null
  priority: number
}

/**
 * The `codeSplitting` groups, the earliest stage first: a group takes what its modules import with
 * them unless one before it did. `renderer` is the folder of the renderer's sources.
 */
export function webChunkGroups(renderer: string): ChunkGroup[] {
  let stages: Map<string, string> | null = null
  const chunkOf = (id: string, graph: ModuleGraph): string | null => {
    stages ??= readStages(renderer, graph)
    const stage = stages.get(id)
    if (!stage) return null
    return stage === 'app' && PACKAGE.test(id) ? APP_PACKAGES : stage
  }
  // The app's packages import none of its modules, so they go before it.
  const names = STAGES.flatMap(({ name }) => (name === 'app' ? [APP_PACKAGES, name] : [name]))
  return names.map((name, index) => ({
    name: (id, graph) => (chunkOf(id, graph) === name ? name : null),
    priority: names.length - index,
  }))
}
