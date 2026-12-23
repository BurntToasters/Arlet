/** Categories of account-owned data that can survive a process restart. */
export const ACCOUNT_DATA_CATEGORIES = ["library", "pins", "queue"] as const;

export type AccountDataCategory = (typeof ACCOUNT_DATA_CATEGORIES)[number];

const FENCE_KEY = "arlet.account-data-invalidated";
const FENCE_VERSION = 1;

let memoryBlocked = new Set<AccountDataCategory>();
let storageFailedClosed = false;
let fenceRevision = 0;
/** Categories blocked before the oldest outstanding lease, restored when all cancel. */
let baselineBlocked: Set<AccountDataCategory> | undefined;
/** Outstanding popup leases that may still cancel back to the baseline. */
const outstandingLeases = new Set<number>();
let nextLeaseId = 0;

/** One outstanding account transition; pass it back to cancel it. */
export interface AccountDataInvalidation {
  readonly id: number;
}

interface StoredFence {
  blocked: Set<AccountDataCategory>;
  valid: boolean;
}

function allCategories(): Set<AccountDataCategory> {
  return new Set(ACCOUNT_DATA_CATEGORIES);
}

function storage(): Storage {
  if (typeof window === "undefined") {
    throw new Error("Account data storage is unavailable.");
  }
  return window.localStorage;
}

function readStoredFence(): StoredFence {
  const raw = storage().getItem(FENCE_KEY);
  if (raw === null) return { blocked: new Set(), valid: true };
  try {
    const value: unknown = JSON.parse(raw);
    if (
      typeof value !== "object" ||
      value === null ||
      !("version" in value) ||
      value.version !== FENCE_VERSION ||
      !("blocked" in value) ||
      !Array.isArray(value.blocked) ||
      !value.blocked.every((item) =>
        ACCOUNT_DATA_CATEGORIES.some((category) => category === item),
      )
    ) {
      return { blocked: allCategories(), valid: false };
    }
    return {
      blocked: new Set(value.blocked as AccountDataCategory[]),
      valid: true,
    };
  } catch {
    return { blocked: allCategories(), valid: false };
  }
}

function writeFence(blocked: ReadonlySet<AccountDataCategory>): void {
  const ordered = ACCOUNT_DATA_CATEGORIES.filter((category) =>
    blocked.has(category),
  );
  const serialized = JSON.stringify({
    version: FENCE_VERSION,
    blocked: ordered,
  });
  try {
    const store = storage();
    store.setItem(FENCE_KEY, serialized);
    if (store.getItem(FENCE_KEY) !== serialized) {
      throw new Error("Account data fence did not persist.");
    }
  } catch {
    memoryBlocked = allCategories();
    storageFailedClosed = true;
    throw new Error("Account data fence could not be persisted.");
  }
  memoryBlocked = new Set(blocked);
  storageFailedClosed = false;
  fenceRevision += 1;
}

function unionCategories(
  left: ReadonlySet<AccountDataCategory>,
  right: ReadonlySet<AccountDataCategory>,
): Set<AccountDataCategory> {
  return new Set([...left, ...right]);
}

/**
 * Persistently fences categories before an account transition starts. The
 * first outstanding lease remembers the blocked set from before it; further
 * leases while any is outstanding keep that baseline. A returned lease can
 * undo this transition's fence only if every overlapping attempt is cancelled
 * before an account changes.
 */
export function beginAccountDataInvalidation(
  categories: readonly AccountDataCategory[] = ACCOUNT_DATA_CATEGORIES,
): AccountDataInvalidation {
  let stored: StoredFence;
  try {
    stored = readStoredFence();
  } catch {
    memoryBlocked = allCategories();
    storageFailedClosed = true;
    throw new Error("Account data fence could not be read reliably.");
  }
  const previous = stored.valid
    ? unionCategories(stored.blocked, memoryBlocked)
    : allCategories();
  const blocked = unionCategories(previous, new Set(categories));
  const lease: AccountDataInvalidation = { id: ++nextLeaseId };
  writeFence(blocked);
  if (outstandingLeases.size === 0) {
    baselineBlocked = new Set(previous);
  }
  outstandingLeases.add(lease.id);
  return lease;
}

/**
 * Cancels one outstanding lease; an unknown or already committed lease is
 * ignored. The baseline returns only when no lease remains, so another pending
 * popup keeps the data fenced.
 */
export function cancelAccountDataInvalidation(
  invalidation: AccountDataInvalidation,
): void {
  if (!outstandingLeases.delete(invalidation.id)) return;
  if (outstandingLeases.size > 0) return;
  const baseline = baselineBlocked;
  baselineBlocked = undefined;
  if (storageFailedClosed) return;
  writeFence(new Set(baseline ?? allCategories()));
}

/**
 * Drops every outstanding lease without unblocking anything. Called once
 * authorization succeeds or explicit sign-out starts, so a late failure from
 * an older popup cannot restore an earlier fence; only a successful
 * completeAccountDataClear may unblock afterwards.
 */
export function commitAccountDataInvalidation(): void {
  outstandingLeases.clear();
  baselineBlocked = undefined;
}

/**
 * Unblocks a category only after its persisted data clear has succeeded. The
 * category also leaves the remembered baseline so cancelling another lease
 * cannot block it again.
 */
export function completeAccountDataClear(category: AccountDataCategory): void {
  if (storageFailedClosed) {
    throw new Error(
      "Account data remains blocked because its fence is unreadable.",
    );
  }
  let stored: StoredFence;
  try {
    stored = readStoredFence();
  } catch {
    memoryBlocked = allCategories();
    storageFailedClosed = true;
    throw new Error("Account data fence could not be read reliably.");
  }
  if (
    !stored.valid ||
    ![...memoryBlocked].every((item) => stored.blocked.has(item))
  ) {
    memoryBlocked = allCategories();
    storageFailedClosed = true;
    throw new Error("Account data fence changed before its clear completed.");
  }
  const blocked = new Set(stored.blocked);
  blocked.delete(category);
  writeFence(blocked);
  baselineBlocked?.delete(category);
}

/** Returns true on malformed, unavailable, or outstanding fences. */
export function isAccountDataBlocked(category: AccountDataCategory): boolean {
  if (storageFailedClosed) return true;
  let stored: StoredFence;
  try {
    stored = readStoredFence();
  } catch {
    memoryBlocked = allCategories();
    storageFailedClosed = true;
    return true;
  }
  if (
    !stored.valid ||
    ![...memoryBlocked].every((item) => stored.blocked.has(item))
  ) {
    memoryBlocked = allCategories();
    storageFailedClosed = true;
    return true;
  }
  return stored.blocked.has(category) || memoryBlocked.has(category);
}

/**
 * Lists the categories a readable, valid stored fence still blocks. An
 * unreadable, malformed, or failed-closed fence lists none, so a caller never
 * releases data on a guess. Read-only.
 */
export function storedBlockedAccountData(): AccountDataCategory[] {
  if (storageFailedClosed) return [];
  let stored: StoredFence;
  try {
    stored = readStoredFence();
  } catch {
    return [];
  }
  if (
    !stored.valid ||
    ![...memoryBlocked].every((item) => stored.blocked.has(item))
  ) {
    return [];
  }
  return ACCOUNT_DATA_CATEGORIES.filter((category) =>
    stored.blocked.has(category),
  );
}

/** Captures the fence version so an in-flight read cannot outlive a clear. */
export function accountDataReadVersion(
  category: AccountDataCategory,
): number | undefined {
  return isAccountDataBlocked(category) ? undefined : fenceRevision;
}

/** Confirms a read started and finished under the same durable fence state. */
export function isAccountDataReadCurrent(
  category: AccountDataCategory,
  version: number,
): boolean {
  return version === fenceRevision && !isAccountDataBlocked(category);
}

/** Rejects a persistence operation while its account data is fenced. */
export function assertAccountDataAvailable(
  category: AccountDataCategory,
): void {
  if (isAccountDataBlocked(category)) {
    throw new Error(`Account ${category} data is being cleared.`);
  }
}
