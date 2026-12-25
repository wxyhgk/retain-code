// Who else is in a shared session, where they read, and following one of them.

import { initFollow } from './follow'
import { initMarks } from './marks'
import { initReports } from './report'

export { FollowBar } from './follow-bar'
export { PeopleHere } from './people-here'
export { presenceHostClosed, presenceHostOpened } from './report'

export function initPresence(): void {
  initReports()
  initFollow()
  initMarks()
}
