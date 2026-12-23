/**
 * Kitchen theme config (issue #523).
 *
 * Themes are the "big" milestones — a whole new look for the kitchen scene,
 * unlocked well above the decoration milestones in `lib/kitchen/milestones.ts`
 * (#522, thresholds up to 300) so a theme reads as a rarer, bigger moment
 * than picking a new mug for the shelf. Like those thresholds, these are
 * provisional starting points (v1 friend-ready PRD, open question 1: "tune
 * once it's playable"), kept in this one exported array so retuning later is
 * a data change here, not a change to any caller that walks it.
 *
 * Keys match the art prompt pack (`art/kitchen/PROMPTS.md` on branch
 * `art/v1-assets`, issue #527): `pastel`, `cozy_cottage`, `night_kitchen`,
 * `seasonal`. `background` is a CSS gradient placeholder from that pack's
 * per-theme palette notes. Since the pixel wall (#748) the scene no longer
 * paints it: the wall is drawn in code and a theme recolours it through its
 * `wall` palette. `background` stays for any caller that wants a swatch.
 *
 * Unlocks are derived from the lifetime bubbles balance (#520) — no table,
 * no migration (`unlockedThemes`/`isThemeUnlocked`). The *selected* theme is
 * the only persisted bit, and it lives in Supabase auth
 * `user_metadata.kitchen_theme` (see `useKitchenTheme` in
 * `hooks/useKitchenTheme.ts`), the same place the editable display name
 * lives (`user_metadata.username`, read in `app/page.tsx`) — this works for
 * guests too, who have no `user_profiles` row.
 */

/**
 * The wall's palette (issue #748). Every colour of the pixel kitchen wall that
 * a theme recolours; the food, wood and steel in the scene keep their own
 * colours. Values are CSS colours (hex or `var(--color-*)`): the scene writes
 * them to `--wall-*` custom properties, so a theme change repaints the wall and
 * touches nothing else, and decorations stay exactly where they are.
 */
export interface WallPalette {
  /** The wall behind everything. */
  base: string
  /** The thin vertical stripes. */
  stripe: string
  /** Baseboard, lamp shade and curtain folds. */
  trim: string
  /** Outlines and the darkest pixels. */
  ink: string
  /** Curtains and cabinet fronts. */
  soft: string
  /** The fridge body. */
  appliance: string
  /** The fridge's shaded side. */
  applianceDark: string
  /** The floor and its checker tiles. */
  floor: string
  floorTile: string
  /** The window glass. */
  glass: string
}

/**
 * The wall after dark (issue #921): the same ten colours, plus night values for
 * the things that are fixed near-white by day (`wall-art.ts` carries those day
 * values) and the light rim that keeps dark sprite outlines visible.
 */
export interface NightPalette extends WallPalette {
  /** 1px light edge round sprites that stand against the wall. */
  rim: string
  /** Window frame and mullions. */
  frame: string
  /** The lit lamp bulb. */
  bulb: string
  /** The fridge door panel and the freezer drawer. */
  door: string
  drawer: string
  worktop: string
  /** Bubbles' floor shadow. */
  shadow: string
}

/** The night values that are the same in every theme. */
export const NIGHT_FIXTURES: Omit<NightPalette, keyof WallPalette> = {
  rim: '#cfc4e4',
  frame: '#a398bc',
  bulb: '#fff0b8',
  door: '#8b91b8',
  drawer: '#7e86b1',
  worktop: '#bfa79c',
  shadow: 'rgba(12, 8, 22, 0.4)',
}

/** `night_kitchen` is the reference look: it is its own night wall. */
const NIGHT_KITCHEN_WALL: WallPalette = {
  base: '#4b3f72',
  stripe: '#584b83',
  trim: '#9a82d6',
  ink: '#1f1a33',
  soft: '#7a68b0',
  appliance: '#8fa0dc',
  applianceDark: '#6577bd',
  floor: '#3b3460',
  floorTile: '#332c52',
  glass: '#2f2b5e',
}

/** `token` at `pct`%, the rest `night`: a user's app palette still tints the wall. */
const dusk = (token: string, pct: number, night: string) =>
  `color-mix(in srgb, var(--color-${token}) ${pct}%, ${night})`

export interface KitchenTheme {
  key: string
  name: string
  /** Lifetime bubbles balance required to unlock this theme. 0 = always unlocked. */
  threshold: number
  /**
   * CSS `background` value for the scene box. Today a gradient built from
   * the art pack's palette notes; later this can be
   * `url(/kitchen/themes/<key>.png)` without any caller needing to change.
   */
  background: string
  /** Small accent palette, for chrome around the scene (e.g. the picker's swatch). */
  palette: {
    wall: string
    accent: string
  }
  /** The pixel wall's palette (#748). */
  wall: WallPalette
  /** The same wall in dark mode (#921). Dark mode never changes which theme is selected. */
  wallNight: NightPalette
  /** Shown in the unlock toast and the picker's locked rows. */
  emoji: string
}

export const KITCHEN_THEMES: KitchenTheme[] = [
  {
    key: 'pastel',
    name: 'Pastel Sanrio',
    threshold: 0,
    background: 'linear-gradient(160deg, #fff9f5 0%, #ffb5c5 55%, #c9b5e8 100%)',
    palette: { wall: '#fff9f5', accent: '#ffb5c5' },
    // The default wall is the board's own: it follows the app's theme
    // variables, so the Sakura / Mint / ... app themes still tint it.
    wall: {
      base: 'var(--color-border)',
      stripe: 'var(--color-bg)',
      trim: 'var(--color-primary-dark)',
      ink: 'var(--color-text)',
      soft: 'var(--color-primary)',
      appliance: 'var(--color-accent)',
      applianceDark: 'var(--color-accent-dark)',
      floor: '#f3dcc4',
      floorTile: '#ead0b4',
      glass: '#cfe8ff',
    },
    wallNight: {
      base: dusk('primary', 26, '#3b2c49'),
      stripe: dusk('primary', 27, '#463557'),
      trim: dusk('primary-dark', 70, '#3b2c49'),
      ink: '#1c1526',
      soft: dusk('primary', 58, '#3b2c49'),
      appliance: dusk('accent', 60, '#6a6a98'),
      applianceDark: dusk('accent', 45, '#46466e'),
      floor: dusk('primary', 8, '#43323f'),
      floorTile: dusk('primary', 8, '#382a36'),
      glass: '#232a5c',
      ...NIGHT_FIXTURES,
    },
    emoji: '🌸',
  },
  {
    key: 'cozy_cottage',
    name: 'Cozy Cottage',
    threshold: 500,
    background: 'linear-gradient(160deg, #fff3e0 0%, #ffdab3 55%, #ff9aa2 100%)',
    palette: { wall: '#ffdab3', accent: '#ff9aa2' },
    wall: {
      base: '#f6d3ab',
      stripe: '#fff0dc',
      trim: '#e0707a',
      ink: '#5a3d32',
      soft: '#ff9aa2',
      appliance: '#d3e6c3',
      applianceDark: '#9fc48c',
      floor: '#e8cba2',
      floorTile: '#dcbb8f',
      glass: '#cfe8ff',
    },
    wallNight: {
      base: '#5c3d3c',
      stripe: '#694744',
      trim: '#c4636d',
      ink: '#24150f',
      soft: '#a95a66',
      appliance: '#93ab88',
      applianceDark: '#6c8764',
      floor: '#4b372c',
      floorTile: '#402e25',
      glass: '#232a5c',
      ...NIGHT_FIXTURES,
    },
    emoji: '🏡',
  },
  {
    key: 'night_kitchen',
    name: 'Night Kitchen',
    threshold: 900,
    background: 'linear-gradient(160deg, #2e2a4a 0%, #4b3f72 55%, #c9b5e8 100%)',
    palette: { wall: '#4b3f72', accent: '#c9b5e8' },
    wall: NIGHT_KITCHEN_WALL,
    wallNight: { ...NIGHT_KITCHEN_WALL, ...NIGHT_FIXTURES },
    emoji: '🌙',
  },
  {
    key: 'seasonal',
    name: 'Seasonal (Winter)',
    threshold: 1400,
    background: 'linear-gradient(160deg, #ffffff 0%, #a8d8f0 55%, #c9b5e8 100%)',
    palette: { wall: '#a8d8f0', accent: '#c9b5e8' },
    wall: {
      base: '#a8d8f0',
      stripe: '#d3edfa',
      trim: '#8f7fd0',
      ink: '#3d4768',
      soft: '#c9b5e8',
      appliance: '#eaf4fb',
      applianceDark: '#9cc7e3',
      floor: '#e7ecf3',
      floorTile: '#d8e0ea',
      glass: '#eaf7ff',
    },
    wallNight: {
      base: '#30496a',
      stripe: '#39557a',
      trim: '#8a7cc8',
      ink: '#121a2e',
      soft: '#71659e',
      appliance: '#9db8cc',
      applianceDark: '#6a8dab',
      floor: '#3f475e',
      floorTile: '#353d52',
      glass: '#1b2450',
      ...NIGHT_FIXTURES,
    },
    emoji: '❄️',
  },
]

export const DEFAULT_KITCHEN_THEME_KEY = 'pastel'

const THEME_BY_KEY = new Map(KITCHEN_THEMES.map((t) => [t.key, t]))

export function getDefaultKitchenTheme(): KitchenTheme {
  // KITCHEN_THEMES always includes the 'pastel' entry (guarded by
  // kitchen-themes.test.ts) — the `!` reflects that invariant, not an
  // assumption made only here.
  return THEME_BY_KEY.get(DEFAULT_KITCHEN_THEME_KEY)!
}

/** Every theme whose threshold the balance has reached, ascending by threshold. */
export function unlockedThemes(balance: number): KitchenTheme[] {
  return KITCHEN_THEMES.filter((t) => t.threshold <= balance).sort(
    (a, b) => a.threshold - b.threshold,
  )
}

export function isThemeUnlocked(key: string, balance: number): boolean {
  const theme = THEME_BY_KEY.get(key)
  return theme !== undefined && theme.threshold <= balance
}

/**
 * Resolve the theme to actually render: the stored key if it names a real,
 * currently-unlocked theme, else `pastel`. Covers three failure shapes the
 * same way — an unknown key (typo, renamed theme), a theme that exists but
 * isn't unlocked yet at this balance (stale pick from before a balance drop
 * isn't a real scenario today, but a locked key must never render), and a
 * missing/`null`/`undefined` stored value (new user, guest, never picked).
 */
export function resolveKitchenTheme(
  storedKey: string | null | undefined,
  balance: number,
): KitchenTheme {
  if (storedKey) {
    const theme = THEME_BY_KEY.get(storedKey)
    if (theme && isThemeUnlocked(theme.key, balance)) return theme
  }
  return getDefaultKitchenTheme()
}

/**
 * Resolve the theme to render on first paint, before the balance is known
 * (#523 review, finding 2): `balance` is `null` until `/api/bubbles`
 * resolves client-side, and the plain `resolveKitchenTheme(storedKey, 0)`
 * treats that as "no bubbles yet", flashing every non-default stored theme
 * to `pastel` for a beat before crossfading to the real pick.
 *
 * `selectTheme` (in `useKitchenTheme`) only ever persists a key that was
 * unlocked *at the moment it was written* — the balance is a lifetime total
 * (#520) that only grows, so a previously-valid pick can't become invalid
 * later. That means the stored key can be trusted immediately, with no
 * balance to check against yet: a known key renders as itself while
 * `balance` is still `null`, an unknown one falls back to `pastel`. Once the
 * balance actually resolves, callers should switch to `resolveKitchenTheme`
 * for the fully-validated result (belt-and-braces against a stale key from
 * a catalog change, not because the balance is expected to disagree).
 */
export function resolveKitchenThemeOptimistic(
  storedKey: string | null | undefined,
  balance: number | null,
): KitchenTheme {
  if (storedKey) {
    const theme = THEME_BY_KEY.get(storedKey)
    if (theme) {
      if (balance === null) return theme
      if (isThemeUnlocked(theme.key, balance)) return theme
    }
  }
  return getDefaultKitchenTheme()
}
