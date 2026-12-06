const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {
  acquireWriterLock,
  assertPrivatePath,
  LOCK_PATH,
  parseAuditRecords,
  processingFingerprint,
  readCheckpoint,
  recipeStatePaths,
  releaseWriterLock,
  syncDirectory,
  validatePrivateFilePath,
  validateStatePaths,
} = require("./production-backfill");
const {
  COUNT_FIELDS,
  parseSliceSummary,
  validateCampaignPlan,
} = require("./production-backfill-campaign");

const SNAPSHOT_VERSION = 1;
const SNAPSHOT_FILES = Object.freeze({
  plan: "plan.json",
  checkpoint: "checkpoint.json",
  audit: "audit.jsonl",
  checkpointBackup: "checkpoint-backup.json",
  auditBackup: "audit-backup.jsonl",
});
const SNAPSHOT_MANIFEST = "manifest.json";
const SAFE_ERRORS = new Set([
  "invalid-arguments",
  "invalid-plan",
  "invalid-state",
  "unknown-write-outcome",
  "summary-mismatch",
  "backup-mismatch",
  "writer-lock-conflict",
  "snapshot-path-invalid",
  "snapshot-not-independent",
  "snapshot-exists",
  "snapshot-invalid",
  "snapshot-mismatch",
  "snapshot-create-failed",
  "backup-refresh-failed",
  "backup-rotation-partial",
]);

const recoveryError = (code) => {
  const error = new Error(code);
  error.code = code;
  return error;
};

const pathKey = (target) => process.platform === "win32"
  ? path.resolve(target).toLowerCase()
  : path.resolve(target);

const isContainedPath = (root, candidate) => {
  const relative = path.relative(root, candidate);
  return relative === ""
    || (
      relative !== ".."
      && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative)
    );
};

const statPrivateFile = (
  target,
  {
    lstatImpl = fs.lstatSync,
    assertPrivatePathImpl = assertPrivatePath,
    optional = false,
  } = {},
) => {
  let metadata;
  try {
    metadata = lstatImpl(target);
  } catch (error) {
    if (optional && error.code === "ENOENT") return null;
    throw recoveryError("invalid-state");
  }
  if (
    metadata.isSymbolicLink()
    || !metadata.isFile()
    || metadata.nlink !== 1
  ) {
    throw recoveryError("invalid-state");
  }
  try {
    assertPrivatePathImpl(target, metadata);
  } catch {
    throw recoveryError("invalid-state");
  }
  return metadata;
};

const openPrivateFile = (
  target,
  {
    openImpl = fs.openSync,
    fstatImpl = fs.fstatSync,
    lstatImpl = fs.lstatSync,
    assertPrivatePathImpl = assertPrivatePath,
  } = {},
) => {
  let descriptor;
  try {
    descriptor = openImpl(
      target,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
    );
    const opened = fstatImpl(descriptor);
    const current = lstatImpl(target);
    if (
      current.isSymbolicLink()
      || !opened.isFile()
      || opened.dev !== current.dev
      || opened.ino !== current.ino
      || opened.nlink !== 1
    ) {
      throw recoveryError("invalid-state");
    }
    assertPrivatePathImpl(target, opened);
    return { descriptor, metadata: opened };
  } catch (error) {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch {}
    }
    if (error.code === "invalid-state") throw error;
    throw recoveryError("invalid-state");
  }
};

const hashPrivateFile = (target, options = {}) => {
  const { descriptor, metadata } = openPrivateFile(target, options);
  const hash = crypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  try {
    while (true) {
      const length = fs.readSync(descriptor, buffer, 0, buffer.length, position);
      if (length === 0) break;
      hash.update(buffer.subarray(0, length));
      position += length;
    }
  } catch {
    throw recoveryError("invalid-state");
  } finally {
    fs.closeSync(descriptor);
  }
  return { size: metadata.size, sha256: hash.digest("hex") };
};

const compareFilePrefix = (currentPath, previousPath, previousSize, options = {}) => {
  const current = openPrivateFile(currentPath, options);
  let previous;
  try {
    previous = openPrivateFile(previousPath, options);
    const bufferA = Buffer.allocUnsafe(64 * 1024);
    const bufferB = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    if (current.metadata.size < previousSize || previous.metadata.size !== previousSize) {
      return false;
    }
    while (position < previousSize) {
      const length = Math.min(bufferA.length, previousSize - position);
      const readA = fs.readSync(current.descriptor, bufferA, 0, length, position);
      const readB = fs.readSync(previous.descriptor, bufferB, 0, length, position);
      if (
        readA !== length
        || readB !== length
        || !bufferA.subarray(0, length).equals(bufferB.subarray(0, length))
      ) {
        return false;
      }
      position += length;
    }
    return true;
  } catch {
    throw recoveryError("invalid-state");
  } finally {
    fs.closeSync(current.descriptor);
    if (previous) fs.closeSync(previous.descriptor);
  }
};

const makeFileManifestEntry = (target, options = {}) => {
  const metadata = statPrivateFile(target, { ...options, optional: true });
  if (!metadata) return { present: false, size: null, sha256: null };
  return { present: true, ...hashPrivateFile(target, options) };
};

const sourceFilesFor = (campaign, job) => ({
  [SNAPSHOT_FILES.plan]: campaign.planPath,
  [SNAPSHOT_FILES.checkpoint]: job.paths.checkpointPath,
  [SNAPSHOT_FILES.audit]: job.paths.auditPath,
  [SNAPSHOT_FILES.checkpointBackup]: job.backupPaths.checkpointPath,
  [SNAPSHOT_FILES.auditBackup]: job.backupPaths.auditPath,
});

const captureFileManifest = (campaign, job, options = {}) => Object.fromEntries(
  Object.entries(sourceFilesFor(campaign, job)).map(([name, target]) => [
    name,
    makeFileManifestEntry(target, options),
  ]),
);

const countOutcome = (audit, outcome) => [...audit.intents.values()]
  .filter((intent) => intent.outcome === outcome)
  .length;

const parseRecoverySliceSummary = (value, maxObjects, jobIndex) => {
  let summaryValue = value;
  if (typeof value === "string") {
    try {
      summaryValue = JSON.parse(value);
    } catch {
      throw recoveryError("summary-mismatch");
    }
  }
  if (
    summaryValue
    && typeof summaryValue === "object"
    && !Array.isArray(summaryValue)
    && summaryValue.type === "progress"
  ) {
    const expectedKeys = ["type", "jobIndex", "slice", "category", ...COUNT_FIELDS].sort();
    if (
      Object.keys(summaryValue).sort().join(",") !== expectedKeys.join(",")
      || summaryValue.jobIndex !== jobIndex
      || summaryValue.slice !== 1
    ) {
      throw recoveryError("summary-mismatch");
    }
    summaryValue = Object.fromEntries(
      ["category", ...COUNT_FIELDS].map((key) => [key, summaryValue[key]]),
    );
  }
  try {
    return parseSliceSummary(
      [JSON.stringify(summaryValue)],
      maxObjects,
    );
  } catch {
    throw recoveryError("summary-mismatch");
  }
};

const assertResolvedAudit = (audit) => {
  if ([...audit.intents.values()].some((intent) =>
    intent.outcome === null || intent.outcome === "unknown")) {
    throw recoveryError("unknown-write-outcome");
  }
};

const readAudit = (target, job, options = {}) => {
  try {
    return parseAuditRecords(
      target,
      job.scopeId,
      options.assertPrivatePathImpl,
      "v2",
    );
  } catch (error) {
    if (error.message === "unknown-write-outcome") {
      throw recoveryError("unknown-write-outcome");
    }
    throw recoveryError("invalid-state");
  }
};

const readCheckpointCursor = (target, job, options = {}) => {
  try {
    return readCheckpoint(target, job.scope, options.assertPrivatePathImpl, "v2")
      .lastCompletedKey;
  } catch {
    throw recoveryError("invalid-state");
  }
};

const cursorAdvanced = (previous, current) =>
  typeof current === "string"
  && (
    previous === null
    || Buffer.compare(Buffer.from(current, "utf8"), Buffer.from(previous, "utf8")) > 0
  );

const verifyLockAbsent = (lockPath, lstatImpl = fs.lstatSync) => {
  try {
    lstatImpl(lockPath);
    throw recoveryError("writer-lock-conflict");
  } catch (error) {
    if (error.code === "writer-lock-conflict") throw error;
    if (error.code !== "ENOENT") throw recoveryError("writer-lock-conflict");
  }
};

const validateSnapshotInput = ({
  plan,
  planPath,
  jobIndex,
  sliceSummary,
  env = process.env,
  stateRoot = path.join(path.sep, "state"),
  validatePlanFile = validatePrivateFilePath,
  validatePaths = validateStatePaths,
  lstatImpl = fs.lstatSync,
  readFileImpl = fs.readFileSync,
  assertPrivatePathImpl,
  lockPath = LOCK_PATH,
  checkLock = true,
} = {}) => {
  let campaign;
  try {
    campaign = validateCampaignPlan({
      plan,
      planPath,
      env,
      stateRoot,
      localOnly: true,
      verifyBackups: false,
      validatePlanFile,
      validatePaths,
      lstatImpl,
      readFileImpl,
    });
  } catch {
    throw recoveryError("invalid-plan");
  }
  if (!Number.isSafeInteger(jobIndex) || jobIndex < 1 || jobIndex > campaign.jobs.length) {
    throw recoveryError("invalid-plan");
  }
  const job = campaign.jobs[jobIndex - 1];
  const expectedPaths = recipeStatePaths({ recipeId: "v2", ...job.basePaths });
  const expectedBackupPaths = recipeStatePaths({
    recipeId: "v2",
    ...job.backupBasePaths,
  });
  if (
    job.scopeId !== processingFingerprint(job.scope, "v2")
    || pathKey(expectedPaths.checkpointPath) !== pathKey(job.paths.checkpointPath)
    || pathKey(expectedPaths.auditPath) !== pathKey(job.paths.auditPath)
    || pathKey(expectedBackupPaths.checkpointPath) !== pathKey(job.backupPaths.checkpointPath)
    || pathKey(expectedBackupPaths.auditPath) !== pathKey(job.backupPaths.auditPath)
  ) {
    throw recoveryError("invalid-plan");
  }
  if (checkLock) verifyLockAbsent(lockPath, lstatImpl);

  const summary = parseRecoverySliceSummary(sliceSummary, job.batchLimit, jobIndex);
  if (
    !["completed", "paused-cap"].includes(summary.category)
    || summary.failed !== 0
    || (summary.category === "paused-cap" && summary.examined === 0)
  ) {
    throw recoveryError("summary-mismatch");
  }

  const checkpointBackup = statPrivateFile(job.backupPaths.checkpointPath, {
    lstatImpl,
    assertPrivatePathImpl,
    optional: true,
  });
  const auditBackup = statPrivateFile(job.backupPaths.auditPath, {
    lstatImpl,
    assertPrivatePathImpl,
    optional: true,
  });
  if (auditBackup && !checkpointBackup) throw recoveryError("backup-mismatch");

  const previousCursor = checkpointBackup
    ? readCheckpointCursor(job.backupPaths.checkpointPath, job, { assertPrivatePathImpl })
    : null;
  statPrivateFile(job.paths.checkpointPath, {
    lstatImpl,
    assertPrivatePathImpl,
    optional: false,
  });
  const currentCursor = readCheckpointCursor(job.paths.checkpointPath, job, {
    assertPrivatePathImpl,
  });
  const previousAuditSummary = (() => {
    const audit = readAudit(job.backupPaths.auditPath, job, { assertPrivatePathImpl });
    assertResolvedAudit(audit);
    return {
      generated: countOutcome(audit, "generated"),
      notGenerated: countOutcome(audit, "not-generated"),
      records: audit.records.length,
    };
  })();
  const currentAudit = readAudit(job.paths.auditPath, job, { assertPrivatePathImpl });
  assertResolvedAudit(currentAudit);

  const previousAuditStat = auditBackup;
  const currentAuditStat = statPrivateFile(job.paths.auditPath, {
    lstatImpl,
    assertPrivatePathImpl,
    optional: true,
  });
  if (previousAuditStat) {
    if (
      !currentAuditStat
      || !compareFilePrefix(
        job.paths.auditPath,
        job.backupPaths.auditPath,
        previousAuditStat.size,
        { lstatImpl, assertPrivatePathImpl },
      )
    ) {
      throw recoveryError("backup-mismatch");
    }
  }

  const generatedDelta = countOutcome(currentAudit, "generated") - previousAuditSummary.generated;
  const notGeneratedDelta = countOutcome(currentAudit, "not-generated")
    - previousAuditSummary.notGenerated;
  const auditRecordDelta = currentAudit.records.length - previousAuditSummary.records;
  if (
    generatedDelta < 0
    || notGeneratedDelta < 0
    || generatedDelta !== summary.generated
    || notGeneratedDelta > summary.alreadyPresent
    || auditRecordDelta !== (generatedDelta + notGeneratedDelta) * 2
    || (
      !previousAuditStat
      && summary.generated === 0
      && notGeneratedDelta === 0
      && currentAuditStat
    )
  ) {
    throw recoveryError("summary-mismatch");
  }
  if (
    (summary.examined > 0 && !cursorAdvanced(previousCursor, currentCursor))
    || (
      summary.examined === 0
      && (
        summary.category !== "completed"
        || currentCursor !== previousCursor
      )
    )
  ) {
    throw recoveryError("summary-mismatch");
  }

  return {
    campaign,
    job,
    jobIndex,
    summary,
    previousCursor,
    currentCursor,
  };
};

const validateSnapshotDirectory = ({
  snapshotPath,
  stateRoot,
  create = false,
  assertPrivatePathImpl = assertPrivatePath,
  statImpl = fs.statSync,
  lstatImpl = fs.lstatSync,
} = {}) => {
  if (typeof snapshotPath !== "string" || !path.isAbsolute(snapshotPath)) {
    throw recoveryError("snapshot-path-invalid");
  }
  const target = path.resolve(snapshotPath);
  const parent = path.dirname(target);
  let realParent;
  let root;
  let parentStat;
  let rootStat;
  try {
    realParent = fs.realpathSync(parent);
    root = fs.realpathSync(stateRoot);
    parentStat = statImpl(realParent);
    rootStat = statImpl(root);
  } catch {
    throw recoveryError("snapshot-path-invalid");
  }
  if (
    pathKey(parent) !== pathKey(realParent)
    || isContainedPath(root, target)
    || isContainedPath(path.resolve(__dirname, "..", ".."), target)
  ) {
    throw recoveryError("snapshot-path-invalid");
  }
  try {
    assertPrivatePathImpl(realParent, parentStat, true);
  } catch {
    throw recoveryError("snapshot-path-invalid");
  }
  if (parentStat.dev === rootStat.dev) {
    throw recoveryError("snapshot-not-independent");
  }
  try {
    const metadata = lstatImpl(target);
    if (create || metadata.isSymbolicLink() || !metadata.isDirectory()) {
      throw recoveryError(create ? "snapshot-exists" : "snapshot-invalid");
    }
    if (statImpl(target).dev === rootStat.dev) {
      throw recoveryError("snapshot-not-independent");
    }
    assertPrivatePathImpl(target, metadata, true);
    if (process.platform !== "win32" && (metadata.mode & 0o077) !== 0) {
      throw recoveryError("snapshot-invalid");
    }
    return target;
  } catch (error) {
    if (error.code === "snapshot-exists" || error.code === "snapshot-invalid") throw error;
    if (error.code === "ENOENT" && create) return target;
    if (error.code === "ENOENT") throw recoveryError("snapshot-invalid");
    throw recoveryError("snapshot-path-invalid");
  }
};

const isReadOnlyPrivate = (metadata) =>
  process.platform === "win32" || (metadata.mode & 0o222) === 0;

const verifySnapshotBundle = ({
  snapshotPath,
  stateRoot,
  assertPrivatePathImpl = assertPrivatePath,
  lstatImpl = fs.lstatSync,
  statImpl = fs.statSync,
  readdirImpl = fs.readdirSync,
} = {}) => {
  const root = validateSnapshotDirectory({
    snapshotPath,
    stateRoot,
    assertPrivatePathImpl,
    lstatImpl,
    statImpl,
  });
  let entries;
  try {
    entries = readdirImpl(root).sort();
  } catch {
    throw recoveryError("snapshot-invalid");
  }
  let manifest;
  try {
    const manifestPath = path.join(root, SNAPSHOT_MANIFEST);
    const manifestStat = statPrivateFile(manifestPath, { lstatImpl, assertPrivatePathImpl });
    if (!isReadOnlyPrivate(manifestStat)) throw recoveryError("snapshot-invalid");
    const { descriptor } = openPrivateFile(manifestPath, { lstatImpl, assertPrivatePathImpl });
    try {
      manifest = JSON.parse(fs.readFileSync(descriptor, "utf8"));
    } finally {
      fs.closeSync(descriptor);
    }
  } catch (error) {
    if (error.code === "snapshot-invalid") throw error;
    throw recoveryError("snapshot-invalid");
  }
  const expectedNames = [
    SNAPSHOT_MANIFEST,
    ...Object.values(SNAPSHOT_FILES).filter((name) =>
      manifest?.files?.[name]?.present === true),
  ].sort();
  if (
    !manifest
    || typeof manifest !== "object"
    || Array.isArray(manifest)
    || Object.keys(manifest).sort().join(",") !== "createdAt,files,version"
    || manifest.version !== SNAPSHOT_VERSION
    || typeof manifest.createdAt !== "string"
    || !Number.isFinite(Date.parse(manifest.createdAt))
    || new Date(manifest.createdAt).toISOString() !== manifest.createdAt
    || !manifest.files
    || typeof manifest.files !== "object"
    || Array.isArray(manifest.files)
    || Object.keys(manifest.files).sort().join(",") !== Object.values(SNAPSHOT_FILES).sort().join(",")
    || entries.join("\n") !== expectedNames.join("\n")
  ) {
    throw recoveryError("snapshot-invalid");
  }
  for (const name of Object.values(SNAPSHOT_FILES)) {
    const entry = manifest.files[name];
    if (
      !entry
      || typeof entry !== "object"
      || Array.isArray(entry)
      || Object.keys(entry).sort().join(",") !== "present,sha256,size"
      || typeof entry.present !== "boolean"
    ) {
      throw recoveryError("snapshot-invalid");
    }
    const payloadPath = path.join(root, name);
    if (!entry.present) {
      if (entry.sha256 !== null || entry.size !== null) throw recoveryError("snapshot-invalid");
      try {
        lstatImpl(payloadPath);
        throw recoveryError("snapshot-invalid");
      } catch (error) {
        if (error.code !== "ENOENT" && error.code !== "snapshot-invalid") {
          throw recoveryError("snapshot-invalid");
        }
        if (error.code === "snapshot-invalid") throw error;
      }
      continue;
    }
    if (
      !Number.isSafeInteger(entry.size)
      || entry.size < 0
      || typeof entry.sha256 !== "string"
      || !/^[a-f0-9]{64}$/.test(entry.sha256)
    ) {
      throw recoveryError("snapshot-invalid");
    }
    const metadata = statPrivateFile(payloadPath, { lstatImpl, assertPrivatePathImpl });
    if (!isReadOnlyPrivate(metadata)) throw recoveryError("snapshot-invalid");
    const actual = hashPrivateFile(payloadPath, { lstatImpl, assertPrivatePathImpl });
    if (actual.size !== entry.size || actual.sha256 !== entry.sha256) {
      throw recoveryError("snapshot-invalid");
    }
  }
  const rootMetadata = lstatImpl(root);
  if (!isReadOnlyPrivate(rootMetadata)) throw recoveryError("snapshot-invalid");
  return manifest;
};

const verifySnapshotMatchesState = (manifest, context, options = {}) => {
  const actual = captureFileManifest(context.campaign, context.job, options);
  for (const name of Object.values(SNAPSHOT_FILES)) {
    const expected = manifest.files[name];
    const observed = actual[name];
    if (
      expected.present !== observed.present
      || expected.size !== observed.size
      || expected.sha256 !== observed.sha256
    ) {
      throw recoveryError("snapshot-mismatch");
    }
  }
};

const writeAll = (descriptor, buffer, writeImpl = fs.writeSync) => {
  let offset = 0;
  while (offset < buffer.length) {
    const written = writeImpl(descriptor, buffer, offset, buffer.length - offset);
    if (!Number.isSafeInteger(written) || written <= 0) {
      throw recoveryError("snapshot-create-failed");
    }
    offset += written;
  }
};

const copyPrivateFile = (
  sourcePath,
  destinationPath,
  {
    assertPrivatePathImpl = assertPrivatePath,
    openImpl = fs.openSync,
    fstatImpl = fs.fstatSync,
    lstatImpl = fs.lstatSync,
    writeImpl = fs.writeSync,
    fsyncImpl = fs.fsyncSync,
    closeImpl = fs.closeSync,
    chmodImpl = fs.fchmodSync,
    readImpl = fs.readSync,
    finalMode = 0o400,
  } = {},
) => {
  const source = openPrivateFile(sourcePath, { openImpl, fstatImpl, lstatImpl, assertPrivatePathImpl });
  let output;
  try {
    output = openImpl(destinationPath, "wx", 0o600);
    const outputStat = fstatImpl(output);
    if (
      !outputStat.isFile()
      || outputStat.nlink !== 1
      || (typeof process.getuid === "function" && outputStat.uid !== process.getuid())
    ) {
      throw recoveryError("snapshot-create-failed");
    }
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    while (position < source.metadata.size) {
      const length = readImpl(
        source.descriptor,
        buffer,
        0,
        Math.min(buffer.length, source.metadata.size - position),
        position,
      );
      if (length <= 0) throw recoveryError("snapshot-create-failed");
      writeAll(output, buffer.subarray(0, length), writeImpl);
      position += length;
    }
    fsyncImpl(output);
    chmodImpl(output, finalMode);
    fsyncImpl(output);
  } catch (error) {
    if (error.code === "snapshot-create-failed") throw error;
    throw recoveryError("snapshot-create-failed");
  } finally {
    if (output !== undefined) closeImpl(output);
    closeImpl(source.descriptor);
  }
};

const writeSnapshotFile = (
  target,
  contents,
  {
    openImpl = fs.openSync,
    writeImpl = fs.writeSync,
    fsyncImpl = fs.fsyncSync,
    closeImpl = fs.closeSync,
    chmodImpl = fs.fchmodSync,
  } = {},
) => {
  let descriptor;
  try {
    descriptor = openImpl(target, "wx", 0o600);
    writeAll(descriptor, Buffer.from(contents, "utf8"), writeImpl);
    fsyncImpl(descriptor);
    chmodImpl(descriptor, 0o400);
    fsyncImpl(descriptor);
  } catch {
    throw recoveryError("snapshot-create-failed");
  } finally {
    if (descriptor !== undefined) closeImpl(descriptor);
  }
};

const createIndependentSnapshot = (
  context,
  snapshotPath,
  {
    stateRoot = path.join(path.sep, "state"),
    assertPrivatePathImpl = assertPrivatePath,
    statImpl = fs.statSync,
    lstatImpl = fs.lstatSync,
    mkdirImpl = fs.mkdirSync,
    chmodImpl = fs.chmodSync,
    syncDirectoryImpl = syncDirectory,
    fileOptions = {},
  } = {},
) => {
  const target = validateSnapshotDirectory({
    snapshotPath,
    stateRoot,
    create: true,
    assertPrivatePathImpl,
    statImpl,
    lstatImpl,
  });
  try {
    mkdirImpl(target, { mode: 0o700 });
    assertPrivatePathImpl(target, lstatImpl(target), true);
    syncDirectoryImpl(path.dirname(target));
    const fileManifest = captureFileManifest(context.campaign, context.job, {
      lstatImpl,
      assertPrivatePathImpl,
    });
    const sources = sourceFilesFor(context.campaign, context.job);
    for (const [name, sourcePath] of Object.entries(sources)) {
      if (fileManifest[name].present) {
        copyPrivateFile(sourcePath, path.join(target, name), {
          assertPrivatePathImpl,
          lstatImpl,
          ...fileOptions,
        });
        syncDirectoryImpl(target);
      }
    }
    const manifest = {
      version: SNAPSHOT_VERSION,
      createdAt: new Date().toISOString(),
      files: fileManifest,
    };
    writeSnapshotFile(path.join(target, SNAPSHOT_MANIFEST), JSON.stringify(manifest), fileOptions);
    syncDirectoryImpl(target);
    chmodImpl(target, 0o500);
    syncDirectoryImpl(target);
    syncDirectoryImpl(path.dirname(target));
    const verified = verifySnapshotBundle({
      snapshotPath: target,
      stateRoot,
      assertPrivatePathImpl,
      lstatImpl,
      statImpl,
    });
    verifySnapshotMatchesState(verified, context, { lstatImpl, assertPrivatePathImpl });
    return target;
  } catch (error) {
    if (error.code && SAFE_ERRORS.has(error.code)) throw error;
    throw recoveryError("snapshot-create-failed");
  }
};

const copyToUniqueStage = (
  sourcePath,
  targetPath,
  {
    assertPrivatePathImpl = assertPrivatePath,
    lstatImpl = fs.lstatSync,
    openImpl = fs.openSync,
    fstatImpl = fs.fstatSync,
    writeImpl = fs.writeSync,
    readImpl = fs.readSync,
    fsyncImpl = fs.fsyncSync,
    closeImpl = fs.closeSync,
    chmodImpl = fs.fchmodSync,
    finalMode = 0o600,
  } = {},
) => {
  const stagePath = `${targetPath}.recovery-${process.pid}-${crypto.randomBytes(12).toString("hex")}`;
  copyPrivateFile(sourcePath, stagePath, {
    assertPrivatePathImpl,
    lstatImpl,
    openImpl,
    fstatImpl,
    writeImpl,
    readImpl,
    fsyncImpl,
    closeImpl,
    chmodImpl,
    finalMode,
  });
  const stageStat = statPrivateFile(stagePath, { lstatImpl, assertPrivatePathImpl });
  if (process.platform !== "win32" && (stageStat.mode & 0o077) !== 0) {
    throw recoveryError("backup-refresh-failed");
  }
  return stagePath;
};

const verifyBackupPair = (job, options = {}) => {
  for (const [primary, backup] of [
    [job.paths.checkpointPath, job.backupPaths.checkpointPath],
    [job.paths.auditPath, job.backupPaths.auditPath],
  ]) {
    const primaryStat = statPrivateFile(primary, { ...options, optional: true });
    const backupStat = statPrivateFile(backup, { ...options, optional: true });
    if (Boolean(primaryStat) !== Boolean(backupStat)) throw recoveryError("backup-rotation-partial");
    if (primaryStat) {
      const primaryHash = hashPrivateFile(primary, options);
      const backupHash = hashPrivateFile(backup, options);
      if (primaryHash.size !== backupHash.size || primaryHash.sha256 !== backupHash.sha256) {
        throw recoveryError("backup-rotation-partial");
      }
    }
  }
};

const verifyPersistedPairState = (job, options = {}) => {
  const checkpoint = statPrivateFile(job.paths.checkpointPath, options);
  if (!checkpoint) throw recoveryError("invalid-state");
  readCheckpointCursor(job.paths.checkpointPath, job, options);
  readCheckpointCursor(job.backupPaths.checkpointPath, job, options);
  const currentAudit = readAudit(job.paths.auditPath, job, options);
  const backupAudit = readAudit(job.backupPaths.auditPath, job, options);
  assertResolvedAudit(currentAudit);
  assertResolvedAudit(backupAudit);
};

const rejectStaleStages = (job, readdirImpl = fs.readdirSync) => {
  for (const target of [job.backupPaths.checkpointPath, job.backupPaths.auditPath]) {
    let entries;
    try {
      entries = readdirImpl(path.dirname(target));
    } catch {
      throw recoveryError("backup-refresh-failed");
    }
    const stagePrefix = `${path.basename(target)}.recovery-`;
    if (entries.some((entry) => entry.startsWith(stagePrefix))) {
      throw recoveryError("backup-refresh-failed");
    }
  }
};

const refreshBackupPair = (
  context,
  {
    assertPrivatePathImpl = assertPrivatePath,
    lstatImpl = fs.lstatSync,
    readdirImpl = fs.readdirSync,
    renameImpl = fs.renameSync,
    syncDirectoryImpl = syncDirectory,
    fileOptions = {},
  } = {},
) => {
  let renamed = 0;
  let renameStarted = false;
  try {
    rejectStaleStages(context.job, readdirImpl);
    for (const [sourcePath, targetPath, optional] of [
      [context.job.paths.checkpointPath, context.job.backupPaths.checkpointPath, false],
      [context.job.paths.auditPath, context.job.backupPaths.auditPath, true],
    ]) {
      const sourceStat = statPrivateFile(sourcePath, {
        lstatImpl,
        assertPrivatePathImpl,
        optional,
      });
      if (!sourceStat) {
        const existingBackup = statPrivateFile(targetPath, {
          lstatImpl,
          assertPrivatePathImpl,
          optional: true,
        });
        if (existingBackup) throw recoveryError("backup-refresh-failed");
        continue;
      }
      statPrivateFile(targetPath, {
        lstatImpl,
        assertPrivatePathImpl,
        optional: true,
      });
      const stagePath = copyToUniqueStage(sourcePath, targetPath, {
        assertPrivatePathImpl,
        lstatImpl,
        ...fileOptions,
      });
      syncDirectoryImpl(path.dirname(stagePath));
      renameStarted = true;
      renameImpl(stagePath, targetPath);
      renamed += 1;
      syncDirectoryImpl(path.dirname(targetPath));
    }
    verifyBackupPair(context.job, { lstatImpl, assertPrivatePathImpl });
  } catch (error) {
    if (error.code === "backup-rotation-partial") throw error;
    throw recoveryError(renamed > 0 || renameStarted
      ? "backup-rotation-partial"
      : "backup-refresh-failed");
  }
};

const parseRecoveryArguments = (args) => {
  const values = new Map();
  const flags = new Set();
  const valueFlags = new Set([
    "--plan",
    "--job-index",
    "--slice-summary-json",
    "--snapshot-path",
  ]);
  const allowedFlags = new Set([
    "--create-snapshot",
    "--validate-snapshot",
    "--refresh-backups",
    "--confirm-prd-recovery-backup-refresh",
  ]);
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (valueFlags.has(argument)) {
      if (
        values.has(argument)
        || typeof args[index + 1] !== "string"
        || args[index + 1].length === 0
      ) {
        throw recoveryError("invalid-arguments");
      }
      values.set(argument, args[++index]);
    } else if (allowedFlags.has(argument)) {
      if (flags.has(argument)) throw recoveryError("invalid-arguments");
      flags.add(argument);
    } else {
      throw recoveryError("invalid-arguments");
    }
  }
  if (
    !values.has("--plan")
    || !values.has("--job-index")
    || !values.has("--slice-summary-json")
    || !/^[1-9]\d*$/.test(values.get("--job-index"))
    || flags.has("--refresh-backups") !== flags.has("--confirm-prd-recovery-backup-refresh")
    || (flags.has("--create-snapshot") && flags.has("--refresh-backups"))
    || (flags.has("--validate-snapshot") && (flags.has("--create-snapshot") || flags.has("--refresh-backups")))
    || ((flags.has("--create-snapshot") || flags.has("--validate-snapshot") || flags.has("--refresh-backups"))
      && !values.has("--snapshot-path"))
    || (values.has("--snapshot-path") && !flags.has("--create-snapshot")
      && !flags.has("--validate-snapshot") && !flags.has("--refresh-backups"))
  ) {
    throw recoveryError("invalid-arguments");
  }
  return {
    planPath: values.get("--plan"),
    jobIndex: Number(values.get("--job-index")),
    sliceSummary: values.get("--slice-summary-json"),
    snapshotPath: values.get("--snapshot-path"),
    createSnapshot: flags.has("--create-snapshot"),
    validateSnapshot: flags.has("--validate-snapshot"),
    refreshBackups: flags.has("--refresh-backups"),
  };
};

const safeErrorCode = (error) =>
  SAFE_ERRORS.has(error?.code) ? error.code : "invalid-state";

const main = async (
  args = process.argv.slice(2),
  {
    env = process.env,
    stateRoot = path.join(path.sep, "state"),
    write = (message) => console.log(message),
    validatePlanFile = validatePrivateFilePath,
    validatePaths = validateStatePaths,
    readFileImpl = fs.readFileSync,
    lstatImpl = fs.lstatSync,
    assertPrivatePathImpl,
    statImpl = fs.statSync,
    readdirImpl = fs.readdirSync,
    lockPath = LOCK_PATH,
    acquireLock = () => acquireWriterLock({ lockPath }),
    releaseLock = releaseWriterLock,
    syncDirectoryImpl = syncDirectory,
    refreshOptions = {},
    snapshotOptions = {},
  } = {},
) => {
  let options;
  let lock;
  let result;
  try {
    options = parseRecoveryArguments(args);
    const canonicalPlanPath = validatePlanFile(options.planPath);
    const plan = JSON.parse(readFileImpl(canonicalPlanPath, "utf8"));
    const input = {
      plan,
      planPath: canonicalPlanPath,
      jobIndex: options.jobIndex,
      sliceSummary: options.sliceSummary,
      env,
      stateRoot,
      validatePlanFile: () => canonicalPlanPath,
      validatePaths,
      lstatImpl,
      readFileImpl,
      assertPrivatePathImpl,
      lockPath,
    };
    let context = validateSnapshotInput(input);
    if (options.createSnapshot || options.refreshBackups) {
      try {
        lock = acquireLock();
      } catch {
        throw recoveryError("writer-lock-conflict");
      }
      context = validateSnapshotInput({ ...input, checkLock: false });
    }
    if (options.createSnapshot) {
      const createdPath = createIndependentSnapshot(context, options.snapshotPath, {
        stateRoot,
        assertPrivatePathImpl,
        statImpl,
        lstatImpl,
        syncDirectoryImpl,
        ...snapshotOptions,
      });
      result = { category: "snapshot-created", jobIndex: context.jobIndex };
      if (createdPath.length === 0) throw recoveryError("snapshot-create-failed");
    } else if (options.validateSnapshot || options.refreshBackups) {
      const manifest = verifySnapshotBundle({
        snapshotPath: options.snapshotPath,
        stateRoot,
        assertPrivatePathImpl,
        statImpl,
        lstatImpl,
        readdirImpl,
      });
      verifySnapshotMatchesState(manifest, context, { lstatImpl, assertPrivatePathImpl });
      if (options.refreshBackups) {
        refreshBackupPair(context, {
          assertPrivatePathImpl,
          lstatImpl,
          readdirImpl,
          syncDirectoryImpl,
          ...refreshOptions,
        });
        verifyBackupPair(context.job, { lstatImpl, assertPrivatePathImpl });
        verifyPersistedPairState(context.job, { assertPrivatePathImpl });
        result = { category: "recovery-boundary-ready", jobIndex: context.jobIndex };
      } else {
        result = { category: "snapshot-verified", jobIndex: context.jobIndex };
      }
    } else {
      result = { category: "validated", jobIndex: context.jobIndex };
    }
  } catch (error) {
    result = { category: "failed", code: safeErrorCode(error) };
  } finally {
    if (lock) {
      try {
        releaseLock(lock);
        verifyLockAbsent(lockPath, lstatImpl);
      } catch {
        result = {
          category: "failed",
          code: result?.code === "backup-rotation-partial"
            ? "backup-rotation-partial"
            : "writer-lock-conflict",
        };
      }
    }
  }
  write(JSON.stringify(result ?? { category: "failed", code: "invalid-state" }));
  return result?.category === "validated"
    || result?.category === "snapshot-created"
    || result?.category === "snapshot-verified"
    || result?.category === "recovery-boundary-ready"
    ? 0
    : 1;
};

module.exports = {
  SNAPSHOT_FILES,
  createIndependentSnapshot,
  main,
  parseRecoveryArguments,
  refreshBackupPair,
  validateSnapshotInput,
  verifyBackupPair,
  verifySnapshotBundle,
  verifySnapshotMatchesState,
};
