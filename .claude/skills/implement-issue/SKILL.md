---
name: implement-issue
description: Build one GitHub issue with one builder and stop at an open PR for Ayush to review. Use when asked to "do issue N", "build issue N", "pick up a ticket" or "work the next issue". Triages first and hands bigger issues to the agent loop. Never merges on its own.
---

# Implement an issue

One issue, one builder, one PR, then stop. Ayush is in the loop: he sees the route
before the build starts, and he decides what merges. For work he wants to walk away
from, use the agent loop (`.claude/workflows/agent-loop.js`).

One issue per run. This skill and `WORKFLOW.md` should agree; if they don't, say so and
take the more careful of the two.

## 1. Pick and triage

Take the issue Ayush named. Otherwise take the top open `ready-for-agent` issue (bugs
first, then oldest) that has no open PR or `*issue-<n>-*` branch. Read it in full with
`gh issue view <n> --comments`.

**Don't start** when either is true. Say which, and stop:

- **Blocked:** it says "blocked by", "depends on" or "after #N", and #N is still open.
- **Needs Ayush:** it changes v1 scope, costs money, deletes or rewrites data, or leaves
  open a choice that users would notice. Ask him the question with your recommendation.
  He's here, so ask before building, not in the PR.

Then pick the route and tell Ayush in one line, with the reason:

| Route | When | What runs |
|---|---|---|
| **Just do it** | A few lines, obvious fix | This session, then step 3 onwards |
| **One builder** | Clear issue, one area of the app | The rest of this skill |
| **Full loop** | Several areas, unclear parts, or he wants to walk away | The `agent-loop` workflow with `{issue: <n>}`, which leaves the merge to him |
| **With Ayush** | Mostly about looks or taste | Show him options first (`/prototype`), then build the one he picks |

For the full loop, wait for his yes before starting it. For the others, carry on.

## 2. Build

Branch from a fresh `origin/main`: `fix/issue-<n>-<slug>` for a bug, otherwise
`feat/issue-<n>-<slug>`.

Start **one** builder with the Agent tool, the one that owns the area. They all run on
Sonnet: `backend` for `ai-service/`, `frontend` for routes, API and state, `ui-ux` for
components and styling. A small spill into a neighbouring area is fine; say so in the
brief. Give it:

- the issue's acceptance criteria, word for word, and anything Ayush decided in step 1
- for a bug: write a test that fails on today's code first, then fix it
- the gates below, and to report their real output
- **stop rule:** stop and report, without pushing on, if the work needs a second area in
  earnest, a database change nobody mentioned, a choice users would notice, or if the same
  gate fails three times

If it stops, keep the branch and tell Ayush what it found and which route fits now. Don't
open a PR for unfinished work.

## 3. Check it yourself

Don't take the builder's word for it. Read the diff, then run the gates for what changed:

```bash
cd ai-service && pytest && ruff check bubbly_chef/ && ./scripts/mypy_gate.sh
cd nextjs && npx tsc --noEmit && npx eslint src && npx jest
```

If a user can see or trigger the change, run `/verify`. It signs in to the live database
as a test user, so keep what it creates small and clean up after it.

**Opus review, only for risky changes.** Run `/code-review` on the diff with a fresh Opus
agent when it touches any of these. They are the same list as `RISKY_PATHS` in
`agent-loop.js`, which is the one to update:

- the database, logins, or API routes and other code that reads or writes user data
- AI providers, AI limits or anything else that costs money
- dependencies, build config, CI, the gates or agent config

Also run it if Ayush asked for this PR to merge by itself. Otherwise GitHub's reviewer and
Ayush are enough.

## 4. Open the PR and answer the review

Commit, push and open the PR **ready, not draft**, as `bubblychef-bot` (the commands are
in `AS_BOT_IDENTITY` in `agent-loop.js`). Don't add the `agent-loop` label. Write the body
for someone who won't open the diff (`WORKFLOW.md` §4), with `Fixes #<n>` on its own line,
one per issue, or `Related to #<n>` if it's only part of it. Say whether an Opus review ran.

Wait for the checks (`gh pr checks <n> --watch`) and the `claude[bot]` review. Read the
inline comments too. Check each finding before acting on it, because the reviewer is
sometimes wrong. Fix it and look for the same mistake elsewhere, or dispute it with a
reason, and reply to each one. Stop after three rounds.

## 5. Stop

Tell Ayush: the PR link, what changed, what you tried in the app, what you didn't, and
anything he has to decide.

**Don't merge, and don't turn on auto-merge, unless he says so for this PR.** Merging puts
it live. When he does say so: every required check is green, the latest review says
`looks mergeable` (or `needs a human`, if you told him the reviewer's reasons before his yes;
never `needs changes`), `/verify` passed on the final commit if users can see the change, and any
migration is already applied. Use a real merge commit, one PR at a time.

## Database changes

There is one database, shared by local development and the live app. So applying a
migration changes the live app straight away, and a PR that needs one breaks the app if it
merges first (PR #293 hit this).

**Ask Ayush before applying any migration.** Show him the SQL and say which kind it is:

- **Additive:** a new table, a new nullable column, a new index, or a function whose name
  doesn't exist yet. With his yes, you apply it.
- **Destructive:** drops, renames, type changes, data rewrites, a new NOT NULL column
  without a default, `CREATE OR REPLACE` of an existing function, view or policy, or
  `ENABLE ROW LEVEL SECURITY` on an existing table. He runs these himself. Put the SQL in
  the PR and say what it would destroy.

Put the filename, what it does, its kind and whether it's applied in a **Migration**
section of the PR body. Apply it as late as possible, after the gates and review pass:

```bash
supabase link --project-ref obmbwuqwpvntxhhbdfsg < /dev/null   # once per worktree
supabase db push --linked --dry-run    # must list only your migration
supabase db push --linked --yes
supabase migration list                # confirm it landed
```

- If the dry run lists older migrations, the history has drifted. Check each one is really
  in the database with a read-only query before `supabase migration repair`.
- Never edit a migration that has been applied. Add a new one that makes the change.
- If the PR is dropped after its migration was applied, land the migration file on its own
  so the repo still describes the live database.
