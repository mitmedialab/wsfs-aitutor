/**
 * ADD-ONS: experiments that live beside the workspace instead of inside it.
 *
 * An add-on is handed a `WorkspaceHandle` when the workspace is ready, hears
 * what the person does through it, and may put a banner above the workspace
 * or its own panel where the assistant would be. It is given to the workspace
 * as one entry of the `addons` prop (`Workspace.svelte`, `WorkspacePane`),
 * and `Workspace.svelte` itself never has to learn about it.
 *
 * How to write one: `ADDONS.md` at the root of the repository. Two small
 * ones to copy from: `examples/`.
 */
import type { Snippet } from "svelte";
import type { AsideHandle } from "../workspace/handles";

export { Events } from "./events";
export { createComponentSnippet } from "./drawn";
export type { AsideHandle };

/** What the workspace says to its add-ons, and what it says with each. */
export type WorkspaceEvents = {
  /**
   * Anything the person did, wherever they did it. `kind` is one of: `edit`
   * (typing in a file), `prompt typing` (typing to the tutor), `asked`,
   * `run` (a run started), `panel opened`, `panel active`, `panel closed`,
   * or `interaction` (a click, key or scroll anywhere in the workspace, said
   * at most every two seconds). Kinds may be added; ignore the ones you do
   * not know.
   */
  action: { kind: string; what: Record<string, unknown> };
  /** A run in a file's terminal has ended, and how. */
  runEnd: { entry: string; path: string; ok: boolean; because?: string };
  /** A file has been opened in a tab of its own. */
  fileOpen: { entry: string; path: string };
};

/** The file the person is looking at: the first one on screen. */
export type FileOnScreen = { entry: string; path: string; text: string };

/**
 * What an add-on is given: the workspace, as far as an experiment needs it.
 *
 * `settle`, `open`, `run` and `highlight` are `AsideHandle`'s, which an add-on's
 * own panel is also handed; see `workspace/handles.ts` for each.
 */
export interface WorkspaceHandle extends AsideHandle {
  /** Hear `event` until the function this returns is called. */
  on<Event extends keyof WorkspaceEvents>(
    event: Event,
    listener: (detail: WorkspaceEvents[Event]) => void,
  ): () => void;
  /** The file on screen and its text as it is now, or `undefined` if none is. */
  readFileOnScreen(): FileOnScreen | undefined;
  tutor: {
    /**
     * Put a question to the tutor as if the person had asked it, with every
     * file on screen. `context` travels with the question for the tutor and
     * is not shown as part of it. Answered in the assistant.
     */
    ask(prompt: string, context?: string): Promise<void>;
  };
}

/**
 * An add-on, as the workspace's `addons` prop takes it. Only `attach` is
 * required; see `examples/` for two.
 */
export interface WorkspaceAddOn {
  /**
   * Called once the workspace is ready, with the handle; returns what undoes
   * it (listeners, timers), which is called when the workspace goes.
   */
  attach(workspace: WorkspaceHandle): () => void;
  /**
   * Drawn above the workspace (by `WorkspacePane`), beside its own notices,
   * for as long as the add-on is attached. Draw nothing when there is
   * nothing to say. See `createComponentSnippet` for a component as a banner.
   */
  banner?: Snippet;
  /**
   * A panel of the add-on's own, drawn where the assistant would be: the
   * assistant is not shown, and the file tree is fixed (nothing created,
   * renamed, deleted, uploaded or downloaded). The first add-on with one
   * has the place.
   */
  aside?: Snippet<[AsideHandle]>;
  /** Whether a file opens read-only here, decided as it opens. */
  readonly?: (path: string) => boolean;
  /**
   * Whether the workspace may be downloaded as a copy while this add-on is
   * attached. Undefined is yes, unless the add-on has an `aside`.
   */
  downloadable?: boolean;
}
