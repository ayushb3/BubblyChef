/**
 * `recipes.source_platform` (Kitchen Answers PRD, "Import").
 *
 * The AI service's `POST /v1/import` names the platform a link came from
 * (`ai-service/bubbly_chef/domain/source_platform.py`), one of a fixed set the
 * taste profile can group by. Older rows hold a display name picked in the
 * browser ("AllRecipes", "YouTube", or a hostname); `sourceLabel` shows both.
 */

export type SourcePlatform = 'tiktok' | 'instagram' | 'youtube' | 'web'

const PLATFORM_LABELS: Record<Exclude<SourcePlatform, 'web'>, string> = {
  tiktok: 'TikTok',
  instagram: 'Instagram',
  youtube: 'YouTube',
}

// Friendly names for well-known recipe sites; any other site shows its hostname.
const SITE_NAMES: Record<string, string> = {
  'allrecipes.com': 'AllRecipes',
  'food.com': 'Food.com',
  'foodnetwork.com': 'Food Network',
  'bbcgoodfood.com': 'BBC Good Food',
  'seriouseats.com': 'Serious Eats',
  'bonappetit.com': 'Bon Appétit',
  'epicurious.com': 'Epicurious',
  'delish.com': 'Delish',
  'tasty.co': 'Tasty',
  'cooking.nytimes.com': 'NYT Cooking',
  'skinnytaste.com': 'Skinnytaste',
  'halfbakedharvest.com': 'Half Baked Harvest',
  'thekitchn.com': 'The Kitchn',
  'simplyrecipes.com': 'Simply Recipes',
  'smittenkitchen.com': 'Smitten Kitchen',
}

export function isSourcePlatform(value: unknown): value is SourcePlatform {
  return value === 'tiktok' || value === 'instagram' || value === 'youtube' || value === 'web'
}

function siteName(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    const host = new URL(url).hostname.replace(/^www\./, '')
    return SITE_NAMES[host] ?? host
  } catch {
    return null
  }
}

/** The words on a recipe's "🔗 source" link. */
export function sourceLabel(
  platform: string | null | undefined,
  url: string | null | undefined,
): string | null {
  if (isSourcePlatform(platform)) {
    return platform === 'web' ? siteName(url) : PLATFORM_LABELS[platform]
  }
  // A pre-PRD row already holds a display name.
  return platform || siteName(url)
}
