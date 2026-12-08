#!/usr/bin/env node
"use strict";

// Release-notes gate for pull requests: CHANGELOG.md must satisfy the BCLS
// release-body rules for the version in package.json, including stable
// releases that still carry beta sections.

const fs = require("node:fs");
const path = require("node:path");
const { validateChangelogForVersion } = require("./changelog.cjs");

const ROOT = path.join(__dirname, "..");

function main() {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(ROOT, "package.json"), "utf8"),
  );
  const contents = fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8");
  const errors = validateChangelogForVersion(contents, pkg.version);
  if (errors.length > 0) {
    for (const error of errors) console.error(`[changelog] ${error}`);
    process.exit(1);
  }
  console.log(`[changelog] CHANGELOG.md is ready for v${pkg.version}.`);
}

if (require.main === module) main();

module.exports = { main };
