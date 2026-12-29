import type { AppErrorCode } from "../domain/errors.ts";
import { redactSensitive } from "../platform/redact.ts";

/** MusicKit `MKError` reason (`errorCode` or `reason`), also on a nested error. */
export function musicKitReasonOf(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const record = error as Record<string, unknown>;
  const reason = record.errorCode ?? record.reason;
  if (typeof reason === "string") return reason;
  return record.error && record.error !== error
    ? musicKitReasonOf(record.error)
    : undefined;
}

let playbackErrors = 0;
let lastPlaybackError: unknown;

/**
 * MusicKit's log handler. Its "mediaPlaybackError" record is the only report
 * of a failure MusicKit hides. Callers redact the text before logging it.
 */
export function recordPlaybackLog(record: unknown): void {
  const entry = record as { message?: unknown; args?: unknown } | null;
  if (entry?.message !== "mediaPlaybackError") return;
  lastPlaybackError = Array.isArray(entry.args) ? entry.args[0] : undefined;
  playbackErrors += 1;
}

export function playbackErrorMark(): number {
  return playbackErrors;
}

/** The last playback error logged after `mark`, if any. */
export function playbackErrorSince(mark: number): unknown {
  return playbackErrors > mark ? lastPlaybackError : undefined;
}

const REASON_CODES: Record<string, AppErrorCode> = {
  AUTHORIZATION_ERROR: "AUTH_REQUIRED",
  UNAUTHORIZED_ERROR: "AUTH_REQUIRED",
  ACCESS_DENIED: "AUTH_REQUIRED",
  TOKEN_EXPIRED: "TOKEN_EXPIRED",
  SUBSCRIPTION_ERROR: "SUBSCRIPTION_REQUIRED",
  NETWORK_ERROR: "NETWORK",
  QUOTA_EXCEEDED: "RATE_LIMITED",
  CONTENT_UNAVAILABLE: "CONTENT_UNAVAILABLE",
  CONTENT_RESTRICTED: "CONTENT_UNAVAILABLE",
  CONTENT_UNSUPPORTED: "CONTENT_UNAVAILABLE",
  CONTENT_EQUIVALENT: "CONTENT_UNAVAILABLE",
  GEO_BLOCK: "CONTENT_UNAVAILABLE",
  AGE_GATE: "CONTENT_UNAVAILABLE",
  NOT_FOUND: "CONTENT_UNAVAILABLE",
  STREAM_UPSELL: "SUBSCRIPTION_REQUIRED",
  SERVICE_UNAVAILABLE: "NETWORK",
  SERVER_ERROR: "PLAYBACK_FAILED",
  UNSUPPORTED_ERROR: "PLAYBACK_FAILED",
  MEDIA_PLAYBACK: "PLAYBACK_FAILED",
  OUTPUT_RESTRICTED: "PLAYBACK_FAILED",
  WIDEVINE_CDM_EXPIRED: "PLAYBACK_FAILED",
  USER_INTERACTION_REQUIRED: "PLAYBACK_FAILED",
};

/** Apple's developer and Music User tokens; a paging "token" is neither. */
const APPLE_TOKEN_PATTERN =
  /\b(?:developer|(?:music|media)[ -]?user|user|authorization)[ -]?token\b/u;

const LICENSE_REASONS = new Set(["MEDIA_LICENSE", "DEVICE_LIMIT"]);

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object") {
    const message = (error as Record<string, unknown>).message;
    if (typeof message === "string") return message;
  }
  return String(error ?? "");
}

/** What to say when the error carries no sentence of its own. */
const CODE_SENTENCES: Partial<Record<AppErrorCode, string>> = {
  NETWORK: "Apple Music couldn't be reached. Check your connection.",
  AUTH_REQUIRED: "Sign in to Apple Music again, then try again.",
  SUBSCRIPTION_REQUIRED: "An Apple Music subscription is needed to play this.",
  TOKEN_EXPIRED: "Apple Music access expired. Restart Arlet, then try again.",
  CONTENT_UNAVAILABLE: "This isn't available on Apple Music.",
  RATE_LIMITED: "Apple Music is busy. Wait a minute and try again.",
};
const FALLBACK_SENTENCE = "Apple Music couldn't start playback. Try again.";

/** Player-bar text for a playback failure; never a raw MusicKit reason code. */
export function friendlyPlaybackMessage(error: unknown): string {
  const reason = musicKitReasonOf(error);
  if (reason && LICENSE_REASONS.has(reason)) {
    return "Apple Music couldn't start playback. If it's playing on another device, stop it there. If you changed your Apple ID password, sign in again.";
  }
  if (reason === "CONTENT_RESTRICTED") {
    return "Apple Music restricted this song. Check your Apple Music content settings.";
  }
  const message = messageOf(error).trim();
  // MusicKit uses the reason as the text when Apple sends none, and an offline
  // request fails with the browser's own words.
  const raw =
    !message ||
    message === reason ||
    /^[A-Z][A-Z_]+$/u.test(message) ||
    (error instanceof TypeError && mapErrorToCode(error) === "NETWORK");
  return raw
    ? (CODE_SENTENCES[mapErrorToCode(error)] ?? FALLBACK_SENTENCE)
    : redactSensitive(message);
}

// Map unknown MusicKit/player failures to typed AppErrorCode values (plan
// section 19). Never report "song unavailable" unless the source actually
// says the content is unavailable; unknown runtime/DRM conditions stay
// PLAYBACK_FAILED so the UI can suggest a restart instead of blaming the song.
export function mapErrorToCode(error: unknown): AppErrorCode {
  const reason = musicKitReasonOf(error);
  const byReason = reason ? REASON_CODES[reason] : undefined;
  if (byReason) return byReason;
  const text = messageOf(error).toLowerCase();

  if (
    text.includes("network") ||
    text.includes("fetch failed") ||
    text.includes("failed to fetch") ||
    text.includes("offline") ||
    text.includes("timeout")
  ) {
    return "NETWORK";
  }
  // Checked before sign-in: "authorization token expired" is an expiry.
  if (
    APPLE_TOKEN_PATTERN.test(text) &&
    (text.includes("expir") ||
      text.includes("invalid") ||
      text.includes("revok"))
  ) {
    return "TOKEN_EXPIRED";
  }
  // Whole words only, so "author" or an id containing "auth" do not match.
  if (
    text.includes("unauthorized") ||
    text.includes("not authorized") ||
    /\bauth(?:entication|orization|orize|enticate)?\b/u.test(text) ||
    text.includes("sign in") ||
    text.includes("signin")
  ) {
    return "AUTH_REQUIRED";
  }
  if (
    text.includes("subscription") ||
    text.includes("membership") ||
    text.includes("not a member")
  ) {
    return "SUBSCRIPTION_REQUIRED";
  }
  // Status codes as whole numbers; ids often contain these digits.
  if (
    text.includes("rate limit") ||
    text.includes("too many requests") ||
    /\b429\b/u.test(text)
  ) {
    return "RATE_LIMITED";
  }
  if (
    text.includes("unavailable") ||
    // Arlet's own message for a play where no song resolved.
    text.includes("none of these songs are available") ||
    text.includes("not found") ||
    /\b404\b/u.test(text) ||
    text.includes("not playable") ||
    text.includes("region") ||
    text.includes("storefront")
  ) {
    return "CONTENT_UNAVAILABLE";
  }
  if (
    // Arlet's own message for a call made before the start finished.
    text.includes("apple music is still starting") ||
    (text.includes("musickit") &&
      (text.includes("init") ||
        text.includes("configur") ||
        text.includes("load")))
  ) {
    return "MUSICKIT_INIT_FAILED";
  }
  return "PLAYBACK_FAILED";
}

const MK_REASON_STATUS: Record<string, number> = {
  UNAUTHORIZED_ERROR: 401,
  ACCESS_DENIED: 403,
  NOT_FOUND: 404,
  QUOTA_EXCEEDED: 429,
  SERVER_ERROR: 500,
  SERVICE_UNAVAILABLE: 503,
};

/**
 * HTTP status of a failed Apple Music request. MusicKit v3 `MKError` keeps the
 * fetch `Response` on `data` and maps the status to `errorCode`.
 */
export function httpStatusOf(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const record = error as Record<string, unknown>;
  const nested = [record.data, record.response].map((value) =>
    value && typeof value === "object"
      ? (value as Record<string, unknown>).status
      : undefined,
  );
  for (const value of [record.status, record.statusCode, ...nested]) {
    if (typeof value === "number") return value;
  }
  const reason = record.errorCode ?? record.reason;
  return typeof reason === "string" ? MK_REASON_STATUS[reason] : undefined;
}
