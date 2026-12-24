# Build the 2026-12-24 picks: paused, how to resume

Paused by Ayush on 2026-12-24. **Start nothing until he says go.** Everything is pushed; no PR is open for the unfinished work.

## How to run it from here

| Who | Does |
|---|---|
| Opus, the main chat only | Plans, opens PRs, merges, talks to Ayush |
| Sonnet | Every builder and checker, and judging screenshots against the design |
| Haiku | Taking screenshots, running the existing walk scripts, finding code. Fresh start and a short job each time (its price jumps past 100K tokens) |

- One or two agents at once. Four Opus agents in parallel used up the 5-hour limit.
- Set the model on every agent call: without it a subagent uses the main chat's model.
- Visual changes get a short check. Pantry data and allergies get the full one.
- Don't repeat finished checks: start from "left to do" below.
- One builder and one separate checker per issue, two fix rounds at most.

## Merge rules Ayush gave for these issues

Merge each PR once a separate checker passes it, required checks are green and claude[bot] says `looks mergeable`. One at a time, checking the live site after each. If one breaks the live app, open a revert PR and merge that. A PR that needs a migration stays open for him.

- Migration `00023` (taste profile) is applied to the live database, on his go-ahead, and recorded in the migration history.
- Migration `00024` is **not** approved. Ask first.
- PR #943, *taste profile v1* (home picks lean toward what you like), waits for his yes. It is behind `main`: update, wait for checks, merge. It costs one Gemini call per new or edited recipe and about 100 on a first home load.

## Done and live

- PR #982, *stop cropping receipt photos by default*: the AI now reads the whole photo.
- PR #983, *remove the "What's for dinner?" box from home*: chat opens from the tab, the door and "More ideas".
- PR #987, *pixel button for the kitchen theme*: replaces the round emoji button.

## Left to do, in merge order

Heads are the last pushed commits. PR text is in [`pr-bodies/`](2026-12-24-build-picks/pr-bodies), scripts in [`check-scripts/`](2026-12-24-build-picks/check-scripts).

### 1. Issue #966, *retrying a cook or a put-away applies it twice*
Branch `fix/issue-966-idempotent-cook-putaway`, `9a506e5a`. One fix round left.
- **Bug:** cook, lose the reply, reopen the same cook, confirm, tap "Count another cook", lose that reply too, reload, confirm: counted twice. `countAnotherCook` in `CookModal.tsx` must set the active cook session again (try `startGuidedCookSession`, only when opened from the cook-along). Add a test, and a guard against two clicks in the same instant.
- **Then check:** all gates, new tests fail on `08d6fa25`, "Resume cooking?", chat's "I already made this", the already-saved screen on desktop.
- Already proven: adds never depend on the ledger, retries add nothing, bubbles paid once. The live database's permissions on `ingestion_logs` and `pantry_events` are correct.

### 2. Issue #951, *chat covers the tab bar*
Branch `feat/issue-951-chat-tab-bar`, `bf8f82dc`. No blockers found.
- **Left:** new tests fail on the old code; whether the 6 failing e2e tests also fail on `main`; why home, the pantry sheet and login differ from `main` above the tab bar (home may just be the new theme button), and why the bar is 79px, not 95px, at 320px wide; the chime, tabs sliding while a reply streams, safe area, reduced motion, toasts, Back with the put-away sheet open.
- A real phone must check the keyboard and iPhone swipe-back.

### 3. Issue #976, *allergy warning gaps*, first PR
Branch `fix/issue-976-allergy-recheck`, `e0e164c1`. Provisional pass.
- **Left:** the "show me others" pill on a meal with a fixed main (fix the flag in `test_chk976_a.py`: it belongs inside `context`), and the meal page.
- The PR says "Related to #976", because the second PR closes it.

### 4. Issue #952, *Pantry tab should be its own page*
Branch `feat/issue-952-pantry-page`, `04339445`. Built, not checked.
- After 1 to 3 merge, merge `main` in. Expect conflicts in `CookModal.tsx`, `BottomNav.tsx` and `HeroHome.tsx`; the tab bar style from #951 wins. Then check.

### 5. Issue #955, *Bubbly potters around the kitchen*
Not started; build it last. Ayush's words: "Bubbly potters between fridge, stove and door, resting 8 to 15 seconds between moves, never the same spot twice running. Plain hops, no hearts. Real reasons to move always win. Still under reduced motion." Food going off, a cook, a scan, an open sheet, chat or a hidden tab stop it at once.

### Held: issue #976, second PR
Branch `feat/issue-976-saved-allergy-warning`, `5e167947`. Keeps the "couldn't check your allergies" warning after saving. Open it as a draft: it needs `00024`.
- **Left:** all gates except ruff, saving with and without `00024`, the visual walk, and a trial merge with the first PR.
- **Suspected gap:** a meal made from a saved recipe while allergies were unreadable may show the warning on its sides but not its main (`buildCreateMealPayload` sends only the id).

## Found along the way

Filed: issue #984 (*wrong message for a corrupt photo*), issue #985 (*onboarding e2e tests fail on main*), issue #986 (*theme button covers the floor-corner decoration*, Ayush's call), issue #988 (*chat's "I already made this" can close without counting*).

Not filed yet:
- Profile can open blank if tapped while it is still preloading (1 in 48 taps); it has its own `loading.tsx`.
- The `/chat` case in `sign-out.spec.ts` is out of date.
- The `chat-saved-recipes` screen in `dark-contrast.spec.ts` stubs the wrong field, so those cards are never drawn.
- An allergy to "citrus" doesn't catch clementines: matching is by name.

## Suggested `CLAUDE.md` wording (Ayush's file, not edited)

- With #952: "`/pantry` | Pantry | The whole pantry on one page: search, place chips, Use soon first, then items by place. `?expiry=expiring,expired` starts filtered; `?add=scan|type` redirects to `/?add=`."
- With #951: "The bottom nav stays on screen in Ask Bubbles and slides away while you type. The phone's Back closes chat. Timers show in the chat header."
- Agents: "Set the model on every subagent call; without it a subagent runs on the main chat's model."
- Reviews: "After a push, let the skipped review run finish before closing and reopening the PR, or the new review is cancelled."

## Running the app without live keys

[`agent-rules.md`](2026-12-24-build-picks/agent-rules.md) has the rules every agent followed. [`harness/`](2026-12-24-build-picks/harness) is a throwaway local stack: a scratch Postgres built from the migrations and a stand-in for Supabase. To use it again, copy it to `/home/user/harness` and make `venv` there from `requirements.txt`. It never touches live data.
