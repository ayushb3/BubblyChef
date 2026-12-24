'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { planDinnerHref } from '@/lib/chat-seed'
import { kitchenEyebrow } from '@/lib/kitchen/eyebrow'
import {
  PLACE_KEYS,
  kitchenStock,
  type ExpiryFacet,
  summarizePlaces,
  type PlaceKey,
} from '@/lib/kitchen/places'
import { addPantryItemToMyGroceryList } from '@/lib/grocery-add'
import { fetchDashboardDaily } from '@/lib/api/dashboard'
import type { EnrichedPantryItem } from '@/lib/pantry-helpers'
import { usePantryData } from '@/hooks/usePantryData'
import { useDecorations } from '@/lib/api/kitchen'
import { useBubbles } from '@/lib/api/bubbles'
import KitchenScene from '@/components/kitchen/KitchenScene'
import StorageSheet, { isStorageView, type StorageView } from '@/components/kitchen/StorageSheet'
import EditItemModal from '@/components/pantry/AddItemModal'
import PantryAddSheet, { type PantryAddTab } from '@/components/pantry/PantryAddSheet'
import PixelBubbles from '@/components/kitchen/PixelBubbles'
import { sceneLabel } from '@/lib/kitchen/bubbles-spot'
import { useBubblesSpot } from '@/hooks/useBubblesSpot'
import { useRescueJoy } from '@/hooks/useRescueJoy'
import { pickBubblesMood, rescueLine } from '@/lib/kitchen/bubbles-mood'
import { BubblesGuideCard } from '@/components/kitchen/BubblesGuide'
import PutAwaySheet from '@/components/kitchen/PutAwaySheet'
import PutAwayFlight, { type PutAwayHop } from '@/components/kitchen/PutAwayFlight'
import { usePendingPutAway } from '@/hooks/usePendingPutAway'
import { incomingByPlace } from '@/lib/kitchen/pending-putaway'
import HomeCardSlot from '@/components/kitchen/HomeCardSlot'
import { DEFAULT_EXPIRY_PRIORITY, type ExpiryPriority } from '@/lib/expiry-priority'
import DinnerInput from '@/components/kitchen/DinnerInput'
import WeeklyRecapCard from '@/components/kitchen/WeeklyRecapCard'
import KitchenAnswers from '@/components/kitchen/KitchenAnswers'
import { rescueItems } from '@/lib/kitchen/answer-card'
import KitchenHeader from '@/components/kitchen/KitchenHeader'
import KitchenThemePicker from '@/components/kitchen/KitchenThemePicker'
import KitchenThemeUnlockCard from '@/components/kitchen/KitchenThemeUnlockCard'
import { useKitchenTheme } from '@/hooks/useKitchenTheme'

interface HeroHomeProps {
  /**
   * No longer shown: the greeting went with the kitchen redesign (#748). Kept so
   * the page and its callers keep their signature.
   */
  displayName?: string
  /** `user_metadata.kitchen_theme` as read server-side (#523), or `null` if never set. */
  initialKitchenTheme?: string | null
  /**
   * `user_profiles.expiry_priority` as read server-side (#502, #755): Off hides the
   * rescue strip (Kitchen Answers). Gentle when never set.
   */
  initialExpiryPriority?: ExpiryPriority
}

/**
 * Shared skeleton idiom — same pulse + `var(--color-border)` fill used by the
 * route-level fallback in `app/loading.tsx`, so there's only one loading look.
 * Rendered as a `<span className="block">` so it stays valid inside `<p>`.
 */
function Skeleton({
  className,
}: {
  className?: string
}) {
  return (
    <span
      className={`block rounded animate-pulse motion-reduce:animate-none ${className ?? ''}`}
      style={{ background: 'var(--color-border)' }}
      aria-hidden="true"
    />
  )
}

export default function HeroHome({
  initialKitchenTheme = null,
  initialExpiryPriority = DEFAULT_EXPIRY_PRIORITY,
}: HeroHomeProps) {
  const router = useRouter()
  // After a successful put-away (#754) the items hop from the sheet to their
  // places. While they do, the tags read the running +N (`landed`, ticking up as
  // each lands) and the real counts are held back: they are re-read when it ends.
  const [flightHops, setFlightHops] = useState<PutAwayHop[] | null>(null)
  const [landed, setLanded] = useState<Record<PlaceKey, number> | null>(null)

  // Set when the flight ends: the next read drops the running +N (see `onRead`).
  const settleLanded = useRef(false)

  // The pantry and dashboard reads, and what the storage sheet can do to a row
  // (shared with the `/pantry` page).
  const {
    items,
    totalCount,
    hasUnusedExpired,
    extra: tip,
    loading,
    status: pantryStatus,
    reload,
    pantryChanged,
    movePantry,
    resolvePantry,
    usedUp,
    setQuantity,
  } = usePantryData<string | null>({
    // The daily tip (the card's quiet moment). A failure here degrades to the
    // card's own fallback tips: it must never take down the rest of home.
    alongside: () =>
      fetchDashboardDaily()
        .then((daily) => daily?.tip?.text ?? null)
        .catch(() => null),
    onRead: () => {
      // The put-away flight is over and its counts are now re-read (#754):
      // only now do the tags drop the running +N for the real counts, so they
      // never flash the old numbers in between.
      if (settleLanded.current) {
        settleLanded.current = false
        setLanded(null)
      }
    },
  })

  // The header's weekday / part-of-day eyebrow and the fallback tip are derived
  // from the *client's* clock, which can disagree with the server's. We follow
  // the ThemeProvider convention: render a neutral value on both passes, then
  // correct it in an effect after hydration, so there is no hydration mismatch.
  const [clockReady, setClockReady] = useState(false)
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- post-hydration correction, see above
    setClockReady(true)
  }, [])

  const eyebrow = clockReady ? kitchenEyebrow(new Date()) : ''

  // `null` until the pantry loads, and if it fails to: unknown, not empty.
  const places = useMemo(() => (items ? summarizePlaces(items) : null), [items])
  // What each place draws (category sprites and up to 3 wilting items).
  const stock = useMemo(() => (items ? kitchenStock(items) : null), [items])
  // The rescue strip (Kitchen Answers): the 3 soonest-expiring items. Expiry
  // priority Off is a "don't nudge me about expiry", so the strip stays away.
  const rescue = useMemo(
    () => (items && initialExpiryPriority !== 'off' ? rescueItems(items) : []),
    [items, initialExpiryPriority],
  )

  // Kitchen scene (#521): `decorations` rows use `name`/`decoration_type`;
  // KitchenScene expects `id`/`slot`. The balance is `null` until `/api/bubbles`
  // answers, so the header hides its counter rather than flashing a `0`.
  // Put-away (#753): a parsed scan waits in local storage until it is put away
  // or discarded. While one does, shopping is headed to the places (their +N
  // badges) and Bubbles stands at the door. The sheet opens over the scene when
  // home mounts with one pending (a reload) and whenever a new scan is saved,
  // from wherever it was scanned (the add sheet saves it and closes itself, so no
  // mount point can forget the hand-off). Edits keep `savedAt`, so they never
  // reopen a sheet the user closed.
  const pending = usePendingPutAway()
  const incoming = landed ?? (pending ? incomingByPlace(pending) : null)
  const [putAwayOpen, setPutAwayOpen] = useState(false)
  const putAwayOfferedAt = useRef<string | null>(null)
  const pendingSavedAt = pending?.savedAt ?? null
  useEffect(() => {
    if (pendingSavedAt && pendingSavedAt !== putAwayOfferedAt.current) {
      putAwayOfferedAt.current = pendingSavedAt
      // eslint-disable-next-line react-hooks/set-state-in-effect -- local storage is the external system synced here
      setPutAwayOpen(true)
    } else if (!pendingSavedAt) {
      putAwayOfferedAt.current = null
      setPutAwayOpen(false)
    }
  }, [pendingSavedAt])

  // The pixel Bubbles (#752): the door while a scan or put-away is open, the
  // stove while a cook is on record in storage, the fridge when food is going
  // off, else the stove.
  const { spot: bubblesSpot, cooking } = useBubblesSpot({ places, scanOpen: pending !== null })
  const { data: decorationsData, isLoading: decorationsLoading } = useDecorations()
  const { data: bubblesData } = useBubbles()
  const balance = bubblesData?.balance ?? null
  // Bubbles reacts to the pantry: nervous by food about to go off, relieved right
  // after a rescue (Kitchen Answers PRD, "Personality").
  const joy = useRescueJoy(bubblesData?.recent)
  const bubblesMood = pickBubblesMood({ rescued: joy.celebrating, spot: bubblesSpot, rescue })
  // Rescue streak (#524): null until /api/bubbles answers, same convention
  // as balance — the row under the wall hides the "🔥 N" indicator at null or 0.
  const streakWeeks = bubblesData?.streak_weeks ?? null
  const hasStreak = streakWeeks !== null && streakWeeks > 0
  const unlocked = (decorationsData?.decorations ?? []).map((row) => ({
    id: row.name,
    slot: row.decoration_type,
  }))

  // Kitchen theme (#523): the balance also drives which themes are
  // unlocked, so this stays gated on the same `balance` value derived above.
  const [themePickerOpen, setThemePickerOpen] = useState(false)
  const {
    theme: kitchenTheme,
    unlocked: unlockedThemes,
    saving: themeSaving,
    selectTheme,
    newlyUnlocked,
    dismissUnlock,
    error: themeError,
    clearError: clearThemeError,
  } = useKitchenTheme(initialKitchenTheme, balance)
  const unlockedThemeKeys = new Set(unlockedThemes.map((t) => t.key))

  // Storage sheet (issue #749): tapping a place opens it on that place. The
  // `?place=fridge&view=scene|list` deep link opens it directly, on load or when
  // the URL changes under a mounted home. `&expiry=expiring,expired` starts the
  // List with the expiry filter on (#750).
  // `?add=scan|type` opens the add sheet on that tab (#750: where the old
  // /pantry?add= lands).
  const searchParams = useSearchParams()
  const [sheet, setSheet] = useState<{
    place: PlaceKey
    view: StorageView
    expiry?: ExpiryFacet[]
  } | null>(null)
  const [editItem, setEditItem] = useState<EnrichedPantryItem | null>(null)
  const [addSheet, setAddSheet] = useState<{ tab: PantryAddTab; place?: PlaceKey } | null>(null)
  const linkedPlace = searchParams.get('place')
  const linkedView = searchParams.get('view')
  const linkedExpiry = searchParams.get('expiry')
  const linkedAdd = searchParams.get('add')
  useEffect(() => {
    if (!PLACE_KEYS.includes(linkedPlace as PlaceKey)) return
    // The URL is an external system being synced into React, which is what an
    // effect is for. It cannot be derived state: the user closes the sheet, and
    // once opened its visibility belongs to the component, not the param.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSheet({
      place: linkedPlace as PlaceKey,
      view: isStorageView(linkedView) ? linkedView : 'scene',
      expiry: (linkedExpiry ?? '')
        .split(',')
        .filter((v): v is ExpiryFacet => v === 'expiring' || v === 'expired'),
    })
  }, [linkedPlace, linkedView, linkedExpiry])
  useEffect(() => {
    if (linkedAdd !== 'scan' && linkedAdd !== 'type') return
    // Same: the address is the cause, and the sheet is closable afterwards.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setAddSheet({ tab: linkedAdd })
  }, [linkedAdd])

  // Issue #803: with a scan pending, a tag reading +N is the shopping waiting there,
  // and tapping it reopens put-away: the way back in after the card was answered
  // "Not now" and the sheet closed. A place with nothing coming opens its storage sheet.
  const openPlace = (place: PlaceKey) => {
    if (pending && incomingByPlace(pending)[place] > 0) setPutAwayOpen(true)
    else setSheet({ place, view: 'scene' })
  }

  const closeSheet = () => {
    setSheet(null)
    // A deep-linked visit must not reopen on refresh.
    if (linkedPlace || linkedView || linkedExpiry) router.replace('/', { scroll: false })
  }
  const closeAddSheet = () => {
    setAddSheet(null)
    if (linkedAdd) router.replace('/', { scroll: false })
  }

  return (
    <div className="mx-auto flex w-full max-w-[480px] flex-col">
      {/* Header (#748): eyebrow, title, bell and profile. The bubbles counter is
          the scene's HUD now (#907). */}
      <KitchenHeader eyebrow={eyebrow} />

      {/* The kitchen: the pixel wall (#748) with the 12 decoration slots
          (#521) and the four storage places. Full-bleed, at the board's 96:80
          proportion from first paint, so nothing shifts once data lands. */}
      {/* The theme picker trigger (#523) floats on the wall itself, in its bottom-left
          corner: the control sits on the thing it changes. Bottom-left because the
          top-right is the bubbles counter HUD, and the bottom-right is the door spot
          (`DOOR_BOX`), a tap target while a scan waits. The floor on the left has no
          tap area. The sheet it opens is a fixed `PixelSheet`, so it is fine in here. */}
      <div data-tour="hero" className="relative">
        <KitchenScene
          unlocked={unlocked}
          loading={decorationsLoading}
          theme={kitchenTheme}
          places={places}
          stock={stock}
          balance={balance}
          onOpenPlace={openPlace}
          planDinnerHref={planDinnerHref()}
          bubblesLayer={<PixelBubbles spot={bubblesSpot} cooking={cooking} mood={bubblesMood} />}
          sceneLabel={sceneLabel(bubblesSpot, cooking)}
          incoming={incoming}
          bounce={landed}
          onDoorTap={pending ? () => setPutAwayOpen(true) : undefined}
        />
        <KitchenThemePicker
          isOpen={themePickerOpen}
          onOpen={() => setThemePickerOpen(true)}
          onClose={() => setThemePickerOpen(false)}
          currentThemeKey={kitchenTheme.key}
          unlockedKeys={unlockedThemeKeys}
          balance={balance}
          onSelect={selectTheme}
          saving={themeSaving}
          error={themeError}
          clearError={clearThemeError}
          triggerClassName="absolute bottom-2 left-2 z-10 h-11 w-11"
        />
      </div>

      {/* Directly under the wall: the pantry count on the left and the rescue streak
          (#524) on the right. It belongs to the scene, so it sits before the answers
          and the dinner input. Nothing to show (loaded, empty pantry, no streak)
          means no row at all, rather than an empty strip. Trade-off (#939 review):
          a new account sees this ~20px skeleton collapse once when the pantry
          loads; the alternative was a permanent empty strip, which is the bug. */}
      {(loading || totalCount > 0 || hasStreak) && (
        <div className="flex items-center justify-between gap-2 px-4 pt-2" data-testid="kitchen-meta-row">
          <div className="min-w-0">
            {/* Data-dependent, so it skeletons until the fetches land. */}
            {loading ? (
              <Skeleton className="h-3 w-28" />
            ) : (
              totalCount > 0 && (
                <p className="text-xs text-[var(--color-muted)]">
                  🧺 {totalCount} item{totalCount !== 1 ? 's' : ''} in pantry
                </p>
              )
            )}
          </div>
          {/* Hidden at 0/null: nothing to celebrate yet, and it must never claim a
              streak before one exists. */}
          {hasStreak && (
            <div
              className="shrink-0 rounded-full border border-[var(--color-border)] px-2.5 py-1 text-xs font-bold text-[var(--color-text)] shadow-sm"
              style={{ background: 'var(--color-surface)' }}
              data-testid="kitchen-streak"
            >
              🔥 {streakWeeks}
            </div>
          )}
        </div>
      )}

      {/* What Bubbles is so happy about, in words: the sprite is decorative. */}
      {joy.count > 0 && (
        <p
          role="status"
          data-testid="rescue-joy"
          className="px-4 pt-2 text-sm leading-5 font-bold text-[var(--color-text)]"
        >
          {rescueLine(joy.count)} 💕
        </p>
      )}

      <PutAwaySheet
        open={putAwayOpen}
        record={pending}
        onClose={() => setPutAwayOpen(false)}
        onTryAnother={() => {
          // Not a receipt (#856): the scan is dropped; back to the scan tab for another photo.
          setPutAwayOpen(false)
          setAddSheet({ tab: 'scan' })
        }}
        onPutAway={(_count, hops) => {
          // The write succeeded: play the hop into place, then refresh the counts.
          setLanded(null)
          setFlightHops(hops)
        }}
      />
      {flightHops && (
        <PutAwayFlight
          hops={flightHops}
          onLanded={setLanded}
          onDone={() => {
            // Re-read the counts; the +N stays until they are in (see `onRead`).
            settleLanded.current = true
            setFlightHops(null)
            pantryChanged()
          }}
        />
      )}

      {/* The answer card and the rescue strip (Kitchen Answers PRD): what to cook
          from what you have, and the food to use first. */}
      <KitchenAnswers
        rescue={rescue}
        onScan={() => setAddSheet({ tab: 'scan' })}
        onAddByHand={() => setAddSheet({ tab: 'type' })}
      />

      {/* A place to type straight away (#854); the door on the wall still works. */}
      <DinnerInput />

      {/* Last week's recap, Monday to Wednesday until it is put away. */}
      <WeeklyRecapCard />

      {/* One-time "new theme unlocked" card (#523) — shown at most once per theme
          per browser. "Try it" switches the wall to the new theme (same
          `selectTheme` the picker sheet uses) and dismisses; the plain ✕ just
          dismisses without switching. */}
      <div className="flex flex-col items-center px-4 pt-3 empty:hidden">
        {/* The first time there are bubbles to explain. */}
        <BubblesGuideCard balance={balance} />
        <KitchenThemeUnlockCard
          theme={newlyUnlocked}
          onTryIt={() => {
            if (newlyUnlocked) selectTheme(newlyUnlocked.key)
            dismissUnlock()
          }}
          onDismiss={dismissUnlock}
        />
      </div>

      {/* The Bubbles card (#755): the one thing Bubbles has to say right now, or
          the milestone unlock offer (#522) in its place while one is pending. */}
      <HomeCardSlot
        loaded={!loading}
        tip={tip}
        pending={pending}
        hasUnusedExpired={hasUnusedExpired}
        onPutAway={() => setPutAwayOpen(true)}
      />

      {/* The storage sheet (#749). It steps aside, keeping its search text, while
          the edit or add sheet is on top: two sheets cannot both hold focus. */}
      <StorageSheet
        open={sheet !== null}
        suspended={editItem !== null || addSheet !== null}
        place={sheet?.place ?? 'fridge'}
        view={sheet?.view ?? 'scene'}
        initialExpiry={sheet?.expiry}
        items={items}
        status={pantryStatus}
        palette={kitchenTheme.wall}
        onPlaceChange={(place) => setSheet((s) => (s ? { ...s, place } : s))}
        onViewChange={(view) => setSheet((s) => (s ? { ...s, view } : s))}
        onClose={closeSheet}
        onEdit={setEditItem}
        onAdd={(place) => setAddSheet({ tab: 'type', place })}
        onMove={movePantry}
        onResolve={resolvePantry}
        onUsedUp={usedUp}
        onSetQuantity={setQuantity}
        onAddToList={addPantryItemToMyGroceryList}
        onRetry={reload}
      />
      <EditItemModal
        isOpen={editItem !== null}
        onClose={() => {
          setEditItem(null)
          pantryChanged()
        }}
        editItem={editItem}
      />
      <PantryAddSheet
        isOpen={addSheet !== null}
        onClose={closeAddSheet}
        initialTab={addSheet?.tab ?? 'type'}
        place={addSheet?.place}
        onItemsAdded={pantryChanged}
      />
    </div>
  )
}
