const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  appendAuditRecord,
  acquireWriterLock,
  buildCheckpoint,
  recipeStatePaths,
  writeCheckpointAtomically,
} = require("../src/thumbnail/production-backfill");
const { validateCampaignPlan } = require("../src/thumbnail/production-backfill-campaign");
const {
  createIndependentSnapshot,
  main,
  refreshBackupPair,
  validateSnapshotInput,
  verifyBackupPair,
  verifySnapshotBundle,
  verifySnapshotMatchesState,
} = require("../src/thumbnail/production-backfill-recovery");
const { createThumbnailKey } = require("../src/thumbnail/key");

const temporaryRoots = [];
const makeRoot = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wasabi-recovery-test-"));
  temporaryRoots.push(root);
  if (process.platform !== "win32") fs.chmodSync(root, 0o700);
  return root;
};

test.afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    if (fs.existsSync(root)) {
      const directories = [root];
      while (directories.length > 0) {
        const directory = directories.pop();
        for (const name of fs.readdirSync(directory)) {
          const target = path.join(directory, name);
          const metadata = fs.lstatSync(target);
          if (metadata.isDirectory() && !metadata.isSymbolicLink()) {
            directories.push(target);
          } else {
            fs.chmodSync(target, 0o600);
          }
        }
        fs.chmodSync(directory, 0o700);
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

const source = { bucket: "approved-photo-library", region: "ap-southeast-2" };
const localEnv = () => ({
  THUMBNAIL_PRD_BACKFILL_STAGE: "prd",
  THUMBNAIL_PRD_BACKFILL_DERIVED_BUCKET: "private-derived-library",
  THUMBNAIL_PRD_BACKFILL_DERIVED_REGION: "ap-southeast-1",
  THUMBNAIL_PRD_V2_SOURCE_BUCKETS_JSON: JSON.stringify([source]),
  THUMBNAIL_PRD_V2_EXCLUDED_BUCKETS_JSON: JSON.stringify(["protected-library"]),
  THUMBNAIL_PRD_V2_DERIVED_BUCKET: "private-derived-library",
  AWS_PROFILE: "local-profile-is-not-used",
});
const validatePlanFile = (target) => {
  const metadata = fs.lstatSync(target);
  assert.equal(metadata.isFile(), true);
  assert.equal(metadata.isSymbolicLink(), false);
  assert.equal(metadata.nlink, 1);
  return path.resolve(target);
};
const validatePaths = (paths) => {
  const { validateStatePaths } = require("../src/thumbnail/production-backfill");
  return validateStatePaths({ ...paths, assertPrivatePathImpl: () => {} });
};
const planFor = (root, batchLimit = 2) => ({
  version: 1,
  stage: "prd",
  recipe: "v2",
  maxSlices: 10,
  jobs: [{
    sourceBucket: source.bucket,
    sourceRegion: source.region,
    prefix: "photos/2026/",
    checkpointPath: path.join(root, "checkpoint.json"),
    auditPath: path.join(root, "audit.jsonl"),
    checkpointBackupPath: path.join(root, "checkpoint-backup.json"),
    auditBackupPath: path.join(root, "audit-backup.jsonl"),
    batchLimit,
  }],
});
const summary = (category, counts = {}) => ({
  category,
  examined: 0,
  generated: 0,
  alreadyPresent: 0,
  unsupported: 0,
  oversize: 0,
  failed: 0,
  ...counts,
});
const makeAuditPair = (job, auditPath, eventId, outcome = "generated") => {
  const derivedKey = createThumbnailKey({
    sourceRegion: job.scope.sourceRegion,
    sourceBucket: job.scope.sourceBucket,
    completeSourceKey: "photos/2026/image.jpg",
    normalizedETag: "etag-value",
    formatVersion: "v2",
  });
  const common = {
    version: 3,
    recipeId: "v2",
    scopeId: job.scopeId,
    timestamp: new Date().toISOString(),
    eventId,
    derivedKey,
  };
  appendAuditRecord(auditPath, {
    ...common,
    type: "write-intent",
  }, { assertPrivatePath: () => {}, syncDirectory: () => {} });
  appendAuditRecord(auditPath, {
    ...common,
    type: "write-outcome",
    outcome,
  }, { assertPrivatePath: () => {}, syncDirectory: () => {} });
};
const writeCursor = (job, basePath, cursor) => {
  const checkpointPath = recipeStatePaths({
    recipeId: "v2",
    checkpointPath: basePath,
    auditPath: job.basePaths.auditPath,
  }).checkpointPath;
  writeCheckpointAtomically(
    checkpointPath,
    buildCheckpoint(job.scope, cursor, "v2"),
    () => {},
  );
};
const copyPrivate = (sourcePath, targetPath) => {
  fs.copyFileSync(sourcePath, targetPath);
  if (process.platform !== "win32") fs.chmodSync(targetPath, 0o600);
};

const makeFixture = ({
  previousCursor = "photos/2026/a.jpg",
  currentCursor = "photos/2026/b.jpg",
  previousGenerated = false,
  generated = false,
  auditOutcome = "generated",
  batchLimit = 2,
  sliceSummary,
} = {}) => {
  const stateRoot = makeRoot();
  const snapshotParent = makeRoot();
  const plan = planFor(stateRoot, batchLimit);
  const planPath = path.join(stateRoot, "plan.json");
  fs.writeFileSync(planPath, JSON.stringify(plan), { mode: 0o600 });
  const campaign = validateCampaignPlan({
    plan,
    planPath,
    env: localEnv(),
    stateRoot,
    localOnly: true,
    validatePlanFile,
    validatePaths,
  });
  const job = campaign.jobs[0];
  const paths = recipeStatePaths({
    recipeId: "v2",
    checkpointPath: job.basePaths.checkpointPath,
    auditPath: job.basePaths.auditPath,
  });
  if (previousCursor !== null) {
    writeCursor(job, job.basePaths.checkpointPath, previousCursor);
    writeCursor(job, job.backupBasePaths.checkpointPath, previousCursor);
    if (previousGenerated) {
      makeAuditPair(job, paths.auditPath, "a".repeat(32));
      copyPrivate(paths.auditPath, job.backupPaths.auditPath);
    }
  }
  if (currentCursor !== null || previousCursor === null) {
    writeCursor(job, job.basePaths.checkpointPath, currentCursor);
  }
  if (generated) makeAuditPair(job, paths.auditPath, "b".repeat(32), auditOutcome);
  const input = {
    plan,
    planPath,
    jobIndex: 1,
    sliceSummary: sliceSummary ?? summary("completed", {
      examined: generated ? 1 : 0,
      generated: generated ? 1 : 0,
      unsupported: generated ? 0 : 0,
    }),
    env: localEnv(),
    stateRoot,
    validatePlanFile,
    validatePaths,
    lockPath: path.join(stateRoot, "writer.lock"),
    assertPrivatePathImpl: () => {},
  };
  const context = () => validateSnapshotInput(input);
  const snapshotPath = path.join(snapshotParent, "slice-snapshot");
  const independentStat = (target) => {
    const metadata = fs.statSync(target);
    if (
      path.resolve(target) !== path.resolve(snapshotParent)
      && path.resolve(target) !== path.resolve(snapshotPath)
    ) return metadata;
    const independent = Object.create(metadata);
    Object.defineProperty(independent, "dev", { value: metadata.dev + 1 });
    return independent;
  };
  const snapshotOptions = {
    stateRoot,
    assertPrivatePathImpl: () => {},
    statImpl: independentStat,
    syncDirectoryImpl: () => {},
  };
  return {
    context,
    input,
    job,
    plan,
    planPath,
    snapshotOptions,
    snapshotParent,
    snapshotPath,
    stateRoot,
  };
};

const cleanupCapturedLock = (lock) => {
  let metadata;
  try {
    metadata = fs.lstatSync(lock.path);
  } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
  const isOwnedLock = (stat) =>
    stat.isFile()
    && !stat.isSymbolicLink()
    && stat.nlink === 1
    && stat.dev === lock.dev
    && stat.ino === lock.ino;
  if (!isOwnedLock(metadata) || fs.readFileSync(lock.path, "utf8") !== lock.token) return false;
  try {
    fs.fstatSync(lock.descriptor);
    fs.closeSync(lock.descriptor);
  } catch (error) {
    if (error.code !== "EBADF") throw error;
  }
  metadata = fs.lstatSync(lock.path);
  if (!isOwnedLock(metadata) || fs.readFileSync(lock.path, "utf8") !== lock.token) return false;
  fs.unlinkSync(lock.path);
  return true;
};

test("reconciles a generated delta against the previous paired state, not the full audit", () => {
  const fixture = makeFixture({
    previousGenerated: true,
    generated: true,
    sliceSummary: summary("completed", { examined: 1, generated: 1 }),
  });
  const context = fixture.context();
  assert.equal(context.summary.generated, 1);
  assert.equal(context.currentCursor, "photos/2026/b.jpg");
  assert.equal(context.job.paths.auditPath, recipeStatePaths({
    recipeId: "v2",
    checkpointPath: context.job.basePaths.checkpointPath,
    auditPath: context.job.basePaths.auditPath,
  }).auditPath);
});

test("accepts zero-object completion and non-generating terminal categories", async (t) => {
  const empty = makeFixture({
    previousCursor: null,
    currentCursor: null,
    sliceSummary: summary("completed"),
  });
  assert.equal(empty.context().summary.examined, 0);

  for (const [label, category] of [
    ["unsupported", "unsupported"],
    ["oversize", "oversize"],
  ]) {
    await t.test(label, () => {
      const fixture = makeFixture({
        sliceSummary: summary("completed", { examined: 1, [category]: 1 }),
      });
      assert.equal(fixture.context().summary[category], 1);
    });
  }

  const paused = makeFixture({
    sliceSummary: summary("paused-cap", { examined: 2, alreadyPresent: 2 }),
  });
  assert.equal(paused.context().summary.category, "paused-cap");
});

test("accepts a conditional PUT collision as already-present with a not-generated audit pair", () => {
  const fixture = makeFixture({
    previousGenerated: true,
    generated: true,
    auditOutcome: "not-generated",
    sliceSummary: summary("completed", { examined: 1, alreadyPresent: 1 }),
  });
  const context = fixture.context();
  assert.equal(context.summary.generated, 0);
  assert.equal(context.summary.alreadyPresent, 1);
});

test("accepts an initial HEAD already-present result without any audit pair", () => {
  const fixture = makeFixture({
    sliceSummary: summary("completed", { examined: 1, alreadyPresent: 1 }),
  });
  const auditPath = recipeStatePaths({
    recipeId: "v2",
    checkpointPath: fixture.job.basePaths.checkpointPath,
    auditPath: fixture.job.basePaths.auditPath,
  }).auditPath;
  assert.equal(fs.existsSync(auditPath), false);
  assert.equal(fixture.context().summary.alreadyPresent, 1);
});

test("reconciles mixed generated, collision, initial HEAD, and unsupported outcomes", () => {
  const fixture = makeFixture({
    previousGenerated: true,
    generated: true,
    batchLimit: 4,
    sliceSummary: summary("completed", {
      examined: 4,
      generated: 1,
      alreadyPresent: 2,
      unsupported: 1,
    }),
  });
  const auditPath = recipeStatePaths({
    recipeId: "v2",
    checkpointPath: fixture.job.basePaths.checkpointPath,
    auditPath: fixture.job.basePaths.auditPath,
  }).auditPath;
  makeAuditPair(fixture.job, auditPath, "c".repeat(32), "not-generated");

  const result = fixture.context();
  assert.equal(result.summary.generated, 1);
  assert.equal(result.summary.alreadyPresent, 2);
  assert.equal(result.summary.unsupported, 1);
  assert.equal(result.summary.examined, 4);
});

test("fails closed on no cursor progress, generated-count mismatch, and pending intent", () => {
  const noProgress = makeFixture({
    currentCursor: "photos/2026/a.jpg",
    sliceSummary: summary("completed", { examined: 1, unsupported: 1 }),
  });
  assert.throws(() => noProgress.context(), { code: "summary-mismatch" });

  const wrongCount = makeFixture({
    generated: true,
    sliceSummary: summary("completed", { examined: 1, alreadyPresent: 1 }),
  });
  assert.throws(() => wrongCount.context(), { code: "summary-mismatch" });

  const missingAlreadyPresentCount = makeFixture({
    generated: true,
    auditOutcome: "not-generated",
    sliceSummary: summary("completed", { examined: 1, unsupported: 1 }),
  });
  assert.throws(() => missingAlreadyPresentCount.context(), { code: "summary-mismatch" });

  const extraOutcomeRecords = makeFixture({
    sliceSummary: summary("completed", { examined: 2, alreadyPresent: 1, unsupported: 1 }),
  });
  const extraAuditPath = recipeStatePaths({
    recipeId: "v2",
    checkpointPath: extraOutcomeRecords.job.basePaths.checkpointPath,
    auditPath: extraOutcomeRecords.job.basePaths.auditPath,
  }).auditPath;
  makeAuditPair(extraOutcomeRecords.job, extraAuditPath, "d".repeat(32), "not-generated");
  makeAuditPair(extraOutcomeRecords.job, extraAuditPath, "e".repeat(32), "not-generated");
  assert.throws(() => extraOutcomeRecords.context(), { code: "summary-mismatch" });

  const pending = makeFixture({
    currentCursor: "photos/2026/b.jpg",
    sliceSummary: summary("completed", { examined: 1, generated: 1 }),
  });
  const paths = recipeStatePaths({
    recipeId: "v2",
    checkpointPath: pending.job.basePaths.checkpointPath,
    auditPath: pending.job.basePaths.auditPath,
  });
  const derivedKey = createThumbnailKey({
    sourceRegion: source.region,
    sourceBucket: source.bucket,
    completeSourceKey: "photos/2026/pending.jpg",
    normalizedETag: "etag",
    formatVersion: "v2",
  });
  appendAuditRecord(paths.auditPath, {
    version: 3,
    recipeId: "v2",
    scopeId: pending.job.scopeId,
    timestamp: new Date().toISOString(),
    type: "write-intent",
    eventId: "c".repeat(32),
    derivedKey,
  }, { assertPrivatePath: () => {}, syncDirectory: () => {} });
  assert.throws(() => pending.context(), { code: "unknown-write-outcome" });

  const unknownOutcome = makeFixture({
    sliceSummary: summary("completed", { examined: 1, alreadyPresent: 1 }),
  });
  const unknownAuditPath = recipeStatePaths({
    recipeId: "v2",
    checkpointPath: unknownOutcome.job.basePaths.checkpointPath,
    auditPath: unknownOutcome.job.basePaths.auditPath,
  }).auditPath;
  makeAuditPair(unknownOutcome.job, unknownAuditPath, "f".repeat(32), "unknown");
  assert.throws(() => unknownOutcome.context(), { code: "unknown-write-outcome" });
});

test("rejects a held writer lock and credential-free local validation stays offline", async () => {
  const fixture = makeFixture({
    sliceSummary: summary("completed", { examined: 1, unsupported: 1 }),
  });
  fs.writeFileSync(fixture.input.lockPath, "active");
  assert.throws(() => fixture.context(), { code: "writer-lock-conflict" });
  fs.unlinkSync(fixture.input.lockPath);

  const output = [];
  const code = await main([
    "--plan", fixture.planPath,
    "--job-index", "1",
    "--slice-summary-json", JSON.stringify(fixture.input.sliceSummary),
  ], {
    env: localEnv(),
    stateRoot: fixture.stateRoot,
    validatePlanFile,
    validatePaths,
    lockPath: fixture.input.lockPath,
    assertPrivatePathImpl: () => {},
    write: (line) => output.push(line),
  });
  assert.equal(code, 0, output[0]);
  assert.deepEqual(JSON.parse(output[0]), { category: "validated", jobIndex: 1 });
  assert.equal(output.join("").includes("local-profile-is-not-used"), false);
  assert.equal(output.join("").includes(fixture.planPath), false);
});

test("accepts only a first-slice campaign progress summary for the selected job", () => {
  const fixture = makeFixture({
    sliceSummary: {
      type: "progress",
      jobIndex: 1,
      slice: 1,
      category: "completed",
      examined: 1,
      generated: 0,
      alreadyPresent: 0,
      unsupported: 1,
      oversize: 0,
      failed: 0,
    },
  });
  assert.equal(fixture.context().summary.unsupported, 1);
  fixture.input.sliceSummary.slice = 2;
  assert.throws(() => fixture.context(), { code: "summary-mismatch" });
});

test("creates, verifies, and detects alteration of an independent immutable snapshot", () => {
  const fixture = makeFixture({
    generated: true,
    sliceSummary: summary("completed", { examined: 1, generated: 1 }),
  });
  const context = fixture.context();
  createIndependentSnapshot(context, fixture.snapshotPath, fixture.snapshotOptions);
  const manifest = verifySnapshotBundle({
    snapshotPath: fixture.snapshotPath,
    stateRoot: fixture.stateRoot,
    assertPrivatePathImpl: () => {},
    statImpl: fixture.snapshotOptions.statImpl,
  });
  verifySnapshotMatchesState(manifest, context, { assertPrivatePathImpl: () => {} });

  const planCopy = path.join(fixture.snapshotPath, "plan.json");
  fs.chmodSync(planCopy, 0o600);
  fs.appendFileSync(planCopy, " ");
  assert.throws(() => verifySnapshotBundle({
    snapshotPath: fixture.snapshotPath,
    stateRoot: fixture.stateRoot,
    assertPrivatePathImpl: () => {},
    statImpl: fixture.snapshotOptions.statImpl,
  }), { code: "snapshot-invalid" });
});

test("recovery CLI requires a verified bundle and a separate paired-refresh confirmation", async () => {
  const fixture = makeFixture({
    generated: true,
    sliceSummary: summary("completed", { examined: 1, generated: 1 }),
  });
  const commonArgs = [
    "--plan", fixture.planPath,
    "--job-index", "1",
    "--slice-summary-json", JSON.stringify(fixture.input.sliceSummary),
  ];
  const commonOptions = {
    env: localEnv(),
    stateRoot: fixture.stateRoot,
    validatePlanFile,
    validatePaths,
    assertPrivatePathImpl: () => {},
    lockPath: fixture.input.lockPath,
    acquireLock: () => ({ mockLock: true }),
    releaseLock: () => {},
    statImpl: fixture.snapshotOptions.statImpl,
    syncDirectoryImpl: () => {},
    snapshotOptions: fixture.snapshotOptions,
    refreshOptions: { syncDirectoryImpl: () => {} },
  };
  const output = [];
  const snapshotCode = await main([
    ...commonArgs,
    "--create-snapshot",
    "--snapshot-path", fixture.snapshotPath,
  ], {
    ...commonOptions,
    write: (line) => output.push(line),
  });
  assert.equal(snapshotCode, 0, output[0]);
  assert.deepEqual(JSON.parse(output[0]), { category: "snapshot-created", jobIndex: 1 });

  const refreshCode = await main([
    ...commonArgs,
    "--refresh-backups",
    "--confirm-prd-recovery-backup-refresh",
    "--snapshot-path", fixture.snapshotPath,
  ], {
    ...commonOptions,
    write: (line) => output.push(line),
  });
  assert.equal(refreshCode, 0, output[1]);
  assert.deepEqual(JSON.parse(output[1]), {
    category: "recovery-boundary-ready",
    jobIndex: 1,
  });
  assert.throws(() => fs.lstatSync(fixture.input.lockPath), { code: "ENOENT" });
  assert.equal(output.join("").includes(fixture.snapshotPath), false);
  verifyBackupPair(fixture.job, { assertPrivatePathImpl: () => {} });
});

test("recovery CLI completes a real writer-lock lifecycle", async () => {
  const fixture = makeFixture({
    generated: true,
    sliceSummary: summary("completed", { examined: 1, generated: 1 }),
  });
  let lock;
  const output = [];
  try {
    const code = await main([
      "--plan", fixture.planPath,
      "--job-index", "1",
      "--slice-summary-json", JSON.stringify(fixture.input.sliceSummary),
      "--create-snapshot",
      "--snapshot-path", fixture.snapshotPath,
    ], {
      env: localEnv(),
      stateRoot: fixture.stateRoot,
      validatePlanFile,
      validatePaths,
      assertPrivatePathImpl: () => {},
      lockPath: fixture.input.lockPath,
      acquireLock: () => {
        lock = acquireWriterLock({
          lockPath: fixture.input.lockPath,
          syncDirectoryImpl: () => {},
          assertPrivatePathImpl: () => {},
        });
        return lock;
      },
      statImpl: fixture.snapshotOptions.statImpl,
      syncDirectoryImpl: () => {},
      snapshotOptions: fixture.snapshotOptions,
      write: (line) => output.push(line),
    });

    let descriptorOpen = true;
    try {
      fs.fstatSync(lock.descriptor);
    } catch (error) {
      if (error.code !== "EBADF") throw error;
      descriptorOpen = false;
    }
    let lockMetadata;
    try {
      const metadata = fs.lstatSync(lock.path);
      lockMetadata = {
        present: true,
        regular: metadata.isFile(),
        identityMatches: metadata.dev === lock.dev && metadata.ino === lock.ino,
        tokenMatches: fs.readFileSync(lock.path, "utf8") === lock.token,
      };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      lockMetadata = { present: false };
    }
    assert.equal(code, 0, JSON.stringify({
      cli: output[0],
      releaseExport: typeof require("../src/thumbnail/production-backfill").releaseWriterLock,
      descriptorOpen,
      lock: lockMetadata,
    }));
    assert.deepEqual(JSON.parse(output[0]), {
      category: "snapshot-created",
      jobIndex: 1,
    });
    assert.throws(() => fs.lstatSync(fixture.input.lockPath), { code: "ENOENT" });
  } finally {
    if (lock && !cleanupCapturedLock(lock)) {
      const index = temporaryRoots.indexOf(fixture.stateRoot);
      if (index >= 0) temporaryRoots.splice(index, 1);
    }
  }
});

test("recovery CLI maps a post-release absence-check error after real release", async () => {
  const fixture = makeFixture({
    generated: true,
    sliceSummary: summary("completed", { examined: 1, generated: 1 }),
  });
  let lockChecks = 0;
  let injectedError;
  const output = [];
  const lstatImpl = (target) => {
    if (target === fixture.input.lockPath) {
      lockChecks += 1;
      if (lockChecks === 2) {
        injectedError = Object.assign(
          new Error("synthetic post-release metadata failure"),
          { code: "EIO", syscall: "lstat" },
        );
        throw injectedError;
      }
    }
    return fs.lstatSync(target);
  };
  const code = await main([
    "--plan", fixture.planPath,
    "--job-index", "1",
    "--slice-summary-json", JSON.stringify(fixture.input.sliceSummary),
    "--create-snapshot",
    "--snapshot-path", fixture.snapshotPath,
  ], {
    env: localEnv(),
    stateRoot: fixture.stateRoot,
    validatePlanFile,
    validatePaths,
    assertPrivatePathImpl: () => {},
    lockPath: fixture.input.lockPath,
    acquireLock: () => acquireWriterLock({
      lockPath: fixture.input.lockPath,
      syncDirectoryImpl: () => {},
      assertPrivatePathImpl: () => {},
    }),
    lstatImpl,
    statImpl: fixture.snapshotOptions.statImpl,
    syncDirectoryImpl: () => {},
    snapshotOptions: fixture.snapshotOptions,
    write: (line) => output.push(line),
  });

  assert.equal(code, 1);
  assert.deepEqual(JSON.parse(output[0]), {
    category: "failed",
    code: "writer-lock-conflict",
  });
  assert.equal(lockChecks, 2);
  assert.equal(injectedError.code, "EIO");
  assert.equal(injectedError.syscall, "lstat");
  assert.throws(() => fs.lstatSync(fixture.input.lockPath), { code: "ENOENT" });
});

test("requires a separate-volume snapshot and rejects malformed audit or private state", () => {
  const noSnapshot = makeFixture({
    generated: true,
    sliceSummary: summary("completed", { examined: 1, generated: 1 }),
  });
  assert.throws(() => verifySnapshotBundle({
    snapshotPath: noSnapshot.snapshotPath,
    stateRoot: noSnapshot.stateRoot,
    assertPrivatePathImpl: () => {},
    statImpl: noSnapshot.snapshotOptions.statImpl,
  }), { code: "snapshot-invalid" });
  assert.throws(() => createIndependentSnapshot(
    noSnapshot.context(),
    noSnapshot.snapshotPath,
    { ...noSnapshot.snapshotOptions, statImpl: fs.statSync },
  ), { code: "snapshot-not-independent" });

  const malformed = makeFixture({
    generated: true,
    sliceSummary: summary("completed", { examined: 1, generated: 1 }),
  });
  fs.writeFileSync(malformed.job.paths.auditPath, "{", { mode: 0o600 });
  assert.throws(() => malformed.context(), { code: "invalid-state" });

  const privateFailure = makeFixture({
    generated: true,
    sliceSummary: summary("completed", { examined: 1, generated: 1 }),
  });
  assert.throws(() => validateSnapshotInput({
    ...privateFailure.input,
    assertPrivatePathImpl: (target) => {
      if (target === privateFailure.job.paths.checkpointPath) throw new Error("not-private");
    },
  }), { code: "invalid-state" });
});

test("refreshes paired backups only after snapshot verification and preserves the snapshot", () => {
  const fixture = makeFixture({
    generated: true,
    sliceSummary: summary("completed", { examined: 1, generated: 1 }),
  });
  const context = fixture.context();
  createIndependentSnapshot(context, fixture.snapshotPath, fixture.snapshotOptions);
  const manifest = verifySnapshotBundle({
    snapshotPath: fixture.snapshotPath,
    stateRoot: fixture.stateRoot,
    assertPrivatePathImpl: () => {},
    statImpl: fixture.snapshotOptions.statImpl,
  });
  verifySnapshotMatchesState(manifest, context, { assertPrivatePathImpl: () => {} });

  refreshBackupPair(context, {
    assertPrivatePathImpl: () => {},
    syncDirectoryImpl: () => {},
  });
  verifyBackupPair(context.job, { assertPrivatePathImpl: () => {} });
  verifySnapshotBundle({
    snapshotPath: fixture.snapshotPath,
    stateRoot: fixture.stateRoot,
    assertPrivatePathImpl: () => {},
    statImpl: fixture.snapshotOptions.statImpl,
  });
  assert.throws(() => verifySnapshotMatchesState(manifest, context, {
    assertPrivatePathImpl: () => {},
  }), { code: "snapshot-mismatch" });
});

test("an fsync failure stops before any paired backup is renamed", () => {
  const fixture = makeFixture({
    generated: true,
    sliceSummary: summary("completed", { examined: 1, generated: 1 }),
  });
  const context = fixture.context();
  const previousBackup = fs.readFileSync(fixture.job.backupPaths.checkpointPath);
  assert.throws(() => refreshBackupPair(context, {
    assertPrivatePathImpl: () => {},
    syncDirectoryImpl: () => { throw new Error("synthetic-fsync-failure"); },
  }), { code: "backup-refresh-failed" });
  assert.deepEqual(fs.readFileSync(fixture.job.backupPaths.checkpointPath), previousBackup);
  assert.throws(() => refreshBackupPair(context, {
    assertPrivatePathImpl: () => {},
    syncDirectoryImpl: () => {},
  }), { code: "backup-refresh-failed" });
});

test("an interrupted two-file rotation is reported as partial and never repairs itself", () => {
  const fixture = makeFixture({
    generated: true,
    sliceSummary: summary("completed", { examined: 1, generated: 1 }),
  });
  const context = fixture.context();
  createIndependentSnapshot(context, fixture.snapshotPath, fixture.snapshotOptions);
  let renameCalls = 0;
  assert.throws(() => refreshBackupPair(context, {
    assertPrivatePathImpl: () => {},
    syncDirectoryImpl: () => {},
    renameImpl: (sourcePath, targetPath) => {
      renameCalls += 1;
      if (renameCalls === 2) throw new Error("synthetic-rename-failure");
      fs.renameSync(sourcePath, targetPath);
    },
  }), { code: "backup-rotation-partial" });
  assert.equal(renameCalls, 2);
  assert.throws(() => verifyBackupPair(context.job, {
    assertPrivatePathImpl: () => {},
  }), { code: "backup-rotation-partial" });
  assert.equal(verifySnapshotBundle({
    snapshotPath: fixture.snapshotPath,
    stateRoot: fixture.stateRoot,
    assertPrivatePathImpl: () => {},
    statImpl: fixture.snapshotOptions.statImpl,
  }).version, 1);
});

test("rejects hard-linked state files", () => {
  const fixture = makeFixture({
    generated: true,
    sliceSummary: summary("completed", { examined: 1, generated: 1 }),
  });
  fs.unlinkSync(fixture.job.backupPaths.checkpointPath);
  fs.linkSync(fixture.job.paths.checkpointPath, fixture.job.backupPaths.checkpointPath);
  assert.throws(() => fixture.context(), { code: "invalid-plan" });
});

test("rejects missing paired history and an invalid checkpoint version", () => {
  const missingPair = makeFixture({
    previousGenerated: true,
    generated: true,
    sliceSummary: summary("completed", { examined: 1, generated: 1 }),
  });
  fs.unlinkSync(missingPair.job.backupPaths.checkpointPath);
  assert.throws(() => missingPair.context(), { code: "backup-mismatch" });

  const invalidVersion = makeFixture({
    generated: true,
    sliceSummary: summary("completed", { examined: 1, generated: 1 }),
  });
  const checkpoint = JSON.parse(fs.readFileSync(invalidVersion.job.paths.checkpointPath, "utf8"));
  checkpoint.version = 1;
  fs.writeFileSync(
    invalidVersion.job.paths.checkpointPath,
    JSON.stringify(checkpoint),
    { mode: 0o600 },
  );
  assert.throws(() => invalidVersion.context(), { code: "invalid-state" });
});

test("rejects symbolic-linked checkpoint state", { skip: process.platform === "win32" }, () => {
  const fixture = makeFixture({
    generated: true,
    sliceSummary: summary("completed", { examined: 1, generated: 1 }),
  });
  fs.unlinkSync(fixture.job.paths.checkpointPath);
  fs.symlinkSync(fixture.planPath, fixture.job.paths.checkpointPath);
  assert.throws(() => fixture.context(), { code: "invalid-plan" });
});

test("rejects corrupted paired backups and malformed recovery arguments", () => {
  const fixture = makeFixture({
    generated: true,
    sliceSummary: summary("completed", { examined: 1, generated: 1 }),
  });
  fs.writeFileSync(fixture.job.backupPaths.checkpointPath, "not-a-checkpoint", { mode: 0o600 });
  assert.throws(() => fixture.context(), { code: "invalid-state" });

  const output = [];
  return main([
    "--plan", fixture.planPath,
    "--job-index", "1",
    "--slice-summary-json", JSON.stringify(fixture.input.sliceSummary),
    "--refresh-backups",
  ], {
    env: localEnv(),
    stateRoot: fixture.stateRoot,
    validatePlanFile,
    validatePaths,
    write: (line) => output.push(line),
  }).then((code) => {
    assert.equal(code, 1);
    assert.deepEqual(JSON.parse(output[0]), { category: "failed", code: "invalid-arguments" });
    assert.equal(output[0].includes(fixture.planPath), false);
  });
});
