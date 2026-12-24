// The Notes feature's surface for the rest of the app; its page loads when it first shows.

import { lazyPart } from '@renderer/components/lazy-part'

export { NOTES_ICON } from './icon'
export const NotesPage = lazyPart(() => import('./notes-page'))
