/** @jest-environment node */
import { listZipEntries, readZipEntry, ZipError } from '@/lib/saves/zip'
import { readExportFile } from '@/lib/saves/tiktok-export'
import { exportJson, id, makeZip, type ZipInput } from '../../tests/helpers/saves-fixtures'

const zipFile = (inputs: ZipInput[], opts?: { zip64?: boolean }) =>
  new File([makeZip(inputs, opts)], 'TikTok_Data.zip')

const videoIds = async (file: File) => {
  const result = await readExportFile(file)
  return result.kind === 'videos' ? result.videos.map((v) => v.videoId) : result.problem
}

const json = { name: 'user_data_tiktok.json', text: exportJson(2) }

describe('reading a zipped export', () => {
  it.each([
    ['deflated', {}],
    ['stored', { stored: true }],
    ['with a data descriptor', { descriptor: true }],
    ['inside a folder', { name: 'TikTok/Data/user_data_tiktok.json' }],
  ])('reads a .json that is %s', async (_label, extra) => {
    expect(await videoIds(zipFile([{ ...json, ...extra }]))).toEqual([id(2), id(1)])
  })

  it('skips __MACOSX, other files and json without a saved list', async () => {
    const file = zipFile([
      { name: '__MACOSX/user_data_tiktok.json', text: exportJson(5) },
      { name: 'notes.txt', text: 'hello' },
      { name: 'other.json', text: '{"Profile":{}}' },
      json,
    ])
    expect(await videoIds(file)).toEqual([id(2), id(1)])
  })

  it('stops inflating past the cap even when the header understates the size', async () => {
    const file = zipFile([{ name: 'a.json', text: 'x'.repeat(5000), declaredSize: 10 }])
    const [entry] = await listZipEntries(file)
    await expect(readZipEntry(file, entry, 100)).rejects.toEqual(new ZipError('too_big'))
  })

  it('refuses a stored entry and a declared size over the cap', async () => {
    const file = zipFile([{ name: 'a.json', text: 'x'.repeat(500), stored: true, declaredSize: 1 }])
    const [entry] = await listZipEntries(file)
    await expect(readZipEntry(file, entry, 100)).rejects.toMatchObject({ code: 'too_big' })
    expect(await videoIds(zipFile([{ ...json, declaredSize: 60 * 1024 * 1024 }]))).toBe('too_big')
  })

  it('asks for the .json on zip64, encryption and no DecompressionStream', async () => {
    expect(await videoIds(zipFile([json], { zip64: true }))).toBe('unzip_yourself')
    expect(await videoIds(zipFile([{ ...json, encrypted: true }]))).toBe('unzip_yourself')

    const original = globalThis.DecompressionStream
    // @ts-expect-error simulate an older browser
    delete globalThis.DecompressionStream
    try {
      expect(await videoIds(zipFile([json]))).toBe('unzip_yourself')
    } finally {
      globalThis.DecompressionStream = original
    }
  })

  it('says what a wrong zip is', async () => {
    const insta = { name: 'your_instagram_activity/saved/saved_posts.json', text: '{}' }
    expect(await videoIds(zipFile([insta]))).toBe('instagram')
    expect(await videoIds(zipFile([{ name: 'Posts/Favorite Videos.txt', text: 'Date: x' }]))).toBe('text_or_html')
    expect(await videoIds(zipFile([{ name: 'a.json', text: exportJson(0) }]))).toBe('no_saved')
    expect(await videoIds(zipFile([{ name: 'photo.jpg', text: 'x' }]))).toBe('not_export')
    expect(await videoIds(new File(['PK\u0003\u0004 broken'], 'a.zip'))).toBe('unzip_yourself')
  })
})
