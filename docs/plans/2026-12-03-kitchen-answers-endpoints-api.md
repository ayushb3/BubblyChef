# Kitchen Answers: `GET /v1/suggestions` and `POST /v1/feedback`

**Date:** 2026-12-03 · **For:** the home answer card and the cook-along's finish step.
**Source:** `docs/plans/2026-12-01-kitchen-answers-prd.md` ("The answer card", "Ranking",
"Backend changes", Decisions 1, 2 and 4).

Both are AI-service routes (port 8888), called with the user's Supabase access token as
`Authorization: Bearer …`, like every other `/v1` route. Guests are anonymous Supabase users
and work the same way.

## `GET /v1/suggestions`

Three time-aware picks for the home card. No chat intent router, no LLM in the ranking.

### Query

| Param | Default | Meaning |
|---|---|---|
| `tz` | none | IANA zone, e.g. `Intl.DateTimeFormat().resolvedOptions().timeZone`. Preferred. Unknown zone → 422. |
| `tz_offset_minutes` | `0` | Used only when `tz` is absent. Minutes to **add** to UTC (UTC-5 → `-300`), i.e. `-new Date().getTimezoneOffset()`. |
| `variant` | `0` | `0` = the window's picks. `1`, `2`, … = "show me others" (0–50). |
| `use` | none | A pantry item's name, from the rescue strip's "Use this" (issue #930). Narrows every eligible recipe, not just the top 3, to the ones that cook with it; a generated idea must be built around it. An item no longer in usable stock gives `few_saved` with no picks. |

### Response

```json
{
  "state": "ok",
  "window": "dinner",
  "window_date": "2026-12-03",
  "variant": 0,
  "use": null,
  "generated_at": "2026-12-03T23:40:00Z",
  "picks": [
    {
      "kind": "imported",
      "generated": false,
      "recipe_id": "1f0c…",
      "title": "Creamy spinach pasta",
      "why": "uses your spinach",
      "total_time_minutes": 20,
      "uses": ["spinach", "pasta"],
      "missing_count": 1,
      "ingredients": []
    },
    { "kind": "saved", "generated": false, "recipe_id": "…", "title": "…", "why": "you have everything for it", "...": "..." },
    {
      "kind": "generated",
      "generated": true,
      "recipe_id": null,
      "title": "Spinach omelette",
      "why": "uses your spinach",
      "total_time_minutes": 10,
      "uses": [],
      "missing_count": null,
      "ingredients": ["eggs", "spinach"]
    }
  ]
}
```

- **`state`**
  - `ok`: at least two picks are saved recipes.
  - `few_saved`: fewer than two saved recipes fit right now. The card shows what there is
    (saved ones plus at most one idea) and can nudge an import.
  - `empty_pantry`: no usable stock (nothing, or only expired or used-up items). `picks` is
    empty; show the scan / add prompt. Not cached, so it updates as soon as food is added.
- **`window`**: `breakfast` (05:00–10:30), `lunch` (10:30–15:00), `dinner` (15:00–21:30),
  `late_snack` (21:30–05:00). Start times live in `Settings`
  (`BUBBLY_SUGGESTION_WINDOW_*_START`). Use it for the headline.
- **`window_date`**: the local date the window started. 01:00 on the 5th is the 4th's late snack.
- **`kind`**: `saved` (from chat or typed in), `imported` (has a `source_url`, or
  `source_type` url/video), `generated` (an idea, not saved: label it as generated). Open a
  saved or imported pick by `recipe_id`. A generated pick has no recipe yet: its `title` and
  `ingredients` seed a generate or Ask Bubbles call.
- **`uses`**: the pantry items the pick uses, most urgent first. Saved picks only.

### Rules

- **Composition (Decision 2):** up to 3 saved/imported picks. A generated idea only fills a slot
  the saved recipes leave open, so there is never more than one. If the AI is down or the idea
  names an allergy or dislike, the slot stays empty. The card can then show fewer than 3 picks.
- **Eligible saved recipe:** non-draft; its `meal_type` tag fits the window (untagged fits
  every window; breakfast-tagged never shows at night); names none of the profile's allergies
  or dislikes (title or ingredients, #500); uses at least one usable pantry item.
- **Score (weeks 1–2):** `0.6 × pantry fit + 0.4 × expiry urgency`
  (`BUBBLY_SUGGESTION_WEIGHT_PANTRY` / `_EXPIRY`). Pantry fit is the cook matcher's coverage.
  Expiry urgency comes from the shared `score_and_rank`, so the profile's expiry priority (#502)
  applies (Off removes it). Ties go to the most recently saved recipe. The taste term joins in
  week 3.
- **Fixed per window (Decision 4):** cached in-process by user + window + window date +
  variant + `use`. Adding a recipe mid-window doesn't change the card until the next window or a new
  `variant`. A redeploy clears the cache.
- **"Show me others":** `variant=n` starts the ranked list 3n places in and wraps round. With 3
  or fewer eligible recipes, a new variant shows the same recipes in a different order and may
  include a new idea.

## `POST /v1/feedback`

Thumbs and "would make again" after cooking. Insert-only: cooking the same dish twice keeps
both answers.

```json
{ "recipe_id": "1f0c…", "thumb": "up", "would_make_again": true }
```

- Exactly one of `recipe_id` / `meal_id`.
- At least one of `thumb` (`"up"` | `"down"`) / `would_make_again` (bool). Either can be
  omitted or null, so a skipped half is fine.
- Unknown fields are rejected.

| Status | When |
|---|---|
| 201 | Stored. Body: `{id, recipe_id, meal_id, thumb, would_make_again, created_at}` |
| 404 | The recipe or meal doesn't exist or isn't the caller's |
| 422 | Not exactly one target, no signal, a bad value or an unknown field |
| 401 | No or bad token |

Storage: `recipe_feedback` (migration `00021_recipe_feedback.sql`), RLS "own rows only" like
`recipes` and `meals`. Rows cascade away with their recipe, meal or user. Data access is in
`ai-service/bubbly_chef/repository/feedback_repo.py`, not `supabase_repo.py`.

## Code map

| Piece | File |
|---|---|
| Windows + meal-type filter | `ai-service/bubbly_chef/domain/meal_window.py` |
| Deterministic ranking + "why" | `ai-service/bubbly_chef/services/suggestions_ranking.py` |
| Orchestration, cache, generated pick | `ai-service/bubbly_chef/services/suggestions_service.py` |
| Generated-pick prompt | `ai-service/bubbly_chef/prompts/suggestions.py` |
| Routes | `ai-service/bubbly_chef/api/routes/suggestions.py`, `feedback.py` |
| Tests | `ai-service/tests/test_kitchen_answers_suggestions.py`, `test_kitchen_answers_feedback.py` |

Not built here: a Next.js proxy route or client in `nextjs/src/lib/api/`, the card itself, and
the week-3 taste term. The old `GET /v1/dashboard/daily` is untouched and can be retired once
the card ships.
