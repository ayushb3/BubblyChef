/**
 * @jest-environment node
 */
/**
 * Kitchen Answers PRD, known friction: "chat streams can hang with no timeout".
 * `streamChatMessage` gives up on a stream that goes silent for the idle window
 * (no headers, or no new bytes) and ends it in `onError` with a timeout error,
 * so the turn shows Retry / Dismiss. A stream that keeps sending is never cut
 * off, and the caller's own abort (Stop) stays silent.
 */
import {
  CHAT_STREAM_TIMEOUT_ERROR,
  streamChatMessage,
} from '@/lib/api/chat'

jest.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: { getSession: async () => ({ data: { session: { access_token: 't' } } }) },
  }),
}))

const encoder = new TextEncoder()

/** A fetch whose body sends `chunks` (each after `gapMs`) and then hangs or closes. */
function streamingFetch(chunks: string[], gapMs: number, close: boolean) {
  return jest.fn((_url: string, init?: RequestInit) => {
    const signal = init?.signal
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const chunk of chunks) {
          await new Promise((r) => setTimeout(r, gapMs))
          if (signal?.aborted) return
          controller.enqueue(encoder.encode(chunk))
        }
        if (close) controller.close()
      },
    })
    return Promise.resolve({ ok: true, status: 200, body } as unknown as Response)
  })
}

/** A fetch that never answers until aborted. */
function hangingFetch() {
  return jest.fn(
    (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        // Like the real fetch: an already-aborted signal rejects at once.
        if (init?.signal?.aborted) abort()
        init?.signal?.addEventListener('abort', abort)
      }),
  )
}

const envelope = (text: string) =>
  `event: envelope\ndata: ${JSON.stringify({ type: 'envelope', data: { assistant_message: text, intent: 'general_chat' } })}\n\n`
const token = (t: string) => `event: token\ndata: ${JSON.stringify({ type: 'token', content: t })}\n\n`

function run(idleTimeoutMs: number, signal?: AbortSignal) {
  const onToken = jest.fn()
  const onDone = jest.fn()
  const onError = jest.fn()
  const onStreamEnd = jest.fn()
  const done = streamChatMessage(
    { message: 'hi', conversation_id: 'c1' },
    onToken,
    onDone,
    onError,
    signal,
    { idleTimeoutMs, onStreamEnd },
  )
  return { onToken, onDone, onError, onStreamEnd, done }
}

const realFetch = global.fetch
afterEach(() => {
  global.fetch = realFetch
})

describe('streamChatMessage idle timeout', () => {
  it('times out a request that never answers', async () => {
    global.fetch = hangingFetch() as unknown as typeof fetch
    const { onError, onDone, done } = run(30)
    await done
    expect(onDone).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledTimes(1)
    expect((onError.mock.calls[0][0] as Error).name).toBe(CHAT_STREAM_TIMEOUT_ERROR)
  })

  it('times out a stream that goes silent mid-reply', async () => {
    global.fetch = streamingFetch([token('Hel')], 5, false) as unknown as typeof fetch
    const { onToken, onError, onStreamEnd, done } = run(60)
    await done
    expect(onToken).toHaveBeenCalledWith('Hel')
    expect(onError).toHaveBeenCalledTimes(1)
    expect((onError.mock.calls[0][0] as Error).name).toBe(CHAT_STREAM_TIMEOUT_ERROR)
    expect(onStreamEnd).toHaveBeenCalled()
  })

  it('never cuts off a reply that keeps streaming, however long in total', async () => {
    // Five gaps of 20ms each: 100ms in all, past the 50ms window, never silent for 50ms.
    global.fetch = streamingFetch(
      [token('a'), token('b'), token('c'), token('d'), envelope('abcd')],
      20,
      true,
    ) as unknown as typeof fetch
    const { onDone, onError, done } = run(50)
    await done
    expect(onError).not.toHaveBeenCalled()
    expect(onDone).toHaveBeenCalledTimes(1)
  })

  it("keeps the caller's own abort silent", async () => {
    global.fetch = hangingFetch() as unknown as typeof fetch
    const controller = new AbortController()
    const { onError, done } = run(1000, controller.signal)
    controller.abort()
    await done
    expect(onError).not.toHaveBeenCalled()
  })
})
