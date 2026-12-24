/** Light / Dark / System (issue #919): the pre-paint script, the provider and the control. */
import React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { ThemeProvider, useTheme } from '@/components/ThemeProvider'
import { ColorModeProvider } from '@/components/ColorModeProvider'
import ColorModeToggle from '@/components/ui/ColorModeToggle'
import { THEME_INIT_SCRIPT } from '@/lib/color-mode'
import { darkThemeColors, pwaColors } from '@/lib/design-tokens'

const html = () => document.documentElement
const barColour = () =>
  document.head.querySelector('meta[name="theme-color"]')?.getAttribute('content')

let osDark = false
const listeners = new Set<() => void>()
function setOs(dark: boolean) {
  osDark = dark
  act(() => listeners.forEach((l) => l()))
}

beforeEach(() => {
  osDark = false
  listeners.clear()
  window.matchMedia = jest.fn().mockImplementation(() => ({
    get matches() {
      return osDark
    },
    addEventListener: (_: string, l: () => void) => listeners.add(l),
    removeEventListener: (_: string, l: () => void) => listeners.delete(l),
  }))
  localStorage.clear()
  html().removeAttribute('data-mode')
  html().removeAttribute('data-theme')
  html().removeAttribute('style')
  document.head.innerHTML = ''
})
afterEach(() => jest.restoreAllMocks())

/** The exact string layout.tsx inlines. */
const runScript = () => new Function(THEME_INIT_SCRIPT)()

describe('pre-paint script', () => {
  it.each([null, 'purple'])('follows a dark OS when storage holds %s', (value) => {
    osDark = true
    if (value) localStorage.setItem('bubbly-color-mode', value)
    runScript()
    expect(html().getAttribute('data-mode')).toBe('dark')
    expect(html().style.colorScheme).toBe('dark')
    expect(barColour()).toBe(darkThemeColors.sakura)
    expect(localStorage.getItem('bubbly-color-mode')).toBe(value)
  })

  it.each([null, 'purple'])('is light on a light OS when storage holds %s', (value) => {
    if (value) localStorage.setItem('bubbly-color-mode', value)
    runScript()
    expect(html().getAttribute('data-mode')).toBe('light')
    expect(html().style.colorScheme).toBe('light')
    // Next's own tag carries the light colour; a matching one of ours would be
    // adopted by hydration and lost on the next client navigation.
    expect(barColour()).toBeUndefined()
  })

  it.each([
    ['dark', false, 'dark'],
    ['light', true, 'light'],
    ['system', true, 'dark'],
    ['system', false, 'light'],
  ])('stored %s with OS dark=%s resolves to %s', (stored, os, expected) => {
    osDark = os as boolean
    localStorage.setItem('bubbly-color-mode', stored as string)
    runScript()
    expect(html().getAttribute('data-mode')).toBe(expected)
    expect(html().style.colorScheme).toBe(expected)
  })

  it('applies the palette too, and uses its dark background for the browser bar', () => {
    localStorage.setItem('bubbly-theme', 'mint')
    localStorage.setItem('bubbly-color-mode', 'dark')
    runScript()
    expect(html().getAttribute('data-theme')).toBe('mint')
    expect(barColour()).toBe(darkThemeColors.mint)
  })

  it('survives blocked storage', () => {
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    expect(runScript).not.toThrow()
    expect(html().getAttribute('data-mode')).toBe('light')
  })

  it('still applies the palette when the mode read fails', () => {
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation((key) => {
      if (key === 'bubbly-theme') return 'yuzu'
      throw new Error('blocked')
    })
    runScript()
    expect(html().getAttribute('data-theme')).toBe('yuzu')
    expect(html().getAttribute('data-mode')).toBe('light')
  })
})

function PaletteButton() {
  const { setTheme } = useTheme()
  return <button onClick={() => setTheme('bluebell')}>bluebell</button>
}

const renderToggle = () =>
  render(
    <ThemeProvider>
      <ColorModeProvider>
        <ColorModeToggle />
        <PaletteButton />
      </ColorModeProvider>
    </ThemeProvider>,
  )
const option = (name: string) => screen.getByRole('button', { name })

describe('ColorModeProvider and ColorModeToggle', () => {
  it('is a named group of three buttons, System pressed by default', () => {
    const write = jest.spyOn(Storage.prototype, 'setItem')
    renderToggle()
    expect(screen.getByRole('group', { name: 'Light or dark mode' })).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: /^(Light|Dark|System)$/ })).toHaveLength(3)
    expect(option('System')).toHaveAttribute('aria-pressed', 'true')
    expect(html().getAttribute('data-mode')).toBe('light')
    setOs(true)
    expect(html().getAttribute('data-mode')).toBe('dark')
    // The default is not a choice: nothing is stored until the user makes one.
    expect(write).not.toHaveBeenCalledWith('bubbly-color-mode', expect.anything())
    expect(localStorage.getItem('bubbly-color-mode')).toBeNull()
  })

  it('applies and stores a choice, and restores it on the next mount', () => {
    const first = renderToggle()
    fireEvent.click(option('Dark'))
    expect(html().getAttribute('data-mode')).toBe('dark')
    expect(html().style.colorScheme).toBe('dark')
    expect(barColour()).toBe(darkThemeColors.sakura)
    expect(localStorage.getItem('bubbly-color-mode')).toBe('dark')

    first.unmount()
    renderToggle()
    expect(option('Dark')).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(option('Light'))
    expect(html().getAttribute('data-mode')).toBe('light')
    expect(barColour()).toBeUndefined()
  })

  it('puts its bar colour ahead of the tag Next renders, and leaves that tag alone', () => {
    document.head.innerHTML = `<meta name="theme-color" content="${pwaColors.themeColor}">`
    const metas = () =>
      [...document.head.querySelectorAll('meta[name="theme-color"]')].map((m) =>
        m.getAttribute('content'),
      )
    renderToggle()
    expect(metas()).toEqual([pwaColors.themeColor])
    fireEvent.click(option('Dark'))
    expect(metas()).toEqual([darkThemeColors.sakura, pwaColors.themeColor])
    fireEvent.click(option('Light'))
    expect(metas()).toEqual([pwaColors.themeColor])
  })

  it('follows the OS live only while System is chosen', () => {
    renderToggle()
    fireEvent.click(option('System'))
    setOs(true)
    expect(html().getAttribute('data-mode')).toBe('dark')
    setOs(false)
    expect(html().getAttribute('data-mode')).toBe('light')

    fireEvent.click(option('Dark'))
    expect(listeners.size).toBe(0)
    setOs(false)
    expect(html().getAttribute('data-mode')).toBe('dark')
  })

  it('updates the browser bar when the palette changes in dark', () => {
    renderToggle()
    fireEvent.click(option('Dark'))
    fireEvent.click(screen.getByRole('button', { name: 'bluebell' }))
    expect(barColour()).toBe(darkThemeColors.bluebell)
    expect(document.head.querySelectorAll('meta[name="theme-color"]')).toHaveLength(1)
  })

  it('still switches when storage cannot be written', () => {
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('full')
    })
    renderToggle()
    fireEvent.click(option('Dark'))
    expect(html().getAttribute('data-mode')).toBe('dark')
    expect(option('Dark')).toHaveAttribute('aria-pressed', 'true')
  })
})
