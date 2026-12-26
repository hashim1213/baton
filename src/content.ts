// Content identity. Files are cut into fixed 4 MB chunks so that editing or reading part of a large file
// moves only the chunks involved. The mounted drive (drive/src/content.rs) must compute the same ids.
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'

export const CHUNK = 4 * 1024 * 1024
export const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

/** One chunk: the plain SHA-256 of the file. More: a hash over the size and the chunk hashes. */
export const contentHash = (size: number, chunks: string[]) => chunks.length === 1 ? chunks[0] : sha256(`baton-chunks-v1\n${size}\n${chunks.join('\n')}`)

/** Hashes an open file chunk by chunk, so size is not limited by memory. */
export function hashFile(fd: number) {
  const buffer = Buffer.allocUnsafe(CHUNK), chunks: string[] = []
  let size = 0
  for (;;) {
    let n = 0
    for (let got; n < CHUNK && (got = fs.readSync(fd, buffer, n, CHUNK - n, size + n)) > 0;) n += got
    if (n || !size) chunks.push(sha256(buffer.subarray(0, n)))
    size += n
    if (n < CHUNK) break
  }
  return { size, chunks, hash: contentHash(size, chunks) }
}
