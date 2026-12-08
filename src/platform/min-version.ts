import { invoke } from "@tauri-apps/api/core";
import type { InvokeFunction } from "./window.ts";

/** Mirrors `MinVersionStatus` in src-tauri/src/min_version.rs. */
export interface MinVersionStatus {
  current: string;
  minimum: string | null;
  required: boolean;
}

/** A version this build must update from before it can keep listening. */
export interface UpdateRequirement {
  current: string;
  minimum: string;
}

/** The policy refresh is separate from, and more frequent than, update checks. */
export const MIN_VERSION_RECHECK_INTERVAL_MS = 5 * 60 * 1000;

let requirement: UpdateRequirement | null = null;
const listeners = new Set<() => void>();

function isMinVersionStatus(value: unknown): value is MinVersionStatus {
  if (!value || typeof value !== "object") return false;
  const status = value as Partial<MinVersionStatus>;
  return (
    typeof status.current === "string" &&
    typeof status.required === "boolean" &&
    (status.minimum === null || typeof status.minimum === "string") &&
    (!status.required ||
      (typeof status.minimum === "string" && status.minimum.trim() !== ""))
  );
}

function setRequirement(next: UpdateRequirement | null): void {
  if (
    requirement?.current === next?.current &&
    requirement?.minimum === next?.minimum
  ) {
    return;
  }
  requirement = next;
  for (const listener of listeners) listener();
}

/** Asks native for the newest authenticated policy; failures keep known state. */
export async function checkMinimumVersion(
  invokeFn: InvokeFunction = invoke as InvokeFunction,
): Promise<void> {
  let status: unknown;
  try {
    status = await invokeFn<unknown>("min_version_status");
  } catch {
    // The native command serves its authenticated cache during outages. If the
    // command itself fails, retaining a known deny is safer than clearing it.
    return;
  }
  if (!isMinVersionStatus(status)) return;
  setRequirement(
    status.required && status.minimum
      ? { current: status.current, minimum: status.minimum }
      : null,
  );
}

/** Starts the immediate and five-minute policy checks for this app lifetime. */
export function startMinimumVersionChecks(
  invokeFn: InvokeFunction = invoke as InvokeFunction,
): () => void {
  void checkMinimumVersion(invokeFn);
  const timer = setInterval(
    () => void checkMinimumVersion(invokeFn),
    MIN_VERSION_RECHECK_INTERVAL_MS,
  );
  return () => clearInterval(timer);
}

export function isUpdateRequired(): boolean {
  return requirement !== null;
}

export function getUpdateRequirement(): UpdateRequirement | null {
  return requirement;
}

/** Runs `listener` after each change to the requirement. Returns the unsubscribe. */
export function subscribeUpdateRequirement(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
