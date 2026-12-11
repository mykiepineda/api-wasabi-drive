const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  acquireWriterLock,
  releaseWriterLock,
} = require("../src/thumbnail/production-backfill");

const makeRoot = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wasabi-writer-lock-test-"));
  if (process.platform !== "win32") fs.chmodSync(root, 0o700);
  return root;
};

const acquire = (root) => acquireWriterLock({
  lockPath: path.join(root, "synthetic-writer.lock"),
  syncDirectoryImpl: () => {},
  assertPrivatePathImpl: () => {},
});

const assertAbsent = (target) =>
  assert.throws(() => fs.lstatSync(target), (error) => error.code === "ENOENT");

const removeKnownInode = (target, identity) => {
  let metadata;
  try {
    metadata = fs.lstatSync(target);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  if (
    !metadata.isFile()
    || metadata.isSymbolicLink()
    || metadata.nlink !== 1
    || metadata.dev !== identity.dev
    || metadata.ino !== identity.ino
  ) return false;
  fs.unlinkSync(target);
  return true;
};

const closeDescriptorIfOpen = (descriptor) => {
  try {
    fs.fstatSync(descriptor);
  } catch (error) {
    if (error.code === "EBADF") return;
    throw error;
  }
  fs.closeSync(descriptor);
};

const cleanup = (root, lock, otherOwnedFiles = []) => {
  if (lock) closeDescriptorIfOpen(lock.descriptor);
  if (lock) removeKnownInode(lock.path, lock);
  for (const [target, identity] of otherOwnedFiles) removeKnownInode(target, identity);
  if (fs.readdirSync(root).length === 0) fs.rmdirSync(root);
};

const makeFsError = (syscall) => Object.assign(
  new Error("synthetic filesystem operation failure"),
  { code: "EIO", syscall },
);

test("real acquireWriterLock and releaseWriterLock leave the private lock absent", () => {
  const root = makeRoot();
  let lock;
  try {
    lock = acquire(root);
    assert.equal(fs.lstatSync(lock.path).isFile(), true);
    releaseWriterLock(lock);
    lock = null;
    assertAbsent(path.join(root, "synthetic-writer.lock"));
  } finally {
    if (lock) cleanup(root, lock);
    else if (fs.existsSync(root) && fs.readdirSync(root).length === 0) fs.rmdirSync(root);
  }
});

test("real release exposes sanitized close, metadata, token and unlink boundaries", () => {
  const root = makeRoot();
  const lock = acquire(root);
  const observations = [];
  const originals = {
    closeSync: fs.closeSync,
    lstatSync: fs.lstatSync,
    readFileSync: fs.readFileSync,
    unlinkSync: fs.unlinkSync,
  };
  fs.closeSync = (descriptor) => {
    if (descriptor !== lock.descriptor) return originals.closeSync(descriptor);
    const closed = originals.closeSync(descriptor);
    observations.push({ phase: "close", returned: true });
    return closed;
  };
  fs.lstatSync = (target, ...args) => {
    const metadata = originals.lstatSync(target, ...args);
    if (target === lock.path) {
      observations.push({
        phase: "lstat",
        identityMatches: metadata.dev === lock.dev && metadata.ino === lock.ino,
      });
    }
    return metadata;
  };
  fs.readFileSync = (target, ...args) => {
    const contents = originals.readFileSync(target, ...args);
    if (target === lock.path) {
      observations.push({ phase: "token-read", tokenMatches: contents === lock.token });
    }
    return contents;
  };
  fs.unlinkSync = (target) => {
    const unlinked = originals.unlinkSync(target);
    if (target === lock.path) observations.push({ phase: "unlink", returned: true });
    return unlinked;
  };

  try {
    releaseWriterLock(lock);
    assert.deepEqual(observations, [
      { phase: "close", returned: true },
      { phase: "lstat", identityMatches: true },
      { phase: "token-read", tokenMatches: true },
      { phase: "unlink", returned: true },
    ]);
    assertAbsent(lock.path);
  } finally {
    fs.closeSync = originals.closeSync;
    fs.lstatSync = originals.lstatSync;
    fs.readFileSync = originals.readFileSync;
    fs.unlinkSync = originals.unlinkSync;
    cleanup(root, lock);
  }
});

test("real release refuses a replacement inode and leaves it untouched", (t) => {
  const root = makeRoot();
  const lock = acquire(root);
  const displacedPath = path.join(root, "original-writer.lock");
  let replacement;

  try {
    try {
      fs.renameSync(lock.path, displacedPath);
    } catch (error) {
      if (!["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
      releaseWriterLock(lock);
      assertAbsent(lock.path);
      t.skip(`host cannot replace an open lock file (${error.code || "unknown"})`);
      return;
    }
    fs.writeFileSync(lock.path, Buffer.alloc(48, 0x78), { flag: "wx", mode: 0o600 });
    replacement = fs.lstatSync(lock.path);

    assert.throws(() => releaseWriterLock(lock), { message: "lock-ownership-lost" });
    const current = fs.lstatSync(lock.path);
    assert.equal(current.dev, replacement.dev);
    assert.equal(current.ino, replacement.ino);
    assert.equal(current.isFile(), true);
  } finally {
    cleanup(root, lock, [
      ...(replacement ? [[lock.path, replacement]] : []),
      [displacedPath, lock],
    ]);
  }
});

test("real release refuses a token mismatch without removing the lock", () => {
  const root = makeRoot();
  const lock = acquire(root);
  try {
    fs.writeSync(lock.descriptor, Buffer.alloc(48, 0x78), 0, 48, 0);
    assert.throws(() => releaseWriterLock(lock), { message: "lock-ownership-lost" });
    const metadata = fs.lstatSync(lock.path);
    assert.equal(metadata.dev, lock.dev);
    assert.equal(metadata.ino, lock.ino);
    assert.equal(metadata.isFile(), true);
  } finally {
    cleanup(root, lock);
  }
});

test("real release surfaces sanitized close, metadata, read and unlink errors", async (t) => {
  const cases = [
    { method: "closeSync", syscall: "close", descriptorOnly: true },
    { method: "lstatSync", syscall: "lstat" },
    { method: "readFileSync", syscall: "read" },
    { method: "unlinkSync", syscall: "unlink" },
  ];

  for (const { method, syscall, descriptorOnly } of cases) {
    await t.test(`${syscall} error`, () => {
      const root = makeRoot();
      const lock = acquire(root);
      const original = fs[method];
      let injectedError;
      fs[method] = (...args) => {
        if (
          !injectedError
          && (descriptorOnly ? args[0] === lock.descriptor : args[0] === lock.path)
        ) {
          injectedError = makeFsError(syscall);
          throw injectedError;
        }
        return original(...args);
      };

      try {
        assert.throws(
          () => releaseWriterLock(lock),
          (error) => error.code === "EIO" && error.syscall === syscall,
        );
        assert.equal(fs.lstatSync(lock.path).isFile(), true);
      } finally {
        fs[method] = original;
        cleanup(root, lock);
      }
    });
  }
});
