/**
 * Light / dark mode (issue #919). A second axis beside the five palettes: the
 * palette is `data-theme` (ThemeProvider), the mode is `data-mode` on <html>.
 *
 * Shared by ColorModeProvider and the pre-paint script, so the storage key and
 * the default cannot disagree between them.
 */
import { darkThemeColors, pwaColors } from './design-tokens'

export type ColorMode = 'light' | 'dark' | 'system'
export type ResolvedColorMode = 'light' | 'dark'

export const COLOR_MODE_STORAGE_KEY = 'bubbly-color-mode'

/**
 * Used when nothing valid is stored. `light` while dark mode is unfinished;
 * issue #922 changes this one line to `system`.
 */
export const DEFAULT_COLOR_MODE: ColorMode = 'light'

export const DARK_SCHEME_QUERY = '(prefers-color-scheme: dark)'

export function isColorMode(value: unknown): value is ColorMode {
  return value === 'light' || value === 'dark' || value === 'system'
}

export function resolveColorMode(mode: ColorMode): ResolvedColorMode {
  if (mode !== 'system') return mode
  return window.matchMedia?.(DARK_SCHEME_QUERY).matches ? 'dark' : 'light'
}

/**
 * Sets `data-mode`, `color-scheme` and the browser-bar colour. The bar colour is
 * our own `theme-color` meta, placed first in <head> (browsers take the first
 * match), so it follows the chosen mode rather than the OS and leaves the tag
 * Next renders alone.
 */
export function applyColorMode(mode: ResolvedColorMode): void {
  const root = document.documentElement
  root.setAttribute('data-mode', mode)
  root.style.colorScheme = mode

  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"][data-color-mode]')
  if (!meta) {
    meta = document.createElement('meta')
    meta.name = 'theme-color'
    meta.setAttribute('data-color-mode', '')
    document.head.insertBefore(meta, document.head.firstChild)
  }
  const palette = root.getAttribute('data-theme') as keyof typeof darkThemeColors | null
  meta.content =
    mode === 'dark'
      ? (palette && darkThemeColors[palette]) || darkThemeColors.sakura
      : pwaColors.themeColor
}

const q = JSON.stringify

/**
 * Inline script for <head>: applies the saved palette and mode before first
 * paint. Plain ES5, and each storage / media read has its own try so that one
 * failing does not skip the rest. The DOM writes mirror `applyColorMode`.
 */
export const THEME_INIT_SCRIPT = `(function(){
var d=document.documentElement,t=null,p=null,m;
try{t=localStorage.getItem('bubbly-theme');if(t)d.setAttribute('data-theme',t);}catch(e){}
try{p=localStorage.getItem(${q(COLOR_MODE_STORAGE_KEY)});}catch(e){}
if(p!=='light'&&p!=='dark'&&p!=='system')p=${q(DEFAULT_COLOR_MODE)};
m=p;
if(p==='system'){m='light';try{if(window.matchMedia(${q(DARK_SCHEME_QUERY)}).matches)m='dark';}catch(e){}}
d.setAttribute('data-mode',m);
d.style.colorScheme=m;
var c=${q(darkThemeColors)},h=document.createElement('meta');
h.name='theme-color';
h.setAttribute('data-color-mode','');
h.content=m==='dark'?(c.hasOwnProperty(t)?c[t]:c.sakura):${q(pwaColors.themeColor)};
document.head.insertBefore(h,document.head.firstChild);
})();`
