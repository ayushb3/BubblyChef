/**
 * A small zip reader for the TikTok export (saved-posts importer spec): list the
 * entries from the central directory and inflate one with the browser's own
 * `DecompressionStream`. It reads only the slices it needs, so a large archive
 * is never loaded whole. No zip64, no encryption.
 */

export type ZipErrorCode = 'not_zip' | 'zip64' | 'encrypted' | 'unsupported' | 'too_big' | 'corrupt'

export class ZipError extends Error {
  constructor(public readonly code: ZipErrorCode) {
    super(code)
    this.name = 'ZipError'
  }
}

export interface ZipEntry {
  name: string
  method: number
  encrypted: boolean
  compressedSize: number
  /** Declared uncompressed size. `readZipEntry` also caps the real one. */
  size: number
  localOffset: number
}

const END_SIGNATURE = 0x06054b50
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
const END_LENGTH = 22
const MAX_COMMENT = 0xffff
const MAX_DIRECTORY_BYTES = 16 * 1024 * 1024

async function view(blob: Blob, start: number, end: number): Promise<DataView> {
  return new DataView(await blob.slice(start, end).arrayBuffer())
}

/** Where the end-of-central-directory record starts inside `tail`, or -1. */
function findEnd(tail: DataView): number {
  for (let i = tail.byteLength - END_LENGTH; i >= 0; i--) {
    if (tail.getUint32(i, true) === END_SIGNATURE) return i
  }
  return -1
}

export async function listZipEntries(blob: Blob): Promise<ZipEntry[]> {
  const tailStart = Math.max(0, blob.size - END_LENGTH - MAX_COMMENT - 20)
  const tail = await view(blob, tailStart, blob.size)
  const end = findEnd(tail)
  if (end < 0) throw new ZipError('not_zip')

  const count = tail.getUint16(end + 10, true)
  const directorySize = tail.getUint32(end + 12, true)
  const directoryOffset = tail.getUint32(end + 16, true)
  if (
    count === 0xffff ||
    directorySize === 0xffffffff ||
    directoryOffset === 0xffffffff ||
    (end >= 20 && tail.getUint32(end - 20, true) === ZIP64_LOCATOR_SIGNATURE)
  ) {
    throw new ZipError('zip64')
  }
  if (directorySize > MAX_DIRECTORY_BYTES || directoryOffset + directorySize > blob.size) {
    throw new ZipError('corrupt')
  }

  const directory = await view(blob, directoryOffset, directoryOffset + directorySize)
  const decoder = new TextDecoder()
  const entries: ZipEntry[] = []
  let at = 0
  for (let i = 0; i < count; i++) {
    if (at + 46 > directory.byteLength || directory.getUint32(at, true) !== CENTRAL_SIGNATURE) {
      throw new ZipError('corrupt')
    }
    const flags = directory.getUint16(at + 8, true)
    const method = directory.getUint16(at + 10, true)
    const compressedSize = directory.getUint32(at + 20, true)
    const size = directory.getUint32(at + 24, true)
    const nameLength = directory.getUint16(at + 28, true)
    const extraLength = directory.getUint16(at + 30, true)
    const commentLength = directory.getUint16(at + 32, true)
    const localOffset = directory.getUint32(at + 42, true)
    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
      throw new ZipError('zip64')
    }
    if (at + 46 + nameLength > directory.byteLength) throw new ZipError('corrupt')
    const name = decoder.decode(new Uint8Array(directory.buffer, at + 46, nameLength))
    entries.push({ name, method, encrypted: (flags & 1) === 1, compressedSize, size, localOffset })
    at += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

/** One entry's text. Stops as soon as more than `maxBytes` have come out. */
export async function readZipEntry(blob: Blob, entry: ZipEntry, maxBytes: number): Promise<string> {
  if (entry.encrypted) throw new ZipError('encrypted')
  if (entry.method !== 0 && entry.method !== 8) throw new ZipError('unsupported')
  if (entry.size > maxBytes) throw new ZipError('too_big')

  const header = await view(blob, entry.localOffset, entry.localOffset + 30)
  if (header.byteLength < 30 || header.getUint32(0, true) !== LOCAL_SIGNATURE) {
    throw new ZipError('corrupt')
  }
  const start = entry.localOffset + 30 + header.getUint16(26, true) + header.getUint16(28, true)
  if (start + entry.compressedSize > blob.size) throw new ZipError('corrupt')
  const data = blob.slice(start, start + entry.compressedSize)

  if (entry.method === 0) {
    if (data.size > maxBytes) throw new ZipError('too_big')
    return new TextDecoder().decode(await data.arrayBuffer())
  }
  return inflate(data, maxBytes)
}

async function inflate(data: Blob, maxBytes: number): Promise<string> {
  let inflater: DecompressionStream
  try {
    inflater = new DecompressionStream('deflate-raw')
  } catch {
    // Missing entirely, or a browser that doesn't know raw deflate.
    throw new ZipError('unsupported')
  }

  const decoder = new TextDecoder()
  let text = ''
  let total = 0
  try {
    const reader = data.stream().pipeThrough(inflater).getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new ZipError('too_big')
      }
      text += decoder.decode(value, { stream: true })
    }
  } catch (e) {
    if (e instanceof ZipError) throw e
    throw new ZipError('corrupt')
  }
  return text + decoder.decode()
}
