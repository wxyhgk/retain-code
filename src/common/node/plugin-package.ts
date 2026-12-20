// A synced plugin's files as one compressed block. A sync item may hold 2 MB, the most the hosted
// relay and Kettu's cloud take, and base64 files in JSON would fill that with a 1.5 MB plugin.

import { promisify } from 'node:util'
import { brotliCompress, brotliDecompress, constants } from 'node:zlib'
import { PLUGIN_SYNC_BYTES, type HostSyncPluginFile } from '@shared/config-sync-bridge'

const compress = promisify(brotliCompress)
const decompress = promisify(brotliDecompress)

/** The most a block may hold: in base64, with the rest of the item, it stays below 2 MB. */
export const PACKED_BYTES = 1_500_000
/** Room for the paths beside the files themselves. */
const MAX_UNPACKED = PLUGIN_SYNC_BYTES + 2 * 1024 * 1024

/** The files one after another, behind a line of JSON that names each with its length. */
export function packFiles(files: readonly HostSyncPluginFile[]): Promise<Buffer> {
  const contents = files.map((file) => Buffer.from(file.dataBase64, 'base64'))
  const index = files.map((file, at) => [file.path, contents[at]!.byteLength])
  return compress(Buffer.concat([Buffer.from(`${JSON.stringify(index)}\n`), ...contents]), {
    params: { [constants.BROTLI_PARAM_QUALITY]: 9, [constants.BROTLI_PARAM_LGWIN]: 24 },
  })
}

/** The files of a block `packFiles` made; it throws on any other. */
export async function unpackFiles(packed: Uint8Array): Promise<HostSyncPluginFile[]> {
  const block = await decompress(packed, { maxOutputLength: MAX_UNPACKED })
  const end = block.indexOf('\n')
  const index = JSON.parse(block.toString('utf8', 0, end)) as [string, number][]
  let at = end + 1
  return index.map(([path, length]) => {
    if (!Number.isSafeInteger(length) || length < 0 || at + length > block.byteLength) {
      throw new Error('The packed plugin is incomplete')
    }
    const dataBase64 = block.toString('base64', at, at + length)
    at += length
    return { path, dataBase64 }
  })
}
