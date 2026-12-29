#!/usr/bin/env node
// `npm run tauri:dev` and `tauri:build` load .env. Build scripts, proc-macros and Vite
// plugins can read the environment, so only the step that needs a secret gets it.
//
// Usage: node scripts/tauri-launch.js <dev|build> [cargo or dev arguments]

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bundleSigningEnv, safeChildEnv } from "./safe-child-env.cjs";
import { isDirectExecution, messageOf } from "./script-utils.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The Tauri calls for one command, each with its own environment.
 *
 * @param {string} command
 * @param {string[]} [extra]
 * @param {Record<string, string | undefined>} [env]
 */
export function launchPlan(command, extra = [], env = process.env) {
  if (command === "dev") {
    const child = safeChildEnv(env);
    // The debug app reads its developer token from the environment.
    if (env.MUSICKIT_DEVELOPER_TOKEN) {
      child.MUSICKIT_DEVELOPER_TOKEN = env.MUSICKIT_DEVELOPER_TOKEN;
    }
    return [{ args: ["dev", ...extra], env: child }];
  }
  if (command === "build") {
    return [
      {
        args: ["build", "--no-bundle", "--", "--locked", ...extra],
        env: safeChildEnv(env),
      },
      { args: ["bundle"], env: bundleSigningEnv(env) },
    ];
  }
  throw new Error("Usage: node scripts/tauri-launch.js <dev|build>");
}

function main(argv) {
  const [command = "", ...extra] = argv;
  // The CLI's own entry point: `tauri` is a .cmd shim on Windows.
  const cli = path.join(root, "node_modules", "@tauri-apps", "cli", "tauri.js");
  for (const { args, env } of launchPlan(command, extra)) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: root,
      env,
      stdio: "inherit",
    });
    if (result.error) throw result.error;
    if (result.status !== 0) return result.status ?? 1;
  }
  return 0;
}

if (isDirectExecution(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`tauri-launch: ${messageOf(error)}`);
    process.exitCode = 1;
  }
}
