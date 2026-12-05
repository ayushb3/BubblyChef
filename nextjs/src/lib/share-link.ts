/**
 * Pull the recipe link out of what another app shared (Kitchen Answers PRD,
 * "Import"). Android hands a Web Share Target three optional fields, and apps
 * fill them differently: Instagram puts the link in `url`, TikTok puts a
 * sentence with the link in `text` ("Check out this video! https://vm.tiktok.com/…"),
 * and some apps put it in `title`. This finds the link wherever it is.
 */

export interface SharedFields {
  title?: string | null
  text?: string | null
  url?: string | null
}

// http(s) links, or a bare www. link some apps share without a scheme.
const LINK_RE = /\bhttps?:\/\/[^\s<>"']+|\bwww\.[^\s<>"']+/gi

// Characters that end a sentence or close a bracket, not part of the link.
const TRAILING_PUNCT_RE = /[.,;:!?)\]}>'"»”’]+$/

const KNOWN_PLATFORM_RE =
  /(^|\.)(tiktok\.com|instagram\.com|instagr\.am|youtube\.com|youtu\.be)$/i

function normalize(candidate: string): string | null {
  let link = candidate.replace(TRAILING_PUNCT_RE, '')
  if (/^www\./i.test(link)) link = `https://${link}`
  try {
    const parsed = new URL(link)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!parsed.hostname.includes('.')) return null
    return link
  } catch {
    return null
  }
}

function linksIn(value: string | null | undefined): string[] {
  if (!value) return []
  return (value.match(LINK_RE) ?? [])
    .map(normalize)
    .filter((l): l is string => l !== null)
}

function isKnownPlatform(link: string): boolean {
  try {
    return KNOWN_PLATFORM_RE.test(new URL(link).hostname)
  } catch {
    return false
  }
}

/**
 * The link to import, or null when nothing shared is an http(s) link.
 * `url` wins, then `text`, then `title`; among several links a TikTok,
 * Instagram or YouTube link wins over any other (a caption can carry a shop
 * link before the video link).
 */
export function extractSharedLink(fields: SharedFields): string | null {
  const all = [...linksIn(fields.url), ...linksIn(fields.text), ...linksIn(fields.title)]
  if (all.length === 0) return null
  return all.find(isKnownPlatform) ?? all[0]
}
