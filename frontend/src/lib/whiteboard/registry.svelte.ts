/**
 * The boards open right now, for the tutor.
 *
 * Deliberately free of tldraw at runtime (types only), so the chat can import
 * this without pulling the whiteboard into every page.
 */
import type { Item, Made, Summary, Update } from "./operations";
import type { GraphChange, GraphSpec } from "./desmos";

export type BoardHandle = {
  entry: string;
  path: string;
  summary: () => Summary;
  picture: () => Promise<Blob | undefined>;
  add: (items: Item[], by?: "tutor" | "student") => Promise<Made[]>;
  update: (changes: Update[]) => string[];
  remove: (ids: string[]) => string[];
  editGraph: (id: string, change: GraphChange) => Promise<GraphSpec>;
};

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

  opened(handle: BoardHandle) {
    this.#open = [...this.#open.filter((o) => o.handle.entry !== handle.entry), { handle, active: Date.now() }];
  }

  touched(entry: string) {
    const held = this.#open.find((o) => o.handle.entry === entry);
    if (held) held.active = Date.now();
  }

  closed(entry: string) {
    this.#open = this.#open.filter((o) => o.handle.entry !== entry);
  }
}

export const boards = new Boards();
