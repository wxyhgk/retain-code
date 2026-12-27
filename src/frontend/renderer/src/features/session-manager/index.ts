// What other features use of the session manager.

import { lazyPart } from '@renderer/components/lazy-part'

export { SessionManagerRow } from './foot-row'
export const SessionManagerPage = lazyPart(() => import('./session-manager-page'))
