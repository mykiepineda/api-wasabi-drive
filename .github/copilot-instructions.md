# Wasabi Drive backend - GitHub Copilot instructions (Phase 8D-D Task 3D-B0)

## Authority and current baseline

Follow `AGENTS.md` first. The owner makes architectural, security, Git and production decisions. Preserve Node.js 24, CommonJS, the existing Express/Lambda/Serverless deployment, Wasabi S3-compatible storage and route/service/storage boundaries. Prefer incremental changes over new infrastructure or abstractions.

**Baseline:** Task 3D-A (verified v2 backfill recovery boundaries) was merged into protected `master` and deployed to TEST. Inspect the **current local `origin/master` and source**, not an older feature ZIP or handoff, before working. Task 3C's production Sydney campaign remains paused after 30 examined objects (29 v2 derivatives, one unsupported). The dedicated PRD v2 writer policy is detached.

**Current task: Task 3D-B0 only - disposable Windows/Docker feasibility proof and operator-interface recommendation.** Prove whether the existing Task 3D-A Linux-private snapshot can be staged on a separate, private Linux `tmpfs`, exported via a binary-safe mechanism to a restricted Windows directory, and verified independently **before** any synthetic backup refresh. Do not implement Task 3D-B1's full `Run-WasabiThumbnailBackfill.ps1` operator yet.

## Branch, agent scope and approvals

- Work only on `feature/v2-backfill-windows-operator`, created from the latest `origin/master`. Check branch, ancestry, HEAD and working tree before edits; protect user changes. Never edit or commit directly to `master`.
- Use VS Code Copilot Interactive + Assisted. Request approval for local Docker commands, disposable resource creation/cleanup and edits; do not auto-approve broad commands. Treat older handoffs as reference, not authorization.
- Allowed: inspect relevant campaign/recovery code, CLI, tests, Dockerfile and README; design and execute a narrowly scoped **disposable offline probe**; add a small, reproducible proof script or tests only if needed; report results. Do not build the full operator, refactor runtime application code or add new services/dependencies for this proof.
- **No production access:** no Wasabi/AWS requests, real credentials, cloud resources, TEST/PRD API invocation, PRD policy changes, production deployments, or access to the actual `wasabi-drive-prd-backfill-state` Docker volume or its mounted recovery files. Never attach the PRD write policy or run a live backfill.
- Do not commit, push, open a PR, merge or deploy. Leave focused changes uncommitted for owner review.

## Existing backfill and recovery invariants

- Keep v1 cap 10; v2 cap 250; listing-page cap 10 and default 5. No parallel writers, unbounded loops, whole-bucket scope inference or silent plan rewrites. A campaign plan only selects already-enrolled `{bucket, region}` sources, with explicit prefix or approved `wholeBucket: true`; it grants no new permission.
- Preserve deterministic ETag-bound v2 WebP keys, 200 x 190 centre crop, quality 80, `IfNoneMatch: "*"`, derived existence check, private derived bucket, read-only sources and separate dedicated credentials. Do not change frontend/v1 serving order or thumbnail recipes.
- Preserve v2 checkpoint formats/fingerprints, private path validation, append-only write intent/outcome audit, file and directory `fsync`, conditional-write `not-generated` outcome, fail-closed handling of unknown writes and the shared `/state` writer lock. Do not delete or recreate existing real Sydney checkpoints/audits or historical recovery records.
- Preserve `src/thumbnail/production-backfill-recovery.js` and `scripts/thumbnail-backfill-recovery-prd.js` contracts: one-slice summary validation, mandatory independent verified snapshot, and explicit confirmation before paired-backup refresh. Do not bypass ownership, mode, device, snapshot-manifest, hash, backup, lock or cursor checks.
- A one-slice campaign process normally emits `paused-budget` with exit code 1; `completed` exits 0. A lexical cursor resumes an existing scan, but it does not discover later uploads that sort before that cursor. Never auto-retry uncertain writes.

## Task 3D-B0 disposable proof contract

1. **Isolate everything:** use a newly named, explicitly disposable Linux Docker state volume containing synthetic v2 state only, a temporary Docker image derived from the current source, `--network none`, no live credentials, and a new Windows temporary directory outside the repository and cloud-synced locations. Before cleanup, check resource names; remove **only** resources created for this probe. Never infer volume names from wildcards.
2. **Linux snapshot:** run the recovery container as its non-root `node` user (expected UID/GID 1000). Test Docker's actual private `tmpfs` mount behavior at `/recovery` (0700, owned by that user, finite size, `nosuid,nodev,noexec` if supported). Assert `/recovery` and `/state` have different filesystem device identifiers; test actual Task 3D-A snapshot creation and `--validate-snapshot` with the one-slice synthetic summary. A `tmpfs` is volatile and is not the durable independent backup.
3. **Windows export:** test a binary-safe copy (e.g. `docker cp`) of the complete fixed-name snapshot bundle to a new Windows staging directory. Reject existing destinations, symlinks/reparse points, unexpected/missing entries and manifest inconsistencies. Restrict Windows Access Control Lists (ACLs) to the operator and appropriate privileged system principals; reject broad `Everyone`, `Users` and `Authenticated Users` access. Re-open the copied files and verify manifest version, declared presence/absence, lengths and SHA-256 digests. Confirm the final persistent Windows copy is independently verified before any refresh.
4. **Failure injection:** deliberately corrupt a copy and separately simulate an unsafe Windows ACL. Demonstrate that neither condition permits synthetic paired-backup refresh. If safe copy, permissions, `tmpfs` or platform durability cannot be established, stop and report; do not use root, chmod 777, skip validation, or silently fall back to Windows bind-mounted Linux snapshot paths.
5. **Recovery sequencing:** verify both the original Linux snapshot and the independently verified Windows export before invoking the existing helper's *synthetic* `--refresh-backups --confirm-prd-recovery-backup-refresh`. Verify the paired backups afterward. Two backup-file renames are not atomic together. After refresh, the snapshot's previous-backup copies intentionally differ from current backups; verify immutable snapshot integrity separately instead of treating a post-refresh state comparison as corruption.
6. **No unnecessary implementation:** B0 ends with an evidence-backed design decision and a proposed minimal interface for B1's bounded Windows operator. Do not build the full orchestration loop or request production approval in this task.

## Validation and reporting

Run relevant Node.js 24 offline tests (`npm test` if any code changes), JavaScript syntax checks, PowerShell parser checks if a `.ps1` is added, and `git diff --check`. Never weaken existing tests.

Report: branch/commit and changed files; exact *sanitized* disposable Docker mount syntax; user IDs, owner/mode/device IDs; snapshot manifest validation; Windows ACL and binary-copy results; hash verification; negative-test outcomes and proof that backup refresh did not occur on failure; cleanup confirmation; recommended B1 interface; and remaining risks. Distinguish observed results from design assumptions. If the proof fails, provide minimal safe alternatives for owner review; do not change Task 3D-A security policy to make it pass.
