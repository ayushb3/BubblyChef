/**
 * The answer card's pure parts (Kitchen Answers PRD): headline, rescue items,
 * the "use this" filter and the Ask Bubbles messages.
 */
import {
  moreIdeasMessage,
  pickAskMessage,
  pickMinutes,
  picksUsing,
  rescueItems,
  rescueLabel,
  windowHeadline,
  type RescueSource,
} from '@/lib/kitchen/answer-card'
import { openHomeAskBubbles } from '@/lib/kitchen/open-ask-bubbles'
import { resetAskBubblesForTests, subscribeAskBubblesRequests, type AskBubblesRequest } from '@/lib/ask-bubbles'
import type { SuggestionPick } from '@/lib/api/suggestions'

function pick(over: Partial<SuggestionPick> = {}): SuggestionPick {
  return {
    kind: 'saved',
    generated: false,
    recipe_id: 'r1',
    title: 'Creamy spinach pasta',
    why: 'uses your spinach',
    total_time_minutes: 20,
    uses: ['spinach', 'pasta'],
    missing_count: 1,
    ingredients: [],
    ...over,
  }
}

function item(over: Partial<RescueSource> = {}): RescueSource {
  return { id: 'p1', name: 'spinach', quantity: 1, days_until_expiry: 1, is_expired: false, ...over }
}

describe('windowHeadline', () => {
  it('follows the meal window', () => {
    expect(windowHeadline('breakfast')).toBe('Breakfast this morning')
    expect(windowHeadline('lunch')).toBe('Lunch today')
    expect(windowHeadline('dinner')).toBe('Dinner tonight')
    expect(windowHeadline('late_snack')).toBe('A late snack')
  })
})

describe('pickMinutes', () => {
  it('says the time, or nothing when unknown', () => {
    expect(pickMinutes({ total_time_minutes: 20 })).toBe('20 min')
    expect(pickMinutes({ total_time_minutes: null })).toBeNull()
    expect(pickMinutes({ total_time_minutes: 0 })).toBeNull()
  })
})

describe('rescueItems', () => {
  it('is the 3 soonest-expiring, soonest first, ties by name', () => {
    const out = rescueItems([
      item({ id: 'a', name: 'yogurt', days_until_expiry: 5 }),
      item({ id: 'b', name: 'milk', days_until_expiry: 0 }),
      item({ id: 'c', name: 'eggs', days_until_expiry: 2 }),
      item({ id: 'd', name: 'basil', days_until_expiry: 2 }),
    ])
    expect(out.map((r) => r.name)).toEqual(['milk', 'basil', 'eggs'])
  })

  it('leaves out expired, used-up, undated and far-off food', () => {
    const out = rescueItems([
      item({ id: 'a', name: 'old milk', days_until_expiry: -1, is_expired: true }),
      item({ id: 'b', name: 'gone', quantity: 0 }),
      item({ id: 'c', name: 'rice', days_until_expiry: null }),
      item({ id: 'd', name: 'frozen peas', days_until_expiry: 90 }),
    ])
    expect(out).toEqual([])
  })

  it('counts several lots of one food once, at the soonest date', () => {
    const out = rescueItems([
      item({ id: 'a', name: 'Spinach', days_until_expiry: 4 }),
      item({ id: 'b', name: 'spinach ', days_until_expiry: 1 }),
    ])
    expect(out).toEqual([{ id: 'b', name: 'spinach', daysUntil: 1 }])
  })

  it('labels the expiry', () => {
    expect(rescueLabel(0)).toBe('expires today')
    expect(rescueLabel(1)).toBe('expires tomorrow')
    expect(rescueLabel(4)).toBe('expires in 4 days')
  })
})

describe('picksUsing', () => {
  const picks = [
    pick(),
    pick({ recipe_id: 'r2', title: 'Egg fried rice', why: 'you have everything for it', uses: ['rice', 'eggs'] }),
    pick({
      kind: 'generated',
      generated: true,
      recipe_id: null,
      title: 'Herb omelette',
      why: 'a new idea',
      uses: [],
      ingredients: ['eggs', 'baby spinach'],
    }),
  ]

  it('keeps the picks that use the item, in card order', () => {
    expect(picksUsing(picks, 'eggs').map((p) => p.title)).toEqual(['Egg fried rice', 'Herb omelette'])
  })

  it('matches a looser name both ways ("baby spinach" uses spinach)', () => {
    expect(picksUsing(picks, 'Spinach').map((p) => p.title)).toEqual([
      'Creamy spinach pasta',
      'Herb omelette',
    ])
  })

  it('matches whole words only: an egg is not an eggplant, tea is not steak', () => {
    const more = [
      pick({ recipe_id: 'r9', title: 'Roast eggplant', why: 'uses your eggplant', uses: ['eggplant'] }),
      pick({ recipe_id: 'r8', title: 'Pepper steak', why: 'uses your steak', uses: ['steak'] }),
    ]
    expect(picksUsing(more, 'egg')).toEqual([])
    expect(picksUsing(more, 'tea')).toEqual([])
    expect(picksUsing(more, 'Eggplants').map((p) => p.title)).toEqual(['Roast eggplant'])
  })

  it('matches plurals either way: apples/apple, tomatoes/tomato, cheeses/cheese', () => {
    const idea = pick({
      kind: 'generated', generated: true, recipe_id: null, title: 'Apple crumble', why: 'a new idea',
      uses: [], ingredients: ['apple', 'flour', 'tomato', 'cheese'],
    })
    expect(picksUsing([idea], 'Apples')).toHaveLength(1)
    expect(picksUsing([idea], 'tomatoes')).toHaveLength(1)
    expect(picksUsing([idea], 'cheeses')).toHaveLength(1)
    expect(picksUsing([pick({ uses: ['grapes'] })], 'grape')).toHaveLength(1)
    expect(picksUsing([idea], 'apricots')).toEqual([])
  })

  it('is empty when nothing uses it', () => {
    expect(picksUsing(picks, 'kale')).toEqual([])
  })
})

describe('Ask Bubbles messages', () => {
  it('a generated pick asks for its recipe', () => {
    expect(pickAskMessage({ title: ' Herb omelette ' })).toBe('Give me a recipe for Herb omelette')
  })

  it('more ideas names the window and leaves out the picks already shown', () => {
    expect(moreIdeasMessage('dinner', null, ['Pasta', 'Rice'])).toBe(
      'More ideas for dinner tonight, not Pasta, Rice',
    )
    expect(moreIdeasMessage(null, null)).toBe('More ideas for today')
  })

  it('with a rescue item, uses the ingredient seed the chat is tuned to', () => {
    expect(moreIdeasMessage('dinner', 'spinach')).toBe(
      'What can I make with my spinach before they go bad?',
    )
  })

  it('opens Ask Bubbles in place with the message as its first ask', () => {
    resetAskBubblesForTests()
    const requests: AskBubblesRequest[] = []
    const stop = subscribeAskBubblesRequests((r) => requests.push(r))
    openHomeAskBubbles({ message: 'More ideas for lunch today', source: 'home_more_ideas' })
    stop()
    expect(requests).toEqual([{ query: 'ask=More+ideas+for+lunch+today' }])
  })
})
