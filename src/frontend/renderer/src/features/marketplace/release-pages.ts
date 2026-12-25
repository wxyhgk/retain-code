// Lets go of the directory's pages some time after the Marketplace closes. Each item carries its
// pictures as data URLs, megabytes a page, and a page this old is read again on the next visit
// anyway, from the copy the host keeps.

import { useEffect } from 'react'
import { useHostScope } from '@renderer/stores/host-scope'

/** As long as the store shows a page without reading it again. */
const KEEP_MS = 5 * 60_000

type Store = ReturnType<typeof useHostScope>['useMarketplaceStore']

const read = new Set<Store>()
let timer: ReturnType<typeof setTimeout> | undefined

/** Notes a computer's store whose pages the open Marketplace reads. */
export function notePagesRead(store: Store): void {
  read.add(store)
}

export function useReleasePagesAfterClose(): void {
  useEffect(() => {
    clearTimeout(timer)
    return () => {
      timer = setTimeout(() => {
        for (const store of read) store.setState({ communityPages: {} })
        read.clear()
      }, KEEP_MS)
    }
  }, [])
}
