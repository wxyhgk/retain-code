// This app's own releases on GitHub: which is the newest, and its files with the checksums GitHub
// lists for them.

import {
  compareReleaseVersions,
  isProductRelease,
  PRODUCT_RELEASES_API_URL,
  RELEASES_URL,
} from '@shared/updates'
import { readBody } from './read-body'

const CHECK_TIMEOUT_MS = 15_000
const MAX_LIST = 2 * 1024 * 1024
// A name from the release becomes a path, so it holds nothing but a plain name.
const FILE_NAME = /^[A-Za-z0-9._-]+$/
const DIGEST = /^sha256:([0-9a-f]{64})$/

/** Why GitHub's list of releases could not be had; the app says it in the user's language. */
export class ReleasesError extends Error {
  constructor(
    readonly problem: 'http' | 'timeout' | 'invalid',
    message: string,
    readonly status = 0,
  ) {
    super(message)
    this.name = 'ReleasesError'
  }
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>

export interface ReleaseFile {
  name: string
  url: string
  sha256: string
}

export interface ProductRelease {
  version: string
  notes: string
  publishedAt: string | null
  files: ReleaseFile[]
}

/** The files GitHub lists for a release, each at its own address there and with its checksum. */
function releaseFiles(assets: unknown, version: string): ReleaseFile[] {
  if (!Array.isArray(assets)) return []
  return assets.flatMap((asset: Record<string, unknown> | null) => {
    const { name, browser_download_url: url, digest } = asset ?? {}
    if (typeof name !== 'string' || !FILE_NAME.test(name)) return []
    const sha256 = typeof digest === 'string' ? DIGEST.exec(digest)?.[1] : undefined
    if (!sha256 || url !== `${RELEASES_URL}/download/${version}/${name}`) return []
    return [{ name, url, sha256 }]
  })
}

/** The releases in GitHub's list, without drafts, previews and names that are no day. */
function listedReleases(list: unknown): ProductRelease[] {
  if (!Array.isArray(list))
    throw new ReleasesError('invalid', 'GitHub answered with no list of releases')
  const releases: ProductRelease[] = []
  for (const item of list as (Record<string, unknown> | null)[]) {
    const version = item?.tag_name
    if (typeof version !== 'string' || !isProductRelease(version)) continue
    if (item?.draft === true || item?.prerelease === true) continue
    releases.push({
      version,
      notes: typeof item?.body === 'string' ? item.body : '',
      publishedAt: typeof item?.published_at === 'string' ? item.published_at : null,
      files: releaseFiles(item?.assets, version),
    })
  }
  return releases
}

/** The newest release in GitHub's list, or null while there is none. */
export function newestRelease(list: unknown): ProductRelease | null {
  return listedReleases(list).reduce<ProductRelease | null>(
    (newest, release) =>
      newest && compareReleaseVersions(release.version, newest.version) <= 0 ? newest : release,
    null,
  )
}

async function readReleases(
  fetcher: Fetch,
  userAgent: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const timeout = AbortSignal.timeout(CHECK_TIMEOUT_MS)
  let body: Buffer | null
  try {
    const response = await fetcher(`${PRODUCT_RELEASES_API_URL}?per_page=20`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': userAgent,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (!response.ok) {
      void response.body?.cancel()
      throw new ReleasesError('http', `GitHub answered ${response.status}`, response.status)
    }
    body = await readBody(response, MAX_LIST)
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new ReleasesError('timeout', 'GitHub did not answer in time')
    }
    throw error
  }
  let list: unknown = null
  try {
    if (body) list = JSON.parse(body.toString('utf8'))
  } catch {
    // Said below, as for any answer that is no list.
  }
  return list
}

/** Asks GitHub for the newest release, or null while there is none. */
export async function latestRelease(
  fetcher: Fetch,
  userAgent: string,
): Promise<ProductRelease | null> {
  return newestRelease(await readReleases(fetcher, userAgent))
}

/** Asks GitHub for the release named `version`, or null when it lists none. */
export async function releaseNamed(
  version: string,
  fetcher: Fetch,
  userAgent: string,
  signal?: AbortSignal,
): Promise<ProductRelease | null> {
  const releases = listedReleases(await readReleases(fetcher, userAgent, signal))
  return releases.find((release) => release.version === version) ?? null
}
