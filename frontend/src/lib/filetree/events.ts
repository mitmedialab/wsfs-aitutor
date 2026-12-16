import type {
  FileTreeAddEvent,
  FileTreeBatchEvent,
  FileTreeDropContext,
  FileTreeDropResult,
  FileTreeMoveEvent,
  FileTreeMutationEvent,
  FileTreeRemoveEvent,
  FileTreeRenameEvent,
  FileTreeResetEvent,
} from "@pierre/trees";

/** Stops the handlers it was returned for. Calling it twice does nothing more. */
export type Unsubscribe = () => void;

/**
 * What the tree says, by name, with each event's arguments. Subscribe with
 * `Tree.Model`'s `subscribe`. A draft (see its `draft`) is not announced until
 * it is named: then it arrives as `added` under its final path.
 */
export type Events = {
  /** A file or folder appeared. */
  added: [event: FileTreeAddEvent];
  /** A file or folder went. */
  removed: [event: FileTreeRemoveEvent];
  /** A file or folder moved, by a rename or a drop. */
  moved: [event: FileTreeMoveEvent];
  /** The whole tree was replaced. */
  reset: [event: FileTreeResetEvent];
  /** Several changes landed together. */
  batched: [event: FileTreeBatchEvent];
  /**
   * Any of the five above, said just before the specific one. A named draft's
   * `added` comes without it.
   */
  mutated: [event: FileTreeMutationEvent];
  "selection changed": [paths: readonly string[]];
  /** The focused row changed; `null` when nothing is focused. */
  "focus changed": [path: string | null];
  /** The search box changed; `null` when it was closed. */
  "search changed": [value: string | null];
  /** Someone finished renaming a row in place. */
  renamed: [event: FileTreeRenameEvent];
  /** A rename was refused, with the reason to show. A blank name says "Name cannot be empty." */
  "rename refused": [error: string];
  /** Someone dropped rows somewhere they were allowed to go. */
  dropped: [event: FileTreeDropResult];
  /** A drop was refused, with the reason and where it was aimed. */
  "drop refused": [error: string, context: FileTreeDropContext];
};

/** A handler for any of the {@link Events}, by name. Leave out the ones you don't need. */
export type Handlers = {
  [Name in keyof Events]?: (...args: Events[Name]) => void;
};

/** Storing handlers by name erases their argument types; the two public methods restore them. */
type ErasedHandler = (...args: any[]) => void;

/** Hands each named event to the handlers subscribed to it, in the order they subscribed. */
export class Emitter {
  readonly #byName = new Map<keyof Events, Set<ErasedHandler>>();

  /** Start calling `handlers`. Returns the {@link Unsubscribe} that stops all of them. */
  subscribe(handlers: Handlers): Unsubscribe {
    const removals = Object.entries(handlers)
      .filter(([, handler]) => handler !== undefined)
      .map(([name, handler]) => this.#add(name as keyof Events, handler));
    return () => {
      for (const remove of removals) remove();
    };
  }

  /**
   * Call every handler for `name` with `args`. Who hears it is fixed when the
   * call starts: unsubscribing during it, from any handler, takes effect from
   * the next event.
   */
  emit<Name extends keyof Events>(name: Name, ...args: Events[Name]): void {
    const handlers = this.#byName.get(name);
    if (handlers === undefined) return;
    for (const handler of [...handlers]) handler(...args);
  }

  #add(name: keyof Events, handler: ErasedHandler): Unsubscribe {
    const handlers = this.#byName.get(name) ?? new Set<ErasedHandler>();
    this.#byName.set(name, handlers);
    handlers.add(handler);
    return () => {
      handlers.delete(handler);
    };
  }
}

/** Says a tree mutation twice: as `mutated`, then by the name for its operation. */
export const announceMutation = (
  emitter: Emitter,
  event: FileTreeMutationEvent,
): void => {
  emitter.emit("mutated", event);
  switch (event.operation) {
    case "add":
      return emitter.emit("added", event);
    case "remove":
      return emitter.emit("removed", event);
    case "move":
      return emitter.emit("moved", event);
    case "reset":
      return emitter.emit("reset", event);
    case "batch":
      return emitter.emit("batched", event);
  }
};
