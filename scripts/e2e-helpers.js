/* Helpers shared by the native E2E scenarios. Each scenario keeps its own
 * failure modes in docs/TESTING.md; these only drive the page. */

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** URLs blocked while the MusicKit fixture is the only MusicKit (Apple's CDN script). */
export const FIXTURE_BLOCKED_URLS = ["*js-cdn.music.apple.com*"];

/**
 * Sets the page's blocked URLs to the fixture block plus any extra patterns.
 * Scenarios restore with this, never with `urls: []`: the fixture depends on
 * the CDN block, and lifting it lets the real MusicKit load on the next reload.
 */
export async function blockFixtureUrls(page, extra = []) {
  await page.send("Network.setBlockedURLs", {
    urls: [...FIXTURE_BLOCKED_URLS, ...extra],
  });
}

/** Calls one method on the injected MusicKit fixture and returns its result. */
export function fixtureCall(page, method, args = []) {
  return page.evaluate(`
    return await window.__ARLET_E2E_MUSIC__[${JSON.stringify(method)}](...${JSON.stringify(args)});
  `);
}

/** Polls a page expression until it is truthy or the timeout passes. */
export async function waitFor(page, expression, timeoutMs = 8000, pollMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await page.evaluate(`return Boolean(${expression});`)) return true;
    await sleep(pollMs);
  }
  return false;
}
