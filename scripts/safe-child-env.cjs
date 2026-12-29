"use strict";

// Release steps run with .env loaded, and every cargo build script, proc-macro and
// third-party CLI can read the environment. Children get secrets only when they need them.

const UPDATER_SIGNING_ENV = [
  "TAURI_SIGNING_PRIVATE_KEY",
  "TAURI_SIGNING_PRIVATE_KEY_PASSWORD",
  "TAURI_SIGNING_PRIVATE_KEY_PATH",
];

// Whole prefixes, so a newly added credential is covered without editing a list.
// The GPG key names are not secret, but no child needs them either.
const RELEASE_SECRET =
  /^(?:TAURI_SIGNING_|GPG_|ARLET_TOKEN_SPACES_(?:KEY|SECRET)$|AZURE_|APPLE_|MUSICKIT_|(?:GH|GITHUB)(?:_ENTERPRISE)?_TOKEN$)/i;

/**
 * A copy of the environment without any release secret.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {Record<string, string | undefined>}
 */
function safeChildEnv(env = process.env) {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !RELEASE_SECRET.test(name)),
  );
}

/**
 * The environment for a child that signs with the updater key.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {Record<string, string | undefined>}
 */
function updaterSignerEnv(env = process.env) {
  const child = safeChildEnv(env);
  for (const name of UPDATER_SIGNING_ENV) {
    if (env[name] !== undefined) child[name] = env[name];
  }
  return child;
}

/**
 * The environment for `tauri bundle`, which signs with the updater key and, unless
 * code signing is skipped, with Azure.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {Record<string, string | undefined>}
 */
function bundleSigningEnv(env = process.env) {
  const child = updaterSignerEnv(env);
  if (String(env.SKIP_WIN_CODESIGN ?? "").trim() === "1") return child;
  for (const [name, value] of Object.entries(env)) {
    if (/^AZURE_/i.test(name)) child[name] = value;
  }
  return child;
}

module.exports = { bundleSigningEnv, safeChildEnv, updaterSignerEnv };
