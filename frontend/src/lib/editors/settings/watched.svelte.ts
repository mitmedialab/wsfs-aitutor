/**
 * Where a workspace's watched files stand: the files the app acts on
 * (`FILESYSTEMS.md`, "Files the app acts on").
 *
 * ONE LIST PER OPEN WORKSPACE, fetched once (`GET /wsfs/workspaces/{id}/watched`)
 * when a file of it is first opened, and kept while the workspace is open
 * (`watchedFiles`). It is what decides that a file opens as a form: a file at
 * the workspace's root, whose name the list names, with a schema (`formAt`).
 * Not the name alone, since a `settings.json` in a student's own work is just
 * text.
 *
 * TOLD, NEVER ASKED AGAIN. After that one fetch, the workspace's event stream
 * says the rest (`Workspace.followWatchedFiles`): where each file stands as the stream
 * opens, and again each time the server checks one. Nothing here keeps a
 * timer or asks twice for the same thing. Of two states of one file, the one
 * the server checked later stands, whichever arrived last: the list's answer
 * can be overtaken by the stream while it is on its way. A state whose schema
 * hash is not that of the schema held (a deploy changed the settings) has the
 * list fetched again, once for each new hash.
 *
 * WHICH VERSION THE FILE HOLDS (`current`) is the open workspace's own view
 * of it, so a write shows as being checked the moment this client sees it,
 * and as checked once the server says so.
 */
import { request } from "../../api";
import type { WatchedState } from "../../client";
import type { Workspace } from "../../wsfs";
import { normalize } from "../../wsfs/paths";

/** How the list is fetched: the route, unless a test says otherwise. */
export type Fetch = (workspaceId: string) => Promise<WatchedState[]>;

/** What an open workspace says about its watched files and the files at its root. */
export type WorkspaceFeed = {
  /** Be told each state the stream says, the newest of each file first. Returns the unsubscribe. */
  watchStates: (listener: (state: WatchedState) => void) => () => void;
  /** The version the file at the root by this name holds, as this client shows it; undefined when it shows none. */
  version: (name: string) => string | null | undefined;
  /** Be told when any file changes. Returns the unsubscribe. */
  watchChanges: (listener: () => void) => () => void;
};

/** What an open workspace says, as `WatchedFiles` hears it. */
export const createWorkspaceFeed = (workspace: Workspace): WorkspaceFeed => ({
  watchStates: (listener) => workspace.followWatchedFiles(listener),
  version: (name) => {
    const entry = workspace.index().at(name);
    return entry === undefined || entry.type !== "file" ? undefined : (entry.content_version ?? null);
  },
  watchChanges: (listener) => workspace.watch(() => listener()),
});

const fetchWatched: Fetch = (workspaceId) =>
  request("listWatchedFilesWsfsWorkspacesWorkspaceIdWatchedGet", "query", { workspaceId });

/** A watched file with a schema: one that can be drawn as a form. */
export type FormFile = WatchedState & { schema: Record<string, unknown> };

/** Whether `path` names a file at the root of its workspace, and which. */
const rootName = (path: string): string | undefined => {
  const name = normalize(path);
  return name !== "" && !name.includes("/") ? name : undefined;
};

/** Whether `path` is at the root of its workspace, where a watched file can be. */
export const atRoot = (path: string) => rootName(path) !== undefined;

/**
 * When the server checked a file, to the microsecond, to tell which of two
 * states is newer; never checked is older than any check. `Date.parse` alone
 * stops at the millisecond, and the server says more.
 */
const readCheckTime = (state: WatchedState): number => {
  if (state.checked_at === null) return -Infinity;
  const fraction = /\.(\d+)/.exec(state.checked_at)?.[1] ?? "";
  return Date.parse(state.checked_at) * 1000 + Number(fraction.padEnd(6, "0").slice(3, 6));
};

/** Whether `one` was checked after `other`. */
const newer = (one: WatchedState, other: WatchedState) => readCheckTime(one) > readCheckTime(other);

export class WatchedFiles {
  /**
   * Each watched file, as the list and the stream last said it, with the
   * list's schema; undefined until the list first answers (or fails, which
   * answers none).
   */
  states = $state.raw<WatchedState[] | undefined>(undefined);
  /** The version each listed file holds, as the open workspace shows it. */
  #versions = $state.raw<ReadonlyMap<string, string | null | undefined>>(new Map());

  readonly workspaceId: string;
  readonly #fetch: Fetch;
  readonly #feed: WorkspaceFeed | undefined;
  /** The list as it last answered, schemas and all. */
  #list: WatchedState[] | undefined;
  /** The newest state the stream said of each file, by name. */
  readonly #streamStates = new Map<string, WatchedState>();
  /** The newest fetch: an older one that answers late is not let over it. */
  #fetchCount = 0;
  /** The schema hashes the list was fetched again for: once each. */
  readonly #refetchedHashes = new Set<string>();
  #patience: ReturnType<typeof setTimeout> | undefined;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(
    workspaceId: string,
    { fetch = fetchWatched, feed, patience = 4000 }: { fetch?: Fetch; feed?: WorkspaceFeed; patience?: number } = {},
  ) {
    this.workspaceId = workspaceId;
    this.#fetch = fetch;
    this.#feed = feed;
    void this.refresh();
    // A file at the root waits for the first answer, but not for ever: past
    // this, it opens as what it is otherwise, and as a form once the list
    // comes. Once, and gone when the list answers.
    this.#patience = setTimeout(() => (this.states ??= []), patience);
    if (feed) {
      this.#unsubscribe.push(
        feed.watchStates((state) => this.#receiveState(state)),
        feed.watchChanges(() => this.#look()),
      );
    }
  }

  /** Whether the list is still on its way: a file at the root waits for it before it is drawn as anything. */
  get pending(): boolean {
    return this.states === undefined;
  }

  /** The watched file at `path`: at the workspace's root, and named by the list. */
  at(path: string): WatchedState | undefined {
    const name = rootName(path);
    const state = name === undefined ? undefined : this.states?.find((one) => one.name === name);
    const current = state && this.#versions.get(state.name);
    return state && current !== undefined ? { ...state, current } : state;
  }

  /** The watched file at `path`, if it has a schema to draw it as a form with. */
  formAt(path: string): FormFile | undefined {
    const state = this.at(path);
    return state?.schema ? (state as FormFile) : undefined;
  }

  /** Fetch the list. A failure keeps what was known, or knows of none. */
  async refresh(): Promise<void> {
    const fetchNumber = ++this.#fetchCount;
    let answer: WatchedState[] | undefined;
    try {
      answer = await this.#fetch(this.workspaceId);
    } catch {
      answer = undefined;
    }
    if (fetchNumber !== this.#fetchCount) return;
    clearTimeout(this.#patience);
    if (answer !== undefined) this.#list = answer;
    this.#show();
  }

  /** Stop hearing the workspace. */
  stop(): void {
    clearTimeout(this.#patience);
    this.#unsubscribe.splice(0).forEach((unsubscribe) => unsubscribe());
  }

  /** The stream said where a file stands. */
  #receiveState(state: WatchedState) {
    const knownState = this.#streamStates.get(state.name);
    if (knownState && newer(knownState, state)) return;
    this.#streamStates.set(state.name, state);
    if (this.#list === undefined) return;
    this.#show();
    const listedState = this.#list.find((one) => one.name === state.name);
    const hash = state.schema_hash;
    if (listedState && hash !== null && hash !== listedState.schema_hash && !this.#refetchedHashes.has(hash)) {
      this.#refetchedHashes.add(hash);
      void this.refresh();
    }
  }

  /** What the list said, each file as the newer of the list and the stream, with the list's schema. */
  #show() {
    if (this.#list === undefined) {
      this.states ??= [];
      return;
    }
    this.states = this.#list.map((listedState) => {
      const streamState = this.#streamStates.get(listedState.name);
      return streamState && newer(streamState, listedState)
        ? { ...streamState, schema: listedState.schema, schema_hash: listedState.schema_hash }
        : listedState;
    });
    this.#look();
  }

  /** Which version each listed file holds now, as the open workspace shows it. */
  #look() {
    if (!this.#feed || !this.states) return;
    const versions = new Map(this.states.map(({ name }) => [name, this.#feed!.version(name)]));
    const same =
      versions.size === this.#versions.size &&
      [...versions].every(([name, version]) => this.#versions.get(name) === version);
    if (!same) this.#versions = versions;
  }
}

const byWorkspace = new WeakMap<Workspace, WatchedFiles>();

/** The watched files of this open workspace: fetched once, and told the rest by its stream. */
export const watchedFiles = (workspace: Workspace): WatchedFiles => {
  let files = byWorkspace.get(workspace);
  if (!files) byWorkspace.set(workspace, (files = new WatchedFiles(workspace.id, { feed: createWorkspaceFeed(workspace) })));
  return files;
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { askOnce, currentIsTheWorkspaces, answerOutOfOrder, theNewerStands } from "./watched.harness";

declare namespace WatchedFiles {
  /** asked once, and then nothing: one timer while the list is on its way, none after */
  export type SingleAsk = Expect<
    Invoke<typeof askOnce, []>,
    "=",
    { asks: 1; timersWhileAsking: 1; timersAfter: 0; timersAnHourOn: 0 }
  >;
  /** of two states of one file, the one checked later stands, whichever came last */
  export type TheNewerStands = Expect<
    Invoke<typeof theNewerStands, []>,
    "=",
    { afterOlderList: "V-2/V-2"; late: "V-2/V-2"; newer: "V-3/V-3" }
  >;
  /** the version the file holds, as the workspace shows it */
  export type Current = Expect<
    Invoke<typeof currentIsTheWorkspaces, []>,
    "=",
    { before: "V-1/V-1"; afterHold: "V-2/V-1" }
  >;
  /** an answer to an older ask, arriving late, is not let over a newer one */
  export type NewestAsk = Expect<Invoke<typeof answerOutOfOrder, []>, "=", { asks: 2; now: "V-2/V-2" }>;
}
