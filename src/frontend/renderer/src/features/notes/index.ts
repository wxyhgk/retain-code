// The Notes feature's surface for the rest of the app; its page loads when it first shows.

import { lazy } from 'react'

export { NOTES_ICON } from './icon'
export const NotesPage = lazy(() => import('./notes-page'))
