/** @jest-environment node */
import { parseExportDate, parseExportText, tiktokVideoId } from '@/lib/saves/tiktok-export'
import { exportJson, id, link } from '../../tests/helpers/saves-fixtures'

const wrap = (list: unknown, root = 'Likes and Favorites') =>
  JSON.stringify({ [root]: { 'Favorite Videos': { FavoriteVideoList: list } } })

const videos = (text: string) => {
  const result = parseExportText(text)
  if (result.kind !== 'videos') throw new Error(result.problem)
  return result.videos
}

it('lists saved videos newest first, on a rebuilt tiktok.com link', () => {
  expect(videos(exportJson(2))[0]).toEqual({
    videoId: id(2),
    url: `https://www.tiktok.com/@/video/${id(2)}`,
    savedAt: Date.UTC(2026, 0, 2, 12),
  })
})

it('accepts the older Activity root and any key casing', () => {
  expect(videos(exportJson(1, 'Activity'))).toHaveLength(1)
  const lower = JSON.stringify({
    activity: { 'favorite videos': { favoritevideolist: [{ date: '2026-01-02 03:04:05', link: link(4) }] } },
  })
  expect(videos(lower)[0].videoId).toBe(id(4))
})

it('drops bad links and repeats, and sorts bad dates last', () => {
  const list = [
    { Date: 'soon', Link: link(1) },
    { Date: '2026-01-01 00:00:00', Link: link(2) },
    { Date: '2026-03-01 00:00:00', Link: `https://www.tiktok.com/@chef/video/${id(2)}` },
    { Date: '2026-02-01 00:00:00', Link: `http://www.tiktok.com/@a/video/${id(3)}` },
    { Link: `https://eviltiktok.com/@a/video/${id(4)}` },
    { Link: `https://tiktok.com.example.net/share/video/${id(5)}` },
    { Link: 'https://www.tiktok.com/share/video/abc' },
    { Link: null },
    null,
  ]
  const out = videos(wrap(list))
  expect(out.map((v) => v.videoId)).toEqual([id(2), id(1)])
  expect(out[0].savedAt).toBe(Date.UTC(2026, 2, 1))
  expect(out[1].savedAt).toBeNull()
})

it('does not read the Like List', () => {
  const likes = JSON.stringify({ Activity: { 'Like List': { ItemFavoriteList: [{ link: link(1) }] } } })
  expect(parseExportText(likes)).toEqual({ kind: 'problem', problem: 'no_saved' })
})

it.each([
  ['null list', wrap(null), '', 'no_saved'],
  ['profile only', '{"Profile":{}}', '', 'no_saved'],
  ['old Instagram', '{"saved_saved_media":[]}', '', 'instagram'],
  ['new Instagram', '[{"timestamp":1,"label_values":[]}]', '', 'instagram'],
  ['TXT', `Date: 2026-01-01\nLink: ${link(1)}`, 'Favorite Videos.txt', 'text_or_html'],
  ['HTML', '<!doctype html><p>x</p>', 'a.html', 'text_or_html'],
  ['other JSON', '{"hello":1}', 'a.json', 'not_export'],
  ['binary', '\u0000\u0001nope', 'a.bin', 'not_export'],
])('names the problem with %s', (_label, text, name, problem) => {
  expect(parseExportText(text, name)).toEqual({ kind: 'problem', problem })
})

it('parses dates as UTC and rejects impossible ones', () => {
  expect(parseExportDate('2026-01-02 03:04:05')).toBe(Date.UTC(2026, 0, 2, 3, 4, 5))
  expect(parseExportDate('2026-13-02 03:04:05')).toBeNull()
  expect(parseExportDate(5)).toBeNull()
})

it('reads an id only from an https TikTok video link', () => {
  expect(tiktokVideoId(`https://www.tiktok.com/@/video/${id(9)}`)).toBe(id(9))
  expect(tiktokVideoId('https://vm.tiktok.com/AbC/')).toBeNull()
  expect(tiktokVideoId(null)).toBeNull()
})
