import {
  createNativeTokenProvider,
  type DeveloperTokenProvider,
} from "./token.ts";
import { recordPlaybackLog } from "./errors.ts";

export const MUSICKIT_SCRIPT_URL =
  "https://js-cdn.music.apple.com/musickit/v3/musickit.js";

const MUSICKIT_LOAD_FAILED_MESSAGE =
  "Arlet could not load Apple Music. Check your connection and try again.";

/**
 * Sends a HEAD request to Apple's script URL to learn whether it can be
 * reached, so the script body is not downloaded again. Resolves true when the
 * request completes and false when the network refuses it. The no-cors
 * response is opaque, so a 404 also counts as reachable.
 */
export async function probeMusicKitScript(
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    await fetch(MUSICKIT_SCRIPT_URL, {
      method: "HEAD",
      mode: "no-cors",
      cache: "no-store",
      signal,
    });
    return true;
  } catch {
    return false;
  }
}

export async function waitForMusicKit(timeoutMs = 10000): Promise<void> {
  if (window.MusicKit) return;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      document.removeEventListener("musickitloaded", onLoaded);
      if (error) reject(error);
      else resolve();
    };
    const onLoaded = (): void => finish();
    const timer = setTimeout(
      () => finish(new Error(MUSICKIT_LOAD_FAILED_MESSAGE)),
      timeoutMs,
    );
    document.addEventListener("musickitloaded", onLoaded, { once: true });
    // A refused request means the script will not arrive, so fail now rather
    // than at the timeout. The script may have loaded while the probe ran.
    void probeMusicKitScript().then((reachable) => {
      if (reachable) return;
      if (window.MusicKit) finish();
      else finish(new Error(MUSICKIT_LOAD_FAILED_MESSAGE));
    });
  });
}

let configuredToken: string | undefined;

/** The developer token MusicKit was configured with in this document. */
export function configuredDeveloperToken(): string | undefined {
  return configuredToken;
}

export function configureMusicKit(
  developerToken: string,
): MusicKit.MusicKitInstance {
  configuredToken = developerToken;
  const config = {
    developerToken,
    app: {
      name: "Arlet",
      build: __APP_VERSION__,
    },
    // Errors reach the UI through events; MusicKit's own dialog shows raw codes.
    suppressErrorDialog: true,
    // The only report of the failures MusicKit hides.
    logHandler: recordPlaybackLog,
  };
  return window.MusicKit.configure(config);
}

export async function initializeMusicKit(
  provider: DeveloperTokenProvider = createNativeTokenProvider(),
): Promise<MusicKit.MusicKitInstance> {
  const { token } = await provider.getToken();
  await waitForMusicKit();
  return configureMusicKit(token);
}
