/**
 * Kitchen Answers PRD, "Import": the Android share handler must find the
 * recipe link wherever the sharing app put it.
 */
import { extractSharedLink } from '@/lib/share-link'

describe('extractSharedLink', () => {
  it('takes the url field when the app fills it (Instagram)', () => {
    expect(
      extractSharedLink({ url: 'https://www.instagram.com/reel/C1a2b3c4d5/?igsh=abc' }),
    ).toBe('https://www.instagram.com/reel/C1a2b3c4d5/?igsh=abc')
  })

  it('finds the link inside the text TikTok shares', () => {
    expect(
      extractSharedLink({
        text: 'Check out this crispy rice salad! #recipe https://vm.tiktok.com/ZMabc123/ via TikTok',
      }),
    ).toBe('https://vm.tiktok.com/ZMabc123/')
  })

  it('drops sentence punctuation and closing brackets after the link', () => {
    expect(extractSharedLink({ text: 'Try this (https://youtu.be/dQw4w9WgXcQ).' })).toBe(
      'https://youtu.be/dQw4w9WgXcQ',
    )
    expect(extractSharedLink({ text: 'Look: https://example.com/recipe!' })).toBe(
      'https://example.com/recipe',
    )
  })

  it('falls back to text, then title, when url is empty or not a link', () => {
    expect(
      extractSharedLink({ url: '', text: 'https://example.com/a', title: 'https://example.com/b' }),
    ).toBe('https://example.com/a')
    expect(extractSharedLink({ url: 'not a link', title: 'Pasta https://example.com/b' })).toBe(
      'https://example.com/b',
    )
  })

  it('prefers a TikTok/Instagram/YouTube link over another link in the caption', () => {
    expect(
      extractSharedLink({
        text: 'Pan from https://shop.example.com/pan and the video https://www.tiktok.com/@chef/video/7312345678901234567',
      }),
    ).toBe('https://www.tiktok.com/@chef/video/7312345678901234567')
  })

  it('adds https to a bare www. link', () => {
    expect(extractSharedLink({ text: 'see www.allrecipes.com/recipe/1/pasta' })).toBe(
      'https://www.allrecipes.com/recipe/1/pasta',
    )
  })

  it('returns null when nothing shared is an http(s) link', () => {
    expect(extractSharedLink({})).toBeNull()
    expect(extractSharedLink({ title: 'Crispy rice salad', text: 'so good' })).toBeNull()
    expect(extractSharedLink({ text: 'javascript:alert(1) ftp://example.com/x' })).toBeNull()
    expect(extractSharedLink({ url: null, text: null, title: null })).toBeNull()
  })

  it('ignores a lookalike host when choosing the platform link', () => {
    expect(
      extractSharedLink({
        text: 'https://example.com/a https://tiktok.com.evil.example/video/1',
      }),
    ).toBe('https://example.com/a')
  })
})
