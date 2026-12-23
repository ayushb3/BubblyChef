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
import { TIMER_DOCK_ID } from '@/components/timers/TimerDockLayer'

jest.mock('react-markdown', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}))
jest.mock('remark-gfm', () => ({ __esModule: true, default: () => undefined }))

const push = jest.fn()
let mockPathname = '/'
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: jest.fn(), refresh: jest.fn() }),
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
jest.mock('@/lib/useCookingTimers', () => ({
  ...jest.requireActual('@/lib/useCookingTimers'),
  useCookingTimers: () => ({
    timers: mockTimers,
    start: jest.fn(),
    pause: jest.fn(),
    resume: jest.fn(),
    dismiss: jest.fn(),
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

  describe('with a timer running (the dock is part of the Tab cycle)', () => {
    const openWithDock = () => {
      mockTimers = [
        { id: 't1', label: 'Pasta', durationSeconds: 600, remainingSeconds: 500, status: 'running' },
      ]
      renderHost(
        <>
          <button data-testid="behind">Behind</button>
          <TimerDock />
        </>,
      )
      act(() => openAskBubbles())
      fireEvent.click(screen.getByRole('button', { name: 'Expand timers' }))
      const sheet = dialog()!
      const inSheet = getFocusable(sheet)
      const dock = document.getElementById(TIMER_DOCK_ID)!
      const inDock = getFocusable(dock)
      expect(inDock).toContain(screen.getByRole('button', { name: 'Pause Pasta timer' }))
      expect(inDock).toContain(screen.getByRole('button', { name: 'Add 2 minutes to Pasta timer' }))
      return { sheet, dock, inSheet, inDock }
    }
    const tab = (shiftKey = false) => fireEvent.keyDown(window, { key: 'Tab', shiftKey })

    it('goes sheet, then dock, then sheet again', () => {
      const { inSheet, inDock } = openWithDock()
      inSheet[inSheet.length - 1].focus()
      tab()
      expect(document.activeElement).toBe(inDock[0])
      inDock[inDock.length - 1].focus()
      tab()
      expect(document.activeElement).toBe(inSheet[0])
    })

    it('runs the same cycle backwards with Shift+Tab, also from the sheet itself', () => {
      const { sheet, inSheet, inDock } = openWithDock()
      inSheet[0].focus()
      tab(true)
      expect(document.activeElement).toBe(inDock[inDock.length - 1])
      inDock[0].focus()
      tab(true)
      expect(document.activeElement).toBe(inSheet[inSheet.length - 1])
      sheet.focus()
      tab(true)
      expect(document.activeElement).toBe(inDock[inDock.length - 1])
    })

    it('leaves Tab between two dock controls to the browser', () => {
      const { inDock } = openWithDock()
      inDock[0].focus()
      expect(tab()).toBe(true)
      expect(document.activeElement).toBe(inDock[0])
    })

    it('still brings stray focus back into the sheet', () => {
      const { sheet } = openWithDock()
      screen.getByTestId('behind').focus()
      tab()
      expect(sheet.contains(document.activeElement)).toBe(true)
    })

    it('closes on Escape from a dock control', () => {
      const { inDock } = openWithDock()
      inDock[0].focus()
      fireEvent.keyDown(inDock[0], { key: 'Escape' })
      expect(isAskBubblesOpen()).toBe(false)
    })

    it('exposes the dock to screen readers as part of the dialog, only while open', () => {
      const { sheet } = openWithDock()
      expect(sheet).toHaveAttribute('aria-owns', TIMER_DOCK_ID)
      act(() => screen.getByRole('button', { name: 'Close Ask Bubbles' }).click())
      expect(sheet).not.toHaveAttribute('aria-owns')
    })
  })

  describe('the timer dock sits just above the sheet while it is open (#936)', () => {
    beforeEach(() => {
      mockTimers = [
        { id: 't1', label: 'Pasta', durationSeconds: 600, remainingSeconds: 500, status: 'running' },
      ]
    })
    const dock = () => screen.getByTestId('timer-dock')

    it('moves to the bottom of the screen, above the sheet and below guided cook', () => {
      renderHost(<TimerDock />)
      expect(dock().className).toContain('z-40')
      expect(dock().style.bottom).toContain('88px')

      act(() => openAskBubbles())
      expect(dock().className).toContain('z-[61]')
      expect(dock().className).not.toContain('z-40')
      // jsdom rewrites env()'s fallback, so match up to the inset's name only.
      expect(dock().style.bottom).toMatch(/^calc\(8px \+ env\(.*safe-area-inset-bottom/)
      expect(dock().style.bottom).not.toContain('88px')

      act(() => screen.getByRole('button', { name: 'Close Ask Bubbles' }).click())
      expect(dock().className).toContain('z-40')
      expect(dock().className).not.toContain('z-[61]')
      expect(dock().style.bottom).toContain('88px')
    })

    it('covers the whole screen and keeps the dock its space inside itself', () => {
      renderHost(<TimerDock />)
      act(() => openAskBubbles())
      const sheet = dialog()!
      expect(sheet.style.bottom).toBe('0px')
      expect(sheet.style.paddingBottom).toContain('var(--timer-dock-h, 0px)')
      // The safe area counts only with a timer: min() of it and the dock's height.
      expect(sheet.style.paddingBottom).toContain('env(safe-area-inset-bottom')
      expect(sheet.style.paddingBottom).toContain('min(')
    })

    it('goes above the dock while a dialog is nested in it', () => {
      renderHost(<TimerDock />)
      act(() => openAskBubbles())
      expect(dialog()!.className).toContain('has-[[role=dialog]]:z-[62]')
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
