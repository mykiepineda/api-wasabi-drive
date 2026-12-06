# Wasabi Drive backend — GitHub Copilot instructions (Phase 8D-D Task 3D-A)

## Authority and baseline

Follow `AGENTS.md` first. The owner controls architecture, permissions, Git integration and production operations. Preserve Node.js 24, CommonJS, the existing Express/Lambda/Serverless deployment, Wasabi S3-compatible storage, and route/service/storage boundaries. Prefer the smallest incremental change over new infrastructure or abstractions. The authoritative source is the owner's current locally checked-out, protected-`master`-derived feature branch; the last externally reviewed Task 2A.2 ZIP predates its README update and merge.

**Current task:** Task 3D-A — a local recovery helper for one successful bounded v2 slice: validate state and summary reconciliation, require a verified independent recovery snapshot, and explicitly refresh the paired checkpoint/audit backups. Preserve the existing campaign and backfill execution behavior by default. This is code and offline tests only; do **not** implement Task 3D-B's host wrapper or the cloud-based Automated Thumbnail Lifecycle.

## Branch and coding agent

- Work only on the owner-authorized focused feature branch derived from the updated `origin/master`. Check current branch, HEAD, ancestry and worktree before editing; protect unrelated existing changes. Never edit `master`.
- Use VS Code Copilot **Interactive + Assisted**. Approve local file edits and offline tests as necessary; respect denied tool calls. Do not auto-approve broad terminal, Docker or cloud tools.
- Agent may edit only narrowly relevant local recovery CLI/helper, shared backfill state validation, tests and documentation. Do not commit, push, create PRs, merge, deploy, run integration tests, contact AWS/Wasabi or access real Docker production state. Owner manually exports the feature-branch ZIP for ChatGPT review.

## Invariants that must survive

- **Gate 0:** Test real CLI-shaped v2 checkpoint creation and resume with runtime-only scope fields. The existing checkpoint reader expects an exact five-field persisted scope; correct any verified serialization mismatch without changing v1/v2 format versions, fingerprints or old checkpoint compatibility. Stop if a migration is needed.
- v1 cap stays 10 and its recipe/serving remain unchanged; v2 cap stays 250, listing-page cap stays 10 and default is 5. No unbounded batch or parallel workers.
- Strict PRD source enrollment by exact `{bucket, region}`, protected bucket exclusions, explicit prefix or `wholeBucket: true`, fixed private derived destination, and separate dedicated credentials. The campaign plan is an operator-selected job schedule, **not** a new permission authority.
- Preserve ETag-bound v2 deterministic WebP keys, 200 x 190 centre crop, quality 80, source size/eligibility checks, read-only source access, separate API thumbnail-read identity, derived existence checks and `IfNoneMatch: "*"` writes.
- Preserve append-only intent/outcome audit, private path validation, per-record `fsync`, checkpoint file/directory sync, unknown-write fail-closed handling, shared persistent writer lock on `/state`, and exact stage/recipe/job state isolation. Do not rewrite/delete existing Sydney checkpoints or audits.
- Distinguish `paused-cap` from true `completed`; validate cursor advancement on every continued slice. Stop on any failure or ambiguous outcome, invalid state, lock contention/loss, backup failure, no progress or finite budget exhaustion. Never bypass errors by creating new checkpoints.
- A resumed lexical cursor is **not** a catch-up scan. Later uploads that sort before the old cursor require a new job/scan identity and new private state. Existing v2 derivatives are skipped; old v1 thumbnails remain intact and v1-first API serving is unchanged.

## Code boundaries and validation

Implement the recovery helper as a small, testable local CommonJS entry point reusing existing campaign-plan, checkpoint, audit, fingerprint and private-path validation. Do not duplicate image processing or add services, databases, queues or dependencies. Default validation must not contact the provider or require dedicated Wasabi credentials. Paired-backup refresh requires an independent verified snapshot and its own explicit confirmation; **this task is code-only and grants no live authorization**. Keep all output sanitized.

Add mocked/offline tests for checkpoint/audit scope and version, incremental generated-count reconciliation, non-generating outcomes, zero-object completion, cursor progress, lock conflicts, snapshot integrity/independence, partial two-file rotation, fsync/rename failures and sanitized errors. Preserve existing behavior and tests; run Node.js 24 `npm test`, `node --check` and `git diff --check`. Stop if an unsafe state migration, policy expansion or cloud access would be required.

Leave changes uncommitted for owner review. The owner commits and pushes feature branch only after local review; a protected-`master` PR and TEST validation precede any separate PRD operational approval.
