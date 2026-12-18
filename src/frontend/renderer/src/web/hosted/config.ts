// Where the hosted web client signs in and reaches its hosts: the project's services, the copies a
// development build was pointed at when it was built, or, for the build a self-hosted account
// service serves, the address the page came from.

import { ACCOUNT_URL } from '@shared/account-api'
import { RELAY_URL } from '@shared/remote/relay'
import { regionKeys } from '@shared/remote/relay-regions'

export const HOSTED = __KETTU_HOSTED__

/** A build's address: `self` is the page's own origin. */
const built = (url: string): string => (url === 'self' ? location.origin : url)

export const accountUrl = (built(__KETTU_ACCOUNT_URL__) || ACCOUNT_URL).replace(/\/+$/, '')

/** Whether a self-hosted account service serves this build, whose computers need no pairing. */
export const ownService = __KETTU_ACCOUNT_URL__ === 'self'

export const relayUrl = built(__KETTU_RELAY_URL__) || RELAY_URL

/** The keys a region list may be signed with: only a development relay brings its own. */
export const regionListKeys = regionKeys(relayUrl, __KETTU_REGION_KEYS__)
