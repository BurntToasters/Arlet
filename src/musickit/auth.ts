export async function authorize(
  instance: MusicKit.MusicKitInstance,
): Promise<string> {
  return instance.authorize();
}

export async function unauthorize(
  instance: MusicKit.MusicKitInstance,
): Promise<void> {
  return instance.unauthorize();
}

export function isAuthorized(instance: MusicKit.MusicKitInstance): boolean {
  return instance.isAuthorized;
}

/** The last window MusicKit opened, which is Apple's sign-in window. */
let popup: Window | null = null;

export function authPopupState(): "open" | "closed" | "none" {
  if (!popup) return "none";
  return popup.closed ? "closed" : "open";
}

/** MusicKit ends the sign-in attempt once its window is closed. */
export function closeAuthPopup(): void {
  try {
    popup?.close();
  } catch {
    // The user can still close it.
  }
}

export function focusAuthPopup(): void {
  try {
    popup?.focus();
  } catch {
    // The user can still bring it forward.
  }
}

/** Host only. Authorize URLs carry the developer JWT in the query string. */
export function describePopupUrl(url: unknown): string {
  const raw = String(url ?? "").trim();
  if (!raw) return "host=(blank)";
  try {
    const parsed = new URL(raw, "https://authorize.music.apple.com");
    if (parsed.protocol === "about:") {
      const page = parsed.pathname.replace(/^\//u, "") || "blank";
      return `host=about:${page}`;
    }
    return `host=${parsed.hostname}`;
  } catch {
    return "host=(unparseable)";
  }
}

export function installAuthPopupProbe(
  log: (message: string) => void,
  openFn: typeof window.open = window.open.bind(window),
): () => void {
  const wrapped: typeof window.open = (...args) => {
    log(`Auth popup ${describePopupUrl(args[0])}`);
    const opened = openFn(...args);
    popup = opened;
    if (!opened) {
      log("Auth popup blocked (window.open returned null).");
    }
    return opened;
  };
  window.open = wrapped;
  return () => {
    // A wrapper installed after this one stays in place.
    if (window.open === wrapped) window.open = openFn;
  };
}
