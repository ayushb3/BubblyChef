# BubblyChef — Workflow Reference

> How to get the most out of Claude Code for feature work, bug fixes, and larger initiatives.

---

## Orientation

Read `ROADMAP.md` for current phase + open issues. `MEMORY.md` is auto-loaded each session.

---

## The Pipeline

All work flows through GitHub Issues. This is the project-specific quick reference;
the full process model (issue lifecycle, autonomy gate, layered review,
orchestration depth) lives in `WORKFLOW.md` at the repo root — that's the shared
doc-of-record, identical across every project on this workflow, not repeated here.

The depth of the pipeline depends on scope:

```
Small fix:
  describe bug → Claude implements → quality gates → commit → push

Feature (multi-file):
  explore → plan mode (docs/plans/) → approve → agent team implements → commit → push

Large initiative:
  explore → plan mode → /wayfinder (idea, size unknown) or /to-spec (already shaped)
    → /to-tickets (breaks the spec into vertical-slice child issues)
    → implement each issue → commit → push
```

### Plan Mode

For non-trivial work, Claude enters plan mode to explore the codebase and propose an approach before writing code. The plan is saved to `docs/plans/` with a date prefix.

### `/wayfinder` / `/to-spec` — Get to a spec

- Loose idea, size unknown → `/wayfinder` charts a map of decision tickets first.
- Idea already shaped by a conversation → `/to-spec` synthesizes straight to a spec
  issue from conversation context: problem statement, solution, user stories,
  implementation decisions, testing decisions. Publishes as a GitHub Issue labeled
  `ready-for-agent`.

### `/to-tickets` — Break into vertical slices

Takes a spec (or any large issue) and breaks it into independently-implementable vertical slices:
- Each slice cuts through ALL layers end-to-end (schema → API → UI → tests)
- Each slice is demoable/verifiable on its own
- Published as child GitHub Issues with dependency links

### Implementing Issues

Once issues exist:
- Small issues → describe goal, Claude implements directly
- Larger issues → plan mode → agent team, per `docs/agents/roles/` (`pm` delegates
  to `backend`, `frontend`, `ui-ux`, `qa-reviewer` — see each role file for its
  ownership boundary)
- Each completed issue → quality gates → commit → push → close issue
- One PR per vertical feature. Nothing merges until Ayush says so; then Claude merges
  it once the required checks are green,
  the latest `claude[bot]` review says `looks mergeable`, and `verify` passed for
  anything user-visible. A PR that changes CI, the
  gates or agent config is named in the sprint doc — see the shared `WORKFLOW.md` §6

### If the agents need stopping

1. Set the repo variable `AGENTS_ENABLED` to `false` (GitHub → Settings → Secrets
   and variables → Actions → Variables). Agent workflows check it first, so nothing
   new starts. Runs already in flight keep going.
2. Settings → General → uncheck **Allow auto-merge**, so nothing already open can
   merge itself. To stop Claude merging by hand too, add a required approval to
   main's ruleset (Settings → Rules → Rulesets). That stops merges made as
   `bubblychef-bot`. The admin bypass in the ruleset still lets a merge made as
   `ayushb3` through, so remove that bypass too if a session merges as you.

Both are doable from a phone in under a minute. To roll back a bad deploy, use
Vercel's instant rollback and Railway's redeploy-previous. Nothing checks production
after a merge yet, so rollback is manual today (issue #646 builds the smoke test and
auto-revert).

---

## Workflows

### Quick fix / small change
```
describe the bug or change → Claude implements → quality gates → commit
```

### Feature (multi-file)
```
describe the feature
  → Claude enters plan mode → you review + approve
  → agent team implements in parallel
  → quality gates → commit
```

Agent roles (see `docs/agents/roles/` for the full mandate of each):
- **backend** — FastAPI + LangGraph AI microservice (`ai-service/`)
- **frontend** — Next.js routing, CRUD API, data/state wiring (`nextjs/`)
- **ui-ux** — design system, motion, accessibility (`nextjs/src/components/`)
- **qa-reviewer** — test suites + Playwright e2e, reviews against the DoD

### Spec-driven autonomous implementation
When you have a thorough design doc (e.g. `docs/plans/my-feature.md`):

1. Write the spec with clear acceptance criteria per task
2. Tell Claude: *"Implement the spec at docs/plans/my-feature.md autonomously"*
3. Claude creates a task tree with dependencies, assigns agents, they execute
4. No back-and-forth — agents read the spec, implement, run tests, mark done
5. Claude opens the PR and stops; it merges when Ayush says so, under the shared `WORKFLOW.md` §6

### Autonomous improvement loop
```
"Run pytest + mypy + ruff + tsc. For each failure, create a task and fix it.
 Keep going until all gates are green."
```

---

## Quality Gates

Run these before any commit:

```bash
# AI microservice
cd ai-service && pytest --tb=no -q && mypy bubbly_chef/ --strict && ruff check bubbly_chef/

# Frontend
cd nextjs && npx tsc --noEmit
```

---

## Validation

```
/vibe recent     # multi-perspective code review on recent changes
```

---

## Knowledge / Memory

Decisions and project state persist in auto-memory (auto-loaded via `MEMORY.md`).

```bash
# Tell Claude to remember something
"remember that [X] — save it to memory"

# Persist context for next session
"save a handoff note capturing what we decided and why"
```

---

## Recovery

```bash
git diff                    # see what changed
git checkout .              # discard agent changes
git reset --hard <hash>     # revert to a commit
```

If context is lost mid-session:
```
"recover context — check MEMORY.md, git log, and ROADMAP.md"
```

---

## Common Failure Patterns

| Pattern | Stop sign |
|---|---|
| Fix spiral | >3 fix attempts on same thing → stop, revert, ask |
| Context amnesia | Re-introducing old bugs → check MEMORY.md first |
| Tests passing lie | Green suite, broken feature → add a smoke test |
| Silent deletion | "Cleanup" removes edge-case handling or a test → the reviewer names every removed test and why |

---

_Last updated: 2026-05-03_
