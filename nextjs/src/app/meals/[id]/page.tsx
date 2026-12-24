'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useParams, useRouter } from 'next/navigation'
import Link from 'next/link'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import BubblesMascot from '@/components/ui/BubblesMascot'
import FadeInView from '@/components/ui/FadeInView'
import SpringButton from '@/components/ui/SpringButton'
import MealTimelineTable, { timelineNotes } from '@/components/meal/MealTimelineTable'
import MealToBuyLine from '@/components/meal/MealToBuyLine'
import ServeAtControl, { type ServeAtMode } from '@/components/meal/ServeAtControl'
import AllergyUncheckedNote from '@/components/recipes/AllergyUncheckedNote'
import { uncheckedFlags, type UncheckedFlags } from '@/lib/unchecked'
import SideAlternativesRow from '@/components/meal/SideAlternativesRow'
import RecipeCard from '@/components/recipes/RecipeCard'
import RecipeDeleteConfirm from '@/components/recipes/RecipeDeleteConfirm'
import {
  fetchMeal,
  updateMeal,
  deleteMeal,
  fetchSideAlternatives,
  expandMealDish,
  toNewDishRecipePayload,
  type SideAlternativeOutline,
} from '@/lib/api/meals'
import { ensureSteps } from '@/lib/api/recipes'
import { fetchMealToBuyDetail } from '@/lib/api/grocery'
import { toBuyByDish, toBuyEntriesByDish } from '@/lib/meal-to-buy'
import type { ManualLineInput } from '@/lib/grocery'
import { useIngredientMatches } from '@/hooks/useIngredientMatches'
import { ingredientParts } from '@/lib/recipe-helpers'
import { scaledIngredients } from '@/lib/recipe-helpers'
import { scheduleMeal } from '@/lib/meal-scheduler'
import { resolveMealAnchor } from '@/lib/meal-anchor'
import {
  clearPlannedTonight,
  isPlannedForToday,
  readPlannedTonight,
  resolveServeAtDate,
  savePlannedTonight,
} from '@/lib/kitchen/planned-tonight'
import { columnFor, dishStepSignaturesForMeal, fallbackSteps, schedulerDishesForMeal } from '@/lib/meal-dishes'
import {
  getActiveMealCookSession,
  startMealCookSession,
  clearActiveMealCookSession,
  endMealCookSession,
  isStaleMealCookSession,
} from '@/lib/meal-cook-session'
import { timerIdsToDismiss, isMealCookFinished } from '@/lib/meal-cook-stream'
import { useCookingTimers } from '@/lib/useCookingTimers'
import type { Meal, MealDishFull, MealSummary } from '@/types/meals'

/**
 * The full meal screen (issue #652 / spec #647 "The meal screen"), replacing
 * the minimal page from issue #650. Everything but the serve-at time comes
 * from `GET /api/meals/[id]` (React Query) — the timeline is recomputed with
 * `useMemo` from the meal on every render and never stored, so a reload
 * always reproduces it exactly.
 */

type RowTarget = { kind: 'swap'; position: 1 | 2 } | { kind: 'add' }

interface RowUiState {
  target: RowTarget
  state: 'loading' | 'error' | 'ready'
  alternatives: SideAlternativeOutline[]
  pendingIndex: number | null
  errorMessage?: string
  /**
   * Set only when the *last* failure was an expand/persist for a specific
   * card (not the initial alternatives fetch) — so Retry re-attempts that
   * exact card instead of re-fetching the whole list (issue #652 review).
   */
  retryIndex?: number
}

function nextFreeSidePosition(meal: Meal): 1 | 2 {
  const used = new Set(meal.dishes.filter((d) => d.role === 'side').map((d) => d.position))
  return used.has(1) ? 2 : 1
}

/** The recipe id currently at `position` — the optimistic-concurrency guard sent as `expected_recipe_id`. */
function dishRecipeIdAt(meal: Meal, position: number): string | undefined {
  return meal.dishes.find((d) => d.position === position)?.recipe.id
}

function hhmmOf(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function defaultServeAtInput(now: Date): string {
  return hhmmOf(new Date(now.getTime() + 90 * 60_000))
}

export default function MealDetailPage() {
  const params = useParams()
  const router = useRouter()
  const queryClient = useQueryClient()
  const { dismiss: dismissTimer } = useCookingTimers()
  const id = typeof params?.id === 'string' ? params.id : Array.isArray(params?.id) ? params.id[0] : ''

  // Set the instant a delete succeeds (issue #675): switches the meal query
  // off so the cache removal below can't trigger a refetch that 404s and
  // flashes "Meal not found" on the way out to the library.
  const [deleted, setDeleted] = useState(false)

  const { data: meal, isLoading, isError } = useQuery({
    queryKey: ['meal', id],
    queryFn: () => fetchMeal(id),
    enabled: Boolean(id) && !deleted,
  })

  // Fixed for the life of this page load, like the #649 demo page — not
  // re-read per render, so the anchor doesn't drift while the screen is open.
  const [now] = useState(() => new Date())
  // Opens on tonight's plan when this meal has one that is still ahead (#755): the
  // Bubbles card's "Show the timeline" lands on the timeline at that serve time.
  const [plan] = useState(() => {
    const p = readPlannedTonight()
    return p && p.mealId === id && isPlannedForToday(p, now) && p.serveAtMs > now.getTime() ? p : null
  })
  const [mode, setMode] = useState<ServeAtMode>(plan ? 'serve-at' : 'start-now')
  const [serveAtInput, setServeAtInput] = useState(() =>
    plan ? hhmmOf(new Date(plan.serveAtMs)) : defaultServeAtInput(now),
  )
  const [row, setRow] = useState<RowUiState | null>(null)
  const [confirmRemovePosition, setConfirmRemovePosition] = useState<number | null>(null)
  const [removeError, setRemoveError] = useState<string | null>(null)
  // What a dish built on this visit was made without (issues #968, #976), by recipe
  // id: the save's answer may not carry it back.
  const [uncheckedDishes, setUncheckedDishes] = useState<Record<string, UncheckedFlags>>({})
  // Issue #654 §5 — bumped after the finish banner's Skip ends the session, so
  // `activeCookSession` / `otherMealCookSession` (both read localStorage, an
  // external system `useMemo` wouldn't otherwise re-poll) recompute without a
  // reload.
  const [sessionTick, setSessionTick] = useState(0)
  // S5 "another meal's cook" — Start cooking shows this inline instead of
  // starting straight away when a DIFFERENT meal's cook-along is active.
  const [showOtherMealConfirm, setShowOtherMealConfirm] = useState(false)
  // True only while a swap/add's expand-then-PUT is actually persisting —
  // browsing alternatives (loadAlternatives) doesn't set this. Combined with
  // `removeMutation.isPending` below, this is the single "a dish op is in
  // flight" flag that locks every other dish control (issue #652 review) so
  // two dish-mutating ops can never race each other client-side.
  const [pickMutating, setPickMutating] = useState(false)
  // True only while the missing-steps upgrade effect below actually has
  // in-flight `ensureSteps` calls — not "some dish still lacks structured
  // steps forever", which would permanently disable Start cooking for a
  // dish whose upgrade already failed and fell back to estimates (issue
  // #653: "disabled while ... any dish has no steps and is still being
  // upgraded").
  const [stepsUpgrading, setStepsUpgrading] = useState(false)
  const attemptedStepsRef = useRef<Set<string>>(new Set())
  // Bumped on every new loadAlternatives/cancel so a stale async result
  // (an alternatives fetch, or a pick's expand+PUT) can tell it's been
  // superseded and skip its `setRow` — otherwise a slow response could land
  // after the user cancelled and opened a *different* row, clobbering it.
  const rowOpIdRef = useRef(0)

  const servingsMutation = useMutation({
    mutationFn: (servings: number) => updateMeal(id, { servings }),
    onSuccess: (updated) => {
      queryClient.setQueryData(['meal', id], updated)
    },
  })

  const promoteMutation = useMutation({
    mutationFn: () => updateMeal(id, { promote: true }),
    onSuccess: (updated) => {
      queryClient.setQueryData(['meal', id], updated)
      queryClient.invalidateQueries({ queryKey: ['bubbles'] })
    },
  })

  const removeMutation = useMutation({
    mutationFn: (payload: { position: number; expectedRecipeId?: string }) =>
      updateMeal(id, {
        remove_side: { position: payload.position, expected_recipe_id: payload.expectedRecipeId },
      }),
    onSuccess: (updated) => {
      queryClient.setQueryData(['meal', id], updated)
      setConfirmRemovePosition(null)
      setRemoveError(null)
    },
    onError: (err) => {
      setRemoveError(err instanceof Error ? err.message : 'Failed to remove that side.')
    },
  })

  const [confirmDelete, setConfirmDelete] = useState(false)

  // Issue #675. Only after the server delete succeeds: a failed delete must
  // leave the cook-along and its dock timers running. Then, in order — end
  // this meal's cook-along (dismiss its running dock timers, clear the
  // session; another meal's session is never touched), refresh the caches,
  // and land on the library's Meals tab.
  const deleteMutation = useMutation({
    mutationFn: () => deleteMeal(id),
    onSuccess: () => {
      const session = getActiveMealCookSession(id)
      if (session) {
        for (const timerId of timerIdsToDismiss(session)) dismissTimer(timerId)
      }
      clearActiveMealCookSession(id)
      setDeleted(true)
      queryClient.removeQueries({ queryKey: ['meal', id] })
      // The library's list isn't mounted while this page is, so invalidating
      // alone would still paint the cached list — deleted meal included —
      // until the refetch lands. Drop the row from every cached list first.
      queryClient.setQueriesData<MealSummary[]>({ queryKey: ['meals'] }, (old) =>
        Array.isArray(old) ? old.filter((m) => m.id !== id) : old,
      )
      queryClient.invalidateQueries({ queryKey: ['meals'] })
      router.replace('/recipes?tab=meals')
    },
  })

  const dishOpInFlight = pickMutating || removeMutation.isPending

  // Fallback for missing steps (issue #648 / #652): any dish recipe with no
  // structured steps is upgraded through `ensureSteps` when the screen
  // opens; the meal is refetched whenever something was actually derived —
  // unconditionally, even if this effect instance has since been
  // "cancelled" (React 18 StrictMode mounts, cleans up, and re-mounts
  // effects once in dev; gating the invalidation on a `cancelled` flag set
  // by that synthetic cleanup meant it never fired in StrictMode, since the
  // cleanup runs before the `await ensureSteps(...)` below ever resolves).
  // `attemptedStepsRef` is what actually prevents double-calling a given
  // recipe id — it persists across the StrictMode remount since refs (unlike
  // the synthetic mount/unmount) aren't reset by it.
  useEffect(() => {
    if (!meal) return
    const missing = meal.dishes.filter(
      (d) => !d.recipe.steps && !attemptedStepsRef.current.has(d.recipe.id),
    )
    if (missing.length === 0) return

    setStepsUpgrading(true)
    ;(async () => {
      let anyDerived = false
      for (const dish of missing) {
        attemptedStepsRef.current.add(dish.recipe.id)
        try {
          const result = await ensureSteps(dish.recipe.id)
          if (result.derived) anyDerived = true
        } catch {
          // Best-effort: this dish renders via fallbackSteps + the
          // "estimates" note until (if ever) a later attempt succeeds.
        }
      }
      if (anyDerived) {
        // Issue #653 review round 1 (S4) — awaited, so `stepsUpgrading`
        // (and therefore Start cooking's disabled state) stays true until
        // the refetch this triggers has actually landed, not just fired.
        // `invalidateQueries`'s promise resolves once every active matching
        // query (this page's `['meal', id]` query, currently rendered) has
        // finished refetching — tapping Start cooking before then could
        // build a cook-along session from steps that are about to change
        // under it.
        await queryClient.invalidateQueries({ queryKey: ['meal', id] })
      }
      setStepsUpgrading(false)
    })()
  }, [meal, id, queryClient])

  const dishesSorted = useMemo(
    () => (meal ? meal.dishes.slice().sort((a, b) => a.position - b.position) : []),
    [meal],
  )

  const schedulerDishes = useMemo(() => (meal ? schedulerDishesForMeal(meal) : []), [meal])

  const timeline = useMemo(
    () =>
      scheduleMeal({
        dishes: schedulerDishes,
        constraints: { exclusive_tags: meal?.constraints.exclusive_tags ?? [] },
      }),
    [schedulerDishes, meal],
  )

  const columns = useMemo(
    () => dishesSorted.map((d) => ({ column: columnFor(d.position), title: d.recipe.title })),
    [dishesSorted],
  )

  // Cook-along entry (issue #653). `dishIds` mirrors what `startMealCookSession`
  // stores and what `isStaleMealCookSession` compares against — position-
  // ordered recipe ids, the same shape the cook route restores dishes from.
  const dishIds = useMemo(() => dishesSorted.map((d) => d.recipe.id), [dishesSorted])

  // Each dish card's "N to buy" line (issue #744). The AI service computes the
  // meal's missing foods against the current pantry (deterministic, read-only)
  // and says which dishes need each one (issue #805), so a food missing in two
  // dishes is on both cards. A failure just hides the lines: the cards never show
  // a made-up "nothing to buy".
  const { data: mealToBuy } = useQuery({
    queryKey: ['meal-to-buy', id, dishIds.join(',')],
    queryFn: () => fetchMealToBuyDetail(id),
    enabled: Boolean(id) && !deleted && dishIds.length > 0,
    retry: false,
    staleTime: 60_000,
  })
  const toBuyByPosition = useMemo(
    () =>
      mealToBuy
        ? toBuyByDish(
            mealToBuy,
            dishesSorted.map((d) => ({
              position: d.position,
              names: d.recipe.ingredients.map((ing) => ingredientParts(ing).name),
            })),
          )
        : null,
    [mealToBuy, dishesSorted],
  )
  // What each card's "Add to grocery list" key adds: the same amounts, units and
  // categories the meal's own to-buy line adds (issue #868).
  const toBuyEntriesByPosition = useMemo(
    () =>
      mealToBuy
        ? toBuyEntriesByDish(
            mealToBuy,
            dishesSorted.map((d) => ({
              position: d.position,
              names: d.recipe.ingredients.map((ing) => ingredientParts(ing).name),
            })),
          )
        : null,
    [mealToBuy, dishesSorted],
  )
  // Issue #653 review round 1 (S4) — one signature per dish (step count +
  // labels), alongside `dishIds`: a resumed session where a dish's steps
  // changed shape under the same recipe id (an `ensureSteps` upgrade landing
  // mid-cook, or an edited recipe) is stale too, not just a swapped dish id.
  const dishStepSignatures = useMemo(() => (meal ? dishStepSignaturesForMeal(meal) : []), [meal])
  // Recomputed from `meal` (not "checked once on mount"): a swap/remove on
  // *this* page can turn a previously-resumable session stale while it's
  // still open, and the banner should reflect that without a reload.
  const activeCookSession = useMemo(
    () => (meal ? getActiveMealCookSession(meal.id) : null),
    // sessionTick: Skip on the finish banner ends the session without a
    // reload — this needs to re-read localStorage when that happens.
    [meal, sessionTick],
  )
  const cookSessionIsStale = useMemo(
    () =>
      activeCookSession ? isStaleMealCookSession(activeCookSession, dishIds, dishStepSignatures) : false,
    [activeCookSession, dishIds, dishStepSignatures],
  )
  // Issue #654 §5 (S9's contract) — every step across every dish done or
  // skipped. The finish banner replaces the Resume banner exactly here;
  // stale still wins over both (checked first in the render below).
  const cookSessionFinished = useMemo(
    () => (activeCookSession ? isMealCookFinished(activeCookSession, schedulerDishes) : false),
    [activeCookSession, schedulerDishes],
  )
  // S5 "another meal's cook" — a DIFFERENT meal's active session. A session
  // for THIS meal is `activeCookSession` above, not this.
  const otherMealCookSession = useMemo(() => {
    if (!meal) return null
    const active = getActiveMealCookSession()
    return active && active.meal_id !== meal.id ? active : null
  }, [meal, sessionTick])

  // An "HH:MM" earlier than `now` means tomorrow, not "already passed today"
  // (issue #652 review); the rule lives in `resolveServeAtDate` so the Bubbles
  // card's planned-tonight record (#755) agrees with this screen.
  const serveAt = useMemo(
    () => (mode === 'serve-at' ? resolveServeAtDate(serveAtInput, now) : undefined),
    [mode, serveAtInput, now],
  )

  const anchor = resolveMealAnchor({
    mode,
    total_minutes: timeline.total_minutes,
    now,
    serve_at: serveAt,
  })

  // Tonight's planned meal (#755). A Serve at time that can be met keeps a
  // device-local record (the Bubbles card on home reads it); Start now, or a time
  // that is too soon, drops this meal's record. Written from the handlers below
  // (a user's change), never on mount: reopening the screen must not undo a plan
  // that was moved to tomorrow.
  function persistPlan(nextMode: ServeAtMode, nextInput: string) {
    if (!meal) return
    const serve = nextMode === 'serve-at' ? resolveServeAtDate(nextInput, now) : undefined
    const nextAnchor = resolveMealAnchor({
      mode: nextMode,
      total_minutes: timeline.total_minutes,
      now,
      serve_at: serve,
    })
    if (!serve || nextAnchor.status !== 'clock') {
      clearPlannedTonight(meal.id)
      return
    }
    // The first thing to start: the earliest placement, the main on a tie.
    const first = timeline.placements.reduce<(typeof timeline.placements)[number] | null>(
      (best, p) => (best === null || p.start < best.start ? p : best),
      null,
    )
    savePlannedTonight({
      v: 1,
      mealId: meal.id,
      title: meal.title,
      servings: meal.servings,
      serveAtMs: serve.getTime(),
      startAtMs: nextAnchor.start_at.getTime() + (first?.start ?? 0) * 60_000,
      startDish: schedulerDishes.find((d) => d.dish_id === first?.dish_id)?.title ?? null,
    })
  }

  // A swapped or removed dish changes how long the meal takes, and with it when to
  // start: keep an existing plan for this meal true. It only ever updates a record
  // that is already this meal's, so it never creates a plan by itself.
  useEffect(() => {
    if (!meal || mode !== 'serve-at') return
    if (readPlannedTonight()?.mealId !== meal.id) return
    persistPlan(mode, serveAtInput)
    // Re-run when the timeline changes; the rest is read fresh from this render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timeline])

  const handleModeChange = (next: ServeAtMode) => {
    setMode(next)
    persistPlan(next, serveAtInput)
  }
  const handleServeAtChange = (hhmm: string) => {
    setServeAtInput(hhmm)
    persistPlan(mode, hhmm)
  }

  const handleServingsChange = (delta: number) => {
    if (!meal) return
    const next = meal.servings + delta
    // Same bounds `PUT /api/meals/[id]` enforces.
    if (next < 1 || next > 100) return
    servingsMutation.mutate(next)
  }

  function handleStartCooking() {
    if (!meal) return
    startMealCookSession(meal.id, dishIds, Date.now(), dishStepSignatures)
    router.push(`/meals/${meal.id}/cook`)
  }

  function handleResumeCooking() {
    if (!meal) return
    router.push(`/meals/${meal.id}/cook`)
  }

  /**
   * The finish banner's Skip (issue #654 §5), and the Resume banner's Stop
   * (One cook path: abandon a cook in progress) — no write, no deduction,
   * nothing marked cooked, mirroring the cook page's own "Skip pantry
   * update"/"Back to meal". Dismisses any leftover linked dock timers first
   * (defensive — a finished session has none in practice), ends the session,
   * and bumps `sessionTick` so the banner disappears without a reload.
   */
  function handleFinishBannerSkip(outcome: 'finished' | 'abandoned' = 'finished') {
    if (!meal || !activeCookSession) return
    for (const timerId of timerIdsToDismiss(activeCookSession)) dismissTimer(timerId)
    endMealCookSession(meal.id, outcome)
    setSessionTick((t) => t + 1)
  }

  /**
   * S5 "another meal's cook" — Start cooking, when a DIFFERENT meal's
   * cook-along is active, shows the inline confirm instead of starting
   * straight away.
   */
  function handleStartCookingClick() {
    if (otherMealCookSession) {
      setShowOtherMealConfirm(true)
      return
    }
    handleStartCooking()
  }

  /** "Start anyway" — drops the other meal's session's dock timers, then starts this one (which replaces it). */
  function handleStartAnyway() {
    if (otherMealCookSession) {
      for (const timerId of timerIdsToDismiss(otherMealCookSession)) dismissTimer(timerId)
    }
    handleStartCooking()
  }

  /** "Go to that meal" — starts nothing here. */
  function handleGoToOtherMeal() {
    if (!otherMealCookSession) return
    router.push(`/meals/${otherMealCookSession.meal_id}`)
  }

  /**
   * "Start over" from either the Resume banner or the stale notice: per the
   * contract, dismiss the old session's still-running dock timers first (an
   * orphaned timer would otherwise sit in the dock forever, tied to a step
   * that no longer exists once a fresh session starts), then clear and begin
   * fresh.
   */
  function handleStartOverCooking() {
    if (!meal) return
    if (activeCookSession) {
      for (const timerId of timerIdsToDismiss(activeCookSession)) dismissTimer(timerId)
    }
    clearActiveMealCookSession(meal.id)
    startMealCookSession(meal.id, dishIds, Date.now(), dishStepSignatures)
    router.push(`/meals/${meal.id}/cook`)
  }

  async function loadAlternatives(target: RowTarget) {
    if (dishOpInFlight) return
    const opId = ++rowOpIdRef.current
    setRow({ target, state: 'loading', alternatives: [], pendingIndex: null })
    try {
      const position = target.kind === 'swap' ? target.position : undefined
      const alternatives = await fetchSideAlternatives({ meal_id: id, position })
      if (rowOpIdRef.current !== opId) return // superseded by a newer row
      setRow({ target, state: 'ready', alternatives, pendingIndex: null })
    } catch (err) {
      if (rowOpIdRef.current !== opId) return
      setRow({
        target,
        state: 'error',
        alternatives: [],
        pendingIndex: null,
        errorMessage: err instanceof Error ? err.message : "Couldn't load alternatives.",
      })
    }
  }

  async function handlePick(index: number) {
    if (!row || !meal) return
    if (row.pendingIndex != null || dishOpInFlight) return // already mid-pick, or another op owns the lock
    const alt = row.alternatives[index]
    const target = row.target
    const opId = rowOpIdRef.current
    setRow({ ...row, state: 'ready', pendingIndex: index, errorMessage: undefined, retryIndex: undefined })
    setPickMutating(true)
    const position = target.kind === 'swap' ? target.position : nextFreeSidePosition(meal)
    const expectedRecipeId = target.kind === 'swap' ? dishRecipeIdAt(meal, target.position) : undefined

    try {
      const expanded = await expandMealDish({
        meal_id: id,
        position,
        outline: {
          role: 'side',
          name: alt.name,
          key_ingredients: alt.key_ingredients,
          est_total_minutes: alt.est_total_minutes,
          est_hands_on_minutes: alt.est_hands_on_minutes,
        },
      })
      const recipe = toNewDishRecipePayload(expanded.recipe, alt.name)

      const updated =
        target.kind === 'swap'
          ? await updateMeal(id, {
              replace_dish: { position, recipe, expected_recipe_id: expectedRecipeId },
            })
          : await updateMeal(id, { add_side: { recipe } })

      const flags = uncheckedFlags(expanded.recipe)
      if (flags) {
        const added = updated.dishes.find((d) => d.position === position)?.recipe.id
        if (added) setUncheckedDishes((dishes) => ({ ...dishes, [added]: flags }))
      }
      queryClient.setQueryData(['meal', id], updated)
      if (rowOpIdRef.current === opId) setRow(null)
    } catch (err) {
      if (rowOpIdRef.current === opId) {
        setRow({
          target,
          state: 'error',
          alternatives: row.alternatives,
          pendingIndex: null,
          errorMessage: err instanceof Error ? err.message : "Couldn't build that dish.",
          retryIndex: index,
        })
      }
    } finally {
      setPickMutating(false)
    }
  }

  function handleRetryRow() {
    if (!row) return
    if (row.retryIndex != null) {
      handlePick(row.retryIndex)
    } else {
      loadAlternatives(row.target)
    }
  }

  function handleCancelRow() {
    if (dishOpInFlight) return // can't abort an expand/PUT already in flight — the button no-ops until it settles
    rowOpIdRef.current++ // invalidate any still-in-flight alternatives fetch
    setRow(null)
  }

  function handleRequestRemove(position: number) {
    setRemoveError(null)
    setConfirmRemovePosition(position)
  }

  function handleCancelRemove() {
    setConfirmRemovePosition(null)
    setRemoveError(null)
  }

  function handleConfirmRemove(position: number) {
    // The confirm can be open when a swap starts elsewhere; one dish op at a time.
    if (!meal || dishOpInFlight) return
    removeMutation.mutate({ position, expectedRecipeId: dishRecipeIdAt(meal, position) })
  }

  // ── Loading state ──────────────────────────────────────────────────────────
  if (isLoading) {
    return (
      <main
        className="min-h-screen flex flex-col items-center justify-center px-4 py-16 gap-6"
        style={{ background: 'var(--color-bg)' }}
      >
        <BubblesMascot state="thinking" size={80} />
        <p
          className="font-sans text-sm font-semibold"
          style={{ color: 'var(--color-muted)' }}
        >
          Loading meal...
        </p>
      </main>
    )
  }

  // Deleted: the router is already taking us to the library.
  if (deleted) {
    return <main className="min-h-screen" style={{ background: 'var(--color-bg)' }} />
  }

  // ── Error / 404 state ──────────────────────────────────────────────────────
  if (isError || !meal) {
    return (
      <main
        className="min-h-screen flex flex-col items-center justify-center px-4 py-16 gap-4"
        style={{ background: 'var(--color-bg)' }}
      >
        <BubblesMascot state="surprised" size={90} />
        <h1
          className="font-sans text-xl font-extrabold text-center"
          style={{ color: 'var(--color-text)' }}
        >
          Meal not found
        </h1>
        <p
          className="font-sans text-sm text-center"
          style={{ color: 'var(--color-muted)' }}
        >
          This meal doesn&apos;t exist or was deleted.
        </p>
        <Link
          href="/recipes"
          className="font-sans mt-2 px-6 py-2 rounded-full font-bold text-[color:var(--color-on-primary)] text-sm"
          style={{ background: 'var(--color-primary)' }}
        >
          Back to Recipes
        </Link>
      </main>
    )
  }

  const sideCount = meal.dishes.filter((d) => d.role === 'side').length

  return (
    <main
      className="font-sans min-h-screen pb-24"
      style={{ background: 'var(--color-bg)' }}
    >
      <div className="max-w-2xl mx-auto px-4 pt-6 flex flex-col gap-6">
        {/* Header row */}
        <FadeInView>
          <div className="flex items-start justify-between gap-4">
            <button
              onClick={() => router.push('/recipes')}
              className="flex items-center gap-1 text-sm font-semibold transition-opacity hover:opacity-70 active:scale-95 flex-shrink-0 mt-1"
              style={{ color: 'var(--color-muted)' }}
            >
              <span aria-hidden>←</span>
              <span>Recipes</span>
            </button>

            {meal.is_draft && (
              <SpringButton
                ink="fill"
                className="px-4 py-2 rounded-full text-sm font-bold active:scale-95 disabled:opacity-60"
                style={{ background: 'var(--color-primary)' } as React.CSSProperties}
                onClick={() => promoteMutation.mutate()}
                disabled={promoteMutation.isPending || promoteMutation.isSuccess}
              >
                {promoteMutation.isPending
                  ? 'Saving…'
                  : promoteMutation.isSuccess
                  ? '✓ Saved!'
                  : 'Save meal'}
              </SpringButton>
            )}
          </div>
        </FadeInView>

        {/* Title */}
        <FadeInView delay={0.05}>
          <h1 className="text-3xl font-extrabold leading-tight" style={{ color: 'var(--color-text)' }}>
            {meal.title}
          </h1>
        </FadeInView>

        {/* Servings stepper */}
        <FadeInView delay={0.08}>
          <div className="flex items-center gap-3">
            <span
              className="text-xs font-bold uppercase tracking-wide"
              style={{ color: 'var(--color-muted)' }}
            >
              Servings
            </span>
            <div
              className="flex items-center gap-3 rounded-full px-2 py-1"
              style={{ background: 'var(--color-surface)', border: '1.5px solid var(--color-border)' }}
            >
              <button
                type="button"
                aria-label="Decrease servings"
                onClick={() => handleServingsChange(-1)}
                disabled={servingsMutation.isPending || meal.servings <= 1}
                className="w-7 h-7 rounded-full flex items-center justify-center font-bold disabled:opacity-40"
                style={{ background: 'var(--color-bg)', color: 'var(--color-text)' }}
              >
                −
              </button>
              <span
                data-testid="meal-servings-value"
                className="w-6 text-center text-sm font-extrabold"
                style={{ color: 'var(--color-text)' }}
              >
                {meal.servings}
              </span>
              <button
                type="button"
                aria-label="Increase servings"
                onClick={() => handleServingsChange(1)}
                disabled={servingsMutation.isPending || meal.servings >= 100}
                className="w-7 h-7 rounded-full flex items-center justify-center font-bold disabled:opacity-40"
                style={{ background: 'var(--color-bg)', color: 'var(--color-text)' }}
              >
                +
              </button>
            </div>
          </div>
        </FadeInView>

        {/* Serve-at / start-now */}
        <FadeInView delay={0.1}>
          <ServeAtControl
            mode={mode}
            serveAt={serveAtInput}
            anchor={anchor}
            onModeChange={handleModeChange}
            onServeAtChange={handleServeAtChange}
            totalMinutes={timeline.total_minutes}
          />
        </FadeInView>

        {/* Timeline */}
        <FadeInView delay={0.12}>
          <div className="flex flex-col gap-2">
            <h2
              className="text-xs font-bold uppercase tracking-wide"
              style={{ color: 'var(--color-muted)' }}
            >
              Timeline — {timeline.total_minutes} min total, {timeline.hands_on_minutes} min hands-on
            </h2>
            {timeline.warnings.length > 0 && (
              <p
                className="text-xs"
                style={{ color: 'var(--color-primary-dark)' }}
                data-testid="meal-timeline-warnings"
              >
                {timelineNotes(timeline).join(' ')}
              </p>
            )}
            <MealTimelineTable timeline={timeline} columns={columns} anchor={anchor} />
          </div>
        </FadeInView>

        {/* "N to buy" line (issue #745) — what the pantry lacks, one tap onto the grocery list. */}
        <FadeInView delay={0.13}>
          <MealToBuyLine
            mealId={meal.id}
            signature={`${meal.servings}:${dishesSorted.map((d) => d.recipe.id).join(',')}`}
          />
        </FadeInView>

        {/* Cook-along entry (issue #653; finish banner + S5 issue #654 §5) */}
        <FadeInView delay={0.14}>
          {!activeCookSession && (
            <div className="flex flex-col gap-2">
              <SpringButton
                ink="fill"
                className="w-full py-3 rounded-full text-sm font-bold active:scale-95 disabled:opacity-60"
                style={{ background: 'var(--color-primary)' } as React.CSSProperties}
                onClick={handleStartCookingClick}
                disabled={dishOpInFlight || stepsUpgrading}
                title="Start cooking"
              >
                🍳 Start cooking
              </SpringButton>
              {showOtherMealConfirm && otherMealCookSession && (
                <div
                  className="rounded-2xl p-3 flex flex-col gap-2"
                  style={{ background: 'var(--color-surface)', border: '1.5px solid var(--color-border)' }}
                  role="alertdialog"
                  data-testid="meal-cook-other-session-confirm"
                >
                  <p className="text-sm" style={{ color: 'var(--color-text)' }}>
                    You haven&apos;t finished another meal&apos;s cook — starting this one drops it.
                  </p>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={handleGoToOtherMeal}
                      className="min-h-[44px] px-3 rounded-full text-sm font-bold"
                      style={{ color: 'var(--color-muted)' }}
                    >
                      Go to that meal
                    </button>
                    <button
                      type="button"
                      onClick={handleStartAnyway}
                      className="min-h-[44px] px-4 rounded-full text-sm font-bold text-[color:var(--color-on-primary)]"
                      style={{ background: 'var(--color-primary-dark)' }}
                    >
                      Start anyway
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
          {activeCookSession && cookSessionIsStale && (
            <div
              className="rounded-2xl p-4 flex items-center justify-between gap-3"
              style={{ background: 'var(--color-surface)', border: '1.5px solid var(--color-border)' }}
              role="status"
              data-testid="meal-cook-stale-banner"
            >
              <p className="text-sm" style={{ color: 'var(--color-text)' }}>
                This meal changed since you started cooking. Your pantry wasn&apos;t updated for that cook.
              </p>
              <button
                type="button"
                onClick={handleStartOverCooking}
                className="min-h-[44px] px-4 rounded-full text-sm font-bold"
                style={{ background: 'var(--color-primary)', color: 'var(--color-on-fill)' }}
              >
                Start over
              </button>
            </div>
          )}
          {activeCookSession && !cookSessionIsStale && cookSessionFinished && (
            <div
              className="rounded-2xl p-4 flex items-center justify-between gap-3"
              style={{ background: 'var(--color-surface)', border: '1.5px solid var(--color-border)' }}
              data-testid="meal-cook-finish-banner"
            >
              <p className="text-sm font-semibold" style={{ color: 'var(--color-text)' }}>
                Dinner&apos;s done! Update your pantry?
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleResumeCooking}
                  className="min-h-[44px] px-4 rounded-full text-sm font-bold"
                  style={{ background: 'var(--color-primary)', color: 'var(--color-on-fill)' }}
                >
                  Update pantry
                </button>
                <button
                  type="button"
                  onClick={() => handleFinishBannerSkip()}
                  className="min-h-[44px] px-3 rounded-full text-sm font-bold"
                  style={{ color: 'var(--color-muted)' }}
                >
                  Skip
                </button>
              </div>
            </div>
          )}
          {activeCookSession && !cookSessionIsStale && !cookSessionFinished && (
            <div
              className="rounded-2xl p-4 flex items-center justify-between gap-3"
              style={{ background: 'var(--color-surface)', border: '1.5px solid var(--color-border)' }}
              data-testid="meal-cook-resume-banner"
            >
              <p className="text-sm font-semibold" style={{ color: 'var(--color-text)' }}>
                Resume cooking?
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleResumeCooking}
                  className="min-h-[44px] px-4 rounded-full text-sm font-bold"
                  style={{ background: 'var(--color-primary)', color: 'var(--color-on-fill)' }}
                >
                  Resume
                </button>
                <button
                  type="button"
                  onClick={handleStartOverCooking}
                  className="min-h-[44px] px-3 rounded-full text-sm font-bold"
                  style={{ color: 'var(--color-muted)' }}
                >
                  Start over
                </button>
                {/* One cook path: a cook in progress can always be abandoned —
                    no pantry write, the session and its timers end. */}
                <button
                  type="button"
                  onClick={() => handleFinishBannerSkip('abandoned')}
                  className="min-h-[44px] px-3 rounded-full text-sm font-bold"
                  style={{ color: 'var(--color-muted)' }}
                  data-testid="meal-cook-resume-stop"
                >
                  Stop
                </button>
              </div>
            </div>
          )}
        </FadeInView>

        {/* Dishes */}
        <div className="flex flex-col gap-4">
          {dishesSorted.map((dish) => (
            <DishSection
              key={dish.recipe.id}
              dish={dish}
              toBuy={toBuyByPosition?.get(dish.position)}
              toBuyEntries={toBuyEntriesByPosition?.get(dish.position)}
              mealServings={meal.servings}
              sideCount={sideCount}
              row={row}
              confirmRemovePosition={confirmRemovePosition}
              removeError={removeError}
              removePending={removeMutation.isPending}
              controlsDisabled={dishOpInFlight}
              onSwap={() => loadAlternatives({ kind: 'swap', position: dish.position as 1 | 2 })}
              onRequestRemove={() => handleRequestRemove(dish.position)}
              onCancelRemove={handleCancelRemove}
              onConfirmRemove={() => handleConfirmRemove(dish.position)}
              onPick={handlePick}
              onRetryRow={handleRetryRow}
              onCancelRow={handleCancelRow}
              unchecked={uncheckedFlags(uncheckedDishes[dish.recipe.id], dish.recipe as UncheckedFlags)}
            />
          ))}
        </div>

        {sideCount < 2 && (
          <FadeInView>
            <div className="flex flex-col gap-2">
              {!row && (
                <button
                  type="button"
                  onClick={() => loadAlternatives({ kind: 'add' })}
                  disabled={dishOpInFlight}
                  className="self-start min-h-[44px] px-4 rounded-full text-sm font-bold disabled:opacity-40"
                  style={{ background: 'var(--color-surface)', border: '1.5px solid var(--color-border)', color: 'var(--color-text)' }}
                >
                  + Add a side
                </button>
              )}
              {row && row.target.kind === 'add' && (
                <SideAlternativesRow
                  state={row.state}
                  alternatives={row.alternatives}
                  pendingIndex={row.pendingIndex}
                  errorMessage={row.errorMessage}
                  onPick={handlePick}
                  onRetry={handleRetryRow}
                  onCancel={handleCancelRow}
                />
              )}
            </div>
          </FadeInView>
        )}

        {/* Delete (issue #675) — confirm first; nothing is deleted on the first tap. */}
        <div className="flex flex-col gap-2">
          {confirmDelete ? (
            <RecipeDeleteConfirm
              recipeTitle={meal.title}
              deleting={deleteMutation.isPending}
              onConfirm={async () => {
                await deleteMutation.mutateAsync().catch(() => undefined)
              }}
              onCancel={() => {
                setConfirmDelete(false)
                deleteMutation.reset()
              }}
              note={[
                meal.is_draft
                  ? 'Dishes you haven’t saved as recipes are removed too.'
                  : 'Your saved recipes stay in your recipe book.',
                activeCookSession ? 'Your cook-along for this meal will end.' : '',
              ]
                .filter(Boolean)
                .join(' ')}
            />
          ) : (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              disabled={dishOpInFlight}
              className="self-start min-h-[44px] px-4 rounded-full text-sm font-bold disabled:opacity-40"
              style={{
                color: 'var(--color-coral)',
                border: '1.5px solid var(--color-coral)',
                background: 'transparent',
              }}
            >
              Delete meal
            </button>
          )}
          {deleteMutation.isError && (
            <p role="alert" className="text-xs" style={{ color: 'var(--color-primary-dark)' }}>
              {deleteMutation.error instanceof Error
                ? deleteMutation.error.message
                : 'Failed to delete that meal.'}
            </p>
          )}
        </div>
      </div>
    </main>
  )
}

/** A dish's minutes for its card band: the recipe's own total, else prep + cook, else the steps' sum. */
function dishMinutes(recipe: MealDishFull['recipe']): number | null {
  if (recipe.total_time_minutes) return recipe.total_time_minutes
  const prepCook = (recipe.prep_time_minutes ?? 0) + (recipe.cook_time_minutes ?? 0)
  if (prepCook > 0) return prepCook
  const stepSum = (recipe.steps ?? []).reduce((sum, step) => sum + (step.duration_minutes ?? 0), 0)
  return stepSum > 0 ? stepSum : null
}

function DishSection({
  dish,
  toBuy,
  toBuyEntries,
  mealServings,
  sideCount,
  row,
  confirmRemovePosition,
  removeError,
  removePending,
  controlsDisabled,
  onSwap,
  onRequestRemove,
  onCancelRemove,
  onConfirmRemove,
  onPick,
  onRetryRow,
  onCancelRow,
  unchecked,
}: {
  /** What this dish was made without (issues #968, #976). */
  unchecked: UncheckedFlags | undefined
  dish: MealDishFull
  /** This dish's missing foods; undefined while unknown. */
  toBuy?: string[]
  /** What this dish's add-to-list key adds, parallel to `toBuy` (issue #868). */
  toBuyEntries?: Array<string | ManualLineInput>
  mealServings: number
  sideCount: number
  row: RowUiState | null
  confirmRemovePosition: number | null
  removeError: string | null
  removePending: boolean
  /** True while any dish op (a pick's expand+PUT, or a remove) is committing — locks Swap/Remove/Add/Cancel everywhere. */
  controlsDisabled: boolean
  onSwap: () => void
  onRequestRemove: () => void
  onCancelRemove: () => void
  onConfirmRemove: () => void
  onPick: (index: number) => void
  onRetryRow: () => void
  onCancelRow: () => void
}) {
  const recipeServings = dish.recipe.servings && dish.recipe.servings > 0 ? dish.recipe.servings : mealServings
  const scale = recipeServings > 0 ? mealServings / recipeServings : 1
  const scaled = scaledIngredients(dish.recipe.ingredients, scale)
  // Food tags on the ingredient rows (issue #784). A failed call is no tags.
  const rowMatches = useIngredientMatches(scaled)
  const stepsEstimated = !dish.recipe.steps || dish.recipe.steps.length === 0
  const isSide = dish.role === 'side'
  const rowIsHere = row?.target.kind === 'swap' && row.target.position === dish.position
  const removeIsHere = confirmRemovePosition === dish.position

  return (
    <FadeInView>
      <div className="flex flex-col gap-2">
        <RecipeCard
          variant="dish"
          role={dish.role}
          position={dish.position}
          title={dish.recipe.title}
          minutes={dishMinutes(dish.recipe)}
          href={`/recipes/${dish.recipe.id}`}
          ingredients={scaled}
          rowMatches={rowMatches}
          instructions={dish.recipe.instructions}
          steps={dish.recipe.steps ?? fallbackSteps(dish.recipe.instructions)}
          stepsEstimated={stepsEstimated}
          toBuy={toBuy}
          toBuyEntries={toBuyEntries}
          actions={
            isSide ? (
              <>
                <SpringButton variant="secondary" size="sm" onClick={onSwap} disabled={controlsDisabled}>
                  Swap
                </SpringButton>
                {sideCount === 2 && (
                  <SpringButton variant="secondary" size="sm" onClick={onRequestRemove} disabled={controlsDisabled}>
                    Remove
                  </SpringButton>
                )}
              </>
            ) : undefined
          }
        />

        <AllergyUncheckedNote flags={unchecked} />

        {removeIsHere && (
          <div
            className="rounded-2xl p-3 flex flex-col gap-2"
            style={{ background: 'var(--color-surface)', border: '1.5px solid var(--color-border)' }}
            role="alertdialog"
            aria-label={`Remove ${dish.recipe.title}?`}
          >
            <div className="flex items-center justify-between gap-3">
              <p className="text-sm" style={{ color: 'var(--color-text)' }}>
                Remove this side?
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onCancelRemove}
                  disabled={removePending}
                  className="min-h-[44px] px-3 rounded-full text-xs font-bold disabled:opacity-40"
                  style={{ color: 'var(--color-muted)' }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={onConfirmRemove}
                  // controlsDisabled covers a pending remove and any swap/add in flight.
                  disabled={controlsDisabled}
                  className="min-h-[44px] px-4 rounded-full text-xs font-bold text-[color:var(--color-on-primary)] disabled:opacity-60"
                  style={{ background: 'var(--color-coral)' }}
                >
                  {removePending ? 'Removing…' : 'Remove'}
                </button>
              </div>
            </div>
            {removeError && (
              <p className="text-xs" role="alert" style={{ color: 'var(--color-coral)' }}>
                {removeError}
              </p>
            )}
          </div>
        )}

        {rowIsHere && row && (
          <SideAlternativesRow
            state={row.state}
            alternatives={row.alternatives}
            pendingIndex={row.pendingIndex}
            errorMessage={row.errorMessage}
            onPick={onPick}
            onRetry={onRetryRow}
            onCancel={onCancelRow}
          />
        )}
      </div>
    </FadeInView>
  )
}
