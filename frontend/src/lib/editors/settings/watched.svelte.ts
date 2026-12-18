/**
 * Where a workspace's watched files stand: the files the app acts on
 * (`FILESYSTEMS.md`, "Files the app acts on"), as `GET
 * /wsfs/workspaces/{id}/watched` tells them.
 *
 * ONE LIST PER WORKSPACE, fetched once when a file of it is first opened and
 * kept for the tab (`watchedFiles`). It is what decides that a file opens as
 * a form: a file at the workspace's root, whose name the list names, with a
 * schema (`formAt`). Not the name alone, since a `settings.json` in a
 * student's own work is just text.
 *
 * FOLLOWED AFTER A WRITE. The server checks a watched file about half a
 * second after the writes to it settle, and an editor saves about half a
 * second after typing stops. So after a write (`wrote`) the list is fetched
 * again a moment later, and again every second or so while a file is still
 * on its way: written here and not saved yet, or saved and not checked yet
 * (`looked_at` is not `current`). A few tries, then it stops.
 */
import { request } from "../../api";
import type { WatchedState } from "../../client";
import { normalize } from "../../wsfs/paths";

/** How the list is fetched: the route, unless a test says otherwise. */
export type Fetch = (workspaceId: string) => Promise<WatchedState[]>;

/**
 * How long to wait after a write, between tries, and how many tries; and how
 * long a file at the root waits for the first answer.
 */
export type Timing = { settle: number; every: number; tries: number; patience?: number };

const fetchWatched: Fetch = (workspaceId) =>
  request("watchedWsfsWorkspacesWorkspaceIdWatchedGet", "query", { workspaceId });

/** A watched file with a schema: one that can be drawn as a form. */
export type FormFile = WatchedState & { schema: Record<string, unknown> };

/** Whether `path` names a file at the root of its workspace, and which. */
const rootName = (path: string): string | undefined => {
  const name = normalize(path);
  return name !== "" && !name.includes("/") ? name : undefined;
};

/** Whether `path` is at the root of its workspace, where a watched file can be. */
export const atRoot = (path: string) => rootName(path) !== undefined;

export class WatchedFiles {
  /** The list as last fetched; undefined until the first answer (or failure, which answers none). */
  states = $state.raw<WatchedState[] | undefined>(undefined);

  readonly workspaceId: string;
  readonly #fetch: Fetch;
  readonly #timing: Timing;
  /** The newest fetch: an older one that answers late is not let over it. */
  #asked = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #tries = 0;
  /** Files written here, and the version each held when it was: still that one means the save hasn't landed. */
  readonly #written = new Map<string, string | null>();

  constructor(
    workspaceId: string,
    { fetch = fetchWatched, timing = { settle: 1200, every: 1000, tries: 10 } }: { fetch?: Fetch; timing?: Timing } = {},
  ) {
    this.workspaceId = workspaceId;
    this.#fetch = fetch;
    this.#timing = timing;
    void this.refresh();
    // A file at the root waits for the first answer, but not for ever: past
    // this, it opens as what it is otherwise, and as a form once the list comes.
    setTimeout(() => (this.states ??= []), timing.patience ?? 4000);
  }

  /** Whether the list is still on its way: a file at the root waits for it before it is drawn as anything. */
  get pending(): boolean {
    return this.states === undefined;
  }

  /** The watched file at `path`: at the workspace's root, and named by the list. */
  at(path: string): WatchedState | undefined {
    const name = rootName(path);
    return name === undefined ? undefined : this.states?.find((state) => state.name === name);
  }

  /** The watched file at `path`, if it has a schema to draw it as a form with. */
  formAt(path: string): FormFile | undefined {
    const state = this.at(path);
    return state?.schema ? (state as FormFile) : undefined;
  }

  /** Fetch the list once. A failure keeps what was known, or knows of none. */
  async refresh(): Promise<void> {
    const asked = ++this.#asked;
    let answer: WatchedState[] | undefined;
    try {
      answer = await this.#fetch(this.workspaceId);
    } catch {
      answer = undefined;
    }
    if (asked !== this.#asked) return;
    if (answer !== undefined) this.states = answer;
    else this.states ??= [];
  }

  /** Fetch now, and keep fetching for a while if a file is still on its way. */
  follow(): void {
    this.#tries = 0;
    this.#after(0);
  }

  /** The file at `path` was written: follow it once the write has had time to be saved. */
  wrote(path: string): void {
    const name = rootName(path);
    if (name === undefined) return;
    if (!this.#written.has(name)) this.#written.set(name, this.at(name)?.current ?? null);
    this.#tries = 0;
    this.#after(this.#timing.settle);
  }

  /** Stop following. */
  stop(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #after(milliseconds: number) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#check(), milliseconds);
  }

  async #check() {
    await this.refresh();
    this.#tries += 1;
    for (const [name, held] of this.#written) if (this.at(name)?.current !== held) this.#written.delete(name);
    if (this.#unsettled() && this.#tries < this.#timing.tries) this.#after(this.#timing.every);
    else this.#written.clear();
  }

  /** Whether a file is still on its way: written and not saved, or saved and not checked. */
  #unsettled(): boolean {
    return (
      this.#written.size > 0 ||
      (this.states ?? []).some((state) => state.current !== null && state.looked_at !== state.current)
    );
  }
}

const byWorkspace = new Map<string, WatchedFiles>();

/** The watched files of this workspace, fetched once for the tab. */
export const watchedFiles = (workspace: { id: string }): WatchedFiles => {
  let watched = byWorkspace.get(workspace.id);
  if (!watched) byWorkspace.set(workspace.id, (watched = new WatchedFiles(workspace.id)));
  return watched;
};
