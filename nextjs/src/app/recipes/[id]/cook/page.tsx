'use client'

/**
 * `/recipes/[id]/cook` — the single-recipe cook-along as its own route (Kitchen
 * Answers PRD, "One cook path"). A chat card's "Cook with me" lands here, so a
 * recipe from chat (a draft included) reaches the same pantry check, steps,
 * timers, deduction and feedback as the library's "Cook it".
 *
 * Opening the route resumes the guided cook on record for this recipe at its
 * step (a reload, a timer chip's link, the Bubbles card's "Pick up"), and
 * otherwise starts a fresh one. `?from=chat` sends the cook back to chat when it
 * is over; anything else goes to the recipe.
 */

import { Suspense, useEffect, useRef, useState } from 'react'
import { useParams, useRouter, useSearchParams } from 'next/navigation'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import BubblesMascot from '@/components/ui/BubblesMascot'
import RecipeCookAlong from '@/components/cook/RecipeCookAlong'
import { fetchRecipe } from '@/lib/api/recipes'
import { getActiveCookSession, startGuidedCookSession } from '@/lib/cook-session'

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <main
      className="font-sans min-h-screen flex flex-col items-center justify-center gap-4 px-4 py-16"
      style={{ background: 'var(--color-bg)' }}
    >
      {children}
    </main>
  )
}

function RecipeCookRoute() {
  const params = useParams()
  const id = typeof params?.id === 'string' ? params.id : Array.isArray(params?.id) ? params.id[0] : ''
  // One visit per recipe: a different id starts over.
  return <RecipeCookVisit key={id} id={id} />
}

function RecipeCookVisit({ id }: { id: string }) {
  const router = useRouter()
  const searchParams = useSearchParams()
  const queryClient = useQueryClient()
  const backTo = searchParams.get('from') === 'chat' ? '/chat' : `/recipes/${encodeURIComponent(id)}`

  // Resume or start, decided once per visit. Read during render so the step is
  // known from the first one; nothing is written until the effect below.
  const [visit] = useState(() => {
    const active = typeof window !== 'undefined' && id ? getActiveCookSession(id) : null
    return { resume: active !== null, step: active?.step }
  })

  // The cook-along waits for this: starting clears the last cook's records, and
  // child effects (which save the step) run before this one.
  const startedRef = useRef(false)
  const [sessionReady, setSessionReady] = useState(false)
  useEffect(() => {
    if (startedRef.current || !id) return
    startedRef.current = true
    if (!visit.resume) startGuidedCookSession(id)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSessionReady(true)
  }, [id, visit])

  const recipe = useQuery({
    queryKey: ['recipe', id],
    queryFn: () => fetchRecipe(id),
    enabled: Boolean(id),
    retry: false,
  })

  if (recipe.isLoading || (recipe.data && !sessionReady)) {
    return (
      <Centered>
        <BubblesMascot state="thinking" size={80} />
        <p className="text-sm font-semibold text-[color:var(--color-muted)]">Getting the recipe…</p>
      </Centered>
    )
  }

  if (recipe.isError || !recipe.data) {
    return (
      <Centered>
        <BubblesMascot state="surprised" size={90} />
        <h1 className="text-xl font-extrabold text-[color:var(--color-text)]">Recipe not found</h1>
        <button
          type="button"
          onClick={() => router.push('/recipes')}
          className="min-h-[44px] rounded-full px-4 text-sm font-bold underline"
        >
          Back to recipes
        </button>
      </Centered>
    )
  }

  return (
    <Centered>
      <RecipeCookAlong
        recipe={recipe.data}
        initialStep={visit.step}
        onStepsResolved={(steps) =>
          queryClient.setQueryData(['recipe', id], { ...recipe.data, steps })
        }
        onCooked={() => {
          queryClient.invalidateQueries({ queryKey: ['recipes'] })
          queryClient.invalidateQueries({ queryKey: ['recipe-cook-meta'] })
        }}
        onClose={() => router.replace(backTo)}
      />
    </Centered>
  )
}

export default function RecipeCookPage() {
  return (
    <Suspense fallback={null}>
      <RecipeCookRoute />
    </Suspense>
  )
}
