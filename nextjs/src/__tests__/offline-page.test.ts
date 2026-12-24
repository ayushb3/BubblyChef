/**
 * The service worker's offline page (public/offline.html, issue #922). It is
 * static, so it resolves the light / dark choice itself; this keeps it in step
 * with lib/color-mode.ts.
 */
import fs from 'fs'
import path from 'path'
import { COLOR_MODE_STORAGE_KEY, DEFAULT_COLOR_MODE } from '@/lib/color-mode'

const html = fs.readFileSync(path.join(__dirname, '../../public/offline.html'), 'utf8')
const script = html.match(/<script>([\s\S]*?)<\/script>/)![1]

function load(stored: string | null, osDark: boolean, storageThrows = false): string | null {
  const getItem = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    if (storageThrows) throw new Error('blocked')
    return stored
  })
  window.matchMedia = jest.fn().mockReturnValue({ matches: osDark }) as never
  document.head.innerHTML = '<meta name="theme-color" content="#ffb5c5">'
  new Function(script)()
  if (!storageThrows) expect(getItem).toHaveBeenCalledWith(COLOR_MODE_STORAGE_KEY)
  getItem.mockRestore()
  return document.documentElement.getAttribute('data-mode')
}

describe('offline page colour mode', () => {
  const fallback = (osDark: boolean) =>
    DEFAULT_COLOR_MODE === 'system' ? (osDark ? 'dark' : 'light') : DEFAULT_COLOR_MODE

  it('follows a stored choice over the OS', () => {
    expect(load('dark', false)).toBe('dark')
    expect(load('light', true)).toBe('light')
    expect(load('system', true)).toBe('dark')
    expect(load('system', false)).toBe('light')
  })

  it('falls back to the app default with nothing, junk or no storage', () => {
    for (const osDark of [true, false]) {
      expect(load(null, osDark)).toBe(fallback(osDark))
      expect(load('neon', osDark)).toBe(fallback(osDark))
      expect(load(null, osDark, true)).toBe(fallback(osDark))
    }
  })
})
