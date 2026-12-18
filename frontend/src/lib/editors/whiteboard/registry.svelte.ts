/**
 * The boards open right now, for the tutor.
 *
 * Deliberately free of tldraw at runtime (types only), so the chat can import
 * this without pulling the whiteboard into every page.
 */
import type { Item, AddedShape, Summary, Update } from "./operations";
import type { GraphChange, GraphSpec } from "./desmos";

/**
 * One open board, as the tutor's tools reach it (`tutor/tools.ts`):
 * registered with {@link boards} by `BoardView` while it is shown. Every
 * change is the tutor's, marked `by: "tutor"` unless `add` is told otherwise.
 */
export type BoardHandle = {
  /** The open file's id. */
  entry: string;
  /** The file's path in the workspace. */
  path: string;
  /** The board as the tutor reads it: one short entry per shape. */
  summary: () => Summary;
  /** What the person sees, as a PNG; `undefined` when it cannot be drawn. */
  picture: () => Promise<Blob | undefined>;
  /** Put new things on the board, placed beside what is there unless told where: what was made, and where. */
  add: (items: Item[], by?: "tutor" | "student") => Promise<AddedShape[]>;
  /** Change shapes by id: the ids that were not there. */
  update: (changes: Update[]) => string[];
  /** Take shapes off by id: the ids that were already gone. */
  remove: (ids: string[]) => string[];
  /** Change a Desmos graph on the board: the graph as it now is. */
  editGraph: (id: string, change: GraphChange) => Promise<GraphSpec>;
};

/** The open boards, most recently used first. Use the one instance, {@link boards}. */
class Boards {
  #open = $state<{ handle: BoardHandle; active: number }[]>([]);

  /** Every open board, most recently used first. */
  get all(): BoardHandle[] {
    return [...this.#open].sort((a, b) => b.active - a.active).map(({ handle }) => handle);
  }

  /** The board the person is working on: the one they touched last. */
  get current(): BoardHandle | undefined {
    return this.all[0];
  }

  /** Register a board as open and the most recently used, in place of any earlier handle for its file. */
  register(handle: BoardHandle) {
    this.#open = [...this.#open.filter((o) => o.handle.entry !== handle.entry), { handle, active: Date.now() }];
  }

  /** Mark a board as the one the person is working on now. */
  markActive(entry: string) {
    const slot = this.#open.find((o) => o.handle.entry === entry);
    if (slot) slot.active = Date.now();
  }

  /** Forget a board, whichever handle registered it. */
  unregister(entry: string) {
    this.#open = this.#open.filter((o) => o.handle.entry !== entry);
  }
}

/** The boards open in this tab, for the tutor. See {@link Boards}. */
export const boards = new Boards();
