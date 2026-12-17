// The `apps.*` requests of the host's clients, windows and paired devices alike.

import type { RuntimeAnswer } from '@shared/artifact-capabilities'
import type { AppRequests } from '@shared/mini-apps'
import type { MiniApps } from './service'

type AppHandlers = {
  [M in keyof AppRequests]: (
    params: AppRequests[M]['params'],
    client: { portId: string },
  ) => Promise<AppRequests[M]['result']>
}

export function appHandlers(
  apps: MiniApps,
  send: (portId: string, stream: string, answer: RuntimeAnswer) => void,
): AppHandlers {
  return {
    'apps.list': () => apps.list(),
    'apps.create': ({ template, name, id }) =>
      apps.create(template, { name, ...(id === undefined ? {} : { id }) }),
    'apps.remove': async ({ id }) => {
      await apps.remove(id)
      return null
    },
    'apps.allow': ({ id, permission, allowed }) => apps.allow(id, permission, allowed),
    'apps.start': ({ id }) => apps.start(id),
    'apps.stop': ({ id }) => apps.stopApp(id),
    'apps.install': ({ id }) => apps.install(id),
    'apps.logs': ({ id }) => apps.logs(id),
    'apps.checkpoints': ({ id }) => apps.listCheckpoints(id),
    'apps.checkpoint': ({ id, label }) => apps.checkpoint(id, label),
    'apps.restore': ({ id, checkpoint }) => apps.restore(id, checkpoint),
    'apps.addFolder': ({ id, path }) => apps.addFolder(id, path),
    'apps.removeFolder': ({ id, folder }) => apps.removeFolder(id, folder),
    'apps.loaded': async ({ id }) => {
      await apps.loaded(id)
      return null
    },
    'apps.runtime': ({ id, message, stream }, { portId }) =>
      apps.message(portId, id, message, stream, (answer) => {
        if (stream !== undefined) send(portId, stream, answer)
      }),
  }
}
