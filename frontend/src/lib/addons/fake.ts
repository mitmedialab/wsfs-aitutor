import { Events } from "./events";
import type { Looking, WorkspaceEvents, WorkspaceHandle } from "./index";

/**
 * A workspace handle with no workspace behind it, for testing an add-on:
 * say events to it as the workspace would, and read back what it was asked
 * to do. `asked` is every question put to the tutor, `opened` every path
 * opened, `highlighted` every range marked.
 *
 * @param looking What `handle.looking()` answers: the file on screen, or
 * none.
 * @example
 * const { handle, say, asked } = fakeWorkspace();
 * const detach = myAddOn.attach(handle);
 * say("acted", { kind: "edit", what: {} });
 */
export const fakeWorkspace = (looking?: Looking) => {
  const events = new Events<WorkspaceEvents>();
  const prompts: { prompt: string; context?: string }[] = [];
  const opened: string[] = [];
  const highlights: { path: string; from: number; to: number }[] = [];
  const handle: WorkspaceHandle = {
    on: (event, listener) => events.on(event, listener),
    looking: () => looking,
    tutor: { ask: async (prompt, context) => void prompts.push({ prompt, context }) },
    settle: async () => {},
    open: async (path) => void opened.push(path),
    run: async () => undefined,
    highlight: async (path, from, to) => (highlights.push({ path, from, to }), () => {}),
  };
  const say = <Event extends keyof WorkspaceEvents>(event: Event, detail: WorkspaceEvents[Event]) =>
    events.say(event, detail);
  return { handle, say, asked: prompts, opened, highlighted: highlights };
};
