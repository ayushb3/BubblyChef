/** Made-up TikTok exports and a tiny zip writer for the saved-posts importer tests. */
import { deflateRawSync } from 'node:zlib'

export const id = (n: number) => `7000000000000000${String(n).padStart(3, '0')}`
export const link = (n: number) => `https://www.tiktokv.com/share/video/${id(n)}/`

/** `count` saved videos; a higher n was saved later. */
export function exportJson(count: number, root = 'Likes and Favorites'): string {
  return JSON.stringify({
    [root]: {
      'Favorite Videos': {
        FavoriteVideoList: Array.from({ length: count }, (_, i) => ({
          Date: `2026-01-${String(i + 1).padStart(2, '0')} 12:00:00`,
          Link: link(i + 1),
        })),
      },
    },
  })
}

export interface ZipInput {
  name: string
  text: string
  stored?: boolean
  /** Sizes only in the central directory and after the data (bit 3). */
  descriptor?: boolean
  encrypted?: boolean
  /** Lie about the uncompressed size in the headers. */
  declaredSize?: number
}

export function makeZip(inputs: ZipInput[], { zip64 = false } = {}): Uint8Array<ArrayBuffer> {
  const parts: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const input of inputs) {
    const name = Buffer.from(input.name)
    const raw = Buffer.from(input.text)
    const data = input.stored ? raw : deflateRawSync(raw)
    const size = input.declaredSize ?? raw.length
    const flags = (input.encrypted ? 1 : 0) | (input.descriptor ? 8 : 0)
    const method = input.stored ? 0 : 8

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(input.descriptor ? 0 : data.length, 18)
    local.writeUInt32LE(input.descriptor ? 0 : size, 22)
    local.writeUInt16LE(name.length, 26)
    const descriptor = Buffer.alloc(input.descriptor ? 16 : 0)
    if (input.descriptor) {
      descriptor.writeUInt32LE(0x08074b50, 0)
      descriptor.writeUInt32LE(data.length, 8)
      descriptor.writeUInt32LE(size, 12)
    }

    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(flags, 8)
    entry.writeUInt16LE(method, 10)
    entry.writeUInt32LE(data.length, 20)
    entry.writeUInt32LE(size, 24)
    entry.writeUInt16LE(name.length, 28)
    entry.writeUInt32LE(offset, 42)
    central.push(entry, name)

    parts.push(local, name, data, descriptor)
    offset += local.length + name.length + data.length + descriptor.length
  }

  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(zip64 ? 0xffff : inputs.length, 8)
  end.writeUInt16LE(zip64 ? 0xffff : inputs.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return new Uint8Array(Buffer.concat([...parts, directory, end]))
}
