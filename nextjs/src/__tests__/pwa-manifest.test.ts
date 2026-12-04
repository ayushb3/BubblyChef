/**
 * Kitchen Answers PRD, "Import": the manifest registers the Android Web Share
 * Target, so "BubblyChef" appears in TikTok's and Instagram's share sheets.
 */
import manifest from '@/app/manifest'

it('declares a GET share target on /share with title, text and url', () => {
  const m = manifest()
  expect(m.share_target).toEqual({
    action: '/share',
    method: 'GET',
    params: { title: 'title', text: 'text', url: 'url' },
  })
  expect(m.scope).toBe('/')
  expect(m.id).toBe('/')
  expect(m.display).toBe('standalone')
})
