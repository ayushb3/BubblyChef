// Behavioural tests for the agent loop's CONTROL FLOW (.claude/workflows/agent-loop.js).
//
// Runs the real script with agent() mocked, so no model is called and nothing is
// written. It checks the parts that must hold no matter what any agent says: the
// preflight stops are decided in code, a failed Setup cleans up after itself, review
// gets exactly MAX_REVIEW_ROUNDS fix rounds, and a disputed finding is never
// reported as fixed. These are the loop's limits; a later edit that weakens one
// should fail here, in CI, before it can merge.
//
//   node scripts/agent-gates/agent-loop-harness.cjs     (exit 1 on any failure)
'use strict'
const fs = require('fs')
const path = require('path')

// AGENT_LOOP_SCRIPT points the harness at another copy of the script (e.g. main's, to
// confirm a new check is red there); by default it tests the checked-in workflow.
const SCRIPT = process.env.AGENT_LOOP_SCRIPT || path.join(__dirname, '..', '..', '.claude', 'workflows', 'agent-loop.js')
const body = fs.readFileSync(SCRIPT, 'utf8').replace('export const meta', 'const meta')

// Build the script as a function of its runtime hooks, the way the Workflow runtime does.
// eslint-disable-next-line no-new-func
const makeRun = new Function('args', 'agent', 'parallel', 'phase', 'log', `return (async () => {\n${body}\n})()`)

function harness(respond) {
  const calls = []
  const prompts = {}
  const opts = {}
  let fixN = 0
  const optsSeen = opts
  const agent = async (prompt, opts) => {
    calls.push(opts.label)
    prompts[opts.label] = prompt
    optsSeen[opts.label] = opts
    let r = await respond(opts.label, prompt)
    // SHA plumbing, so each test only has to state what it is about. A gh-review mock
    // that doesn't name the commit it read is taken to have read the expected one; a
    // Respond fix that doesn't say what it pushed is taken to have pushed a new commit.
    if (r && typeof r === 'object' && opts.label.startsWith('gh-review') && r.reviewedSha === undefined) {
      const m = /Expected head commit: (\S+)/.exec(prompt)
      r = { ...r, reviewedSha: m ? m[1] : '' }
    }
    if (r && typeof r === 'object' && opts.label.startsWith('respond-fix')) {
      r = { ...r, pushedSha: r.pushedSha === undefined ? `sha-fix-${++fixN}` : r.pushedSha, ruleChangePaths: r.ruleChangePaths || [] }
    }
    if (opts.label === 'finish' && (r === 'none' || r === undefined)) r = { returnedToOriginal: true, ranMergeCommand: false }
    return r
  }
  const parallel = async thunks => Promise.all(thunks.map(t => t()))
  return {
    calls,
    prompts,
    opts,
    // Most tests are about the stages an auto-merge run goes through, so `run` asks for one.
    // `runExact` passes the arguments as they are: use it to test the default.
    run: args => makeRun({ autoMerge: true, ...args }, agent, parallel, () => {}, () => {}),
    runExact: args => makeRun(args, agent, parallel, () => {}, () => {}),
  }
}

const FACTS = {
  agentsEnabled: 'true', agentsEnabledRead: true, agentsEnabledError: '', runsLast24h: 0, issueState: 'OPEN', issueLabels: ['ready-for-agent'],
  openPrsForIssue: [], title: 'T', kind: 'feature', devRole: 'frontend', slug: 's', summary: 'x', requiredChecks: [],
}
const SETUP_OK = { ok: true, branchCreated: true, path: '/wt', branch: 'feat/x', originalBranch: 'main', problem: '' }
// The environment probe every other test needs to pass before it reaches its own subject.
const CAPABILITY_OK = { ghPresent: true, botLogin: 'bubblychef-bot', probe: 'bubblychef-bot' }
const HAPPY = (label, extra = {}) => {
  if (label === 'capability') return extra.capability || CAPABILITY_OK
  if (label === 'preflight') return extra.facts || FACTS
  if (label === 'setup') return extra.setup || SETUP_OK
  if (label === 'plan') return { plan: 'p', filesToChange: ['a.ts'], userVisible: true, questions: [] }
  if (label.startsWith('implement')) return { gatesPassed: true, gateOutput: 'ok', summary: 'did it', filesChanged: ['a.ts'] }
  if (label.startsWith('verify')) return { verified: true, applicable: true, commitVerified: 'abc', evidence: 'e', screenshots: [], problems: '', couldNotVerify: '' }
  if (label === 'changed-files' || label === 'final-files') return extra.changed === undefined ? { ok: true, files: ['a.ts'] } : extra.changed
  if (label.startsWith('review')) return { verdict: 'mergeable', findings: [] }
  if (label === 'ship') return { prUrl: 'u', prNumber: 1, headSha: 'sha-ship', ruleChangePaths: extra.ruleChangePaths || [], wouldAutoMerge: true, lessonsProposed: [] }
  if (label.startsWith('gh-review')) return { reviewRan: true, verdict: 'looks mergeable', findings: [], note: '' }
  return 'none'
}

let failures = 0
function check(name, cond, detail) {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : ` — ${detail}`}`)
  if (!cond) failures++
}

async function main() {
  // ── Preflight: every stop is decided by the script, and nothing else runs ──
  const stops = [
    ['kill switch off', { agentsEnabled: 'false' }, /kill switch: AGENTS_ENABLED is "false"/],
    // The bug #474 was filed about: a FAILED READ was reported as the switch's VALUE,
    // so "gh: unknown command" read as "Ayush turned the loop off". Still reachable on a
    // laptop whose gh predates `gh variable get`, where the identity gate passes first.
    ['kill switch unreadable', { agentsEnabledRead: false, agentsEnabled: '', agentsEnabledError: 'unknown command "get" for "gh variable"' }, /could not read the kill switch/],
    ['an unreadable switch is never reported as a set one', { agentsEnabledRead: false, agentsEnabled: 'ERROR: gh not found', agentsEnabledError: 'command not found' }, /could not read the kill switch/],
    ['kill switch empty', { agentsEnabled: '' }, /kill switch/],
    ['daily cap reached', { runsLast24h: 15 }, /daily cap/],
    ['issue closed', { issueState: 'CLOSED' }, /CLOSED/],
    ['not ready-for-agent', { issueLabels: ['bug'] }, /not labelled ready-for-agent/],
    ['PR already open', { openPrsForIssue: [470] }, /already has open PR/],
  ]
  for (const [name, override, reason] of stops) {
    const h = harness(label => HAPPY(label, { facts: { ...FACTS, ...override } }))
    const r = await h.run({ issue: 405 })
    check(`preflight stops: ${name}`, r.status === 'skipped' && reason.test(r.reason) && h.calls.join() === 'capability,preflight',
      `got ${r.status} "${r.reason}", agents: ${h.calls.join()}`)
  }
  {
    const h = harness(label => HAPPY(label, { facts: { ...FACTS, runsLast24h: 14 } }))
    const r = await h.run({ issue: 405, dryRun: true })
    check('preflight allows 14 runs in 24h (under cap)', r.status === 'dry-run', `got ${r.status}`)
  }

  // ── The bot-identity gate: nothing at all runs in an environment that would
  // write as the wrong account. This is the loop's central safety property — a run
  // that falls back to Ayush's identity opens PRs that look like his and drops out of
  // the agent-loop accounting (daily cap, verdict gate). It is checked before the issue
  // is even read, so these stops must fire with ONLY the probe having run.
  const envStops = [
    ['no gh binary', { ghPresent: false, botLogin: '', probe: 'command not found' }, /gh CLI is not installed/],
    ['identity resolves to a human', { ghPresent: true, botLogin: 'ayushb3', probe: 'ayushb3' }, /attributed to "ayushb3", not bubblychef-bot/],
    ['identity cannot be resolved', { ghPresent: true, botLogin: '', probe: 'exit 4' }, /an unresolved identity/],
    ['identity is some other bot', { ghPresent: true, botLogin: 'other-bot', probe: 'other-bot' }, /attributed to "other-bot"/],
    // Exact match only — not a prefix, suffix, case-fold or a stray trailing space.
    ['lookalike: suffixed', { ghPresent: true, botLogin: 'bubblychef-bot2', probe: 'x' }, /attributed to "bubblychef-bot2"/],
    ['lookalike: prefixed', { ghPresent: true, botLogin: 'not-bubblychef-bot', probe: 'x' }, /attributed to "not-bubblychef-bot"/],
    ['lookalike: different case', { ghPresent: true, botLogin: 'Bubblychef-Bot', probe: 'x' }, /attributed to "Bubblychef-Bot"/],
    ['lookalike: trailing space', { ghPresent: true, botLogin: 'bubblychef-bot ', probe: 'x' }, /attributed to "bubblychef-bot "/],
  ]
  for (const [name, capability, reason] of envStops) {
    const h = harness(label => HAPPY(label, { capability }))
    const r = await h.run({ issue: 405 })
    check(`environment stops: ${name}`, r.status === 'skipped' && reason.test(r.reason) && h.calls.join() === 'capability',
      `got ${r.status} "${r.reason}", agents: ${h.calls.join()}`)
  }
  {
    // ...and the probe itself must never be told to fix what it finds: an agent
    // that installs gh or authenticates something would defeat the whole check.
    const h = harness(label => HAPPY(label, { capability: CAPABILITY_OK }))
    await h.run({ issue: 405, dryRun: true })
    const p = h.prompts.capability || ''
    check('the capability probe is read-only and cannot self-heal',
      /Read-only/.test(p) && /do not try to fix or install anything/.test(p) && /authenticate nothing/.test(p),
      'capability prompt')
    check('the capability probe clears ambient tokens before resolving the identity',
      /GH_TOKEN= GITHUB_TOKEN= GH_CONFIG_DIR=/.test(p), 'capability prompt')
  }
  {
    // Every bot write clears the ambient token: gh reads GH_TOKEN/GITHUB_TOKEN
    // ahead of GH_CONFIG_DIR, so without this the write lands as that token's owner.
    // A full run, NOT dryRun: dryRun returns after Decide, so no AS_BOT-derived prompt
    // (ship, respond-fix, blocked-path, finish, escalate) is ever emitted and the check
    // passes vacuously against the capability probe alone. botPrompts.length > 1 pins
    // that: with dryRun the count is 1 and this fails.
    const h = harness(label => HAPPY(label))
    await h.run({ issue: 405 })
    const botPrompts = Object.entries(h.prompts).filter(([, v]) => /GH_CONFIG_DIR="\$HOME\/\.config\/gh-bubblychef-bot"/.test(v))
    const bad = botPrompts.filter(([, v]) =>
      /(?<!GH_TOKEN= GITHUB_TOKEN= )GH_CONFIG_DIR="\$HOME\/\.config\/gh-bubblychef-bot" gh /.test(v))
    check('every bot gh command clears GH_TOKEN/GITHUB_TOKEN first', bad.length === 0 && botPrompts.length > 1,
      `unguarded in: ${bad.map(([k]) => k).join(', ') || 'none'}; bot prompts inspected: ${botPrompts.length}`)
  }

  // ── Setup: a half-finished setup drops its branch; one that failed before creating it doesn't ──
  {
    const h = harness(label => HAPPY(label, { setup: { ok: false, branchCreated: true, path: '/wt', branch: 'b', originalBranch: 'main', problem: 'npm ci failed' } }))
    const r = await h.run({ issue: 405 })
    check('setup failing after the branch was created cleans it up', r.status === 'agent-blocked' && h.calls.includes('setup-cleanup'), `calls: ${h.calls.join()}`)
  }
  {
    const h = harness(label => HAPPY(label, { setup: { ok: false, branchCreated: false, path: '/wt', branch: '', originalBranch: 'main', problem: 'exists' } }))
    await h.run({ issue: 405 })
    check('setup failing before the branch was created does not clean up', !h.calls.includes('setup-cleanup'), `calls: ${h.calls.join()}`)
  }

  // ── Review: MAX_REVIEW_ROUNDS fix rounds, then blocked ──
  const reviewing = (verdicts, fix) => {
    let n = 0
    return label => {
      if (label.startsWith('review')) {
        const v = verdicts[Math.min(n++, verdicts.length - 1)]
        return v === 'ok' ? { verdict: 'mergeable', findings: [] }
          : { verdict: 'needs-changes', findings: [{ severity: 'important', file: 'a.ts', problem: `P${n}`, why: 'w' }] }
      }
      if (label.startsWith('fix')) return fix
      return HAPPY(label)
    }
  }
  const FIXED = { gatesPassed: true, gateOutput: 'ok', fixed: ['P fixed'], disputed: [] }
  {
    const h = harness(reviewing(['bad'], FIXED))
    const r = await h.run({ issue: 405 })
    const reviews = h.calls.filter(c => c.startsWith('review')).length
    const fixes = h.calls.filter(c => c.startsWith('fix')).length
    check('never-mergeable review blocks after 3 fixes / 4 reviews', r.status === 'agent-blocked' && r.stage === 'Review' && fixes === 3 && reviews === 4,
      `status ${r.status}, fixes ${fixes}, reviews ${reviews}`)
  }
  {
    const h = harness(reviewing(['bad', 'bad', 'bad', 'ok'], FIXED))
    const r = await h.run({ issue: 405 })
    check('mergeable on the 4th review ships', r.status === 'pr-opened', `status ${r.status}`)
  }

  // ── Disputes are reported as disputes, never as fixes ──
  {
    const h = harness(reviewing(['bad', 'ok'], { gatesPassed: true, gateOutput: 'ok', fixed: [], disputed: [{ finding: 'P1', reason: 'misread' }] }))
    const r = await h.run({ issue: 405 })
    const ship = h.prompts.ship || ''
    check('disputed finding counted as disputed, not fixed', r.findingsFixed === 0 && r.findingsDisputed === 1,
      `fixed ${r.findingsFixed}, disputed ${r.findingsDisputed}`)
    check('PR body lists the dispute and no false "passed first review"',
      /disputed and accepted by the re-review: P1/.test(ship) && !/passed the first review/.test(ship), 'ship prompt wording')
  }

  // ── Setup works in the session's own checkout, never a separate worktree ──
  // The host only lets a session's agents write inside the session's own worktree; the
  // first pilot run blocked because Setup created a separate one. Guard against regressing.
  {
    const h = harness(label => HAPPY(label))
    await h.run({ issue: 405, dryRun: true })
    const setup = h.prompts.setup || ''
    check('setup works in place and never creates a worktree',
      /git switch -c/.test(setup) && !/git worktree add/.test(setup), 'setup prompt')
  }

  // ── Every exit path returns the caller's checkout to its original branch ──
  // The loop runs in the session's own checkout, so a path that forgets to switch back
  // leaves a human's working directory parked on an issue branch. `git checkout` (not
  // `git switch`) because the original may be a detached commit hash. (Found by the
  // independent review on PR #463.)
  {
    const BACK = 'git checkout "main"'
    const paths = {}
    // shipped PR
    { const h = harness(label => HAPPY(label)); await h.run({ issue: 405 }); paths.finish = h.prompts.finish }
    // dry run
    { const h = harness(label => HAPPY(label)); await h.run({ issue: 405, dryRun: true }); paths['dry-run-cleanup'] = h.prompts['dry-run-cleanup'] }
    // escalation to Ayush
    {
      const h = harness(label => {
        if (label === 'plan') return { plan: 'p', filesToChange: [], userVisible: false, questions: [{ question: 'q', options: ['a', 'b'], implementerTake: 'a' }] }
        if (label.startsWith('decide')) return { decision: 'd', reasoning: 'r', rejectedAlternative: 'b', escalate: true, escalateReason: 'changes v1 scope' }
        return HAPPY(label)
      })
      const r = await h.run({ issue: 405 })
      check('escalation stops the run as needs-decision', r.status === 'needs-decision', `status ${r.status}`)
      paths.escalate = h.prompts.escalate
    }
    // blocked mid-run (implement never passes its gates)
    {
      const h = harness(label => label.startsWith('implement') ? { gatesPassed: false, gateOutput: 'x', summary: 's', filesChanged: [] } : HAPPY(label))
      await h.run({ issue: 405 })
      paths['blocked-path'] = h.prompts['blocked-path']
    }
    // setup failed after creating the branch
    {
      const h = harness(label => HAPPY(label, { setup: { ok: false, branchCreated: true, path: '/wt', branch: 'b', originalBranch: 'main', problem: 'npm' } }))
      await h.run({ issue: 405 })
      paths['setup-cleanup'] = h.prompts['setup-cleanup']
    }
    for (const [name, prompt] of Object.entries(paths)) {
      check(`exit path "${name}" returns to the original branch`, typeof prompt === 'string' && prompt.includes(BACK), `prompt ${prompt ? 'lacks ' + BACK : 'missing'}`)
    }
    const h = harness(label => HAPPY(label)); await h.run({ issue: 405 })
    check('no prompt tells an agent to "never switch branches" (it would override the cleanup step)',
      !Object.values(h.prompts).some(p => /Never switch branches\./.test(p)), 'contradictory rule present')
  }

  // ── Respond: the GitHub review is read and answered, with a hard round cap ──
  const ghSeq = (verdicts, fix, extra = {}) => {
    let n = 0
    return label => {
      if (label.startsWith('gh-review')) {
        const v = verdicts[Math.min(n++, verdicts.length - 1)]
        if (v === 'none') return { reviewRan: false, verdict: 'none', findings: [], note: 'run skipped' }
        return { reviewRan: true, verdict: v, note: '',
          findings: v === 'needs changes' ? [{ severity: 'important', file: 'a.ts', problem: `G${n}`, why: 'w' }] : [] }
      }
      if (label.startsWith('respond-fix')) return fix
      return HAPPY(label, extra)
    }
  }
  const count = (h, prefix) => h.calls.filter(c => c.startsWith(prefix)).length
  {
    const h = harness(ghSeq(['looks mergeable'], FIXED))
    const r = await h.run({ issue: 405 })
    check('respond: mergeable first time -> no fixes, PR stands', r.status === 'pr-opened' && r.githubReview === 'looks mergeable' && count(h, 'respond-fix') === 0,
      `${r.status} ${r.githubReview} fixes ${count(h, 'respond-fix')}`)
  }
  {
    const h = harness(ghSeq(['needs changes', 'looks mergeable'], FIXED))
    const r = await h.run({ issue: 405 })
    check('respond: one fix round then mergeable', r.status === 'pr-opened' && count(h, 'respond-fix') === 1 && count(h, 'gh-review') === 2,
      `${r.status} fixes ${count(h, 'respond-fix')} reviews ${count(h, 'gh-review')}`)
    check('respond: fix prompt requires a fixed/disputed resolutions comment', /"fixed: <what changed>" or "disputed: <why>"/.test(h.prompts['respond-fix-1'] || ''), 'respond-fix prompt')
  }
  {
    const h = harness(ghSeq(['needs changes'], FIXED))
    const r = await h.run({ issue: 405 })
    check('respond: never mergeable -> blocked after 2 fixes / 3 reviews', r.status === 'agent-blocked' && r.githubReview === 'unresolved' && count(h, 'respond-fix') === 2 && count(h, 'gh-review') === 3,
      `${r.status} ${r.githubReview} fixes ${count(h, 'respond-fix')} reviews ${count(h, 'gh-review')}`)
    check('respond: unresolved PR is labelled agent-blocked and drafted', /agent-blocked/.test(h.prompts.finish || '') && /--undo/.test(h.prompts.finish || ''), 'finish prompt')
  }
  {
    const h = harness(ghSeq(['needs a human'], FIXED))
    const r = await h.run({ issue: 405 })
    check('respond: "needs a human" stops without fixing', r.githubReview === 'needs a human' && count(h, 'respond-fix') === 0, `${r.githubReview} fixes ${count(h, 'respond-fix')}`)
  }
  {
    const h = harness(ghSeq(['none'], FIXED))
    const r = await h.run({ issue: 405 })
    check('respond: review that never ran is flagged, not treated as approval', r.githubReview === 'no-review' && count(h, 'respond-fix') === 0 && /could not be read/.test(h.prompts.finish || ''),
      `${r.githubReview}`)
  }
  {
    const h = harness(ghSeq(['needs changes'], { gatesPassed: false, gateOutput: 'x', fixed: [], disputed: [] }))
    const r = await h.run({ issue: 405 })
    check('respond: a fix that breaks the gates ends unresolved', r.githubReview === 'unresolved' && count(h, 'respond-fix') === 1, `${r.githubReview} fixes ${count(h, 'respond-fix')}`)
  }

  // ── Respond: every review read is pinned to the exact commit (found by review of PR #463) ──
  {
    const h = harness(ghSeq(['needs changes', 'looks mergeable'], FIXED))
    await h.run({ issue: 405 })
    check('respond: first review read is pinned to the commit Ship pushed', /Expected head commit: sha-ship/.test(h.prompts['gh-review-1'] || ''), 'gh-review-1 prompt')
    check('respond: the next read is pinned to the commit the fix pushed', /Expected head commit: sha-fix-1/.test(h.prompts['gh-review-2'] || ''), 'gh-review-2 prompt')
  }
  {
    // the reader reports a review of a DIFFERENT commit (a previous round's)
    const h = harness(label => label.startsWith('gh-review')
      ? { reviewRan: true, verdict: 'looks mergeable', findings: [], note: '', reviewedSha: 'some-older-sha' } : HAPPY(label))
    const r = await h.run({ issue: 405, shadow: false })
    check('respond: a review of any other commit is treated as no review, never approval', r.githubReview === 'no-review' && r.autoMergeRequested === false,
      `${r.githubReview} autoMerge ${r.autoMergeRequested}`)
  }
  {
    // every finding disputed, nothing pushed: must not re-read the same review
    const h = harness(ghSeq(['needs changes'], { gatesPassed: true, gateOutput: 'ok', fixed: [], disputed: [{ finding: 'G1', reason: 'wrong' }], pushedSha: '' }))
    const r = await h.run({ issue: 405 })
    check('respond: dispute-only round with no push hands to Ayush instead of re-reading', r.githubReview === 'needs a human' && count(h, 'gh-review') === 1 && count(h, 'respond-fix') === 1,
      `${r.githubReview} reviews ${count(h, 'gh-review')} fixes ${count(h, 'respond-fix')}`)
  }
  {
    // reviewer says "needs changes" but only minor points
    const h = harness(label => label.startsWith('gh-review')
      ? { reviewRan: true, verdict: 'needs changes', note: '', findings: [{ severity: 'minor', file: 'a', problem: 'nit', why: 'w' }] } : HAPPY(label))
    const r = await h.run({ issue: 405, shadow: false })
    check('respond: "needs changes" with only minor points is not approval (no auto-merge)', r.githubReview === 'minor only' && r.autoMergeRequested === false,
      `${r.githubReview} autoMerge ${r.autoMergeRequested}`)
  }
  {
    // a Respond fix touches CI / agent config, then the review passes: there is no protected
    // tier any more (WORKFLOW.md section 6), so it is reported for visibility, not held
    const h = harness(ghSeq(['needs changes', 'looks mergeable'], { ...FIXED, ruleChangePaths: ['.github/workflows/ci.yml'] }))
    const r = await h.run({ issue: 405 })
    check('respond: a fix that touches CI/agent config is reported but does not block auto-merge', r.autoMergeRequested === true && r.ruleChangePaths.includes('.github/workflows/ci.yml'),
      `autoMerge ${r.autoMergeRequested} ruleChangePaths ${r.ruleChangePaths}`)
  }
  {
    // the reviewer's verdict is read by the SAME parser the required "Claude review verdict"
    // check runs (scripts/merge/parse-verdict.sh -> review-verdict.cjs), not by the agent's eye
    const h = harness(ghSeq(['looks mergeable'], FIXED))
    await h.run({ issue: 405 })
    const p = h.prompts['gh-review-1'] || ''
    check('respond: the review verdict is read through scripts/merge/parse-verdict.sh', /bash scripts\/merge\/parse-verdict\.sh/.test(p) && /unknown/.test(p) && /never approval/.test(p), 'gh-review prompt')
  }
  {
    // a review the shared parser cannot read (it prints unknown -> verdict "none" with reviewRan true)
    // is a missing review, never approval, and is not "fixed" against
    const h = harness(label => label.startsWith('gh-review')
      ? { reviewRan: true, verdict: 'none', findings: [{ severity: 'important', file: 'a', problem: 'p', why: 'w' }], note: '' } : HAPPY(label))
    const r = await h.run({ issue: 405 })
    check('respond: a verdict the shared parser cannot read is no-review, never approval', r.githubReview === 'no-review' && r.autoMergeRequested === false && count(h, 'respond-fix') === 0,
      `${r.githubReview} autoMerge ${r.autoMergeRequested} fixes ${count(h, 'respond-fix')}`)
  }
  {
    // the finish agent fails to return the checkout
    const h = harness(label => label === 'finish' ? { returnedToOriginal: false, ranMergeCommand: false } : HAPPY(label))
    await h.run({ issue: 405 })
    check('finish: a failed return to the original branch triggers the fallback', h.calls.includes('finish-fallback') && /git checkout "main"/.test(h.prompts['finish-fallback'] || ''), `calls ${h.calls.join()}`)
  }
  {
    const h = harness(label => label === 'finish' ? { returnedToOriginal: true, ranMergeCommand: true } : HAPPY(label))
    const r = await h.run({ issue: 405, shadow: true })
    check('finish: a merge command run in shadow mode is reported', r.mergeRuleBroken === true, `mergeRuleBroken ${r.mergeRuleBroken}`)
  }

  {
    // the fix pushed nothing but reports the CURRENT head instead of "" (found by re-review)
    const h = harness(ghSeq(['needs changes'], { ...FIXED, pushedSha: 'sha-ship' }))
    const r = await h.run({ issue: 405 })
    check('respond: a fix reporting the unchanged head counts as no push (no stale re-read)', r.githubReview === 'needs a human' && count(h, 'gh-review') === 1,
      `${r.githubReview} reviews ${count(h, 'gh-review')}`)
  }
  {
    const h = harness(label => label === 'finish' ? null : HAPPY(label))
    await h.run({ issue: 405 })
    check('finish: a dead finish agent re-runs the whole step, not just the checkout', h.calls.includes('finish-retry'), `calls ${h.calls.join()}`)
  }
  {
    const h = harness(label => label === 'finish' ? { returnedToOriginal: true, ranMergeCommand: true } : HAPPY(label))
    await h.run({ issue: 405, shadow: true })
    check('finish: a forbidden merge command is undone, not just logged', h.calls.includes('undo-auto-merge') && /--disable-auto/.test(h.prompts['undo-auto-merge'] || ''), `calls ${h.calls.join()}`)
  }

  // ── Auto-merge is requested only when EVERY condition holds ──
  {
    const AUTO = { autoMerge: true }
    const cases = [
      ['autoMerge: true, mergeable', AUTO, ['looks mergeable'], {}, true],
      ['default (no argument), mergeable', {}, ['looks mergeable'], {}, false],
      ['shadow: false alone, mergeable', { shadow: false }, ['looks mergeable'], {}, false],
      ['shadow: true beats autoMerge: true', { ...AUTO, shadow: true }, ['looks mergeable'], {}, false],
      ['autoMerge as a string, mergeable', { autoMerge: 'true' }, ['looks mergeable'], {}, false],
      ['mergeable, change touches CI / agent config (no protected tier)', AUTO, ['looks mergeable'], { ruleChangePaths: ['.claude/workflows/agent-loop.js'] }, true],
      ['unresolved review', AUTO, ['needs changes'], {}, false],
      ['review never ran', AUTO, ['none'], {}, false],
      ['needs a human', AUTO, ['needs a human'], {}, false],
    ]
    for (const [name, args, verdicts, extra, expect] of cases) {
      const h = harness(ghSeq(verdicts, FIXED, extra))
      const r = await h.runExact({ issue: 405, ...args })
      const asked = /gh pr merge \d+ --repo \S+ --auto/.test(h.prompts.finish || '')
      check(`auto-merge ${expect ? 'requested' : 'NOT requested'}: ${name}`, r.autoMergeRequested === expect && asked === expect,
        `autoMergeRequested ${r.autoMergeRequested}, prompt asks ${asked}`)
    }
    // WORKFLOW.md section 6, third condition: anything a user could see needs a verify that PASSED.
    // "applicable: false" lets a run reach Ship, but it is not a passing verify of a visible change.
    const NOT_APPLICABLE = label => label.startsWith('verify')
      ? { verified: false, applicable: false, commitVerified: '', evidence: 'n/a', screenshots: [], problems: '', couldNotVerify: 'x' } : HAPPY(label)
    for (const [name, userVisible, expect] of [['user-visible, verify not applicable', true, false], ['not user-visible, verify not applicable', false, true]]) {
      const h = harness(label => label === 'plan' ? { ...HAPPY('plan'), userVisible } : NOT_APPLICABLE(label))
      const r = await h.run({ issue: 405 })
      check(`auto-merge ${expect ? 'requested' : 'NOT requested'}: ${name}`, r.autoMergeRequested === expect, `autoMergeRequested ${r.autoMergeRequested}`)
    }
    {
      // an eligible merge brings a behind branch up to date first, and is a real merge commit
      const h = harness(label => HAPPY(label))
      await h.run({ issue: 405 })
      const f = h.prompts.finish || ''
      check('finish: updates a BEHIND branch with main, then requests a real-merge-commit auto-merge, never --admin',
        /update-branch/.test(f) && /--auto --merge/.test(f) && /never squash or rebase, never --admin/.test(f), 'finish prompt')
    }
    {
      // only Finish may merge: every other bot prompt still forbids it
      const h = harness(label => HAPPY(label))
      await h.run({ issue: 405 })
      const forbids = Object.entries(h.prompts).filter(([k, v]) => /ACTING AS THE BOT/.test(v) && k !== 'finish' && !/Never merge a PR and never run `gh pr merge` in any form/.test(v)).map(([k]) => k)
      check('every bot prompt except finish forbids merging', forbids.length === 0, `missing the rule: ${forbids.join(', ')}`)
      check('the finish prompt does not tell the agent never to run gh pr merge (it must request auto-merge)', !/never run `gh pr merge` in any form/.test(h.prompts.finish || ''), 'finish prompt')
    }
  }

  // ── Every agent has a lean, explicit type (cost guard) ──
  // Untyped agents load every tool the session has (~40k tokens per agent before doing
  // anything). Every stage must be either the dev role or `loop-runner`.
  {
    const seen = {}
    const runs = [
      harness(label => HAPPY(label)),
      harness(ghSeq(['needs changes', 'looks mergeable'], FIXED)),
      harness(label => label.startsWith('implement') ? { gatesPassed: false, gateOutput: 'x', summary: 's', filesChanged: [] } : HAPPY(label)),
      harness(label => HAPPY(label, { setup: { ok: false, branchCreated: true, path: '/wt', branch: 'b', originalBranch: 'main', problem: 'x' } })),
    ]
    for (const h of runs) { await h.run({ issue: 405 }); Object.assign(seen, h.opts) }
    { const h = harness(label => HAPPY(label)); await h.run({ issue: 405, dryRun: true }); Object.assign(seen, h.opts) }
    const untyped = Object.entries(seen).filter(([, o]) => !o.agentType).map(([l]) => l)
    const plumbingNotLean = Object.entries(seen).filter(([l, o]) => o.agentType !== 'frontend' && o.agentType !== 'backend' && o.agentType !== 'ui-ux' && o.agentType !== 'loop-runner').map(([l]) => l)
    check(`every agent call is typed (checked ${Object.keys(seen).length} stages)`, untyped.length === 0, `untyped: ${untyped.join(', ')}`)
    check('non-dev stages use the lean loop-runner', plumbingNotLean.length === 0, `other types: ${plumbingNotLean.join(', ')}`)
  }

  // ── Behaviour changes beyond the issue are surfaced, decided and logged (found on issue #406 / PR #468) ──
  {
    const h = harness(label => HAPPY(label))
    await h.run({ issue: 405, dryRun: true })
    check('plan must raise user-visible changes beyond the issue as questions',
      /ALWAYS include as a question any change a user would notice beyond what the issue/.test(h.prompts.plan || ''), 'plan prompt')
  }
  {
    // such a question is a reversible product call: the decision agent settles it, the run goes
    // on, and the PR body carries the call with the alternative it rejected (WORKFLOW.md section 6)
    const h = harness(label => {
      if (label === 'plan') return { plan: 'p', filesToChange: [], userVisible: true, questions: [{ question: 'should we also stop auto-adding medium-confidence items?', options: ['yes', 'no'], implementerTake: 'yes' }] }
      if (label.startsWith('decide')) return { decision: 'yes', reasoning: 'r', rejectedAlternative: 'leave them auto-added', escalate: false, escalateReason: '' }
      return HAPPY(label)
    })
    const r = await h.run({ issue: 406 })
    check('a behaviour-change question that Decide settles does not stop the run', r.status === 'pr-opened' && h.calls.some(c => c.startsWith('implement')), `${r.status} calls ${h.calls.join()}`)
    check('the PR body logs the decision with the alternative it rejected', /rejected: leave them auto-added/.test(h.prompts.ship || ''), 'ship prompt')
    const dp = h.prompts['decide-1'] || ''
    check('Decide escalates only a change to v1 scope or a cost', /changes v1 scope/.test(dp) && /costs money/.test(dp) && /rejectedAlternative/.test(dp), 'decide prompt')
  }
  {
    // ...and a decision agent that does escalate (v1 scope, or spend) still stops the run for Ayush
    const h = harness(label => {
      if (label === 'plan') return { plan: 'p', filesToChange: [], userVisible: true, questions: [{ question: 'move to a paid tier?', options: ['yes', 'no'], implementerTake: 'yes' }] }
      if (label.startsWith('decide')) return { decision: 'yes', reasoning: 'r', rejectedAlternative: 'no', escalate: true, escalateReason: 'costs money' }
      return HAPPY(label)
    })
    const r = await h.run({ issue: 406 })
    check('a question escalated by Decide (spend) stops as needs-decision, before any code', r.status === 'needs-decision' && !h.calls.some(c => c.startsWith('implement')),
      `${r.status} calls ${h.calls.join()}`)
  }

  // ── Re-verify after review fixes (found on the blocked #402 run, PR #471) ──
  {
    const h = harness(label => HAPPY(label))
    const r = await h.run({ issue: 405 })
    check('no review fixes -> verified once, no re-verification', r.status === 'pr-opened' && !h.calls.includes('verify-recheck'), `calls ${h.calls.join()}`)
  }
  {
    const rv = reviewing(['bad', 'ok'], FIXED)
    const h = harness(label => {
      if (label === 'verify-recheck') return { verified: true, applicable: true, commitVerified: 'final', evidence: 'FRESH-EVIDENCE', screenshots: [], problems: '', couldNotVerify: '' }
      return rv(label)
    })
    const r = await h.run({ issue: 405 })
    check('after a review fix round, verification re-runs on the final commit', h.calls.includes('verify-recheck') && r.status === 'pr-opened', `calls ${h.calls.join()}`)
    check('the PR carries the re-verified evidence, not the stale one', /FRESH-EVIDENCE/.test(h.prompts.ship || ''), 'ship prompt lacks recheck evidence')
    check('re-verification is told it is a from-scratch recheck of current HEAD', /THIS IS A RE-VERIFICATION/.test(h.prompts['verify-recheck'] || ''), 'recheck prompt')
    check('the reviewer after a fix is told the evidence predates the fixes', /verification was done BEFORE 1 fix round/.test(h.prompts['review-2'] || ''), 'review-2 prompt')
  }
  {
    const rv = reviewing(['bad', 'ok'], FIXED)
    const h = harness(label => label === 'verify-recheck'
      ? { verified: false, applicable: true, commitVerified: 'final', evidence: 'e', screenshots: [], problems: 'footer wrong after fix', couldNotVerify: '' }
      : rv(label))
    const r = await h.run({ issue: 405 })
    check('a failed re-verification blocks instead of shipping', r.status === 'agent-blocked' && r.stage === 'Verify' && !h.calls.includes('ship'), `${r.status} ${r.stage}`)
  }
  {
    const h = harness(ghSeq(['needs changes', 'looks mergeable'], FIXED))
    await h.run({ issue: 405 })
    check('respond fixes must re-verify user-visible changes before pushing', /re-verify that flow on your new commit/.test(h.prompts['respond-fix-1'] || ''), 'respond-fix prompt')
  }

  // ── Size tiers: decided in code, can only go up, never lower the bar ──
  // A small plan: few lines, few files. The implement/ship mocks
  // report a real small diff so the tier survives the re-checks unless a test says otherwise.
  const SMALL_PLAN = { plan: 'p', filesToChange: ['a.ts', 'a.test.ts'], expectedChangedLines: 40, userVisible: true, questions: [] }
  const SMALL_IMPL = { gatesPassed: true, gateOutput: 'ok', summary: 'did it', filesChanged: ['a.ts', 'a.test.ts'], linesChanged: 40 }
  const SMALL_SHIP = { prUrl: 'u', prNumber: 1, headSha: 'sha-ship', ruleChangePaths: [], linesChanged: 40, filesChanged: 2, wouldAutoMerge: true, lessonsProposed: [] }
  // By default main requires the verdict gate, so small can skip the wait; tests that
  // are about the gate being absent override requiredChecks.
  const GATED = { requiredChecks: ['Agent loop limits hold', 'Claude review verdict'] }
  const tiered = (o = {}) => label => {
    if (label === 'preflight') return { ...FACTS, ...GATED, ...(o.facts || {}) }
    if (label === 'plan') return { ...SMALL_PLAN, ...(o.plan || {}) }
    if (label.startsWith('implement')) return { ...SMALL_IMPL, ...(o.impl || {}) }
    if (label === 'ship') return { ...SMALL_SHIP, ...(o.ship || {}) }
    if (label.startsWith('reproduce')) return { failedAsExpected: true, testFiles: ['a.test.ts'], failureOutput: 'fails', beforeScreenshots: [], notes: '' }
    if (o.review && label.startsWith('review')) return o.review(label)
    if (o.fix && label.startsWith('fix')) return o.fix
    if (label.startsWith('decide')) return { decision: 'd', reasoning: 'r', escalate: false, escalateReason: '' }
    return HAPPY(label)
  }
  const BUG = { kind: 'bug' }
  {
    const h = harness(tiered())
    const r = await h.run({ issue: 405 })
    check('tier: a small plan with a small diff runs as small', r.tier === 'small', `tier ${r.tier}; ${r.tierLog}`)
    check('tier small: no GitHub-review wait (Respond skipped)', count(h, 'gh-review') === 0 && count(h, 'respond-fix') === 0 && r.githubReview === 'gated by required check (small tier)',
      `gh-review ${count(h, 'gh-review')} outcome ${r.githubReview}`)
    check('tier small: the in-loop Opus review still runs', count(h, 'review') >= 1 && h.opts['review-1'] && h.opts['review-1'].model === 'opus', `calls ${h.calls.join()}`)
    check('tier small (gated, not shadow): requests auto-merge, and GitHub waits on the verdict check',
      r.autoMergeRequested === true && /gh pr merge \d+ --repo \S+ --auto/.test(h.prompts.finish || '') && /including "Claude review verdict"/.test(h.prompts.finish || ''),
      `autoMerge ${r.autoMergeRequested}`)
    check('tier small: the PR body says the verdict check gates the merge', /Loop tier: small/.test(h.prompts.ship || '') && /required "Claude review verdict" check holds the merge/.test(h.prompts.ship || ''), 'ship prompt')
    check('tier small: no open questions -> no Decide agent', count(h, 'decide') === 0, `calls ${h.calls.join()}`)
  }
  {
    const h = harness(tiered())
    const r = await h.run({ issue: 405, shadow: true })
    check('tier small in shadow mode: still never requests auto-merge', r.tier === 'small' && r.autoMergeRequested === false && !/--auto/.test(h.prompts.finish || ''), `autoMerge ${r.autoMergeRequested}`)
  }
  {
    // main does NOT require the verdict gate: nothing would hold an unreviewed merge, so
    // small must wait for and read the GitHub review like any other tier.
    for (const [name, requiredChecks] of [['absent', ['Agent loop limits hold']], ['unreadable', []], ['near-miss name', ['Claude review verdicts']]]) {
      const h = harness(tiered({ facts: { requiredChecks } }))
      const r = await h.run({ issue: 405 })
      check(`tier small, verdict gate ${name}: waits for the GitHub review (Respond runs)`, r.tier === 'small' && count(h, 'gh-review') >= 1, `gh-review ${count(h, 'gh-review')}`)
      check(`tier small, verdict gate ${name}: auto-merge only on Respond's own "looks mergeable"`, r.githubReview === 'looks mergeable' && r.autoMergeRequested === true, `${r.githubReview} ${r.autoMergeRequested}`)
    }
    const h = harness(label => label.startsWith('gh-review') ? { reviewRan: true, verdict: 'needs a human', findings: [], note: '' } : tiered({ facts: { requiredChecks: [] } })(label))
    const r = await h.run({ issue: 405 })
    check('tier small, no verdict gate, reviewer says "needs a human": no auto-merge', r.autoMergeRequested === false, `autoMerge ${r.autoMergeRequested}`)
  }
  {
    const h = harness(tiered())
    await h.run({ issue: 405, dryRun: true })
    check('preflight reads the required checks on main from the rules API', /repos\/ayushb3\/BubblyChef\/rules\/branches\/main/.test(h.prompts.preflight || ''), 'preflight prompt')
  }
  {
    const h = harness(tiered({ plan: { questions: [{ question: 'q', options: ['a', 'b'], implementerTake: 'a' }] } }))
    await h.run({ issue: 405 })
    check('tier small: an open question still gets a Decide agent', count(h, 'decide') === 1, `calls ${h.calls.join()}`)
  }
  {
    const h = harness(tiered({ facts: BUG, plan: { userVisible: false } }))
    const r = await h.run({ issue: 405 })
    check('tier small, bug, not user-visible: no separate Reproduce agent', r.tier === 'small' && count(h, 'reproduce') === 0, `calls ${h.calls.join()}`)
    check('...and Implement must write the failing test first', /BEFORE changing any code, write the smallest unit test that reproduces it/.test(h.prompts['implement-1'] || ''), 'implement prompt')
  }
  {
    const h = harness(tiered({ facts: BUG, plan: { userVisible: true } }))
    await h.run({ issue: 405 })
    check('tier small, bug, user-visible: Reproduce still runs (before-screenshots)', count(h, 'reproduce') === 1, `calls ${h.calls.join()}`)
  }
  {
    const h = harness(tiered({ facts: BUG, plan: { userVisible: false, expectedChangedLines: 700 } }))
    const r = await h.run({ issue: 405 })
    check('tier standard, bug, not user-visible: Reproduce still runs', r.tier === 'standard' && count(h, 'reproduce') === 1, `tier ${r.tier} calls ${h.calls.join()}`)
  }
  {
    // Verify is never skipped for a user-visible change, whatever the tier.
    for (const [name, o] of [['small', {}], ['standard', { plan: { expectedChangedLines: 700 } }], ['small bug', { facts: BUG }]]) {
      const h = harness(tiered(o))
      await h.run({ issue: 405 })
      check(`verify always runs for a user-visible change (${name})`, count(h, 'verify') >= 1, `calls ${h.calls.join()}`)
    }
  }
  {
    // there is no protected tier: a one-line change to CI or agent config is sized like any other
    const h = harness(tiered({ plan: { expectedChangedLines: 1, filesToChange: ['.github/workflows/ci.yml'] } }))
    const r = await h.run({ issue: 405, dryRun: true })
    check('tier: a path under .github/ is no longer a special tier (a 1-line change is small)', r.tier === 'small', `tier ${r.tier}; ${r.tierLog}`)
  }
  {
    const cases = [
      ['over the line limit', { expectedChangedLines: 501 }, 'standard'],
      ['at the line limit', { expectedChangedLines: 500 }, 'small'],
      ['a #537-sized fix (295 lines)', { expectedChangedLines: 295 }, 'small'],
      ['a #536-sized change (959 lines)', { expectedChangedLines: 959 }, 'standard'],
      ['at the file limit', { filesToChange: ['1', '2', '3', '4', '5'] }, 'small'],
      ['screenshots under docs/media/ are not counted as files', { filesToChange: ['a.ts', 'a.test.ts', 'docs/media/issue-1/x-before.png', 'docs/media/issue-1/x-after.png', 'docs/media/issue-1/y-before.png', 'docs/media/issue-1/y-after.png'] }, 'small'],
      ['a docs/ file outside media/ still counts', { filesToChange: ['1', '2', '3', '4', '5', 'docs/plan.md'] }, 'standard'],
      ['over the file limit', { filesToChange: ['1', '2', '3', '4', '5', '6'] }, 'standard'],
      ['unknown size', { expectedChangedLines: undefined }, 'standard'],
    ]
    for (const [name, plan, expect] of cases) {
      const h = harness(tiered({ plan, impl: { linesChanged: 1, filesChanged: ['a'] }, ship: { linesChanged: 1, filesChanged: 1 } }))
      const r = await h.run({ issue: 405, dryRun: true })
      check(`tier from plan: ${name} -> ${expect}`, r.tier === expect, `tier ${r.tier}; ${r.tierLog}`)
    }
  }
  {
    // bump UP when the real diff grows past the plan
    const h = harness(tiered({ impl: { linesChanged: 700 }, ship: { linesChanged: 700 } }))
    const r = await h.run({ issue: 405 })
    check('tier bumps up when Implement\'s diff outgrows the plan', r.tier === 'standard' && count(h, 'gh-review') >= 1, `tier ${r.tier}; ${r.tierLog}`)
  }
  {
    // review fixes grow the diff: only Ship sees it
    const h = harness(tiered({ ship: { linesChanged: 600, filesChanged: 3 } }))
    const r = await h.run({ issue: 405 })
    check('tier bumps up at Ship when review fixes grew the diff', r.tier === 'standard' && count(h, 'gh-review') >= 1, `tier ${r.tier}; ${r.tierLog}`)
  }
  {
    // visibility, not a gate: the PR body flags a change to CI / agent config, the tier is unchanged
    const h = harness(tiered({ ship: { ruleChangePaths: ['.claude/settings.json'] } }))
    const r = await h.run({ issue: 405 })
    check('a shipped diff that touches agent config is reported, and stays small', r.tier === 'small' && r.ruleChangePaths.includes('.claude/settings.json'), `tier ${r.tier} ${r.ruleChangePaths}`)
    check('the PR body names a CI / agent-config change at the top', /Changes CI, gates or agent config/.test(h.prompts.ship || ''), 'ship prompt')
  }
  {
    // never DOWN: a standard plan whose diff came out tiny stays standard
    const h = harness(tiered({ plan: { expectedChangedLines: 700 } }))
    const r = await h.run({ issue: 405 })
    check('tier never goes down when the diff comes out smaller than planned', r.tier === 'standard' && count(h, 'gh-review') >= 1, `tier ${r.tier}`)
  }
  {
    // #537's real shape: 4 code/test files plus 4 verify screenshots stays small after Implement
    const files = ['nextjs/src/hooks/useChat.ts', 'nextjs/src/lib/api/chat.ts', 'nextjs/src/__tests__/a.test.tsx', 'nextjs/src/__tests__/b.test.tsx',
      'docs/media/issue-513/1-after.png', 'docs/media/issue-513/2-after.png', 'docs/media/issue-513/3-after.png', 'docs/media/issue-513/3-before.png']
    const h = harness(tiered({ impl: { linesChanged: 295, filesChanged: files }, ship: { linesChanged: 295, filesChanged: 4 } }))
    const r = await h.run({ issue: 513 })
    check('tier: screenshots Implement committed under docs/media/ do not push a small fix out of small', r.tier === 'small', `tier ${r.tier}; ${r.tierLog}`)
    check('ship is told not to count docs/media/ files', /NOT counting files under docs\/media\//.test(h.prompts.ship || ''), 'ship prompt')
  }
  {
    // ...but six real code files after Implement still bump it up
    const h = harness(tiered({ impl: { filesChanged: ['1', '2', '3', '4', '5', '6', 'docs/media/x.png'] } }))
    const r = await h.run({ issue: 405 })
    check('tier: six code files after Implement bump to standard, screenshots aside', r.tier === 'standard', `tier ${r.tier}`)
  }
  {
    // an implement agent that doesn't report its size can't keep a run small
    const h = harness(tiered({ impl: { linesChanged: undefined } }))
    const r = await h.run({ issue: 405 })
    check('tier: an unreported diff size after Implement counts as standard', r.tier === 'standard', `tier ${r.tier}`)
  }

  // ── Shadow mode is the default; auto-merge has to be asked for ──
  {
    const h = harness(label => HAPPY(label))
    const r = await h.runExact({ issue: 405 })
    const ship = h.prompts.ship || ''
    check('by default the run is in shadow mode and never asks to merge', r.shadow === true && r.autoMergeRequested === false && !/--auto/.test(h.prompts.finish || ''), `shadow ${r.shadow} autoMerge ${r.autoMergeRequested}`)
    check('by default Ship is told not to enable auto-merge', /Shadow mode: do NOT enable auto-merge/.test(ship), 'ship prompt')
  }
  {
    const h = harness(label => HAPPY(label))
    const r = await h.runExact({ issue: 405, autoMerge: true })
    check('autoMerge: true: Ship leaves auto-merge to Finish, which requests it', r.shadow === false && !/Shadow mode/.test(h.prompts.ship || '') && r.autoMergeRequested === true, `shadow ${r.shadow} autoMerge ${r.autoMergeRequested}`)
  }

  // ── The in-loop Opus review: always, unless a human merges AND nothing risky changed ──
  {
    const ran = h => h.calls.some(c => /^review-/.test(c))
    const go = async (changed, args = { shadow: true }, over = () => undefined) => {
      const h = harness(label => over(label) || HAPPY(label, { changed }))
      return [h, await h.run({ issue: 405, ...args })]
    }
    {
      const [h, r] = await go({ ok: true, files: ['nextjs/src/components/Card.tsx', 'nextjs/src/__tests__/api/auth.test.ts'] })
      check('shadow, nothing risky: no in-loop review, PR still opens', !ran(h) && r.status === 'pr-opened' && r.inLoopReview === false, `calls ${h.calls.join()}`)
      check('...and the PR body says it was not run, never that it passed', /In-loop Opus review: NOT run/.test(h.prompts.ship) && !/\(passed the first review\)/.test(h.prompts.ship), 'ship prompt')
      check('...and the GitHub review is still read', h.calls.includes('gh-review-1'), `calls ${h.calls.join()}`)
    }
    {
      const h = harness(tiered())
      const r = await h.run({ issue: 405, shadow: true })
      check('shadow, small, nothing risky: the GitHub review is read even though small usually skips it', r.tier === 'small' && !ran(h) && h.calls.includes('gh-review-1'), `calls ${h.calls.join()}`)
    }
    {
      const [h, r] = await go({ ok: true, files: ['nextjs/src/components/Card.tsx'] }, {})
      check('auto-merge possible: the in-loop review always runs', ran(h) && r.inLoopReview === true && !h.calls.includes('changed-files'), `calls ${h.calls.join()}`)
    }
    for (const p of ['supabase/migrations/00024_x.sql', 'nextjs/src/proxy.ts', 'nextjs/src/lib/auth/guest.ts', 'nextjs/src/lib/supabase/server.ts',
      'nextjs/src/app/login/page.tsx', 'nextjs/src/app/(auth)/reset/page.tsx', 'nextjs/src/app/api/pantry/route.ts', 'nextjs/src/lib/bubbles.ts',
      'ai-service/bubbly_chef/api/auth.py', 'ai-service/bubbly_chef/repository/supabase.py', 'ai-service/bubbly_chef/ai/manager.py', 'ai-service/bubbly_chef/config.py',
      'nextjs/package.json', 'ai-service/pyproject.toml', '.github/workflows/ci.yml', '.claude/workflows/agent-loop.js', 'scripts/merge/parse-verdict.sh']) {
      const [h] = await go({ ok: true, files: ['nextjs/src/components/Card.tsx', p] })
      check(`shadow, risky file: the in-loop review runs (${p})`, ran(h), `calls ${h.calls.join()}`)
    }
    for (const [name, changed] of [['command failed', { ok: false, files: ['a.ts'] }], ['empty list', { ok: true, files: [] }], ['agent died', null]]) {
      const [h] = await go(changed)
      check(`shadow, file list unreadable (${name}): the in-loop review runs`, ran(h), `calls ${h.calls.join()}`)
    }
    {
      const [h] = await go({ ok: true, files: ['a.ts'] }, undefined, label => label.startsWith('implement') && { gatesPassed: true, gateOutput: 'ok', summary: 's', filesChanged: ['supabase/migrations/1.sql'], linesChanged: 1 })
      check('shadow, a risky file only the implementer reported still triggers the review', ran(h), `calls ${h.calls.join()}`)
    }
  }

  // ── Migrations: never applied by the loop, never auto-merged ──
  {
    const h = harness(label => label.startsWith('implement') ? { gatesPassed: true, gateOutput: 'ok', summary: 's', filesChanged: ['supabase/migrations/00024_x.sql'], linesChanged: 5 } : HAPPY(label))
    const r = await h.run({ issue: 405 })
    check('a PR with a migration never requests auto-merge', r.status === 'pr-opened' && r.autoMergeRequested === false && !/gh pr merge \d+ --repo \S+ --auto/.test(h.prompts.finish || ''), `autoMerge ${r.autoMergeRequested}`)
    for (const [name, final] of [['added by a later fix, not reported by the implementer', { ok: true, files: ['a.ts', 'supabase/migrations/00024_x.sql'] }], ['list unreadable', { ok: false, files: [] }], ['reader died', null]]) {
      const h2 = harness(label => label === 'final-files' ? final : HAPPY(label))
      const r2 = await h2.run({ issue: 405 })
      check(`no auto-merge, final files: ${name}`, r2.autoMergeRequested === false && h2.calls.indexOf('final-files') > h2.calls.indexOf('gh-review-1'), `autoMerge ${r2.autoMergeRequested}; ${h2.calls.join()}`)
    }
    check('builders are told never to apply a migration', /Never apply a migration/.test(h.prompts['implement-1'] || '') && /Never apply a migration/.test(h.prompts['verify-1'] || ''), 'implement/verify prompt')
  }

  // ── The retired mechanisms are gone from every prompt the loop emits (issue #645) ──
  // CODEOWNERS and the protected-path tiers are deleted, and no CI job re-runs a bug's test
  // against main any more. A prompt that still names them would send an agent after something
  // that does not exist, so assert it across a full run, a bug run, a blocked run, an escalation
  // and a Respond round.
  {
    const seen = {}
    const BUG_RUN = label => (label === 'preflight' ? { ...FACTS, kind: 'bug' } : HAPPY(label))
    const runs = [
      harness(label => HAPPY(label)),
      harness(BUG_RUN),
      harness(label => (label === 'preflight' ? { ...FACTS, kind: 'bug' } : label.startsWith('reproduce') ? { failedAsExpected: true, testFiles: ['t'], failureOutput: 'f', beforeScreenshots: [], notes: '' } : label === 'plan' ? { ...HAPPY('plan'), expectedChangedLines: 900 } : HAPPY(label))),
      harness(ghSeq(['needs changes', 'looks mergeable'], FIXED)),
      harness(label => (label.startsWith('implement') ? { gatesPassed: false, gateOutput: 'x', summary: 's', filesChanged: [], linesChanged: 1 } : HAPPY(label))),
    ]
    for (const h of runs) { await h.run({ issue: 405 }); Object.assign(seen, h.prompts) }
    const stale = Object.entries(seen).filter(([, v]) => /CODEOWNERS|fail-to-pass|protected path/i.test(v)).map(([k]) => k)
    check(`no prompt mentions CODEOWNERS, fail-to-pass or protected paths (checked ${Object.keys(seen).length} prompts)`, stale.length === 0, `still in: ${stale.join(', ')}`)
  }

  console.log(failures ? `\n${failures} failure(s)` : '\nall agent-loop control-flow checks passed')
  process.exit(failures ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
