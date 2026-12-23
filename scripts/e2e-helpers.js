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

/**
 * Opens Playing Next and returns whether it is open. The toggle is clicked only
 * while no drawer is mounted: a closing one stays in the page for its slide,
 * and a click then would reopen it in the middle of that close.
 */
export async function openQueueDrawer(page) {
  const deadline = Date.now() + 8000;
  let clicked = false;
  while (Date.now() < deadline) {
    const state = await page.evaluate(`
      const drawer = document.querySelector(".queue-drawer");
      return drawer ? drawer.getAttribute("data-state") : "absent";`);
    if (state === "open") return true;
    if (state === "absent" && !clicked) {
      clicked = await page.evaluate(`
        const toggle = document.querySelector('button[aria-label="Toggle Playing Next"]');
        toggle?.click();
        return Boolean(toggle);`);
    }
    await sleep(50);
  }
  return false;
}

const PLAY_NOW = `document.querySelector('.context-menu [data-menu-item="play-now"]:not(:disabled)')`;

/**
 * A queue restored after a reload stays parked, and MusicKit events are
 * ignored, until something plays through the app. Plays one song from its menu
 * so a test can then drive MusicKit directly. `reset: false` keeps the
 * fixture's configuration and logs; the caller must then replace the queue.
 */
export async function leaveNoParkedQueue(page, { reset = true } = {}) {
  if (reset) await fixtureCall(page, "reset");
  const before = await page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot().transitions.length;",
  );
  await fixtureCall(page, "selectContext", ["song-e"]);
  let played = await waitFor(page, PLAY_NOW);
  if (played) {
    await page.evaluate(`${PLAY_NOW}?.click(); return true;`);
    played = await waitFor(
      page,
      `window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${before}).some((item) => item.type === "play") &&
        document.querySelector(".player-bar .player-track-copy strong")?.textContent === "Track E" &&
        document.querySelector(".play-button")?.getAttribute("aria-label") === "Pause"`,
      15_000,
    );
  }
  if (!played) throw new Error("The app did not replace the restored queue");
  // Let the app finish its Play before the caller changes the queue under it.
  await sleep(300);
  if (reset) await fixtureCall(page, "reset");
}

/** The dialog that asks what happens to songs the user added by hand. */
export const QUEUE_QUESTION = `document.querySelector(".queue-choice-dialog")`;

/**
 * Answers that question with "Keep", "Clear" or "Cancel". Call it after a Play
 * that would drop added songs; false when no question opened.
 */
export async function answerQueueQuestion(page, choice = "Clear") {
  if (!(await waitFor(page, QUEUE_QUESTION, 3000))) return false;
  await page.evaluate(`
    [...${QUEUE_QUESTION}.querySelectorAll("button")]
      .find((node) => node.textContent.trim() === ${JSON.stringify(choice)})
      ?.click();
    return true;`);
  return waitFor(page, `!${QUEUE_QUESTION}`, 3000);
}
