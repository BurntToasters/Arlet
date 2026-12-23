"use strict";

function npmInvocation({
  env = process.env,
  platform = process.platform,
  execPath = process.execPath,
} = {}) {
  const npmExecPath = String(env.npm_execpath || "").trim();
  // Node runs only a script; other package managers can set a binary or a .cmd shim here.
  if (/\.[cm]?js$/i.test(npmExecPath)) {
    return { command: execPath, prefixArgs: [npmExecPath] };
  }
  if (platform !== "win32") {
    return { command: "npm", prefixArgs: [] };
  }
  throw new Error(
    "npm_execpath is unavailable on Windows; run this command through npm.",
  );
}

module.exports = { npmInvocation };
