# pi-flock: the lead did implementation work it should have delegated

Session: a work orchestrator session, 2026-12-07. Goal pinned with `/flock goal`:
"orchestrate development … assign the work to individual subagents … merge … release … deploy".

## What happened

The user asked for a fourth deployment: a new, empty GitLab repo `new-service-deploy`, plus a Gateway host in
`the shared cluster-config repo`. The lead did all of it itself, in about 45 tool calls:
- cloned the empty repo and wrote ~15 files (CI, kustomize, SOPS, README);
- created the the cloud secret store secret, generated and encrypted the signing key, added three users;
- **pushed straight to `main`**, opened the the shared cluster-config repo MR, deployed and verified.

There was no launch preview, so the user never saw a work order. In the same session, every feature went to `repo`
children with Draft MRs. Side effects:
- the new repo got a direct push with no MR, against the house rule for children ("Draft MR, never merge");
- the lead's context grew by ~45 calls of file content;
- a `bash -x` debug run printed a generated password into the lead's transcript (it was discarded, but the lead
  transcript is the longest-lived and most widely compacted one);
- the user had to ask afterwards why nothing was delegated.

## Why the lead didn't delegate (root causes, most important first)

1. **The rule is conditional and soft.** The only delegation instruction is the `subagent` promptGuideline "When
   independent or cross-repo work *would benefit from* delegation, propose named children…". The model decides
   whether it "benefits", and for "mechanical copy of a sibling repo" it decided no. The `orchestrator_goal`
   section (`goal.ts`) only says how to scope children ("Give each child only its scoped Goal…"). It never says the lead
   shouldn't implement.
2. **Its role boundary drifted inside one session.** The goal itself gives the lead hands-on work: "merge … cut a tag …
   update an existing deploy repo deployment … deploy". So the lead classed *deploy repos* as its own territory: it had already
   edited deploy repo A and deploy repo B config, and pinned images itself. A new deploy repo then looked like more of the
   same, though it was new implementation.
3. **Investigation slid into implementation with no checkpoint.** The task started legitimately as read-only recon
   (Kafka auth, Gateway hosts, KMS keys, node pools). Each next step was small (`cp`, `sed`, write README), and nothing
   marked "you are now writing a repo".
4. **Spawning has real friction for this case:**
   - `cwd` must be an existing absolute path, and the repo wasn't cloned yet;
   - worktrees need "a Git checkout with at least one commit", and this repo was empty;
   - so `worktree: true`, the lead's habit all session, couldn't work, and the lead didn't look for the alternative.
5. **Context-transfer cost looked high.** The work needed lead-only context: local ops scripts (deploy
   and add-user scripts), the MFA-push rule ("ask the user before the SSO login"), the per-deployment feature decisions and
   the sibling repo layout. Writing a full work order looked costlier than doing it. Nothing makes
   handing that context to a child cheap.
6. **Secrets work felt "safer" in the lead.** It wasn't: the lead leaked a password in its own transcript, and children
   could ask the user for the MFA push through `ask_question` (`audience: "user"`).
7. **No feedback signal.** Nothing in flock noticed the lead making dozens of mutating calls in a repo it wasn't
   working in, so nothing nudged it.

## Proposed fixes (smallest first)

1. **State the lead's role in the system prompt** (`goal.ts` section, and the orchestrator-mode prompt even with no
   goal), with no "would benefit" escape:
   > Lead role: recon (read-only), plan, delegate, review, merge, release, deploy. Do not create or edit source,
   > config or docs in any repository yourself, except one-line fixes the user asks for and release bookkeeping
   > (CHANGELOG/tag). Everything else goes to a child, including new repos and deploy repos.

   Make the allowed lead actions configurable per goal (`/flock goal lead-may <list>`).
2. **Replace "would benefit" with a trigger:** "If your plan has an implementation step that writes files, delegate it.
   Propose the children in the same reply as the plan."
3. **A mutation detector (hook):** in orchestrator mode, a `tool_call` hook counts the lead's mutating calls (`edit`,
   `write`, `bash` with `git commit|push`, `sed -i`, `cp`/`mv` into a repo, `>` redirects) per repository root. At N
   (say 3) outside the allow-list, inject a reminder: "You've made 3 changes in <repo>. Delegate to a `repo` child?".
   Optionally show a lead-activity counter in the Flock dashboard so the user sees it too.
4. **Spawn into repos that don't exist locally, or are empty:**
   - a `repo: <git url>` (or `clone: true`) parameter; flock clones to a configured workspace root and uses that as
     `cwd`;
   - for an empty repo, skip the worktree, start the first child in the fresh clone, and say so in the launch preview,
     rather than failing on "needs at least one commit".
5. **Cheap context hand-off:**
   - a `context_files` parameter (e.g. a local HANDOFF.md, the sibling repo's README) whose paths
     flock puts in the work order with a "read these first" line;
   - optionally, a per-goal "lead notes" file appended to every work order (house rules: MFA push → ask the user, never
     print secrets, commit format).
6. **An `ops` profile:** for infra or deploy-repo tasks, with built-in rules: never print secrets (no `bash -x` around
   secret material), ask the user with `ask_question` before any MFA push, Draft MR even for an empty repo's first
   commit (push to a branch, open an MR into `main` once `main` exists, or ask the user to approve the first push).
7. **A regression test:** a scripted lead session with an active goal whose task is "create a deploy repo like X".
   Assert that the lead calls `subagent` before its first `write` or `edit` in another repository.

## What should stay legitimate for the lead

- Read-only recon to write a good work order (here: Kafka auth mode, Gateway hosts, KMS aliases, node pools).
- Merging children's branches, regenerating contract files during a merge, tagging, release notes, deploys.
- One-line changes the user asks for directly (e.g. "remove the comment from that line" on an open MR).
