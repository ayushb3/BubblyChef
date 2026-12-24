/**
 * Ask Bubbles — the chat overlay (Kitchen Answers PRD, "Structure" and
 * "Rework > Chat"), driven through the real host and surface with `useChat`
 * mocked at its seam.
 *
 *  - `openAskBubbles(context?)` opens it from anywhere; a bare open resumes,
 *    context starts a fresh thread and auto-sends once.
 *  - Its request context reaches the auto-send (the answer card's "more ideas").
 *  - A request made before the host mounts (the `/chat` redirect) is delivered.
 *  - In-app `/chat?…` links open it in place instead of navigating.
 *  - Close, Escape and a route change hide it; the conversation stays mounted.
 *  - Leaving from inside it (a meal, a recipe) closes it and navigates.
 *  - The bottom nav stays reachable with it, the page behind does not, and Back
 *    closes it on one clean history entry (#951).
 */
import React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ThemeProvider } from '@/components/ThemeProvider'
import {
  isAskBubblesOpen,
  openAskBubbles,
  requestForContext,
  resetAskBubblesForTests,
} from '@/lib/ask-bubbles'
import { getFocusable } from '@/hooks/useModalFocusTrap'
import BottomNav, { BOTTOM_NAV_ID } from '@/components/layout/BottomNav'

jest.mock('react-markdown', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}))
jest.mock('remark-gfm', () => ({ __esModule: true, default: () => undefined }))

const push = jest.fn()
const replace = jest.fn()
let mockPathname = '/'
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace, refresh: jest.fn() }),
  usePathname: () => mockPathname,
  useSearchParams: () => new URLSearchParams(''),
}))

const sendMessage = jest.fn()
const useChatOptions = jest.fn()
let mockMessages: unknown[] = []
jest.mock('@/hooks/useChat', () => ({
  useChat: (options?: unknown) => {
    useChatOptions(options)
    return {
      messages: mockMessages,
      isStreaming: false,
      isResuming: false,
      proposalStates: {},
      proposalErrors: {},
      amendmentStates: {},
      amendmentErrors: {},
      sendMessage,
      sendChipMessage: jest.fn(),
      sendConfirmChoice: jest.fn(),
      retryFailedSend: jest.fn(),
      dismissFailedSend: jest.fn(),
      cancelStream: jest.fn(),
      startNewChat: jest.fn(),
      approveProposal: jest.fn(),
      rejectProposal: jest.fn(),
      updateProposalActions: jest.fn(),
      applyAmendment: jest.fn(),
      dismissAmendment: jest.fn(),
    }
  },
}))

jest.mock('@/lib/api/chat', () => ({
  checkAIHealth: jest.fn(async () => ({ ai_available: true, providers: [] })),
}))
jest.mock('@/lib/api/recipes', () => ({ fetchRecipe: jest.fn(), promoteRecipeDraft: jest.fn() }))

let mockTimers: unknown[] = []
const pause = jest.fn()
const dismiss = jest.fn()
jest.mock('@/lib/useCookingTimers', () => ({
  ...jest.requireActual('@/lib/useCookingTimers'),
  useCookingTimers: () => ({
    timers: mockTimers,
    start: jest.fn(),
    pause,
    resume: jest.fn(),
    dismiss,
    extend: jest.fn(),
  }),
}))

// eslint-disable-next-line @typescript-eslint/no-require-imports
const AskBubblesHost = require('@/components/ask/AskBubblesHost').default as () => React.JSX.Element
// eslint-disable-next-line @typescript-eslint/no-require-imports
const TimerDock = require('@/components/timers/TimerDock').default as () => React.JSX.Element

function renderHost(extra?: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        {extra}
        <AskBubblesHost />
      </ThemeProvider>
    </QueryClientProvider>,
  )
}

const dialog = () => screen.queryByTestId('ask-bubbles')
const isShown = () => dialog()?.getAttribute('aria-hidden') !== 'true' && dialog() !== null

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
  Element.prototype.scrollIntoView = () => {}
})

beforeEach(() => {
  jest.clearAllMocks()
  window.history.pushState(null, '', '/')
  resetAskBubblesForTests()
  mockPathname = '/'
  mockMessages = []
  mockTimers = []
  window.localStorage.clear()
})

describe('requestForContext', () => {
  it('maps each context to the seed query the surface reads', () => {
    expect(requestForContext()).toEqual({ query: '' })
    expect(requestForContext({ ask: '  More dinner ideas ' })).toEqual({ query: 'ask=More+dinner+ideas' })
    expect(requestForContext({ fresh: true })).toEqual({ query: 'new=1' })
    expect(requestForContext({ cookingRecipeId: 'r1' })).toEqual({ query: 'cooking=r1' })
    expect(requestForContext({ href: '/chat?plan=dinner&with=kale' })).toEqual({
      query: 'plan=dinner&with=kale',
    })
    expect(requestForContext({ ask: 'x', requestContext: { a: 1 } })).toEqual({
      query: 'ask=x',
      requestContext: { a: 1 },
    })
  })

  it('ignores an href that is not a /chat link', () => {
    expect(requestForContext({ href: '/recipes?ask=x' })).toEqual({ query: '' })
  })
})

describe('AskBubblesHost', () => {
  it('mounts nothing until first opened', () => {
    renderHost()
    expect(dialog()).toBeNull()
    expect(useChatOptions).not.toHaveBeenCalled()
  })

  it('a bare open resumes the last conversation and sends nothing', async () => {
    renderHost()
    act(() => openAskBubbles())
    expect(isShown()).toBe(true)
    expect(isAskBubblesOpen()).toBe(true)
    expect(useChatOptions).toHaveBeenLastCalledWith({ skipResume: false })
    await waitFor(() => expect(screen.getByText('Ask Bubbles')).toBeInTheDocument())
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('opens with context: a fresh thread, the text auto-sent once, its request context forwarded', async () => {
    renderHost()
    act(() =>
      openAskBubbles({ ask: 'Show me more dinner ideas', requestContext: { picks_shown: ['a', 'b'] } }),
    )
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1))
    expect(sendMessage).toHaveBeenCalledWith('Show me more dinner ideas', { picks_shown: ['a', 'b'] })
    expect(useChatOptions).toHaveBeenLastCalledWith({ skipResume: true })
    // Re-rendering (closing and reopening bare) never sends it again.
    act(() => screen.getByRole('button', { name: 'Close Ask Bubbles' }).click())
    act(() => openAskBubbles())
    expect(sendMessage).toHaveBeenCalledTimes(1)
  })

  it('delivers a request made before it mounted (the /chat redirect)', async () => {
    openAskBubbles({ href: '/chat?ask=tacos' })
    renderHost()
    await waitFor(() => expect(sendMessage).toHaveBeenCalledWith('tacos'))
    expect(isShown()).toBe(true)
  })

  it('opens in place from an in-app /chat link instead of navigating', async () => {
    renderHost(
      <a href="/chat?plan=dinner" data-testid="plan-link">
        Plan dinner
      </a>,
    )
    const link = screen.getByTestId('plan-link')
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
    act(() => {
      link.dispatchEvent(event)
    })
    expect(event.defaultPrevented).toBe(true)
    await waitFor(() => expect(sendMessage).toHaveBeenCalledWith('Plan dinner for tonight'))
    expect(isShown()).toBe(true)
  })

  it("still runs the link's own click handler (the bell closes its dropdown)", () => {
    const onNavigate = jest.fn()
    renderHost(
      <a href="/chat" data-testid="nudge" onClick={onNavigate}>
        Low on milk
      </a>,
    )
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
    act(() => {
      screen.getByTestId('nudge').dispatchEvent(event)
    })
    expect(event.defaultPrevented).toBe(true)
    expect(onNavigate).toHaveBeenCalledTimes(1)
    expect(isShown()).toBe(true)
  })

  it('leaves a modified click (new tab) to the browser', () => {
    renderHost(<a href="/chat?ask=x" data-testid="l">x</a>)
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, metaKey: true })
    screen.getByTestId('l').dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    expect(dialog()).toBeNull()
  })

  it('closes on the close key and on Escape, keeping the conversation mounted', async () => {
    renderHost()
    act(() => openAskBubbles())
    act(() => screen.getByRole('button', { name: 'Close Ask Bubbles' }).click())
    expect(isAskBubblesOpen()).toBe(false)
    expect(dialog()).not.toBeNull()
    expect(dialog()).toHaveAttribute('aria-hidden', 'true')
    // A closed sheet never takes a tap, and stops being drawn once it has faded.
    expect(dialog()).toHaveStyle({ pointerEvents: 'none' })
    await waitFor(() => expect(dialog()).toHaveStyle({ display: 'none' }))
    const mounts = useChatOptions.mock.calls.length
    act(() => openAskBubbles())
    expect(isShown()).toBe(true)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(isAskBubblesOpen()).toBe(false)
    // Same surface instance re-rendered, not a fresh conversation.
    expect(useChatOptions.mock.calls.every((c) => (c[0] as { skipResume: boolean }).skipResume === false)).toBe(true)
    expect(useChatOptions.mock.calls.length).toBeGreaterThanOrEqual(mounts)
  })

  it('forgets the conversation on reaching the sign-in page (no thread for the next user)', () => {
    const { rerender } = renderHost()
    act(() => openAskBubbles())
    expect(dialog()).not.toBeNull()
    mockPathname = '/login'
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <ThemeProvider>
          <AskBubblesHost />
        </ThemeProvider>
      </QueryClientProvider>,
    )
    expect(dialog()).toBeNull()
    expect(isAskBubblesOpen()).toBe(false)
  })

  it('keeps Tab inside the open sheet, both ways', () => {
    renderHost(<button data-testid="behind">Behind</button>)
    act(() => openAskBubbles())
    const sheet = dialog()!
    const focusables = Array.from(
      sheet.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), a[href]'),
    )
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    last.focus()
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(first)
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)
    // Focus that wandered out (a click behind) is brought back in.
    screen.getByTestId('behind').focus()
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(sheet.contains(document.activeElement)).toBe(true)
  })

  describe('with the bottom nav (it is part of the Tab cycle, #951)', () => {
    const openWithNav = () => {
      renderHost(
        <>
          <main>
            <button data-testid="behind">Behind</button>
          </main>
          <BottomNav />
        </>,
      )
      act(() => openAskBubbles())
      const sheet = dialog()!
      return {
        sheet,
        inSheet: getFocusable(sheet),
        tabs: getFocusable(document.getElementById(BOTTOM_NAV_ID)!),
      }
    }
    const tab = (shiftKey = false) => fireEvent.keyDown(window, { key: 'Tab', shiftKey })

    it('goes sheet, then tabs, then sheet again', () => {
      const { inSheet, tabs } = openWithNav()
      expect(tabs.map((t) => t.textContent)).toEqual(['Kitchen', 'Saved', 'Pantry', 'Ask Bubbles'])
      inSheet[inSheet.length - 1].focus()
      tab()
      expect(document.activeElement).toBe(tabs[0])
      tabs[tabs.length - 1].focus()
      tab()
      expect(document.activeElement).toBe(inSheet[0])
    })

    it('runs the same cycle backwards with Shift+Tab, also from the sheet itself', () => {
      const { sheet, inSheet, tabs } = openWithNav()
      inSheet[0].focus()
      tab(true)
      expect(document.activeElement).toBe(tabs[tabs.length - 1])
      tabs[0].focus()
      tab(true)
      expect(document.activeElement).toBe(inSheet[inSheet.length - 1])
      sheet.focus()
      tab(true)
      expect(document.activeElement).toBe(tabs[tabs.length - 1])
    })

    it('leaves Tab between two tabs to the browser', () => {
      const { tabs } = openWithNav()
      tabs[0].focus()
      expect(tab()).toBe(true)
      expect(document.activeElement).toBe(tabs[0])
    })

    it('still brings stray focus back into the sheet', () => {
      const { sheet } = openWithNav()
      screen.getByTestId('behind').focus()
      tab()
      expect(sheet.contains(document.activeElement)).toBe(true)
    })

    it('closes on Escape from a tab', () => {
      const { tabs } = openWithNav()
      tabs[0].focus()
      fireEvent.keyDown(tabs[0], { key: 'Escape' })
      expect(isAskBubblesOpen()).toBe(false)
    })

    it('makes the page behind inert, only while open, and does not hide the nav with aria-modal', () => {
      const { sheet } = openWithNav()
      expect(document.querySelector('main')).toHaveAttribute('inert')
      expect(sheet).not.toHaveAttribute('aria-modal')
      act(() => screen.getByRole('button', { name: 'Close Ask Bubbles' }).click())
      expect(document.querySelector('main')).not.toHaveAttribute('inert')
    })

    it('slides the tabs away while the message box has focus, and Tab brings them back', async () => {
      openWithNav()
      const nav = document.getElementById(BOTTOM_NAV_ID)!
      const box = screen.getByLabelText('Message Bubbly')
      act(() => box.focus())
      await waitFor(() => expect(nav).toHaveAttribute('inert'))
      act(() => box.blur())
      await waitFor(() => expect(nav).not.toHaveAttribute('inert'))
      act(() => box.focus())
      await waitFor(() => expect(nav).toHaveAttribute('inert'))
      tab()
      expect(nav).not.toHaveAttribute('inert')
      expect(document.activeElement).toBe(getFocusable(nav)[0])
    })

    it('waits for a press to end before the tabs move under the finger', async () => {
      openWithNav()
      const nav = document.getElementById(BOTTOM_NAV_ID)!
      const box = screen.getByLabelText('Message Bubbly')
      act(() => box.focus())
      await waitFor(() => expect(nav).toHaveAttribute('inert'))
      fireEvent.pointerDown(window)
      act(() => box.blur())
      await act(() => new Promise((r) => setTimeout(r, 20)))
      expect(nav).toHaveAttribute('inert')
      fireEvent.pointerUp(window)
      await waitFor(() => expect(nav).not.toHaveAttribute('inert'))
    })

    it("closes on the page's own tab without navigating", () => {
      openWithNav()
      fireEvent.click(screen.getByRole('link', { name: 'Kitchen' }))
      expect(isAskBubblesOpen()).toBe(false)
      expect(replace).not.toHaveBeenCalled()
      expect(push).not.toHaveBeenCalled()
    })

    it("another tab closes it and takes its history entry's place", () => {
      openWithNav()
      fireEvent.click(screen.getByRole('link', { name: 'Saved' }))
      expect(isAskBubblesOpen()).toBe(false)
      expect(replace).toHaveBeenCalledWith('/recipes')
      expect(push).not.toHaveBeenCalled()
    })
  })

  describe('the on-screen keyboard (#951)', () => {
    const viewport = Object.assign(new EventTarget(), { height: 0, offsetTop: 0, scale: 1 })
    const resizeTo = (height: number, offsetTop = 0, scale = 1) =>
      act(() => {
        Object.assign(viewport, { height, offsetTop, scale })
        viewport.dispatchEvent(new Event('resize'))
      })
    beforeEach(() => {
      Object.assign(viewport, { height: window.innerHeight, offsetTop: 0, scale: 1 })
      Object.defineProperty(window, 'visualViewport', { value: viewport, configurable: true })
    })
    afterEach(() => {
      delete (window as { visualViewport?: unknown }).visualViewport
    })
    const setup = () => {
      renderHost(<BottomNav />)
      act(() => openAskBubbles())
      return document.getElementById(BOTTOM_NAV_ID)!
    }

    it('fits the sheet to what the keyboard leaves free, with the tabs away', () => {
      const nav = setup()
      resizeTo(window.innerHeight - 300, 40)
      expect(nav).toHaveAttribute('inert')
      expect(dialog()).toHaveStyle({ top: '40px', height: `${window.innerHeight - 300}px` })
      resizeTo(window.innerHeight)
      expect(nav).not.toHaveAttribute('inert')
      expect(dialog()).toHaveStyle({ top: '0px', bottom: '0px' })
    })

    it('brings the tabs back when Android hides the keyboard but leaves the box focused', async () => {
      const nav = setup()
      act(() => screen.getByLabelText('Message Bubbly').focus())
      await waitFor(() => expect(nav).toHaveAttribute('inert'))
      resizeTo(window.innerHeight - 300)
      expect(nav).toHaveAttribute('inert')
      resizeTo(window.innerHeight)
      expect(screen.getByLabelText('Message Bubbly')).toHaveFocus()
      expect(nav).not.toHaveAttribute('inert')
      // A tap elsewhere leaves them there; the keyboard returning does not.
      fireEvent.pointerDown(window)
      fireEvent.pointerUp(window)
      await act(() => new Promise((r) => setTimeout(r, 20)))
      expect(nav).not.toHaveAttribute('inert')
      resizeTo(window.innerHeight - 300)
      expect(nav).toHaveAttribute('inert')
    })

    it('does not take a pinch zoom for a keyboard', () => {
      const nav = setup()
      resizeTo(window.innerHeight / 2, 100, 2)
      expect(nav).not.toHaveAttribute('inert')
      expect(dialog()).toHaveStyle({ top: '0px' })
    })
  })

  describe('Back (#951)', () => {
    const marked = () => Boolean((window.history.state as { askBubbles?: boolean } | null)?.askBubbles)
    const landed = () => new Promise((r) => window.addEventListener('popstate', r, { once: true }))
    const goBack = () =>
      act(async () => {
        const done = landed()
        window.history.back()
        await done
      })

    it('closes the chat and stays on the page', async () => {
      renderHost()
      const before = window.history.length
      act(() => openAskBubbles())
      expect(marked()).toBe(true)
      expect(window.history.length).toBe(before + 1)
      await goBack()
      expect(isAskBubblesOpen()).toBe(false)
      expect(marked()).toBe(false)
      expect(window.location.pathname).toBe('/')
    })

    it('leaves no entry behind when closed with X, and uses one again on reopening', async () => {
      renderHost()
      const before = window.history.length
      for (let i = 0; i < 3; i++) {
        act(() => openAskBubbles())
        expect(marked()).toBe(true)
        const done = landed()
        act(() => screen.getByRole('button', { name: 'Close Ask Bubbles' }).click())
        await act(async () => void (await done))
        expect(marked()).toBe(false)
      }
      expect(window.history.length).toBe(before + 1)
    })

    it('survives reopening before the step back has landed', async () => {
      renderHost()
      act(() => openAskBubbles())
      const done = landed()
      act(() => screen.getByRole('button', { name: 'Close Ask Bubbles' }).click())
      act(() => openAskBubbles())
      await act(async () => void (await done))
      expect(isAskBubblesOpen()).toBe(true)
      expect(marked()).toBe(true)
    })

    it('steps over its entry when it is reached with the chat closed (Forward)', async () => {
      renderHost()
      act(() => openAskBubbles())
      await goBack()
      await act(async () => {
        const forward = landed()
        window.history.forward()
        await forward
        await landed()
      })
      expect(marked()).toBe(false)
      expect(isAskBubblesOpen()).toBe(false)
    })

    it('adds nothing while still on the /chat redirect', () => {
      mockPathname = '/chat'
      openAskBubbles({ href: '/chat?ask=tacos' })
      renderHost()
      expect(isShown()).toBe(true)
      expect(marked()).toBe(false)
    })
  })

  describe('timers live in the header, not the dock (#951)', () => {
    const timer = (id: string, label: string, remainingSeconds: number, status = 'running') => ({
      id,
      label,
      durationSeconds: 900,
      remainingSeconds,
      status,
    })
    const pill = () => screen.getByTestId('chat-timer-pill')

    it('hides the dock and makes it inert, but keeps it mounted where it was', () => {
      mockTimers = [timer('t1', 'Pasta', 500)]
      renderHost(<TimerDock />)
      const dock = screen.getByTestId('timer-dock')
      expect(dock).not.toHaveAttribute('inert')
      act(() => openAskBubbles())
      expect(dock).toHaveAttribute('inert')
      expect(dock.className).toContain('invisible')
      expect(dock.className).toContain('z-40')
      expect(dock.style.bottom).toContain('88px')
      act(() => screen.getByRole('button', { name: 'Close Ask Bubbles' }).click())
      expect(dock).not.toHaveAttribute('inert')
      expect(dock.className).not.toContain('invisible')
    })

    it('has no pill without a timer', () => {
      renderHost()
      act(() => openAskBubbles())
      expect(screen.queryByTestId('chat-timer-pill')).toBeNull()
      expect(screen.getByRole('heading', { name: 'BubblyChef' }).className).not.toContain('sr-only')
    })

    it('shows the soonest timer in place of the wordmark, and "+2" for the others', () => {
      mockTimers = [timer('a', 'Rice', 800), timer('b', 'Pasta', 125), timer('c', 'Eggs', 10, 'paused')]
      mockMessages = [{ id: 'm', role: 'user', content: 'hi', timestamp: new Date() }]
      renderHost()
      act(() => openAskBubbles())
      expect(pill()).toHaveTextContent('2:05+2')
      expect(pill()).toHaveAccessibleName('Pasta timer, about 3 minutes left, and 2 more')
      expect(screen.getByRole('heading', { name: 'BubblyChef' }).className).toContain('sr-only')
      for (const name of ['New Chat', 'Close Ask Bubbles', /^Notifications/]) {
        expect(screen.getByRole('button', { name })).toBeInTheDocument()
      }
    })

    it('turns pink with "Done" when one finishes, ahead of the ones still running', () => {
      mockTimers = [timer('a', 'Rice', 30), timer('b', 'Pasta', 0, 'completed')]
      renderHost()
      act(() => openAskBubbles())
      expect(pill()).toHaveTextContent('Done+1')
      expect(pill()).toHaveAttribute('data-status', 'completed')
      expect(pill()).toHaveAccessibleName('Pasta timer, finished, and 1 more')
    })

    it('opens a card with pause and stop, above the messages; the message box closes it', () => {
      mockTimers = [timer('a', 'Rice', 800), timer('b', 'Pasta', 125)]
      renderHost()
      act(() => openAskBubbles())
      fireEvent.click(pill())
      expect(pill()).toHaveAttribute('aria-expanded', 'true')
      const card = screen.getByTestId('chat-timer-card')
      // In flow, not floating.
      expect(card.className).not.toMatch(/absolute|fixed/)
      fireEvent.click(screen.getByRole('button', { name: 'Pause Pasta timer' }))
      expect(pause).toHaveBeenCalledWith('b')
      fireEvent.click(screen.getByRole('button', { name: 'Stop Rice timer' }))
      expect(dismiss).toHaveBeenCalledWith('a')
      expect(pill()).toHaveFocus()
      act(() => screen.getByLabelText('Message Bubbly').focus())
      expect(screen.queryByTestId('chat-timer-card')).toBeNull()
      expect(pill()).toHaveAttribute('aria-expanded', 'false')
    })
  })

  it('closes when the route changes under it', () => {
    const { rerender } = renderHost()
    act(() => openAskBubbles())
    expect(isShown()).toBe(true)
    mockPathname = '/recipes'
    const client = new QueryClient()
    rerender(
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <AskBubblesHost />
        </ThemeProvider>
      </QueryClientProvider>,
    )
    expect(isAskBubblesOpen()).toBe(false)
  })
})
