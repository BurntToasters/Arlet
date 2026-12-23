import { ListMusic } from "lucide-preact";
import type { JSX } from "preact";
import { useRef } from "preact/hooks";
import { useAppController, useAppSelector } from "../app/context.tsx";
import type { QueueQuestion } from "../state-types.ts";
import { useModalDialog } from "./use-modal-dialog.ts";

function questionText({ kind, count }: QueueQuestion): string {
  const added =
    count === 1
      ? "You added 1 song that hasn't played yet."
      : `You added ${count.toLocaleString()} songs that haven't played yet.`;
  if (kind === "station") {
    return `${added} A station can't hold ${count === 1 ? "it" : "them"}.`;
  }
  return `${added} Keep plays ${count === 1 ? "it" : "them"} after the first song of your new choice.`;
}

function Dialog({ question }: { question: QueueQuestion }): JSX.Element {
  const controller = useAppController();
  const dialogRef = useRef<HTMLElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const keepButton = useRef<HTMLButtonElement>(null);
  const station = question.kind === "station";

  useModalDialog(dialogRef, {
    // Enter loses nothing: it keeps the songs, or cancels for a station.
    initialFocus: () => (station ? cancelButton.current : keepButton.current),
    deferFocus: true,
    escapeAnywhere: true,
    onEscape: (event) => {
      event.preventDefault();
      event.stopPropagation();
      controller.answerQueueQuestion("cancel");
    },
  });

  return (
    <div className="update-modal-scrim" role="presentation">
      <section
        ref={dialogRef}
        className="update-modal queue-choice-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="queue-choice-title"
        aria-describedby="queue-choice-text"
      >
        <div className="update-modal-icon" aria-hidden="true">
          <ListMusic size={20} strokeWidth={1.8} />
        </div>
        <p className="eyebrow">Playing Next</p>
        <h2 id="queue-choice-title">
          {station ? "Clear your queued songs?" : "Keep your queued songs?"}
        </h2>
        <p id="queue-choice-text">{questionText(question)}</p>
        <div className="update-modal-actions">
          <button
            ref={cancelButton}
            className="secondary-button"
            type="button"
            onClick={() => controller.answerQueueQuestion("cancel")}
          >
            Cancel
          </button>
          <button
            className="secondary-button"
            type="button"
            onClick={() => controller.answerQueueQuestion("clear")}
          >
            Clear
          </button>
          {station ? null : (
            <button
              ref={keepButton}
              className="primary-button"
              type="button"
              onClick={() => controller.answerQueueQuestion("keep")}
            >
              Keep
            </button>
          )}
        </div>
      </section>
    </div>
  );
}

/** Asks what happens to the added songs before a Play would drop them. */
export function QueueChoiceDialog(): JSX.Element | null {
  const question = useAppSelector((store) => store.ui.queueQuestion);
  return question ? <Dialog key={question.id} question={question} /> : null;
}
