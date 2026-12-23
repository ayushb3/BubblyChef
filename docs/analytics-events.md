# Analytics events and error reporting

How BubblyChef measures the Kitchen Answers success metrics
(`docs/plans/2026-12-01-kitchen-answers-prd.md`, "Success at week 6") and reports errors.
Everything here is off until its env vars are set: local dev, tests and CI need no keys.

## Product events (PostHog, Next.js only)

`track(event, props)` in `nextjs/src/lib/analytics/track.ts` is the only way to send an event.
The names and their props are fixed in `nextjs/src/lib/analytics/events.ts`; adding an event
means adding it there first, so the typecheck catches a wrong name or prop.

People are identified by Supabase user id only (`components/AnalyticsIdentity.tsx`), with an
`is_guest` flag. Guests are anonymous Supabase users, so they have an id too, and linking a guest
to a Google account keeps the same id.

**No PII in events.** Props are ids, enums, counts and booleans. Never an email, a name, a recipe
title, a pantry item or anything typed. Autocapture and session recording are off for the same
reason: both would pick up whatever text is on screen.

| Event | Metric it feeds | Props | Sent from today | Still needs a call site |
|---|---|---|---|---|
| `pick_shown` | Pick rate (denominator) | `pick_count`, `recipe_ids` | `components/kitchen/KitchenAnswers.tsx`: The home answer card, once per set of picks the server sends (window, day and "show me others" variant), not per re-render. `pick_count` counts every pick; `recipe_ids` lists the saved/imported ones (a generated idea has no id). Not sent for an empty pantry. | — |
| `pick_tapped` | Pick rate (numerator) | `recipe_id`, `position` | `components/kitchen/KitchenAnswers.tsx`: The home answer card, when a saved or imported pick is opened. `position` is its place on the full card, even when the rescue strip narrowed the list. A generated idea (opens Ask Bubbles, no recipe id) is not sent. | — |
| `cook_started` | Cook nights per week | `kind` (`recipe`/`meal`), `target_id` | `startCookSession` in `lib/cook-session.ts` (every recipe Cook opens the cook-along, which calls it through `startGuidedCookSession`, once per fresh visit; resuming sends nothing), `startMealCookSession` in `lib/meal-cook-session.ts` | Re-opening a cook after an abandon emits it again for the same dinner, so count cook nights from `cook_finished`. |
| `cook_finished` | Cook nights per week | `kind`, `target_id` | Recipe: `endCookSession` (after the pantry deduction is confirmed) `RecipeCookAlong`'s "Finish without updating pantry", or the home Bubbles card's "I finished it" (`hooks/useCookResume.ts`). Meal: `endMealCookSession`, from the finished screen (with or without a pantry update) or the Bubbles card's "I finished it". Either kind fires once the cook reaches its end. | — |
| `cook_abandoned` | Cook nights (drop-off) | `kind`, `target_id` | Recipe: the cook-along's ✕ (`RecipeCookAlong`). Meal: "Stop cooking" on the cook-along and "Stop" on the meal screen's Resume banner (`endMealCookSession(id, 'abandoned')`). | — |
| `feedback_submitted` | Pick quality, taste profile | `recipe_id`, `rating` (`up`/`down`), `would_make_again?` | `submitFeedback` in `lib/api/feedback.ts`, after `/v1/feedback` accepts it, for a recipe with a thumb. | Meal feedback and a "would make again" with no thumb are saved by `/v1/feedback` but not tracked: the event has no `meal_id` and needs a `rating`. |
| `recipe_imported` | Taste profile reach (imports per week, by platform) | `entry` (`share`/`saves`), `source_platform` (`tiktok`/`instagram`/`youtube`/`web` or null), `already_saved` | `components/share/ShareImport.tsx`, after the shared link is imported and saved (`share`). `components/saves/ImportSaves.tsx`, once per pick from a TikTok export (`saves`). No captions or links. | The paste-a-link modal in the recipe book (`entry` would gain `paste`). |
| `recipe_import_failed` | Import friction | `entry` (`share`/`saves`), `reason` (the AI service's typed reason, `timeout` for the browser's 90s backstop, `save_failed`, `signed_out`, or `no_link`) | `components/share/ShareImport.tsx`, when a share holds no link or the import or save fails. `components/saves/ImportSaves.tsx`, once per pick that fails. | — |

Friend retention needs no event of its own: PostHog's retention view on any of the events above
(or on `$pageview`), per identified user, covers it.

## Error reporting (Sentry)

- **Next.js:** `nextjs/src/instrumentation-client.ts` (browser) and `nextjs/src/instrumentation.ts`
  (Node and Edge, including `onRequestError` for server components and route handlers).
- **AI service:** `ai-service/bubbly_chef/observability.py`, started in `create_app()`.

Both collect no content: no request or response bodies, headers, cookies, query strings, IPs or
local variables (`nextjs/src/lib/analytics/sentry-options.ts`, `observability.py`). The user is
set by id only.

## Turning it on

| Where | Variable | Value |
|---|---|---|
| Vercel (Production, and Preview if wanted) | `NEXT_PUBLIC_POSTHOG_KEY` | PostHog project API key (`phc_…`) |
| Vercel | `NEXT_PUBLIC_POSTHOG_HOST` | `https://us.i.posthog.com` (or `https://eu.i.posthog.com` for an EU project) |
| Vercel | `NEXT_PUBLIC_SENTRY_DSN` | DSN of the Sentry **Next.js** project |
| Vercel | `NEXT_PUBLIC_SENTRY_ENVIRONMENT` | optional, e.g. `production` |
| Vercel (optional) | `SENTRY_DSN`, `SENTRY_ENVIRONMENT` | Server-only overrides; the server falls back to the `NEXT_PUBLIC_` values, so normally leave them unset. |
| Vercel (optional) | `SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, `SENTRY_PROJECT` | Uploads source maps at build time for readable stack traces. Without them errors still report, minified. |
| Railway (AI service) | `BUBBLY_SENTRY_DSN` | DSN of the Sentry **Python/FastAPI** project |
| Railway | `BUBBLY_SENTRY_ENVIRONMENT` | optional, defaults to `production` |
| Railway | `BUBBLY_SENTRY_TRACES_SAMPLE_RATE` | optional, defaults to `0.1` |

`NEXT_PUBLIC_*` values are baked in at build time, so redeploy Vercel after setting them.
In PostHog, also turn on Project settings → "Discard client IP data".
