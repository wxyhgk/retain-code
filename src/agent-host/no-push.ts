// "Agents may commit, not push": a guardrail in the environment an agent starts with, which the
// agent can work around, not a sandbox. Kettu's own git runs in another environment.

import { withGitConfig } from '@shared/git'

/** No git remote helper has this name, so git reports it as it stops; the name is the reason. */
const NO_HELPER = 'kettu-agents-may-not-push'

/**
 * The environment with git pushing nowhere: an address pushed to goes to a remote helper that does
 * not exist. Fetching and the repository's own configuration stay as they are. The empty prefix
 * matches every address, but git prefers a longer one of the user's own, and ignores it for a
 * remote with a push address of its own.
 */
export function withoutPush<E extends Record<string, string | undefined>>(env: E): E {
  return withGitConfig(env, `url.${NO_HELPER}::.pushInsteadOf`, '')
}
