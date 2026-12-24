# BubblyChef — AI Assistant Context

**A Sanrio-inspired pantry + recipe assistant. Scan receipts, manage pantry, generate AI recipes, chat about cooking, and visualize your kitchen.**

---

## Quick Start

```bash
# Frontend (http://localhost:3000)
cd nextjs && npm run dev

# AI microservice (http://localhost:8888)
cd ai-service && uvicorn bubbly_chef.main:app --reload --port 8888

# Tests (AI microservice)
cd ai-service && pytest
cd ai-service && ruff check bubbly_chef/
cd ai-service && mypy bubbly_chef/ --strict
# CI-equivalent mypy gate: fails only on new/newly-reintroduced errors vs
# the checked-in baseline (see mypy-baseline.txt); pre-existing errors
# (#128) don't block. Same command CI runs.
cd ai-service && ./scripts/mypy_gate.sh
# Refresh the baseline after fixing (or knowingly adding) errors, then commit:
cd ai-service && ./scripts/mypy_gate.sh --sync

# TypeScript check
cd nextjs && npx tsc --noEmit
```

---

## Stack

| Layer | Tech |
|---|---|
| Frontend + CRUD | Next.js 16 (App Router), React, TypeScript, Tailwind CSS v4 (port 3000) |
| Auth + Database | Supabase (Postgres 15 + Row Level Security) |
| AI Microservice | FastAPI + LangGraph + Gemini API + Ollama fallback (port 8888) |
| State (frontend) | React Query (server state), React hooks/context (client state) |
| Styling | Tailwind CSS v4 + Framer Motion, Nunito font |
| Deployment | Vercel (frontend) + Railway (AI microservice) |

---

## Architecture

```
Browser
  │
  ├── Next.js API routes (/api/*)    →  Supabase Postgres (RLS per user)
  │   pantry, recipes, profile,
  │   decorations, foods
  │
  └── AI Microservice (port 8888)   →  Supabase (service_role key)
      chat, scan, recipe generation
      LangGraph workflows
      Gemini → Ollama fallback
      Gemini Vision OCR (receipt scanning)
```

**Key patterns:**
- **Two API surfaces** — CRUD goes through Next.js routes (same-origin); AI ops go direct to microservice. Never mix.
- **AI Provider Abstraction** — `AIManager` picks first available provider. Never call Gemini SDK directly.
- **Repository Pattern** — All DB access via `SupabaseRepository` in `ai-service/`. Every method takes `user_id` as first param.
- **LangGraph Workflows** — Complex multi-step AI ops live in `ai-service/bubbly_chef/workflows/`, not in routes.
- **Proposal pattern** — AI workflows return `ProposalEnvelope` with confidence scores. Nothing writes to DB without user confirmation.
- **React Query** — Server state only. Avoid `useState` for fetched data.
- **Structured AI output** — Always use Pydantic response schemas, never parse raw strings.

---

## Project Structure

```
BubblyChef/
├── nextjs/                          # Next.js app (frontend + CRUD API)
│   └── src/
│       ├── app/
│       │   ├── layout.tsx           # Root layout
│       │   ├── page.tsx             # Dashboard
│       │   ├── login/page.tsx       # Auth (sign in / sign up)
│       │   ├── recipes/page.tsx     # Recipe library
│       │   ├── pantry/page.tsx      # redirect only: the Pantry tab is gone (#750)
│       │   ├── chat/page.tsx        # redirect only: opens Ask Bubbles over home
│       │   └── api/                 # CRUD route handlers
│       │       ├── pantry/          # GET/POST, expiring/, [id]/, [id]/slot/
│       │       ├── recipes/         # GET/POST, [id]/
│       │       ├── profile/         # POST, [id]/, email/[email]/, username/[username]/
│       │       ├── decorations/     # GET
│       │       └── foods/search/    # GET
│       ├── components/              # React components
│       └── lib/
│           ├── supabase/            # client.ts, server.ts, middleware.ts
│           ├── api/                 # per-domain clients: chat, pantry,
│           │                        #   recipes, scan, ai-proxy
│           ├── pantry-helpers.ts    # Computed fields (expiry, is_expired, etc.)
│           └── response-helpers.ts  # requireAuth(), errorResponse()
│
├── ai-service/                      # FastAPI AI microservice
│   └── bubbly_chef/
│       ├── main.py                  # FastAPI app (AI endpoints only)
│       ├── api/auth.py              # JWT validation (get_current_user_id)
│       ├── workflows/               # LangGraph: chat_ingest, receipt_ingest, recipe/nodes
│       ├── ai/                      # manager.py, gemini.py, ollama.py, provider.py
│       ├── services/                # ocr.py, receipt_parser.py, image_preprocessor.py
│       ├── domain/                  # normalizer.py, expiry.py, catalog.py (304 entries)
│       ├── models/                  # base, cook, pantry, proposals, recipe,
│       │                            #   requests, session, user
│       └── repository/supabase_repo.py  # SupabaseRepository (30+ methods, service_role)
│
├── supabase/migrations/             # SQL migrations (schema + RLS policies)
├── bubbly_chef/                     # [LEGACY] Original monolith — reference only
└── docs/                            # Architecture, setup, plans
```

---

## Frontend Routes

The bottom nav is the Kitchen Answers PRD's four surfaces: **Kitchen** (`/`), **Saved** (`/recipes`, also lit on `/meals/*`), **Pantry** (the fridge storage sheet, `/?place=fridge&view=list`) and **Ask Bubbles** (a button that opens the chat sheet). Scan is one tap from the kitchen header's receipt key (`/?add=scan`); Grocery and Profile stay in the header and storage rows.

| Path | Page | Notes |
|---|---|---|
| `/` | Kitchen home | The pixel kitchen wall, expiring items, quick actions. Tapping a storage place opens its storage sheet (Scene \| List). The List is the whole pantry: filters, swipe-to-resolve, Used up / Tossed, edit, and select mode for bulk Move to / Used up / Tossed (issue #750). Deep links: `/?place=fridge&view=scene\|list` (issue #749), `&expiry=expiring,expired` starts the List with the expiry filter on, `/?add=scan\|type` opens the add sheet on that tab |
| `/pantry` | (redirect) | There is no Pantry tab (issue #750). `/pantry` redirects to `/?place=fridge&view=list`, `/pantry?add=scan` to `/?add=scan` (`/pantry/use-soon` was retired, Kitchen Answers PRD) |
| `/recipes` | Saved | The recipe and meal library (nav label "Saved"): search, save, edit, favorite |
| `/chat` | (redirect) | Chat is not a page: it is **Ask Bubbles**, a sheet over any screen (`components/ask/AskBubblesHost.tsx`, mounted in the root layout). Open it with `openAskBubbles(context?)` from `lib/ask-bubbles.ts`. In-app `/chat?…` seed links open it in place; a direct load of `/chat?…` redirects to `/` with it open |
| `/profile` | Profile | User settings, dietary preferences |
| `/login` | Auth | Sign in / sign up (Supabase) |
| `/share` | Share target | Android Web Share Target (`app/manifest.ts` `share_target`, GET). Pulls the link from the shared title/text/url (`lib/share-link.ts`), imports and saves it, lands on `/recipes/<id>?saved=new\|existing` with a "Saved" banner; on failure shows why and keeps the link to retry. Works for guests. The PWA service worker (`public/sw.js`, production only) caches the app shell, never pages, API or auth |
| `/scan` | Scan | Receipt OCR upload, then hand-off to the kitchen put-away |
| `/grocery` | Grocery list | Client-side list (`lib/grocery*.ts`, localStorage per user): category groups, check-off, quantity edit, free-text add, Regenerate, Share. Removed or cleared suggestions stay dismissed until the pantry state changes. Entry from the storage rows' cart key, the bell, and the meal and recipe "N to buy" lines (issue #497). No nav tab |

Receipt scanning has two entry points that share one hand-off: the full-page
`/scan` route (`app/scan/page.tsx`) and the quick path inside the pantry add
sheet (`components/pantry/PantryAddSheet.tsx`, tabs `scan` and `type`, reached
as `/?add=scan`, state machine in `ScanTab.tsx`; the old `/pantry?add=scan` redirects there). Neither reviews or
writes: when the parse returns, `hooks/useScanHandOff.ts` saves it as the
pending put-away (`lib/kitchen/pending-putaway.ts`, localStorage, survives a
reload until it is put away or discarded) and goes to the kitchen home. There
`components/kitchen/PutAwaySheet.tsx` opens over the scene, Bubbles stands at
the door, each place shows +N, and the review (`components/scan/ReviewSurface.tsx`,
presentation-only, items grouped by place) ends in the "Put away N items" key,
which is the only write (`bulkAddPantryItems`, each item with its storage
location). Nothing is written without that tap (issues #259, #753).

---

## API Endpoints

### Next.js CRUD routes (`/api/*`)

```
# Pantry
GET|POST          /api/pantry
GET               /api/pantry/expiring
GET|PUT|DELETE    /api/pantry/[id]
PATCH             /api/pantry/[id]/slot

# Recipes
GET|POST          /api/recipes
GET|PUT|DELETE    /api/recipes/[id]

# Profile
POST              /api/profile
GET|PUT|DELETE    /api/profile/[id]
GET               /api/profile/email/[email]
GET               /api/profile/username/[username]

# Misc
GET               /api/decorations
GET               /api/foods/search
```

### AI microservice routes (`http://localhost:8888`)

Every AI-service route sits under a `/v1` prefix except the health checks.

```
GET   /health | /health/ai

# Chat (LangGraph intent router)
POST  /v1/chat/stream                    # SSE — the path the UI actually uses
POST  /v1/chat                           # non-streaming fallback
GET   /v1/chat/history/{conversation_id}
GET   /v1/chat/sessions
DELETE /v1/chat/history/{conversation_id}/unanswered   # Dismiss on a failed send: drops the trailing user turn with no reply (#871)

# Scan (OCR + AI parse)
POST  /v1/scan/receipt

# Recipes (generation + cook/deduction)
POST  /v1/recipes/generate
POST  /v1/recipes/refine
POST  /v1/recipes/cook
POST  /v1/recipes/cook/confirm

# Pantry estimation helpers (called by the Next.js write paths)
POST  /v1/pantry/estimate-expiry
POST  /v1/pantry/estimate-category

# Unified ingest dispatcher (receipt + barcode + URL)
POST  /v1/ingest

# Direct link import (Kitchen Answers PRD, "Import"): wraps the URL pipeline, no chat
# router, returns {recipe, source_url, source_platform: tiktok|instagram|youtube|web}.
# Does not save; the caller saves via POST /api/recipes (proxied at /api/recipes/import)
POST  /v1/import

# Grocery (issue #497): read-only, deterministic, no LLM. The grocery list itself
# is client-side (nextjs/src/lib/grocery.ts + grocery-store.ts, localStorage);
# this is only a saved meal's missing ingredients, proxied at /api/ai/grocery/meal-to-buy
POST  /v1/grocery/meal-to-buy

# Kitchen Answers direct endpoints (PRD 2026-12-01): home-card picks and post-cook
# feedback, no chat router. Contract: docs/plans/2026-12-03-kitchen-answers-endpoints-api.md
GET   /v1/suggestions                    # 3 time-aware picks (?tz=, ?variant= for "show me others")
POST  /v1/feedback                       # thumbs + would_make_again for a recipe or meal
GET   /v1/taste                          # "Bubbles thinks you like": inferred traits + removed ones
PUT   /v1/taste/overrides                # boost / remove / clear one trait

# Apply proposal (human-reviewed → DB)
POST  /v1/workflows/apply
```

---

## Core Workflows

### Receipt Scanning
```
Upload image → (optional) preprocess → Gemini Vision OCR
→ AI parses items with confidence scores
→ ≥0.8 ready_to_add | 0.5–0.8 needs_review | <0.5 skipped
→ Kitchen put-away sheet: user reviews/edits → taps "Put away N items"
→ POST /api/pantry/bulk writes to DB
Nothing auto-adds without explicit user confirm.
```

### Chat Intent Routing (LangGraph)
```
POST /v1/chat → chat_ingest workflow
→ classify intent → route to sub-workflow:
  recipe-generate     → pantry-aware recipe suggestions (grounding workflow)
  pantry-add          → add items via chat
  cooking-question    → general AI cooking advice
  saved-recipe-lookup → query saved recipes
```

### Recipe Grounding Workflow
```
classify_intent → [recipe-generate]
  ↓
gather_pantry_context       # fetch items + expiring
  ↓
extract_constraints         # LLM → RecipeConstraints (cuisine, time, dietary, skill)
  ↓
score_and_rank              # deterministic: rank by expiry urgency + constraint match
  ↓
generate_grounded_response  # LLM with structured context, not raw pantry dump
```

### AI Provider Fallback
```python
AIManager.get_provider()  # returns first available: Gemini → Ollama
```

---

## Current State

**Live at:** https://bubbly-chef.vercel.app

**Done:**
- Phase 1 + 2: pantry CRUD, receipt scanning, recipe generation, chat intent router, 454+ tests
- Migration: Next.js + Supabase + FastAPI AI microservice (three-tier)
- Recipe library UI: save, search, edit, delete, favorite
- Phase 7: Deployed to Vercel + Railway; Gemini Vision OCR; all core features working in production

**Next:** The plan of record is `docs/plans/2026-12-01-kitchen-answers-prd.md` (Kitchen Answers PRD); open issues are on GitHub.

---

## Design System (Sanrio/Kawaii)

```css
--pastel-pink: #ffb5c5    --pastel-mint: #b5ead7    --pastel-lavender: #c9b5e8
--pastel-peach: #ffdab3   --pastel-coral: #ff9aa2   --cream-white: #fff9f5
--soft-charcoal: #4a4a4a
```

- Rounded corners everywhere (12–16px), pill buttons (border-radius: 999px)
- Emoji-driven UI, mobile-first (max-width 480px)
- Nunito/Quicksand fonts
- Framer Motion for transitions

**Dark mode.** `<html data-mode="light|dark">` is a second axis beside the palette (`data-theme`). The default is System; only a choice made in Profile is stored (`bubbly-color-mode`, `src/lib/color-mode.ts`; `public/offline.html` repeats the default). Colour with tokens from `globals.css`, each with a dark value, not `dark:` utilities or literals (the `token-guard` eslint rules reject hex, `bg-white`, palette classes and `rgb()`/`hsl()` in components and routes). Pastel fills take `--color-on-fill` ink. Check new screens by adding them to `e2e/dark-contrast.spec.ts`.

---

## Dev Guidelines

**Python (ai-service/):**
- `ruff` (line length 100), `mypy` strict, `pytest` for tests
- Type hints on all public functions
- `raise ... from e` to preserve stack traces
- Never bare `except:` — always specify exception type
- All AI calls through `AIManager`, never direct SDK calls
- All DB access through `ai-service/bubbly_chef/repository/supabase_repo.py`
- Business logic in `services/` or `workflows/`, routes stay thin

**TypeScript (nextjs/):**
- Strict mode, functional components + hooks only
- Tailwind only (no custom CSS files)
- React Query for server state; React hooks/context for client state (Zustand is NOT a dependency)
- All API calls through the per-domain clients in `nextjs/src/lib/api/`
  (`chat.ts`, `pantry.ts`, `recipes.ts`, `scan.ts`) — no ad hoc `fetch` in components
- Every API route calls `requireAuth()` — never access DB without extracting user

---

## Working with Claude Code

**Session orientation:** Read `docs/plans/2026-12-01-kitchen-answers-prd.md` (the plan of record) for the current phase; open issues are on GitHub (`ROADMAP.md` is history only).

**Never cite a bare issue or PR number.** Every time you mention one — in a status
table, a recommendation, a batch summary, a merge suggestion — carry three things
with the number:

1. **Whether it is an issue or a PR.** Never leave this to inference. `#356` and
   `#362` look identical and are not the same kind of thing; "issue #356" and
   "PR #362" are unambiguous. A number alone forces a trip to GitHub just to find
   out what sort of object it is.
2. **Its title**, so it can be recognised and searched for.
3. **A plain-language line on what it actually is** — not the title reworded. The
   title says what it's called; this says what it means.

So: `#288` is useless on its own. "Issue #288, *expiring items forced into every
suggestion* — brainstorming wedges expiring fruit into savoury dishes" is
reviewable without leaving the terminal.

For a PR, that third part says what the change does and what it affects, so a
merge decision can be made from the message itself. For a closed issue, say it's
closed — a reference to something already resolved reads as live work otherwise.

This applies however many you list: a table of ten gets ten. The point is that
the human never has to open GitHub to follow what you're proposing.

**Close out finished work with a TL;DR and action items — not every message.**
These belong at a genuine stopping point: work is done, a batch has landed, or
the turn ends with something waiting on the human. A message reporting progress
mid-task, answering a question, or handing back one small result does not get
them — repeating the same summary every turn buries the one that matters and
wastes the context it costs.

When it *is* a stopping point, close with two things, in this order:

1. **TL;DR** — the whole message compressed to a few lines. Someone who reads only
   this should know what happened and what it means. Not a restatement of the
   headings; the actual conclusions.
2. **Action items** — what *the human* has to resolve, as a list. Each one names
   the specific thing to do and what it unblocks. Decisions waiting on them,
   merges to approve, questions to answer, things only they can run. If there is
   genuinely nothing for them to do, say "Nothing needed from you" rather than
   inventing filler or padding the list with work the agent is already doing.

Keep them distinct: the TL;DR is what happened, the action items are what happens
next and who owns it. This is the part of the message that gets read on a phone
between other things — the rest of the message is context for when it's needed.

**Full workflow reference:** See `WORKFLOW.md` at the repo root for the complete
process model (issue lifecycle, autonomy gate, layered review, orchestration
depth), and `docs/WORKFLOW.md` for BubblyChef's own operational quick-reference
(recovery commands, common failure patterns).

**Agent team:** `pm` (you, orchestrating) plus `backend`, `frontend`, `ui-ux`,
`qa-reviewer` — see `docs/agents/roles/` for each role's full mandate and
ownership boundary. Dev roles run on Sonnet, in the session's
worktree (not their own — see `WORKFLOW.md` §5). Use the `explorer` utility agent
(Haiku, read-only) for "where is X" lookups instead of a dev role. PM delegates one level deep only — dev roles don't spawn
further subagents; see `WORKFLOW.md` §5.

**For non-trivial features:**
1. Triage — read the relevant code, identify files affected
2. Describe the goal; Claude enters plan mode → approve the plan
3. Agent team implements per role boundaries (`docs/agents/roles/`)
4. Run quality gates before committing: `cd ai-service && pytest && ruff check bubbly_chef/ && ./scripts/mypy_gate.sh` + `cd nextjs && npx tsc --noEmit`

**For larger initiatives:**
1. Explore + plan mode → design in `docs/plans/`
2. `/wayfinder` (idea, size unknown) or `/to-spec` (idea already shaped) → publishes a spec as a GitHub Issue
3. `/to-tickets` → breaks the spec into vertical-slice child issues
4. Implement each issue independently

**For spec-driven autonomous work:**
- Write a design doc in `docs/plans/` with clear acceptance criteria
- Tell Claude: *"Implement the spec at docs/plans/my-feature.md autonomously"*

**Plan storage:** When creating plans (plan mode, architecture investigations, design docs), save them to `docs/plans/` with a date prefix (`YYYY-MM-DD-topic.md`). This keeps plans visible in the project alongside the code they describe.

**Branch naming (going forward):** `feat/issue-<n>-<slug>` / `fix/issue-<n>-<slug>`,
merged with real merge commits — this is already the dominant pattern in the repo.
Two other schemes (hash-suffixed, `ui-wN-*`) exist on older branches; don't
bulk-rename them, just use the convention above for anything new. See `WORKFLOW.md`
§4.

**Linking issues in PRs — auto-close is by design.** Every PR that resolves an
issue must use a GitHub closing keyword in the **PR body**, one per issue, each
on its own line:

```markdown
Fixes #239
Fixes #240
Closes #241
```

Accepted keywords: `Fixes` / `Closes` / `Resolves` (GitHub treats them
identically). Rules that make this actually work:

- **One keyword per issue.** `Fixes #239, #240` only closes #239 — the second
  number is plain text. Comma-separated lists silently half-work.
- **The keyword must be in the PR body**, not the commit message alone, and not
  only in prose like "addresses the expiry bug (#239)". A bare `#239` links but
  never closes.
- **Only issues in the same repo** auto-close on merge to the default branch.
- **Partial fixes don't get a keyword.** If a PR only lands part of an issue,
  reference it *without* a keyword (`Related to #242`) and leave a comment
  saying what shipped and what remains — closing it would lose the rest.

Getting this wrong is a silent failure: #251 fixed six issues with the numbers
only in prose, so all six stayed open after merge and had to be closed by hand.
Prefer the keyword over manual closing — a merged PR should leave the tracker
correct with no follow-up step.

**The PR body is the review surface — write it as if the diff will not be read,
because it usually won't be.** The issue and the PR body get read; the diff does
not. So a body must let someone approve or reject without opening it: what changed
in plain behavioural language, before/after screenshots or a clip for anything
visual, what you actually verified and how (reproducing the original bug and
watching it stop is evidence; "tests pass" alone is not), and what the change
explicitly does *not* cover. An unstated gap reads as a claim it was handled.
Full rules in `WORKFLOW.md` §4.

**Nothing merges until Ayush says so for that PR** (since 2026-12-14). Merging puts it
live. Once he has, Claude merges it when the required checks are green, the latest `claude[bot]` review says `looks mergeable`
for the head (or for an earlier commit where everything since only merged `main`
in), and, for anything user-visible, a `verify` run passed. A `needs a human` review also
passes if he was told its reasons before saying yes; `needs changes` never does. Real merge commits, one PR
at a time: update the branch, wait for CI, merge. A PR that changes CI, the gates
or agent config (`.github/`, `.claude/` settings/hooks/agents/workflows,
`scripts/agent-gates/`, `scripts/merge/`) is named in the sprint doc so you can see
when the rules change: visibility, not approval. See `WORKFLOW.md` §6–7.

**Product calls and slice size.** Claude decides reversible product calls itself
and logs each, with the alternative it rejected, in the sprint doc. Only a change to
v1 scope, or anything that costs money, goes to you. Ship one PR per vertical
feature, not one per sub-behaviour.

---

## Environment Variables

### nextjs/.env.local
```bash
NEXT_PUBLIC_SUPABASE_URL=...
NEXT_PUBLIC_SUPABASE_ANON_KEY=...
SUPABASE_SERVICE_ROLE_KEY=...
NEXT_PUBLIC_AI_SERVICE_URL=http://localhost:8888
# optional — Sentry + PostHog; all empty = off (docs/analytics-events.md)
NEXT_PUBLIC_SENTRY_DSN=
NEXT_PUBLIC_POSTHOG_KEY=
NEXT_PUBLIC_POSTHOG_HOST=
```

### ai-service/.env
```bash
BUBBLY_SUPABASE_URL=...
BUBBLY_SUPABASE_SECRET_KEY=...          # NOT ..._SERVICE_ROLE_KEY — see note below
BUBBLY_SUPABASE_JWT_SECRET=...
BUBBLY_GEMINI_API_KEY=...
BUBBLY_GEMINI_MODEL=gemini-3.1-flash-lite    # optional
BUBBLY_GEMINI_FALLBACK_API_KEY=...      # optional — second Gemini key (its own Google project + spend cap), tried only after the primary fails with quota/auth/rate-limit, before Ollama; unset = no second provider (#737)
BUBBLY_OLLAMA_BASE_URL=http://localhost:11434   # optional
BUBBLY_AUTO_ADD_CONFIDENCE_THRESHOLD=0.8
BUBBLY_REVIEW_CONFIDENCE_THRESHOLD=0.5
BUBBLY_CORS_ORIGINS=["http://localhost:3000"]
BUBBLY_HEALTH_GENERATION_PROBE_TTL_SECONDS=3600   # optional — /health/ai runs a tiny real generation, a successful result cached this long (single-flight); 0 disables the probe and /health/ai only checks reachability
BUBBLY_HEALTH_GENERATION_PROBE_FAILURE_TTL_SECONDS=60   # optional — a FAILED probe is cached only this long so /health/ai recovers soon after an outage; 0 re-probes every call
BUBBLY_HEALTH_GENERATION_PROBE_MAX_OUTPUT_TOKENS=16   # optional — token cap on that probe (16 leaves room for thinking tokens on a thinking model)
BUBBLY_GIT_SHA=...                      # optional — deployed commit SHA, surfaced on /health and /health/ai for post-merge smoke tests; falls back to Railway's own RAILWAY_GIT_COMMIT_SHA, then "unknown"
BUBBLY_SENTRY_DSN=...                   # optional — Sentry error reporting; empty = off (docs/analytics-events.md)
BUBBLY_SENTRY_ENVIRONMENT=production    # optional
BUBBLY_SENTRY_TRACES_SAMPLE_RATE=0.1    # optional
```

Every name here must match a field on `Settings` in `ai-service/bubbly_chef/config.py`
(prefix `BUBBLY_`). That model forbids extra keys, so a stray or misspelled
`BUBBLY_*` variable does not get ignored — the service dies at import with
`extra_forbidden`. The Next.js side uses `SUPABASE_SERVICE_ROLE_KEY`; the
ai-service field is `supabase_secret_key`, so the two halves of the stack spell
the same credential differently.

---

## Known Limitations / Tech Debt

- `mypy --strict` reports 94 pre-existing errors across 13 files, baselined
  and tolerated by CI's `mypy-baseline`-gated check (`ai-service/scripts/mypy_gate.sh`,
  wired into `.github/workflows/ci.yml`) so the count can't grow further —
  fixing the baselined errors themselves is issue #128
- `tenacity` is imported by `tools/llm_client.py` but not declared in
  `ai-service/pyproject.toml`; it resolves transitively through langchain — issue #130
- Pantry lots (#356): each add of a food is its own row with its own expiry, and the cook matcher sums them through the base unit. Chat `use` spends across lots in the cook deduction's order, fresh lots soonest-expiry first and expired lots only after them (#711, #767), and `remove` clears every lot (#711); cook deduction spends fresh lots first and expired lots only after them (#756); chat `update` still edits one lot (the soonest stocked); the pantry list shows the lots as separate rows
- `ruff` is pinned `<0.16`; the newer default rule set reports 144 findings — issue #129
- Unit conversion (#6): within-dimension, count (dozen, pair), typical piece weights, staples-only densities and typical can/bag sizes convert deterministically; conversions resting on a typical figure are flagged `approximate` and shown as "≈" (ADR 0005). Still `imprecise`: a loaf's slice count, a bunch's leaf count, and any volume of a food with no density entry.
- `mutating` state in RecipeBook — buttons not yet `disabled={mutating}`
- iOS Safari bottom nav bug — issue #4
- Recipe generation ignores constraint modifications from chat follow-up — BubblyChef-747
- The home kitchen is the pixel dollhouse wall (`components/kitchen/KitchenWall.tsx`,
  issue #748, Goal 2 of `docs/plans/2026-09-29-signature-prd.md`): inline SVG, four
  storage places (`lib/kitchen/places.ts`) and the M1 decoration slots, themes and
  unlocks carried over. The Kitchen Answers PRD (`docs/plans/2026-12-01-kitchen-answers-prd.md`,
  now the plan of record) pauses the rest of Goal 2's scene work beyond reactions to pantry
  state; decorations are still emoji (issue #751, pixel decorations, paused)
- Chat can't be told to ignore the pantry, and the instruction is lost on the
  next turn — issue #287
- Expiring items are forced into every suggestion regardless of whether they
  suit the dish — issue #288
- Chat only ever proposes a single all-in-one dish; there is no notion of a
  meal with separate components — issue #289

---

## Agent skills

**Installed skills live in `.claude/skills/`, committed to the repo** — so they work
in a fresh clone, in CI, and in cloud sessions, not just on a configured laptop.
21 skills loaded from `.claude/skills/` (including the project's own `verify`,
which runs a production build on the worktree's ports and walks the changed flow);
9 more sit unloaded in
`.claude/skills-archive/` (archived 2026-09-17, reversible — move a directory back
to restore it). `skills-lock.json` records each upstream commit and per-skill hashes
for drift detection, archived entries included. See `WORKFLOW.md` §9.

Most-used: `/implement-issue` (triage one issue, build it with one builder, open a PR
and stop; bigger work goes to the agent loop),
`/to-spec` → `/to-tickets` (plan), `/triage` (label state machine),
`/wayfinder` (chart unknown-shaped work), `/diagnosing-bugs`, `/handoff`.

### Issue tracker

Issues are tracked in GitHub Issues at https://github.com/ayushb3/BubblyChef. See `docs/agents/issue-tracker.md`.

### Triage labels

Default mattpocock vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context — `CONTEXT.md` at repo root, `docs/adr/` for architectural decisions. See `docs/agents/domain.md`.

### Agent roles

`pm`, `backend`, `frontend`, `ui-ux`, `qa-reviewer` — one file per role under
`docs/agents/roles/`, committed (not gitignored). See `docs/agents/roles/pm.md`
for the orchestration mandate and `docs/agents/roles/_role-template.md` for how to
add a new one.

### Review

`/code-review` on every PR (agent-invocable, two axes: standards and spec). The
Claude GitHub Action reviews each PR on open from a fresh context, and calls out any
deleted or skipped test with whether its reason holds. Required checks on `main`:
`Next.js (typecheck + test)`, `AI service (lint + typecheck + test)` and
`Claude review verdict`, with the branch up to date. There is no CODEOWNERS file.
GitHub doesn't enforce Ayush's approval, so wait for his yes yourself (see above). `thermo-nuclear-review` is still available and
user-invocation-only — worth running on anything large or security-shaped.
See `WORKFLOW.md` §6–7.

---

*Last updated: 2026-08-30*


## Issue Tracking

Issues are tracked in **GitHub Issues** at https://github.com/ayushb3/BubblyChef/issues.

```bash
gh issue list                        # See open issues
gh issue view <number>               # View issue details
gh issue create --title "..." --body "..."  # File a new issue
gh issue close <number>              # Close an issue
```

## Session Completion

**When ending a work session**, work is NOT complete until `git push` succeeds.

1. **File issues** for any remaining work via `gh issue create`
2. **Run quality gates** (if code changed) — tests, linters, type check
3. **Commit and push:**
   ```bash
   git pull --rebase
   git push
   git status  # MUST show "up to date with origin"
   ```
