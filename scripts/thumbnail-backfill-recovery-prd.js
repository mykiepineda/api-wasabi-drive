#!/usr/bin/env node
const { main: runRecovery } = require("../src/thumbnail/production-backfill-recovery");

if (require.main === module) {
  runRecovery().then((exitCode) => {
    process.exitCode = exitCode;
  });
}

module.exports = { main: runRecovery };
