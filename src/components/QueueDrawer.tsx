import {
  AudioLines,
  ChevronDown,
  ChevronUp,
  History as HistoryIcon,
  Infinity as InfinityIcon,
  ListMusic,
  ListPlus,
  ListX,
  MoreHorizontal,
  X,
} from "lucide-preact";
import type { JSX } from "preact";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import {
  shallowEqual,
  useAppController,
  useAppSelector,
  useAppSlices,
} from "../app/context.tsx";
import type { Track } from "../domain/music.ts";
import { upcomingUserCount } from "../app/queue-window.ts";
import { getState, setUiState } from "../state.ts";
import { Artwork } from "./Artwork.tsx";
import { reportActionError, reportQueueEdit } from "./action-errors.ts";
import { requestContextMenu } from "./context-menu-events.ts";
import { IconButton } from "./IconButton.tsx";
import { requestPlaylistDialog } from "./playlist-events.ts";
import { trackContextAttributes } from "./track-context.ts";
import { VirtualList } from "./VirtualList.tsx";

// Matches the slide in 07-queue.css.
const SLIDE_MS = 180;

type DrawerPhase = "closed" | "open" | "closing";

function prefersReducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Whether Escape closes the drawer: focus is inside it, or nothing else is
 * open above it. Text fields keep Escape for themselves.
 */
function escapeClosesQueue(drawer: HTMLElement | null): boolean {
  const active = document.activeElement;
  if (drawer?.contains(active)) return true;
  if (
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement ||
    active instanceof HTMLSelectElement ||
    (active instanceof HTMLElement && active.isContentEditable)
  ) {
    return false;
  }
  const ui = getState().ui;
  if (ui.nowPlayingOpen || ui.diagnosticsOpen || ui.sidebarOpen) return false;
  return !document.querySelector(
    '[role="dialog"], [role="alertdialog"], [role="menu"], dialog[open]',
  );
}

/**
 * A keyboard Move or Remove that must keep focus in the list. A row's key
 * changes with its index, so the row remounts and its button would be lost.
 */
interface PendingMoveFocus {
  trackId: string;
  /** Where the row lands; for Remove, the position it left. */
  index: number;
  action: "up" | "down" | "remove";
  /** Set once the move has finished, win or lose. */
  settled: boolean;
}

/** A queue song with its real queue position, which edits and playback use. */
interface QueueEntry {
  track: Track;
  index: number;
}

/**
 * The More actions button, shared by user, autoplay and History rows. History
 * passes its own class, so the current queue's rows stay apart.
 */
function moreAction(track: Track, className = "queue-row-more"): JSX.Element {
  return (
    <button
      className={className}
      type="button"
      aria-label={`More actions for ${track.title} by ${track.artistName}`}
      title="More actions"
      aria-haspopup="menu"
      onClick={(event) => {
        const target = event.currentTarget.closest<HTMLElement>(
          "[data-context-kind], [data-context-track-id]",
        );
        if (target) requestContextMenu(target, event.currentTarget);
      }}
    >
      <MoreHorizontal aria-hidden="true" size={17} />
    </button>
  );
}

export function QueueDrawer(): JSX.Element {
  // One element, so a shell render, as when a dragged volume is saved, renders
  // no row.
  return useMemo(() => <Drawer />, []);
}

function Drawer(): JSX.Element | null {
  // Only the fields the rows use: a volume drag replaces `playback` many times
  // a second, and later saves the settings.
  const playback = useAppSelector(
    ({ playback }) => ({
      queue: playback.queue,
      queueIndex: playback.queueIndex,
      queueRest: playback.queueRest,
      stationPlaying: playback.stationPlaying,
      autoplayStation: playback.autoplayStation,
      repeatMode: playback.repeatMode,
      canAutoplay: playback.modeCapabilities?.autoplay === true,
    }),
    shallowEqual,
  );
  const autoplayOn = useAppSelector((store) => store.settings.autoplay);
  const { playHistory } = useAppSlices("playHistory");
  const controller = useAppController();
  const queueOpen = useAppSelector((store) => store.ui.queueOpen);
  // Index of the upcoming row being dragged; only same-drawer drags count.
  const dragFrom = useRef<number | undefined>(undefined);
  // The row the dragged song is over, and the edge it would land on.
  const [drop, setDrop] = useState<{ index: number; below: boolean }>();
  // The drawer stays mounted while it slides out.
  const [phase, setPhase] = useState<DrawerPhase>(
    queueOpen ? "open" : "closed",
  );
  const drawerRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  // The control that had focus when the drawer opened; focus returns to it.
  const openerRef = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(queueOpen);
  const moveFocus = useRef<PendingMoveFocus | undefined>(undefined);
  // Bumped when a move settles, so the focus effect runs after the queue renders.
  const [, setMoveSettledTick] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const historyRef = useRef<HTMLElement>(null);
  // History's height in the scroller it was last measured in.
  const historySize = useRef<
    { scroller: HTMLElement; height: number } | undefined
  >(undefined);
  // A History row pressed with focus on it, which leaves the list once it plays.
  const historyPressed = useRef<string | undefined>(undefined);

  // Focus and Escape use layout effects: a passive one can run late enough to
  // take focus back from wherever it has moved since.
  useLayoutEffect(() => {
    const pending = moveFocus.current;
    if (!pending) return;
    if (pending.action === "remove") {
      if (!pending.settled) return;
      moveFocus.current = undefined;
      const active = document.activeElement;
      if (active && active !== document.body) return;
      const removeAt = (index: number): HTMLButtonElement | null | undefined =>
        drawerRef.current?.querySelector<HTMLButtonElement>(
          `.queue-row-shell[data-context-queue-index="${index}"] [data-queue-action="remove"]`,
        );
      // The next row has moved up into the removed one's position.
      (
        removeAt(pending.index) ??
        removeAt(pending.index - 1) ??
        headingRef.current
      )?.focus();
      return;
    }
    const shell = Array.from(
      drawerRef.current?.querySelectorAll<HTMLElement>(
        `.queue-row-shell[data-context-queue-index="${pending.index}"]`,
      ) ?? [],
    ).find((element) => element.dataset.contextId === pending.trackId);
    if (!shell) {
      if (pending.settled) moveFocus.current = undefined;
      return;
    }
    moveFocus.current = undefined;
    const control = (action: "up" | "down"): HTMLButtonElement | null =>
      shell.querySelector<HTMLButtonElement>(`[data-queue-action="${action}"]`);
    // The same action on the moved row; at the top or bottom, the opposite one.
    const sameAction = control(pending.action);
    const target =
      sameAction && !sameAction.disabled
        ? sameAction
        : control(pending.action === "up" ? "down" : "up");
    if (target && !target.disabled) target.focus();
  });

  // History grows above the queue; the queue being read must stay put. The
  // VirtualList's reveal has already run when this first measures a scroller.
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) {
      historySize.current = undefined;
      return;
    }
    const height = historyRef.current?.offsetHeight ?? 0;
    const seen = historySize.current;
    // A pixel of slack: scroll offsets are fractional, heights are not.
    if (seen?.scroller === scroller && scroller.scrollTop >= seen.height - 1) {
      scroller.scrollTop += height - seen.height;
    }
    historySize.current = { scroller, height };
  });

  useLayoutEffect(() => {
    const id = historyPressed.current;
    if (id === undefined) return;
    const rows = historyRef.current?.querySelectorAll<HTMLElement>(
      ".queue-history-shell",
    );
    if (Array.from(rows ?? []).some((row) => row.dataset.contextId === id)) {
      return;
    }
    historyPressed.current = undefined;
    if (document.activeElement === document.body) {
      headingRef.current?.focus({ preventScroll: true });
    }
  });

  useLayoutEffect(() => {
    if (queueOpen === wasOpen.current) return;
    wasOpen.current = queueOpen;
    if (queueOpen) {
      const active = document.activeElement;
      openerRef.current = active instanceof HTMLElement ? active : null;
      setPhase("open");
      headingRef.current?.focus({ preventScroll: true });
      return;
    }
    const opener = openerRef.current;
    const active = document.activeElement;
    // Focus left where the user put it unless it was in the drawer or lost.
    if (
      opener?.isConnected &&
      (!active ||
        active === document.body ||
        drawerRef.current?.contains(active))
    ) {
      opener.focus({ preventScroll: true });
    }
    setPhase("closing");
  }, [queueOpen]);

  useEffect(() => {
    if (phase !== "closing") return undefined;
    const timer = window.setTimeout(
      () => setPhase("closed"),
      prefersReducedMotion() ? 0 : SLIDE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [phase]);

  useLayoutEffect(() => {
    if (!queueOpen) return undefined;
    // Capture phase, so this runs before Now Playing's own Escape shortcut
    // could close Now Playing and leave the drawer looking topmost.
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
        return;
      }
      if (!escapeClosesQueue(drawerRef.current)) return;
      event.preventDefault();
      setUiState({ queueOpen: false });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [queueOpen]);

  if (!queueOpen && phase === "closed") return null;
  const closing = !queueOpen;
  const queue = playback.queue;
  const current = playback.queueIndex;
  // Clear removes only the user's upcoming songs; autoplay songs stay.
  const upcomingCount = upcomingUserCount(queue, current);
  const restCount = playback.queueRest ?? 0;
  // A station's queue cannot be edited, so its upcoming rows offer no edits.
  const stationPlaying = playback.stationPlaying === true;

  // Upcoming autoplay songs leave the user's list for their own section, unless
  // that section is hidden, so no song disappears from the drawer.
  const autoplayEntries: QueueEntry[] = [];
  queue.forEach((track, index) => {
    if (index > current && track.autoplay)
      autoplayEntries.push({ track, index });
  });
  const showAutoplay =
    playback.autoplayStation !== false && autoplayEntries.length > 0;
  // With Autoplay off the section stays, empty, so its toggle can turn
  // Autoplay back on. A station has no autoplay songs.
  const showAutoplayOff =
    !autoplayOn && !stationPlaying && queue.length > 0 && playback.canAutoplay;
  const listEntries: QueueEntry[] = queue.flatMap((track, index) =>
    showAutoplay && index > current && track.autoplay ? [] : [{ track, index }],
  );
  const repeating = (playback.repeatMode ?? "off") !== "off";
  const toggleAutoplay = (): void => {
    void controller.setAutoplay(!autoplayOn).catch(reportActionError);
  };

  const playQueueItem = (index: number): void => {
    if (!queue[index]) return;
    void controller.playQueueItem(index).catch(reportActionError);
  };

  const moveTo = (
    from: number,
    to: number,
    focusAction?: "up" | "down",
  ): void => {
    const trackId = queue[from]?.id;
    const pending =
      focusAction && trackId !== undefined
        ? {
            trackId,
            index: to,
            action: focusAction,
            settled: false,
          }
        : undefined;
    trackEdit(controller.moveQueueItem(from, to, trackId), pending);
  };

  const trackEdit = (
    edit: ReturnType<typeof controller.moveQueueItem>,
    pending: PendingMoveFocus | undefined,
  ): void => {
    moveFocus.current = pending;
    reportQueueEdit(edit);
    if (!pending) return;
    const settle = (): void => {
      pending.settled = true;
      setMoveSettledTick((tick) => tick + 1);
    };
    void edit.then(settle, settle);
  };

  const endDrag = (): void => {
    dragFrom.current = undefined;
    setDrop(undefined);
  };

  const renderRow = ({ track, index }: QueueEntry): JSX.Element => {
    const active = index === current;
    const upcoming = index > current;
    const editable = upcoming && !stationPlaying;
    return (
      <li
        onDragOver={(event) => {
          const from = dragFrom.current;
          if (!editable || from === undefined) return;
          event.preventDefault();
          // The song takes this row's place: after it going down.
          if (from === index) setDrop(undefined);
          else if (drop?.index !== index) {
            setDrop({ index, below: from < index });
          }
        }}
        onDragLeave={(event) => {
          // Also fired on moving between the row's own children.
          const next = event.relatedTarget;
          if (next instanceof Node && event.currentTarget.contains(next))
            return;
          setDrop((over) => (over?.index === index ? undefined : over));
        }}
        onDrop={(event) => {
          const from = dragFrom.current;
          endDrag();
          if (from === undefined || !editable || from === index) return;
          event.preventDefault();
          moveTo(from, index);
        }}
      >
        <div
          className={[
            "queue-row-shell",
            active ? "is-active" : "",
            drop?.index === index
              ? drop.below
                ? "is-drop-below"
                : "is-drop-above"
              : "",
          ]
            .filter(Boolean)
            .join(" ")}
          {...trackContextAttributes(track)}
          {...(editable ? { "data-context-queue-index": String(index) } : {})}
          draggable={editable}
          onDragStart={(event) => {
            if (!editable) return;
            // A virtual list can unmount a dragged row, which then never ends.
            setDrop(undefined);
            dragFrom.current = index;
            if (event.dataTransfer) {
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("text/plain", String(index));
            }
          }}
          onDragEnd={endDrag}
        >
          <button
            className={`queue-row ${active ? "is-active" : ""}`.trim()}
            type="button"
            data-row-play
            aria-label={`${active ? "Playing" : "Play"} ${track.title} by ${track.artistName}`}
            aria-current={active ? "true" : undefined}
            onClick={() => playQueueItem(index)}
          >
            <span className="queue-index" aria-hidden="true">
              {active ? <AudioLines aria-hidden="true" size={14} /> : index + 1}
            </span>
            <Artwork track={track} size="sm" alt="" />
            <span className="queue-copy">
              <strong title={track.title}>{track.title}</strong>
              <small title={track.artistName}>{track.artistName}</small>
            </span>
            {active ? <span className="now-playing-label">Playing</span> : null}
          </button>
          <div className="queue-row-tools">
            {editable ? (
              <>
                <button
                  className="queue-row-action"
                  type="button"
                  data-queue-action="up"
                  aria-label={`Move ${track.title} up`}
                  title="Move up"
                  // Autoplay songs sit in their own section, past the user's.
                  disabled={
                    index === current + 1 || queue[index - 1]?.autoplay === true
                  }
                  onClick={(event) =>
                    moveTo(
                      index,
                      index - 1,
                      event.currentTarget === document.activeElement
                        ? "up"
                        : undefined,
                    )
                  }
                >
                  <ChevronUp aria-hidden="true" size={15} />
                </button>
                <button
                  className="queue-row-action"
                  type="button"
                  data-queue-action="down"
                  aria-label={`Move ${track.title} down`}
                  title="Move down"
                  disabled={
                    index === queue.length - 1 ||
                    queue[index + 1]?.autoplay === true
                  }
                  onClick={(event) =>
                    moveTo(
                      index,
                      index + 1,
                      event.currentTarget === document.activeElement
                        ? "down"
                        : undefined,
                    )
                  }
                >
                  <ChevronDown aria-hidden="true" size={15} />
                </button>
                <button
                  className="queue-row-action"
                  type="button"
                  data-queue-action="remove"
                  aria-label={`Remove ${track.title} from queue`}
                  title="Remove from queue"
                  onClick={(event) =>
                    trackEdit(
                      controller.removeQueueItem(index, track.id),
                      event.currentTarget === document.activeElement
                        ? {
                            trackId: track.id,
                            index,
                            action: "remove",
                            settled: false,
                          }
                        : undefined,
                    )
                  }
                >
                  <X aria-hidden="true" size={15} />
                </button>
              </>
            ) : null}
            {moreAction(track)}
          </div>
        </div>
      </li>
    );
  };

  const history = playHistory;
  // History rows play on click. Their classes differ from the queue's rows.
  const renderHistoryRow = (track: Track): JSX.Element => (
    <li key={track.id}>
      <div className="queue-history-shell" {...trackContextAttributes(track)}>
        <button
          className="queue-history-row"
          type="button"
          data-row-play
          aria-label={`Play ${track.title} by ${track.artistName}`}
          onClick={(event) => {
            historyPressed.current =
              event.currentTarget === document.activeElement
                ? track.id
                : undefined;
            void controller.playFromHistory(track).catch(reportActionError);
          }}
        >
          <span className="queue-index" aria-hidden="true">
            <HistoryIcon aria-hidden="true" size={13} />
          </span>
          <Artwork track={track} size="sm" alt="" />
          <span className="queue-copy">
            <strong title={track.title}>{track.title}</strong>
            <small title={track.artistName}>{track.artistName}</small>
          </span>
        </button>
        <div className="queue-row-tools">
          {moreAction(track, "queue-history-more")}
        </div>
      </div>
    </li>
  );
  const historySection =
    history.length > 0 ? (
      <section
        ref={historyRef}
        className="queue-history"
        aria-labelledby="queue-history-heading"
      >
        <h3 id="queue-history-heading">History</h3>
        <ol className="queue-history-list" aria-label="Songs played earlier">
          {history.map(renderHistoryRow)}
        </ol>
      </section>
    ) : null;
  const emptyQueue = (
    <div className="queue-empty empty-state compact">
      <span className="empty-icon">
        <ListMusic aria-hidden="true" size={22} strokeWidth={1.8} />
      </span>
      <strong>Playing Next is empty</strong>
      <p>
        Play anything — a song, playlist, or album — and the rest of the queue
        will appear here.
      </p>
    </div>
  );

  // Autoplay rows play on click; they have no edit controls and no drag.
  const renderAutoplayRow = ({ track, index }: QueueEntry): JSX.Element => (
    <li key={`${track.id}-${index}`}>
      <div className="queue-row-shell" {...trackContextAttributes(track)}>
        <button
          className="queue-row"
          type="button"
          data-row-play
          aria-label={`Play ${track.title} by ${track.artistName}`}
          onClick={() => playQueueItem(index)}
        >
          <span className="queue-index" aria-hidden="true">
            {index + 1}
          </span>
          <Artwork track={track} size="sm" alt="" />
          <span className="queue-copy">
            <strong title={track.title}>{track.title}</strong>
            <small title={track.artistName}>{track.artistName}</small>
          </span>
        </button>
        <div className="queue-row-tools">{moreAction(track)}</div>
      </div>
    </li>
  );

  return (
    <aside
      ref={drawerRef}
      className="queue-drawer"
      aria-label="Playing Next"
      aria-hidden={closing || undefined}
      data-state={closing ? "closing" : "open"}
    >
      <div className="queue-header">
        <div>
          <h2 ref={headingRef} tabIndex={-1}>
            Playing Next
          </h2>
        </div>
        <IconButton
          icon={X}
          label="Close Playing Next"
          onClick={controller.toggleQueue}
        />
      </div>
      {queue.length === 0 ? (
        historySection ? (
          <div key="empty" ref={scrollRef} className="queue-scroll">
            {historySection}
            {emptyQueue}
          </div>
        ) : (
          emptyQueue
        )
      ) : (
        <>
          <div className="queue-toolbar">
            <button
              type="button"
              onClick={(event) =>
                requestPlaylistDialog(
                  "create",
                  // The whole playlist, including songs still to be added.
                  controller.fullQueue() ?? queue,
                  event.currentTarget,
                )
              }
            >
              <ListPlus aria-hidden="true" size={15} />
              Save as playlist
            </button>
            {stationPlaying ? null : (
              <button
                type="button"
                aria-label="Clear Playing Next"
                disabled={upcomingCount === 0}
                onClick={() => reportQueueEdit(controller.clearUpNext())}
              >
                <ListX aria-hidden="true" size={15} />
                Clear
              </button>
            )}
          </div>
          <div key="queue" ref={scrollRef} className="queue-scroll">
            {historySection}
            <VirtualList
              items={listEntries}
              getKey={({ track, index }) => `${track.id}-${index}`}
              renderRow={renderRow}
              className="queue-list"
              aria-label="Queued songs"
              scrollParentSelector=".queue-scroll"
              revealIndex={current}
            />
            {restCount > 0 ? (
              <p className="queue-rest-note">
                {restCount === 1
                  ? "1 more song is added as the queue plays."
                  : `${restCount.toLocaleString()} more songs are added as the queue plays.`}
              </p>
            ) : null}
            {showAutoplay || showAutoplayOff ? (
              <section
                className="queue-autoplay"
                aria-labelledby="queue-autoplay-heading"
              >
                <div className="queue-autoplay-head">
                  <h3 id="queue-autoplay-heading">Autoplay</h3>
                  <button
                    className={`queue-autoplay-toggle ${autoplayOn ? "is-active" : ""}`.trim()}
                    type="button"
                    aria-label="Autoplay"
                    aria-pressed={autoplayOn}
                    disabled={repeating}
                    title={
                      repeating
                        ? "Turn off Repeat to use Autoplay"
                        : autoplayOn
                          ? "Turn off Autoplay"
                          : "Turn on Autoplay"
                    }
                    onClick={toggleAutoplay}
                  >
                    <InfinityIcon aria-hidden="true" size={16} />
                  </button>
                </div>
                {showAutoplay ? (
                  <ol
                    className="queue-autoplay-list"
                    aria-label="Autoplay songs"
                  >
                    {autoplayEntries.map(renderAutoplayRow)}
                  </ol>
                ) : null}
              </section>
            ) : null}
          </div>
        </>
      )}
    </aside>
  );
}
