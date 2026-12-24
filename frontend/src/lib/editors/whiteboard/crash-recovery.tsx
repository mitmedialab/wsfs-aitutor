/** @jsxImportSource react */
// Auto-recovery for the tldraw "disposed editor" crash that occurs after the
// tab idles and the file's room reconnects:
//
//   TypeError: Cannot read properties of undefined (reading 'screenBounds')
//   TypeError: Cannot read properties of undefined (reading 'currentPageId')
//
// Recovery = remount the entire whiteboard subtree with a fresh React key.
// The board lives in its file's shared text (`text-records.ts`), so a remount
// reads all of it back — the user just sees a brief "Reconnecting…" flash
// instead of tldraw's "Something went wrong / Refresh Page" dialog.
//
// Three capture paths are covered:
//   1. Errors caught by tldraw's own internal error boundary
//      -> intercepted by TldrawAutoRecoverFallback (passed via <Tldraw components>)
//   2. Errors that bubble to React outside tldraw's boundary
//      -> caught by CrashRecovery's componentDidCatch
//   3. Uncaught TypeErrors thrown outside React render entirely
//      (raf ticks, resize observers, reactive signal recomputation)
//      -> caught by the window "error" / "unhandledrejection" listeners

import React from "react";

const TLDRAW_CRASH =
  /Cannot read properties of undefined \(reading '(screenBounds|currentPageId)'\)/;

/** Whether an error is the disposed-editor crash this file recovers from. */
export const isTldrawCrash = (err: unknown): err is TypeError =>
  err instanceof TypeError && TLDRAW_CRASH.test(err.message);

// ---------------------------------------------------------------------------
// Context: lets the tldraw ErrorFallback (rendered deep inside tldraw's own
// boundary) reach up and ask the wrapper to remount everything.
// ---------------------------------------------------------------------------

/** How a component inside {@link CrashRecovery} asks it to remount the board. */
export const CrashRecoveryContext = React.createContext<{
  recover: () => void;
}>({ recover: () => {} });

// ---------------------------------------------------------------------------
// Drop-in replacement for tldraw's "Something went wrong" dialog.
// Pass via: <Tldraw components={{ ErrorFallback: TldrawAutoRecoverFallback }} />
// ---------------------------------------------------------------------------

/** tldraw's `ErrorFallback`, replaced: it asks {@link CrashRecovery} to remount instead of offering a refresh. */
export const TldrawAutoRecoverFallback = ({ error }: { error: unknown }) => {
  const { recover } = React.useContext(CrashRecoveryContext);
  React.useEffect(() => {
    console.error("[whiteboard] tldraw crashed, remounting", error);
    recover();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return <RecoveringIndicator />;
};

const RecoveringIndicator = () => (
  <div
    style={{
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      width: "100%",
      height: "100%",
      fontFamily: "Inter, sans-serif",
      fontSize: 14,
      color: "#666",
    }}
  >
    Reconnecting whiteboard…
  </div>
);

// ---------------------------------------------------------------------------
// The recovery wrapper itself (class component: React error boundaries
// require componentDidCatch / getDerivedStateFromError).
// ---------------------------------------------------------------------------

type CrashRecoveryProps = React.PropsWithChildren<{
  /** Called just before each remount (used to clear stale editor refs). */
  onRecover?: () => void;
}>;

type State = { epoch: number; crashed: boolean; dead: boolean };

const MAX_CRASHES = 10;
const CRASH_WINDOW_MS = 60_000;
const REMOUNT_DELAY_MS = 250;

/**
 * Wraps the board: on the disposed-editor crash, from any of the three paths
 * above, it shows "Reconnecting whiteboard…" and remounts its children.
 * After more than 10 crashes in a minute it stops, and offers a retry.
 */
export class CrashRecovery extends React.Component<CrashRecoveryProps, State> {
  state: State = { epoch: 0, crashed: false, dead: false };

  private crashTimes: number[] = [];
  private pending: ReturnType<typeof setTimeout> | null = null;
  // Stable context value so consumers don't re-render on every render pass.
  private ctx = { recover: () => this.recover() };

  // -- shared recovery path -------------------------------------------------

  private recover = () => {
    if (this.state.dead || this.pending) return;

    const now = Date.now();
    this.crashTimes = this.crashTimes.filter((t) => now - t < CRASH_WINDOW_MS);
    this.crashTimes.push(now);

    // Crash-looping (e.g. the error is deterministic on mount): stop trying
    // and show a manual retry UI instead of remounting forever.
    if (this.crashTimes.length > MAX_CRASHES) {
      this.setState({ dead: true, crashed: false });
      return;
    }

    this.setState({ crashed: true });

    // The error cascades (haveParentsChanged fires repeatedly), so multiple
    // errors can land in the same tick. Debounce: let the cascade settle,
    // then remount once.
    this.pending = setTimeout(() => {
      this.pending = null;
      this.props.onRecover?.();
      this.setState((s) => ({ epoch: s.epoch + 1, crashed: false }));
    }, REMOUNT_DELAY_MS);
  };

  private retryManually = () => {
    this.crashTimes = [];
    this.props.onRecover?.();
    this.setState((s) => ({ epoch: s.epoch + 1, crashed: false, dead: false }));
  };

  // -- path 2: React error boundary ------------------------------------------

  static getDerivedStateFromError(): Partial<State> {
    return { crashed: true };
  }

  componentDidCatch(error: Error) {
    console.error("[whiteboard] caught render error, remounting", error);
    this.recover();
  }

  // -- path 3: errors thrown outside React entirely ---------------------------

  private onWindowError = (event: ErrorEvent) => {
    if (isTldrawCrash(event.error)) {
      event.preventDefault();
      this.recover();
    }
  };

  private onRejection = (event: PromiseRejectionEvent) => {
    if (isTldrawCrash(event.reason)) {
      event.preventDefault();
      this.recover();
    }
  };

  componentDidMount() {
    window.addEventListener("error", this.onWindowError);
    window.addEventListener("unhandledrejection", this.onRejection);
  }

  componentWillUnmount() {
    window.removeEventListener("error", this.onWindowError);
    window.removeEventListener("unhandledrejection", this.onRejection);
    if (this.pending) clearTimeout(this.pending);
  }

  // -- render -----------------------------------------------------------------

  render() {
    if (this.state.dead) {
      return (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 12,
            alignItems: "center",
            justifyContent: "center",
            width: "100%",
            height: "100%",
            fontFamily: "Inter, sans-serif",
            fontSize: 14,
            color: "#444",
          }}
        >
          <span>The whiteboard keeps crashing.</span>
          <button
            onClick={this.retryManually}
            style={{
              padding: "6px 16px",
              borderRadius: 6,
              border: "1px solid #ccc",
              background: "white",
              cursor: "pointer",
              font: "inherit",
            }}
          >
            Try again
          </button>
        </div>
      );
    }

    if (this.state.crashed) return <RecoveringIndicator />;

    // Changing the Fragment key unmounts and remounts the entire subtree:
    // a fresh <Tldraw>, a fresh Editor, and a fresh binding to the file's
    // text (`bindStore`) that reads the board back.
    return (
      <CrashRecoveryContext.Provider value={this.ctx}>
        <React.Fragment key={this.state.epoch}>
          {this.props.children}
        </React.Fragment>
      </CrashRecoveryContext.Provider>
    );
  }
}
