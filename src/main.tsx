import { render } from "preact";
import { useState } from "preact/hooks";
import type { JSX } from "preact";
import { App } from "./app/App.tsx";
import { safeErrorMessage } from "./app/controller-support.ts";
import { ErrorBoundary } from "./components/ErrorBoundary.tsx";
import { createAppController } from "./app/controller.ts";
import { initializeApplication } from "./app-init.ts";
import { createHashRouter } from "./routing/router.ts";
import { getState, setNavigation } from "./state.ts";
import {
  DiagnosticsStore,
  createTauriDiagnosticsAdapter,
} from "./diagnostics/index.ts";
import "./styles/tokens.css";
import "./styles/base.css";

const mount = document.getElementById("app");

function FatalErrorScreen({
  onCopy,
}: {
  onCopy: () => Promise<void>;
}): JSX.Element {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const copy = (): void => {
    void onCopy().then(
      () => setCopyState("copied"),
      () => setCopyState("failed"),
    );
  };
  return (
    <section className="empty-state fatal-render-error">
      <h2>Arlet ran into a problem</h2>
      <p>
        Reload to continue. Copy the diagnostics report to share what happened.
      </p>
      <div
        className="empty-action"
        style={{
          display: "inline-flex",
          gap: "8px",
          flexWrap: "wrap",
          justifyContent: "center",
        }}
      >
        <button
          className="primary-button"
          type="button"
          onClick={() => location.reload()}
        >
          Reload Arlet
        </button>
        <button className="secondary-button" type="button" onClick={copy}>
          {copyState === "copied" ? "Copied" : "Copy diagnostics report"}
        </button>
      </div>
      {copyState === "failed" ? (
        <p role="alert">Couldn't copy the report. Try again.</p>
      ) : null}
    </section>
  );
}

if (mount) {
  const diagnosticsStore = new DiagnosticsStore({
    persistence: createTauriDiagnosticsAdapter(),
  });
  diagnosticsStore.setMetadata({
    failures: getState().diagnostics.failures,
  });
  // The controller remains the owner of MusicKit; the diagnostics store only
  // receives already-redacted log messages.
  const appController = createAppController({ diagnosticsStore });
  const router = createHashRouter();
  router.subscribe((route) => setNavigation(route));
  router.start();
  // Last resort if the shell itself fails to render: the window is
  // frameless, so a blank page would leave no way to recover but the tray.
  render(
    <ErrorBoundary
      onError={(error) =>
        appController.log(`Arlet failed to render: ${safeErrorMessage(error)}`)
      }
      fallback={() => (
        <FatalErrorScreen
          onCopy={() => appController.copyDiagnosticsReport()}
        />
      )}
    >
      <App
        controller={appController}
        router={router}
        diagnosticsStore={diagnosticsStore}
      />
    </ErrorBoundary>,
    mount,
  );
  void initializeApplication(appController, diagnosticsStore);
}
