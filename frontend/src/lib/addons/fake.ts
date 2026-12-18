import { Events } from "./events";
import type { FileOnScreen, WorkspaceEvents, WorkspaceHandle } from "./index";

/**
 * A workspace handle with no workspace behind it, for testing an add-on:
 * say events to it as the workspace would, and read back what it was asked
 * to do. `prompts` is every question put to the tutor, `openedPaths` every path
 * opened, `highlights` every range marked.
 *
 * @param fileOnScreen What `handle.readFileOnScreen()` answers: the file on screen, or
 * none.
 * @example
 * const { handle, say, prompts } = fakeWorkspace();
 * const detach = myAddOn.attach(handle);
 * say("action", { kind: "edit", what: {} });
 */
export const fakeWorkspace = (fileOnScreen?: FileOnScreen) => {
  const events = new Events<WorkspaceEvents>();
  const prompts: { prompt: string; context?: string }[] = [];
  const openedPaths: string[] = [];
  const highlights: { path: string; from: number; to: number }[] = [];
  const handle: WorkspaceHandle = {
    on: (event, listener) => events.on(event, listener),
    readFileOnScreen: () => fileOnScreen,
    tutor: { ask: async (prompt, context) => void prompts.push({ prompt, context }) },
    settle: async () => {},
    open: async (path) => void openedPaths.push(path),
    run: async () => undefined,
    highlight: async (path, from, to) => (highlights.push({ path, from, to }), () => {}),
  };
  const say = <Event extends keyof WorkspaceEvents>(event: Event, detail: WorkspaceEvents[Event]) =>
    events.say(event, detail);
  return { handle, say, prompts, openedPaths, highlights };
};
