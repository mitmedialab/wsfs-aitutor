/**
 * The wire, named.
 *
 * Every type here is the generated schema under a shorter name. Nothing is
 * declared by hand: if a shape drifts, `generate_client.py` moves it and this file
 * stops compiling, which is the point.
 */
import type { components } from "./schema.generated";

type Schemas = components["schemas"];

/** An entry's id (a UUID). It stays the same across renames and moves. */
export type Id = string;
/**
 * A version token: the id of the transaction that last set a property.
 * Every mutation presents the tokens it saw, and is refused if one moved.
 */
export type Version = string;
/** A transaction's id: a UUIDv7 minted by the client, so it carries its time. */
export type Transaction = string;

/**
 * One entry's name, parent, type and four version tokens, without its
 * content. `content_version` names the write to fetch; it is null for a
 * folder.
 */
export type Metadata = Schemas["Metadata"];
export type Occurrence = Schemas["Occurrence"];
export type Type = Schemas["Type"];
export type SeenVersions = Schemas["SeenVersions"];

export type TextBody = Schemas["TextBody"];
export type BinaryBody = Schemas["BinaryBody"];
export type Body = TextBody | BinaryBody;

export type OpenedDocument = Schemas["OpenedDocument"];

export type Create = Schemas["Create"];
export type Delete = Schemas["Delete"];
export type Undelete = Schemas["Undelete"];
export type Rename = Schemas["Rename"];
export type Reparent = Schemas["Reparent"];
export type Move = Schemas["Move"];
export type Write = Schemas["Write"];
export type Save = Schemas["Save"];
export type SnapshotRequest = Schemas["Snapshot"];
export type ExecutionRequest = Schemas["Execute"];
export type SeenEntry = Schemas["SeenEntry"];

/** Every request that goes through the outbox, told apart by `op`. */
export type SubmittedRequest =
  | Create
  | Delete
  | Undelete
  | Rename
  | Reparent
  | Move
  | Write
  | Save
  | SnapshotRequest
  | ExecutionRequest;

export type Initialize = Schemas["InitializeRequest"];
/**
 * Initialize's answer: every entry as the server holds it, which of the
 * replayed transactions it applied or rejected, and the one-use `token` that
 * opens the event stream.
 */
export type Snapshot = Schemas["InitializeResponse"];
export type RejectedTransaction = Schemas["RejectedTransaction"];

export type Versions = Schemas["Versions"];
export type Standing = Schemas["Standing"];
export type Version_ = Schemas["Version"];
/** Where a version came from. */
export type Origin = Schemas["Origin"];
/** Those that a browser may say of what it sends. The others are the server's to say. */
export type StatedOrigin = NonNullable<Save["origin"]>;
export type History = Schemas["History"];
export type ReconstructedEntry = Schemas["ReconstructedEntry"];
export type ReconstructionRequest = Schemas["ReconstructionRequest"];
export type ReconstructionResponse = Schemas["ReconstructionResponse"];

export type Event = Schemas["Event"];
/** One accepted transaction, as the event stream carries it to every client. */
export type StreamEvent = Schemas["StreamEvent"];
/**
 * Where one of a workspace's watched files stands (`backend/wsfs/watch.py`):
 * the files the app acts on, such as a course's `settings.json`. The stream
 * says it as an `event: watched_state`, without `schema`; the route that lists
 * them gives `schema` as well.
 */
export type WatchedState = Schemas["WatchedState"];

/**
 * The server's answer to one submitted transaction. `rejected: false` with
 * `draft: true` is a draft, recorded and not made the file's content; see
 * {@link isRefused}, {@link isKept} and {@link UNSOUND}.
 */
export type Response =
  | { rejected: false; draft?: boolean }
  | { rejected: true; reason: string; version?: Version | null };

/**
 * The one refusal that is not a conflict. A token the server never issued
 * means this client's state is unsound, and the only sound move is to throw it
 * away and re-Initialize rather than rebase onto something and retry.
 */
export const UNSOUND = "the version presented was never issued";

/** What a save is answered that was typed in a document the file no longer has (`Save.document`): another was made of its text. */
export const OTHER_DOCUMENT = "the file has another document now";

/** Why a save is in its author's history as a draft that nobody asked for (`Version.why`): it was kept beside the file. */
export const NOT_SEEN = "somebody else had changed the file";

/** What a write is answered that was made from an older version of the file than the server has. */
export const ALREADY_WRITTEN = "content was already updated";

/** What anything is answered that names an entry the server doesn't have, and so has no history of. */
export const ENTRY_UNKNOWN = "no such entry";

/** What a create is answered whose entry is there already: somebody else made it again first (`Mutations.createAgain`). */
export const ID_TAKEN = "that id is already in use";

/** Whether the server refused the transaction. */
export const isRefused = (response: Response): response is Extract<Response, { rejected: true }> =>
  response.rejected;

/**
 * Recorded, and deliberately not made the file's content.
 *
 * Grouped with `isRefused` because of the one thing they share and nothing
 * else: NO STREAM EVENT WILL EVER FOLLOW EITHER, so both are answers the
 * outbox has to act on itself. What they mean could hardly be further apart --
 * a refusal is the system declining, a draft is this client asking.
 */
export const isKept = (response: Response) => !response.rejected && response.draft === true;

/** Neither of which the stream will ever mention again. */
export const isSettledHere = (response: Response) => isRefused(response) || isKept(response);

export const isFolder = (entry: Metadata) => entry.type === "folder";

export const isLive = (entry: Metadata) => !entry.deleted;

export const isWrite = (request: SubmittedRequest): request is Write =>
  request.op === "write";

/** What somebody typing in an open file had on screen. */
export const isSave = (request: Pick<SubmittedRequest, "op">): request is Save => request.op === "save";

/**
 * Neither of these is a version of anything.
 *
 * They are transactions so that the outbox delivers them, and they change no
 * entry -- so anything reasoning about what a file HOLDS has to be able to
 * pass over them rather than treating an id it does not recognize as content.
 */
export const changesNothing = (request: Pick<SubmittedRequest, "op">): boolean =>
  request.op === "snapshot" || request.op === "execute";

export type UserQuery = Schemas["UserQuery"];
export type QueryReceipt = Schemas["QueryReceipt"];
export type AnswerEvent = Schemas["AnswerEvent"];
export type ToolAnswer = Schemas["ToolAnswer"];
export type ScreenFile = Schemas["ScreenFile"];
export type EditorView = Schemas["EditorView"];
export type ScreenFileRecord = Schemas["ScreenFileRecord"];
export type Turn = Schemas["Turn"];
export type Transcript = Schemas["Transcript"];
export type CardChoice = Schemas["CardChoice"];
export type SentRead = Schemas["SentRead"];

/**
 * How hard the model is asked to think, least first.
 *
 * DECLARED HERE RATHER THAN GENERATED, because the wire carries a plain
 * string: the server holds these as a union but the field it sends them in is
 * open, deliberately -- see `UserQuery.thinking_level` -- so that a level added on the
 * server reaches a client that has not been rebuilt.
 *
 * WHICH OF THESE A MODEL ACTUALLY HAS IS NOT KNOWABLE HERE, and this client
 * never works it out: no two models offer the same set -- one of them cannot
 * be told to stop thinking at all -- so the levels arrive already decided,
 * from whatever handed over the model. For this host that is the workspace
 * load; see `endpoints.py`. This is the vocabulary, not the menu.
 */
export type ThinkingLevel = "off" | "low" | "medium" | "high";

/** Least first, which is the order a control has to draw them in. */
export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "low", "medium", "high"];

/**
 * What each level is called on screen, and what it costs to pick it.
 *
 * The trade is the whole reason the control exists, so it is written next to
 * the words rather than left for somebody to infer from their order.
 */
export const THINKING_LEVEL_LABELS: Record<ThinkingLevel, { label: string; hint: string }> = {
  off: { label: "Off", hint: "Answers fastest" },
  low: { label: "Low", hint: "Quick, thinks a little" },
  medium: { label: "Medium", hint: "Slower, thinks it through" },
  high: { label: "High", hint: "Slowest, most careful" },
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type {
  Expect,
  Invoke,
  Table,
} from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { entryIs, labelsOf, opChangesNothing, saidByTheServer } from "./contract.harness";

declare namespace OTHER_DOCUMENT {
  /** The server's own words (`Refusal` in `backend/wsfs/contract.py`), which are compared here: they are changed in both places or in neither. */
  export type SaidByTheServer = Expect<
    Invoke<typeof saidByTheServer, []>,
    "=",
    { UNSOUND: true; OTHER_DOCUMENT: true; NOT_SEEN: true; ALREADY_WRITTEN: true; ENTRY_UNKNOWN: true; ID_TAKEN: true }
  >;
}

declare namespace isRefused {
  export type Cases = Table<
    typeof isRefused,
    [
      [args: [response: { rejected: true; reason: "stale" }], expected: true],
      [args: [response: { rejected: false }], expected: false],
      [args: [response: { rejected: false; draft: true }], expected: false],
    ]
  >;
}

declare namespace isKept {
  /** a draft is kept, and only an accepted response can be one */
  export type Cases = Table<
    typeof isKept,
    [
      [args: [response: { rejected: false; draft: true }], expected: true],
      [args: [response: { rejected: false; draft: false }], expected: false],
      [args: [response: { rejected: false }], expected: false],
      [args: [response: { rejected: true; reason: "x" }], expected: false],
    ]
  >;
}

declare namespace isSettledHere {
  /** the two answers no stream event will ever follow, and nothing else */
  export type Cases = Table<
    typeof isSettledHere,
    [
      [args: [response: { rejected: true; reason: "x" }], expected: true],
      [args: [response: { rejected: false; draft: true }], expected: true],
      [args: [response: { rejected: false }], expected: false],
    ]
  >;
}

declare namespace changesNothing {
  /** a snapshot and an execution are delivered as transactions and change no entry */
  export type Cases = Table<
    typeof opChangesNothing,
    [
      [args: [op: "snapshot"], expected: true],
      [args: [op: "execute"], expected: true],
      [args: [op: "write"], expected: false],
      [args: [op: "create"], expected: false],
      [args: [op: "move"], expected: false],
    ]
  >;
}

declare namespace isLive {
  /** an absent tombstone is alive; `isFolder` reads the type */
  export type Entries = [
    Expect<Invoke<typeof entryIs, [type: "file", deleted: undefined]>, "=", { live: true; folder: false }>,
    Expect<Invoke<typeof entryIs, [type: "folder", deleted: false]>, "=", { live: true; folder: true }>,
    Expect<Invoke<typeof entryIs, [type: "file", deleted: true]>, "=", { live: false; folder: false }>,
  ];
}

declare namespace THINKING_LEVELS {
  /** least first, the order a control draws them in, and every one has words */
  export type Order = Expect<typeof THINKING_LEVELS, "=", ["off", "low", "medium", "high"]>;
  export type Labels = Expect<
    Invoke<typeof labelsOf, []>,
    "=",
    ["Off", "Low", "Medium", "High"]
  >;
}
