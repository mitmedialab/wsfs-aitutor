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
export type Told = {
  /** Be told each state the stream says, the newest of each file first. Returns the unsubscribe. */
  watched: (listener: (state: WatchedState) => void) => () => void;
  /** The version the file at the root by this name holds, as this client shows it; undefined when it shows none. */
  version: (name: string) => string | null | undefined;
  /** Be told when any file changes. Returns the unsubscribe. */
  changed: (listener: () => void) => () => void;
};

/** What an open workspace says, as `WatchedFiles` hears it. */
export const toldBy = (workspace: Workspace): Told => ({
  watched: (listener) => workspace.followWatchedFiles(listener),
  version: (name) => {
    const entry = workspace.index().at(name);
    return entry === undefined || entry.type !== "file" ? undefined : (entry.content_version ?? null);
  },
  changed: (listener) => workspace.watch(() => listener()),
});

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

/**
 * When the server checked a file, to the microsecond, to tell which of two
 * states is newer; never checked is older than any check. `Date.parse` alone
 * stops at the millisecond, and the server says more.
 */
const checkedAt = (state: WatchedState): number => {
  if (state.checked === null) return -Infinity;
  const fraction = /\.(\d+)/.exec(state.checked)?.[1] ?? "";
  return Date.parse(state.checked) * 1000 + Number(fraction.padEnd(6, "0").slice(3, 6));
};

/** Whether `one` was checked after `other`. */
const newer = (one: WatchedState, other: WatchedState) => checkedAt(one) > checkedAt(other);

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
  readonly #told: Told | undefined;
  /** The list as it last answered, schemas and all. */
  #listed: WatchedState[] | undefined;
  /** The newest state the stream said of each file, by name. */
  readonly #heard = new Map<string, WatchedState>();
  /** The newest fetch: an older one that answers late is not let over it. */
  #asked = 0;
  /** The schema hashes the list was fetched again for: once each. */
  readonly #askedFor = new Set<string>();
  #patience: ReturnType<typeof setTimeout> | undefined;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(
    workspaceId: string,
    { fetch = fetchWatched, told, patience = 4000 }: { fetch?: Fetch; told?: Told; patience?: number } = {},
  ) {
    this.workspaceId = workspaceId;
    this.#fetch = fetch;
    this.#told = told;
    void this.refresh();
    // A file at the root waits for the first answer, but not for ever: past
    // this, it opens as what it is otherwise, and as a form once the list
    // comes. Once, and gone when the list answers.
    this.#patience = setTimeout(() => (this.states ??= []), patience);
    if (told) {
      this.#unsubscribe.push(
        told.watched((state) => this.#said(state)),
        told.changed(() => this.#look()),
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
    const asked = ++this.#asked;
    let answer: WatchedState[] | undefined;
    try {
      answer = await this.#fetch(this.workspaceId);
    } catch {
      answer = undefined;
    }
    if (asked !== this.#asked) return;
    clearTimeout(this.#patience);
    if (answer !== undefined) this.#listed = answer;
    this.#show();
  }

  /** Stop hearing the workspace. */
  stop(): void {
    clearTimeout(this.#patience);
    this.#unsubscribe.splice(0).forEach((unsubscribe) => unsubscribe());
  }

  /** The stream said where a file stands. */
  #said(state: WatchedState) {
    const known = this.#heard.get(state.name);
    if (known && newer(known, state)) return;
    this.#heard.set(state.name, state);
    if (this.#listed === undefined) return;
    this.#show();
    const held = this.#listed.find((one) => one.name === state.name);
    const hash = state.schema_hash;
    if (held && hash !== null && hash !== held.schema_hash && !this.#askedFor.has(hash)) {
      this.#askedFor.add(hash);
      void this.refresh();
    }
  }

  /** What the list said, each file as the newer of the list and the stream, with the list's schema. */
  #show() {
    if (this.#listed === undefined) {
      this.states ??= [];
      return;
    }
    this.states = this.#listed.map((listed) => {
      const heard = this.#heard.get(listed.name);
      return heard && newer(heard, listed)
        ? { ...heard, schema: listed.schema, schema_hash: listed.schema_hash }
        : listed;
    });
    this.#look();
  }

  /** Which version each listed file holds now, as the open workspace shows it. */
  #look() {
    if (!this.#told || !this.states) return;
    const versions = new Map(this.states.map(({ name }) => [name, this.#told!.version(name)]));
    const same =
      versions.size === this.#versions.size &&
      [...versions].every(([name, version]) => this.#versions.get(name) === version);
    if (!same) this.#versions = versions;
  }
}

const byWorkspace = new WeakMap<Workspace, WatchedFiles>();

/** The watched files of this open workspace: fetched once, and told the rest by its stream. */
export const watchedFiles = (workspace: Workspace): WatchedFiles => {
  let watched = byWorkspace.get(workspace);
  if (!watched) byWorkspace.set(workspace, (watched = new WatchedFiles(workspace.id, { told: toldBy(workspace) })));
  return watched;
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { askedOnce, currentIsTheWorkspaces, newestAsked, theNewerStands } from "./watched.harness";

declare namespace WatchedFiles {
  /** asked once, and then nothing: one timer while the list is on its way, none after */
  export type AskedOnce = Expect<
    Invoke<typeof askedOnce, []>,
    "=",
    { asked: 1; timersWhileAsking: 1; timersAfter: 0; timersAnHourOn: 0 }
  >;
  /** of two states of one file, the one checked later stands, whichever came last */
  export type TheNewerStands = Expect<
    Invoke<typeof theNewerStands, []>,
    "=",
    { overtaken: "V-2/V-2"; late: "V-2/V-2"; newer: "V-3/V-3" }
  >;
  /** the version the file holds, as the workspace shows it */
  export type Current = Expect<
    Invoke<typeof currentIsTheWorkspaces, []>,
    "=",
    { before: "V-1/V-1"; held: "V-2/V-1" }
  >;
  /** an answer to an older ask, arriving late, is not let over a newer one */
  export type NewestAsked = Expect<Invoke<typeof newestAsked, []>, "=", { asked: 2; now: "V-2/V-2" }>;
}
