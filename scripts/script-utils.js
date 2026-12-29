// Small helpers shared by the release scripts.

import crypto from "node:crypto";
import fs from "node:fs";
import { isDirectExecutionOf } from "./direct-execution.mjs";

export const isDirectExecution = isDirectExecutionOf;

export const messageOf = (error) =>
  error instanceof Error ? error.message : String(error);

const HASH_BUFFER_BYTES = 1024 * 1024;

export function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(HASH_BUFFER_BYTES);
  const descriptor = fs.openSync(filePath, "r");
  try {
    let bytesRead;
    do {
      bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead > 0) hash.update(buffer.subarray(0, bytesRead));
    } while (bytesRead > 0);
  } finally {
    fs.closeSync(descriptor);
  }
  return hash.digest("hex");
}
