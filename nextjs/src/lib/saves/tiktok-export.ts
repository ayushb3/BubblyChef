/**
 * Reads a TikTok data export, entirely in the browser (saved-posts importer
 * spec). Accepts the .json file or the zip it comes in and returns the saved
 * videos, newest first, or why this isn't a file we can use. Nothing here
 * makes a network request.
 */

import { listZipEntries, readZipEntry, ZipError, type ZipEntry } from './zip'

export interface SavedVideo {
  videoId: string
  /** Rebuilt on www.tiktok.com: the export links to a host the importer doesn't know. */
  url: string
  /** Epoch ms (the export's dates are UTC); null when the date can't be read. */
  savedAt: number | null
}

export type ExportProblem =
  | 'instagram'
  | 'text_or_html'
  | 'no_saved'
  | 'not_export'
  | 'unzip_yourself'
  | 'too_big'

export type ExportResult =
  | { kind: 'videos'; videos: SavedVideo[] }
  | { kind: 'problem'; problem: ExportProblem }

export const EXPORT_PROBLEM_MESSAGES: Record<ExportProblem, string> = {
  instagram: "That's an Instagram export. Instagram is coming next. Choose your TikTok file for now.",
  text_or_html: "That's a text or web page file. In TikTok, request your data again and pick JSON.",
  no_saved: 'This TikTok export has no saved videos. Save some in TikTok, then request your data again.',
  not_export:
    "That doesn't look like a TikTok export. Choose the zip or .json file you downloaded from TikTok.",
  unzip_yourself: "We can't open that zip here. Open the zip and choose the .json file.",
  too_big: 'That file is too big to read here. In TikTok, request your data again as JSON.',
}

/** The largest .json we will read, inflated or not. */
export const MAX_JSON_BYTES = 50 * 1024 * 1024

export const VIDEO_ID_PATTERN = /^[0-9]{5,25}$/
const TIKTOK_HOSTS = new Set([
  'tiktok.com',
  'www.tiktok.com',
  'm.tiktok.com',
  'tiktokv.com',
  'www.tiktokv.com',
])

const problem = (p: ExportProblem): ExportResult => ({ kind: 'problem', problem: p })

/** The numeric id in a TikTok video link, or null for anything else. */
export function tiktokVideoId(link: string | null | undefined): string | null {
  if (!link) return null
  let url: URL
  try {
    url = new URL(link)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || !TIKTOK_HOSTS.has(url.hostname)) return null
  const id = /^\/(?:share|@[^/]*)\/video\/([0-9]+)\/?$/.exec(url.pathname)?.[1]
  return id && VIDEO_ID_PATTERN.test(id) ? id : null
}

/** `2026-01-02 03:04:05` as UTC epoch ms, or null. */
export function parseExportDate(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?: ?(?:UTC|Z))?$/.exec(value.trim())
  if (!m) return null
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number)
  const ms = Date.UTC(y, mo - 1, d, h, mi, s)
  const date = new Date(ms)
  // Date.UTC rolls 13/45 over into the next month; that is a bad date, not a late one.
  return date.getUTCMonth() === mo - 1 && date.getUTCDate() === d && h < 24 && mi < 60 && s < 60
    ? ms
    : null
}

type Json = Record<string, unknown>

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

/** `record[key]`, whatever the key's casing. */
function field(record: unknown, key: string): unknown {
  if (!isObject(record)) return undefined
  const found = Object.keys(record).find((k) => k.toLowerCase() === key)
  return found === undefined ? undefined : record[found]
}

const SAVED_ROOTS = ['likes and favorites', 'activity']
const TIKTOK_KEYS = [...SAVED_ROOTS, 'profile', 'profile and settings', 'your activity', 'app settings']

function looksLikeInstagram(data: unknown): boolean {
  if (Array.isArray(data)) {
    return data.some((item) => isObject(field(item, 'string_map_data')) || Array.isArray(field(item, 'label_values')))
  }
  return isObject(data) && Object.keys(data).some((k) => k.startsWith('saved_saved_'))
}

/** The text of one file. `name` only helps to say what is wrong with it. */
export function parseExportText(text: string, name = ''): ExportResult {
  const body = text.replace(/^\uFEFF/, '').trimStart()
  let data: unknown
  try {
    data = JSON.parse(body)
  } catch {
    const textExport =
      body.startsWith('<') || /\.(txt|html?)$/i.test(name) || /^\s*(date|link):/im.test(body.slice(0, 4000))
    return problem(textExport ? 'text_or_html' : 'not_export')
  }
  if (looksLikeInstagram(data)) return problem('instagram')

  const videos: SavedVideo[] = []
  for (const root of SAVED_ROOTS) {
    const list = field(field(field(data, root), 'favorite videos'), 'favoritevideolist')
    if (!Array.isArray(list)) continue
    for (const item of list) {
      const link = field(item, 'link')
      const videoId = typeof link === 'string' ? tiktokVideoId(link.trim()) : null
      if (!videoId) continue
      videos.push({
        videoId,
        url: `https://www.tiktok.com/@/video/${videoId}`,
        savedAt: parseExportDate(field(item, 'date')),
      })
    }
  }

  if (videos.length === 0) {
    const tiktok = isObject(data) && Object.keys(data).some((k) => TIKTOK_KEYS.includes(k.toLowerCase()))
    return problem(tiktok ? 'no_saved' : 'not_export')
  }

  // Newest first (undated last), then drop repeats so the newest date wins.
  videos.sort((a, b) => (b.savedAt ?? -Infinity) - (a.savedAt ?? -Infinity) || 0)
  const seen = new Set<string>()
  return {
    kind: 'videos',
    videos: videos.filter((v) => !seen.has(v.videoId) && seen.add(v.videoId)),
  }
}

async function isZip(file: Blob): Promise<boolean> {
  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer())
  // "PK" then a local header, or the end record of an empty archive.
  return head[0] === 0x50 && head[1] === 0x4b && (head[2] === 0x03 || head[2] === 0x05)
}

async function readZipExport(file: Blob): Promise<ExportResult> {
  const entries = (await listZipEntries(file)).filter(
    (e: ZipEntry) => !e.name.split('/').includes('__MACOSX') && !e.name.endsWith('/'),
  )
  if (entries.some((e) => e.name.includes('your_instagram_activity/'))) return problem('instagram')

  const problems = new Set<ExportProblem>()
  let failure: ZipError | null = null
  for (const entry of entries) {
    if (!/\.json$/i.test(entry.name)) {
      if (/\.(txt|html?)$/i.test(entry.name)) problems.add('text_or_html')
      continue
    }
    try {
      const result = parseExportText(await readZipEntry(file, entry, MAX_JSON_BYTES), entry.name)
      if (result.kind === 'videos') return result
      problems.add(result.problem)
    } catch (e) {
      if (!(e instanceof ZipError)) throw e
      failure = e
    }
  }

  // An unreadable .json may be the very one we wanted, so it outranks the rest.
  if (failure) return problem(failure.code === 'too_big' ? 'too_big' : 'unzip_yourself')
  const order: ExportProblem[] = ['instagram', 'no_saved', 'text_or_html']
  return problem(order.find((p) => problems.has(p)) ?? 'not_export')
}

/** Read a file the user picked. Never throws. */
export async function readExportFile(file: File): Promise<ExportResult> {
  try {
    if (await isZip(file)) return await readZipExport(file)
    if (file.size > MAX_JSON_BYTES) return problem('too_big')
    return parseExportText(new TextDecoder().decode(await file.arrayBuffer()), file.name)
  } catch (e) {
    if (e instanceof ZipError) return problem('unzip_yourself')
    return problem('not_export')
  }
}
