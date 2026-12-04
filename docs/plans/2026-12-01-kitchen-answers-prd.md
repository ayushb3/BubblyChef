# BubblyChef: Kitchen Answers PRD

**Date:** 2026-12-01 · **Status:** plan of record. Direction agreed with Ayush on 2026-11-30. The
open questions were settled on 2026-12-03 by adopting the defaults (see "Decisions" at the end).
**Replaces:** `docs/plans/2026-09-29-signature-prd.md` as the plan of record. Its built work
carries over (see "What each module becomes"); its unfinished goals are re-scoped here.

## Why

BubblyChef has good parts and the wrong shape. Scan, pantry, URL import, the meal engine,
the cook-along, timers, grocery, guest mode and the bubbles economy all work. But nearly every
capability sits behind one chat endpoint and one 1,751-line chat page, and the home screen
shows a kitchen with no answer of its own. So the app competes with Gemini on Gemini's home
turf: you type a question, you get text back.

The thing that would make it worth opening is the thing every earlier PRD scoped in and then
cut: **suggestions shaped by your taste, applied to what is actually in your pantry**. The
taste signals are already written to the database (favourites, cook counts, imports, pantry
and bubble events). Nothing reads them.

This PRD changes the shape, not the parts. Rewire, do not rewrite.

## The one-line product

Open BubblyChef and it already knows what you could cook right now, from what you have and
what you like. One tap gets you cooking.

## North-star demo

Ayush opens the app at 6:40 pm. The Kitchen home says "Dinner tonight" and shows three
picks. The first uses the spinach that expires tomorrow and looks like the creamy pastas he
saved on TikTok last week. He taps it, taps Cook, and the cook-along checks his pantry, flags
one missing item, and starts the timeline with timers. At the end the meal comes off the
pantry in one go, he gives it a thumbs up and "would make again", and Bubbles is visibly
relieved about the spinach. Next time, the picks lean a little further toward what he liked.

Every goal below exists to make that demo real. The demo is the acceptance test.

## Success at week 6

Measured with PostHog from week 1 onward.

1. **Pick rate at least 60%:** in at least 2 of 3 home cards, Ayush would cook one of the picks.
2. **Habit:** he cooks from BubblyChef at least 4 nights a week in weeks 5 and 6, without
   going to Gemini for recipes.
3. **Friends:** at least 3 of 5 invited friends still use it in their second week.

If all three pass, the paywall question opens (see "Commercial"). If not, BubblyChef stays a
portfolio project and the next PRD starts from what failed.

## Who it is for

- **Weeks 1 to 4:** Ayush alone, on an Android phone, as a PWA.
- **Weeks 5 to 6:** 3 to 5 friends, mostly on iPhone. They import through an iOS Shortcut or
  by pasting a link.

## Structure

Four surfaces replace the four tabs.

| Surface | What it is | Replaces |
|---|---|---|
| **Kitchen home** | The pixel kitchen with a time-aware answer card (3 picks) and a rescue strip for expiring food | Kitchen tab with prompt bubbles that send you to chat |
| **Saved** | Your recipe library, imports and meals | Recipes tab |
| **Pantry sheet** | The existing bottom sheet (#750), opened from the scene or the home card | Unchanged |
| **Ask Bubbles** | A chat overlay you can open from any screen, for questions and tweaks | Chat tab as the centre of the app |

Scan stays one tap away from home (a button, not a tab). Grocery and Profile stay reachable
from home and from the cook-along.

### The answer card

- The headline follows the clock: breakfast, lunch, dinner or a late snack. Time windows are in
  "Decisions" at the end.
- It shows 3 picks. Each pick is a saved recipe, an imported recipe or a generated one, and
  says why it was picked in a few words ("uses your spinach", "like your saved carbonara").
- Tapping a pick opens the recipe. Every recipe has one Cook button.
- A "more ideas" action opens Ask Bubbles with the context already loaded.
- **Empty pantry:** the card asks you to scan or add food instead of inventing recipes.

### The rescue strip

The 3 soonest-expiring items, each with a one-tap "use this" that filters picks to that item.
This replaces the separate Use Soon route.

### One cook path

Today the single-recipe Cook button is a pantry-match gate that sends you back to chat, so a
new user never reaches the cook-along. From now on:

- Every Cook button, on a recipe or a meal, leads to the step-by-step cook-along with timers.
- The pantry-match check becomes the first step inside the cook-along: have / missing / swap,
  with missing items one tap from the grocery list.
- Cooking can always be finished or abandoned from the cook-along and from the "Cooking in
  progress" banner.
- Finishing deducts from the pantry (single recipe or whole meal) and asks for feedback.

## Core loop

1. **Stock:** scan a receipt or add items. Pantry fills.
2. **Teach:** import saves from TikTok and Instagram (share target, Shortcut, paste, or the
   data-export backfill). Taste profile grows.
3. **Pick:** open the app; the answer card ranks picks by pantry fit, taste and expiry.
4. **Cook:** one Cook button, the cook-along, timers, deduction.
5. **Rate:** thumbs up or down, plus "would make again". The next picks change.

Steps 3 to 5 are the daily loop. Steps 1 and 2 are occasional.

## Ranking

The existing `score_and_rank` stays deterministic and gains a taste term:

- **Weeks 1 and 2:** pantry fit plus expiry, as today, served through a direct endpoint, with
  the time of day filtering meal types.
- **Week 3 on:** roughly 0.4 pantry fit, 0.4 taste, 0.2 expiry. Weights live in config and
  get tuned against the pick rate.
- Hard constraints (allergies, dislikes, #500) still filter before scoring.
- One shared expiry rule in `domain/expiry_priority.py`. The duplicate thresholds go.

## Taste profile

- **v1 (week 3)** reads signals already stored: `is_favorite`, `times_cooked`,
  `last_cooked_at`, import source, `pantry_events`, plus the new thumbs and "would make
  again". Recipes get embeddings with pgvector; taste is similarity to what you liked.
- **Shown and editable:** a "Bubbles thinks you like..." screen with things you can remove or
  boost. No hidden profile.
- **Backfill:** an importer for the Instagram and TikTok data exports (saved posts and
  favourites), so a new user starts with a profile instead of an empty one.
- **Discovery cards (week 4):** small cards that name a pattern ("you save a lot of one-pan
  dinners") and let you confirm or reject it.

## Import

TikTok link import already works live (Gemini video path). Import needs reach, not a new
pipeline.

- **Android:** PWA service worker plus a share target, so "Share to BubblyChef" appears in
  TikTok and Instagram.
- **iPhone:** an iOS Shortcut that posts the link, plus paste. A native Share Extension waits
  until after week 6 and only if friends churn on import friction.
- **Instagram:** test link import in week 4; add caption extraction (oEmbed plus Gemini) if it
  fails.
- `source_platform` gets written for real so taste can use import source.

## Personality

Progress means "Bubbles knows you better and you waste less."

- Bubbles reacts to pantry state in the scene: nervous near expiring food, happy after a
  rescue. This reuses the Signature PRD's scripted spots and reaction triggers.
- The bubbles economy stays as it is, with one fix: explain how bubbles are earned and spent
  the first time they appear.
- Weekly recap card (week 6): food rescued, money saved, what you cooked.

## Backend changes

- **Direct endpoints** so screens stop round-tripping through the intent router. First two:
  `GET /v1/suggestions` (time-aware picks for the home card) and `POST /v1/feedback`
  (thumbs and "would make again"). `POST /v1/import` follows with the share target.
- The chat endpoint stays for Ask Bubbles. `router.py` (2,780 lines) shrinks as screens move
  off it.
- New table for post-cook feedback. New embedding column with pgvector in week 3.

## Production before friends (by end of week 4)

- Sentry and PostHog in week 1, with pick, cook and feedback events, so measurement starts on
  day one.
- Langfuse on AI calls; rate limiting on AI routes (there is no middleware today).
- Gemini budget alert and cap (issue #759, *Gemini budget alert and backup key*; the backup
  key itself already shipped as `BUBBLY_GEMINI_FALLBACK_API_KEY`, closed issue #737); vision
  fallback for scan (issue #480, *no vision fallback: Gemini is a single point of failure for
  receipt scanning*).
- Playwright e2e wired into CI (16 specs exist; issue #563, *guest walkthrough e2e never runs
  in CI*, and issue #352, *full Playwright regression suite, CI-gated*).

## What each module becomes

**Keep as is:** receipt scan and the pantry model; the meal engine (main plus up to two
sides, scheduler, timeline, side swaps, live re-plan, whole-meal deduction); the timers dock;
the grocery list; URL import with scraper tiers and YouTube via Gemini video; the proposal
pattern (AI never writes directly); allergen guard and dislikes; guest mode with the 30-day
cleanup; the bubbles economy; the pixel kitchen art direction; the test base and CI gates.

**Rework:**
- Kitchen home: same shell, gains the answer card and the rescue strip.
- Chat: becomes the Ask Bubbles overlay. Split `chat/page.tsx` (1,751 lines) and `useChat.ts`
  (983 lines).
- Cook: one path to the cook-along; pantry match moves inside it.
- `score_and_rank`: gains the taste term.
- `supabase_repo.py` (2,147 lines): split by aggregate as endpoints move.

**Build:** suggestions endpoint, feedback, taste profile, share target and Shortcut, data
export backfill, PWA service worker, production basics, e2e in CI.

**Retire:** `/cook-prototype`, `/meal-timeline-demo`, `/chip-demo`, `/pantry/use-soon`;
`workflows/chat_ingest.py`; `favorite_cuisines` without a UI (folds into the taste profile);
stale remote branches; draft PRs #532 (*guest-cleanup cron job*, held on the 30-day rule), #421 (*architecture
explainer* doc) and #917 (*settings work for guests*, the fix for issue #914) (finish or close); the direct Ollama
call in `product_ingest.py` (route through AIManager); the old `google-generativeai` SDK.

## Re-scoped from the Signature PRD

- **Goal 1 (meal engine):** done. It is now one of the things a pick can open.
- **Goal 2 (the kitchen is the app):** the kitchen stays home, but home must answer first.
  Scene work beyond reactions to pantry state is paused.
- **Goal 3 (component language):** the seven signature components stay. The answer card and
  the Ask Bubbles overlay are built from them. No new signature components in this PRD.

## Plan (6 weeks, about 10 hours a week)

The agent loop does most implementation. Ayush owns product calls, design review and
dogfooding. The full week-by-week plan lives in the owner's notes; the summary:

1. **Week 1, rework:** this PRD settled; new structure stubbed; one cook path; cleanup of
   retired routes, shims, columns, branches and drafts; Sentry and PostHog with events.
2. **Week 2, the home answers:** `GET /v1/suggestions`; answer card with 3 picks; chat moves
   to the overlay; post-cook feedback; PWA service worker and Android share target.
3. **Week 3, taste:** taste profile v1, pgvector, new ranking weights, the editable taste
   screen, export backfill.
4. **Week 4, alive and hardened:** discovery cards, Bubbles reacts to the pantry, first-run
   onboarding (import 10 saves, add pantry, see picks), walkthrough friction fixes, production
   basics, Instagram import test.
5. **Week 5, friends:** iOS Shortcut, invite 3 to 5 friends, watch funnels and errors, fix
   what breaks.
6. **Week 6, polish and measure:** technique chips in the cook-along (about 25 basics linked
   to short videos), weekly recap card, push for expiring food if time allows, measure the
   three thresholds.

## Known friction to fix along the way

- Expiry is a bare text field: add a date picker with sensible defaults.
- Bubbles appear with no explanation of earning and spending.
- "Cooking in progress" has no way to finish.
- Dietary settings in Profile are not visibly used.
- Pantry add, edit and delete fail silently on network errors; chat streams can hang with no
  timeout.
- Time of day ignored (breakfast at midnight).
- Timer ghost chips (issue #913: dismissed finished timers stay as faded chips until reload),
  guests locked out of settings (issue #914; draft PR #917 fixes it), onboarding overlapping
  the empty-pantry prompt (issue #729). (The cook-to-chat context race, issue #155, is closed.)

## Commercial

Decided at week 6, only if all three thresholds pass. The candidate: $4.99 a month for the
daily personalized picks. Scan, pantry, import, saved recipes, cook-along and grocery stay
free. Nothing in weeks 1 to 6 builds payments.

## Out of scope for this PRD

- Native iOS (Capacitor) and an App Store release.
- Payments.
- Dark mode set (#919 to #922), barcode scanning, shared household pantry, meal calendar,
  rescue stamps, growing kitchen, a Wrapped-style recap.
- New scene art beyond pantry reactions.
- Sound.

## Carries over

- Guest mode: no signup wall, state saved, 30-day cleanup for never-linked guests.
- Quality bars: LCP at most 2 s, screen changes at most 0.5 s, instant tap feedback.
- The gamification economy: bubbles for every interaction, the most for rescuing food,
  pick-1-of-3 unlocks, themes as big milestones, no bubbles ever taken away.
- How we work: Ayush sets goals and reviews designs; Claude specs, slices, builds, reviews
  and merges. Reversible product calls get logged in the sprint doc; changes to this PRD's
  goals go to Ayush.

## Decisions (2026-12-03, defaults adopted; reversible)

Ayush said "go ahead and build" without a grilling session, so each open question takes its
default proposal. Questions 7 and 8 had no default; Claude picked the answers below. All of
these are reversible product calls: Ayush can overturn any of them and the build follows.

1. **Time windows** for the headline: breakfast 5:00 to 10:30, lunch 10:30 to 15:00, dinner
   15:00 to 21:30, late snack after 21:30 (until 5:00).
2. **What a pick can be:** at least 2 of the 3 picks come from saved or imported recipes; at
   most 1 is generated, and it is labelled as generated.
3. **Meals on the card:** single recipes only; "make it a meal" lives inside the recipe.
4. **Refresh:** picks are fixed for the meal window, with a "show me others" action.
5. **Feedback timing:** asked right after cooking, skippable; if skipped, asked again once on
   the next open.
6. **Taste screen edits:** remove and boost only in v1; no free text.
7. **Scan placement:** a button on the home answer card. No floating action button.
   (Claude's pick: one entry point keeps the card the single place to act; a FAB can follow
   if scanning proves hard to find.)
8. **Recipes tab name:** renamed to "Saved". (Claude's pick: the card answers "what to cook",
   so the tab is the user's library; "Saved" says that.)
9. **Friend data:** friends' taste profiles stay private to them; no sharing in v1.
