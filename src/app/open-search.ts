import { closeNowPlayingLeavingFullscreen } from "../components/window-fullscreen.ts";
import { parseRoute, serializeRoute } from "../routing/router.ts";
import { getState, setUiState } from "../state.ts";

/** How long to wait for Search to render and Now Playing to close. */
const FOCUS_WAIT_MS = 2_000;

/**
 * Shows Search with its field focused and selected. When Search is already the
 * page nothing navigates, so the query and results stay.
 */
export function openSearch(): void {
  const { ui } = getState();
  if (ui.nowPlayingOpen) void closeNowPlayingLeavingFullscreen();
  if (ui.sidebarOpen) setUiState({ sidebarOpen: false });
  if (parseRoute(window.location.hash).kind !== "search") {
    window.location.hash = serializeRoute({ kind: "search", query: "" });
  }
  const deadline = performance.now() + FOCUS_WAIT_MS;
  const focusField = (): void => {
    const field =
      document.querySelector<HTMLInputElement>(".search-form input");
    // Focus set under Now Playing would be taken back when it closes.
    if (field && !getState().ui.nowPlayingOpen) {
      field.focus();
      field.select();
    } else if (performance.now() < deadline) {
      requestAnimationFrame(focusField);
    }
  };
  requestAnimationFrame(focusField);
}
