// What an app is doing, in the one word its card and its bar show.

import { wantedPermissions, type AppSummary } from '@shared/mini-apps'

export type AppStateWord =
  'running' | 'starting' | 'stopped' | 'failed' | 'broken' | 'asks' | 'install' | 'installing'

/** Whether its own server still waits for the user to allow commands. */
export function needsRun(app: AppSummary): boolean {
  return (
    app.manifest.dev !== undefined &&
    wantedPermissions(app.manifest).includes('run') &&
    !app.allowed.includes('run')
  )
}

/** Null for a page without a server, which has nothing to say. */
export function stateOf(app: AppSummary): AppStateWord | null {
  if (app.problem) return 'broken'
  if (needsRun(app) || (app.asking?.length ?? 0) > 0) return 'asks'
  if (app.install === 'running') return 'installing'
  if (app.install) return 'install'
  if (app.run === 'failed' || app.backend === 'failed') return 'failed'
  if (app.run === 'starting' || app.backend === 'starting') return 'starting'
  if (app.run === 'not-required') return null
  // The web client shows a build, so a dev server that is off is nothing to tell there.
  if (app.run === 'stopped' && !window.kettu.appFrames) return null
  return app.run
}
