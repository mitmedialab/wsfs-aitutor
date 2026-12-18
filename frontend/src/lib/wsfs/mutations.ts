/**
 * Every way to change a workspace's files -- `write`, `keep`, `writeShared`,
 * `restore`, `create`, `folder`, `move` and `remove` -- each minted, queued
 * in the outbox and sent (`submit`). A write to a file's content goes through
 * the pump instead (`flight`, see `writes.ts`), behind any write of this
 * client's own still in front of it.
 *
 * `connect` (`workspace.ts`) lends these its state as `Wiring`, hands the
 * operations out on the `Workspace` it returns, and uses `submit`, `writeEntry`
 * and `flight` itself.
 */
import { digestOf, type Store } from "./bytes";
import type { ConfirmedView } from "./confirmed";
import type { Content } from "./content";
import {
  isSettledHere,
  UNSOUND,
  type Body,
  type Id,
  type Metadata,
  type Response,
  type SubmittedRequest,
  type Write,
} from "./contract";
import type * as effective from "./effective";
import { mint } from "./identity";
import { offset } from "./minted";
import type * as outbox from "./outbox";
import * as paths from "./paths";
import type { Transport } from "./transport";
import type { Creation, Options, Submission, Workspace } from "./types";
import type { Answers } from "./waiting";
import * as writes from "./writes";
import { toPayload } from "./writes";

/** What a write's content is when nobody says otherwise. */
export const TEXT = "text/plain";

const isText = (content: string | Uint8Array): content is string =>
  typeof content === "string";

/** What the operations read and send through, lent by `connect`. */
export type Wiring = {
  workspace: Id;
  transport: Transport;
  /** What `connect` was given: `isShared` is asked before every write by path, and `onLoss` handed to the pump. */
  options: Options;
  queue: outbox.Queue;
  bytes: Store;
  content: Content;
  /** What the server has confirmed, as it stands at the moment of asking. */
  confirmedView: () => ConfirmedView;
  /** What this client shows at the moment of asking: confirmed, with queued work laid over. */
  view: () => effective.View;
  /** Paths over `view`, as they stand at the moment of asking. */
  index: () => paths.Index;
  /** The entry at `path`. Throws if nothing is there. */
  entryAt: (path: paths.Path) => Metadata;
  /** The view worked out again, and what changed announced: `connect`'s one door. */
  recompute: () => void;
  recordAnswer: Answers["recordAnswer"];
  /** Go back through Initialize now: the sync loop's `nudge`. */
  nudge: () => void;
};

/** What `mutations` hands back: the operations, and what `connect` itself sends through. */
export type Mutations = Pick<
  Workspace,
  "restore" | "write" | "keep" | "writeShared" | "create" | "folder" | "move" | "remove"
> & {
  /** Queue a transaction, announce what it changes, and send it. Content writes go through `flight` instead. */
  submit: (
    request: SubmittedRequest,
    payload?: string | Uint8Array,
    mime?: string,
  ) => Promise<Response>;
  /**
   * A write to an entry's content, sent through `flight`. `draft` records it
   * without making it the content (`keep`); `shared` says the room already
   * holds it (`writeShared`).
   */
  writeEntry: (
    entry: Metadata,
    payload: string | Uint8Array,
    mime: string,
    draft?: boolean,
    shared?: boolean,
  ) => Submission;
  /** The pump content writes go through (`writes.ts`): resumed after each Initialize, stopped with the workspace. */
  flight: writes.Pump;
};

/** Every way to change the files, over what `connect` lends. */
export const mutations = (wiring: Wiring): Mutations => {
  const {
    workspace,
    transport,
    options,
    queue,
    bytes,
    content,
    confirmedView,
    view,
    index,
    entryAt,
    recompute,
    recordAnswer,
    nudge,
  } = wiring;

  /**
   * The offset is stamped HERE rather than at each mint, so that every
   * transaction this client sends carries one and none can be forgotten. It is
   * per-transaction and not per-connection because an outbox filled offline in
   * one zone may only be replayed after landing in another -- see
   * `TransactionRequest.offset` on the wire.
   *
   * Queued work leaves the outbox when the STREAM carries it, not when the
   * response acknowledges it -- those are different moments, and dropping it
   * at the first one opens a window where the entry is in neither the outbox
   * nor the confirmed map, so a file blinks out of the tree just after it is
   * created. A rejection is the one answer no event will ever follow, so that
   * is one of the two this evicts itself; a draft, which was never going to
   * become content, is the other.
   */
  const submit = async (
    submission: SubmittedRequest,
    payload?: string | Uint8Array,
    mime = TEXT,
  ): Promise<Response> => {
    const request = { ...submission, offset: offset() };
    /**
     * Hashed, queued, and only then stored. The row that NAMES the payload
     * goes down first, because the two orders fail differently: bytes with no
     * row are work that is gone and cannot be noticed, a row with no bytes is
     * work that is gone and says so. Only one of those can be told to a user.
     */
    const digest = payload === undefined ? undefined : await digestOf(payload);
    queue.capture(request, digest);
    if (payload !== undefined) await bytes.put(payload, digest);
    if (payload !== undefined)
      content.remember(request.transaction, toPayload(payload, mime));
    recompute();
    const response = await transport.submit(workspace, request);
    recordAnswer(request.transaction);
    if (isSettledHere(response)) {
      if (response.rejected && response.reason === UNSOUND) nudge();
      bytes.forget(queue.evict([request.transaction]));
      recompute();
    }
    return response;
  };

  /**
   * A write names bytes by hash, so the bytes have to be stored before the
   * write that names them -- and storing is idempotent, so a retry is free.
   */
  const stage = async (
    payload: string | Uint8Array,
    mime: string,
  ): Promise<Body> => {
    if (isText(payload)) return { type: "text", content: payload };
    const hash = await digestOf(payload);
    await transport.store(workspace, hash, payload, mime);
    return { type: "binary", hash, size: payload.byteLength, mime };
  };

  /**
   * Every mutation is minted, then sent. The two halves are separate because
   * the caller needs the first before the second has happened: `submit`
   * announces the change it makes before the request leaves.
   */
  /**
   * Content writes go through here rather than straight to `submit`, because
   * they are the one op whose token can be invalidated by this client's OWN
   * work in flight. See `writes.ts`.
   */
  /**
   * Entries whose create has been sent and not yet answered.
   *
   * Creates do not go through the pump -- `submit` puts them on the wire as
   * soon as they are minted -- so this is the only thing that knows a write
   * has a create in front of it. See `Wiring.findBarrier`.
   */
  const pendingCreates = new Map<Id, Promise<unknown>>();

  const flight = writes.pump({
    queue,
    bytes,
    send: (request) => transport.submit(workspace, request),
    announce: recompute,
    remember: content.remember,
    token: (entry) => confirmedView().get(entry)?.content_version ?? null,
    unsound: () => nudge(),
    /**
     * The same door Initialize reports through. Which path FINDS the loss is
     * an accident of whether the stream happened to drop, so a consumer that
     * implements one has implemented both.
     */
    onLoss: options.onLoss,
    findBarrier: (entry) => pendingCreates.get(entry),
  });

  const writeEntry = (
    entry: Metadata,
    payload: string | Uint8Array,
    mime: string,
    draft = false,
    shared = false,
  ): Submission => {
    const version = entry.content_version;
    if (version == null) throw new Error(`Not a file: ${entry.name}`);
    const transaction = mint();
    /**
     * The token here is the one the CACHE knows, and it is only a starting
     * point: `flight` chooses what actually goes on the wire, because by the
     * time this leaves there may be a write of this client's own in front of
     * it that the confirmed view has not heard about yet.
     */
    const outcome = (async () => {
      const answer = await flight.write(
        entry.id,
        {
          op: "write",
          transaction,
          id: entry.id,
          content_version: version,
          content: await stage(payload, mime),
          draft,
          shared,
        } as Write,
        payload,
        mime,
      );
      recordAnswer(transaction);
      return answer;
    })();
    return { transaction, settled: outcome };
  };

  return {
    submit,
    writeEntry,
    flight,

    restore: async (entry, version) => {
      const payload = await transport.content(workspace, entry, version);
      if (payload.kind !== "text")
        throw new Error(
          `Version ${version} of this file is ${payload.mime}, and putting bytes ` +
            "back is a copy rather than a write. Not yet supported.",
        );
      /**
       * An ordinary write even when a document speaks for this entry, and
       * rule one is why that is allowed rather than in spite of it: the rule
       * closes the door on text that CAME OUT OF AN EDITOR, because typing it
       * back in creates new characters and the same work survives twice.
       * This text came out of the server's own history. Nobody's document
       * holds a second copy of it, so it is diffed in exactly as a script's
       * write is -- and the room hears about it the same way, by the server
       * carrying it in.
       */
      return writeEntry(heldEntry(entry), payload.text, TEXT);
    },

    write: (path, payload, mime = TEXT) => {
      const entry = index().at(path);
      if (entry === undefined) return createFile(path, payload, mime);
      refuseIfShared(entry.id, path);
      return writeEntry(entry, payload, mime);
    },

    keep: (entry, payload, mime = TEXT) => writeEntry(heldEntry(entry), payload, mime, true),

    writeShared: (entry, payload, mime = TEXT, { inRoom = false } = {}) =>
      writeEntry(heldEntry(entry), payload, mime, false, inRoom),

    create: (path, payload, mime = TEXT) => createFile(path, payload, mime),

    folder: (path) => {
      const entry = mint();
      const transaction = mint();
      const outcome = submit({
        op: "create",
        transaction,
        id: entry,
        type: "folder",
        name: paths.base(path),
        parent: parentOf(path),
        content: null,
      });
      return { entry, transaction, settled: outcome };
    },

    move: (from, to) => {
      const entry = entryAt(from);
      const transaction = mint();
      const outcome = submit({
        op: "move",
        transaction,
        id: entry.id,
        name: paths.base(to),
        name_version: entry.name_version,
        parent: parentOf(to),
        parent_version: entry.parent_version,
      });
      return { transaction, settled: outcome };
    },

    remove: (path) => {
      const entry = entryAt(path);
      const transaction = mint();
      const outcome = submit({
        op: "delete",
        transaction,
        id: entry.id,
        seen_versions: {
          name_version: entry.name_version,
          parent_version: entry.parent_version,
          deleted_version: entry.deleted_version,
          content_version: entry.content_version ?? null,
        },
      });
      return { transaction, settled: outcome };
    },
  };

  function heldEntry(entry: Id): Metadata {
    const metadata = view().get(entry);
    if (metadata === undefined) throw new Error(`No such entry: ${entry}`);
    return metadata;
  }

  /**
   * Named rather than boolean, because the mistake this catches is somebody
   * reaching for the obvious method, and the error has to say which one is
   * not obvious.
   */
  function refuseIfShared(entry: Id, path: paths.Path): void {
    if (options.isShared?.(entry) !== true) return;
    throw new Error(
      `${path} has a shared document open, so its text reaches the file ` +
        "through that document. Type into it, or call `writeShared` if you ARE " +
        "it. Writing text around it would say the same work twice.",
    );
  }

  function parentOf(path: paths.Path): Id | null {
    const holder = paths.parent(path);
    return holder === "" ? null : entryAt(holder).id;
  }

  function createFile(
    path: paths.Path,
    payload: string | Uint8Array,
    mime: string,
  ): Creation {
    const entry = mint();
    const transaction = mint();
    const parent = parentOf(path);
    const outcome = (async () =>
      submit(
        {
          op: "create",
          transaction,
          id: entry,
          type: "file",
          name: paths.base(path),
          parent,
          content: await stage(payload, mime),
        },
        payload,
        mime,
      ))();

    /**
     * Recorded BEFORE this returns, so it is already there when the caller
     * writes to the file on the next line -- which is what somebody making a
     * file and typing into it does. Registering it inside the async work
     * above would leave exactly the gap this closes.
     *
     * Rejections are folded away because this is an ordering barrier and not
     * an answer: whoever asked for the create is holding `settled` and hears
     * about a refusal there.
     */
    const there = outcome.then(
      () => undefined,
      () => undefined,
    );
    pendingCreates.set(entry, there);
    void there.then(() => {
      if (pendingCreates.get(entry) === there) pendingCreates.delete(entry);
    });

    return { entry, transaction, settled: outcome };
  }
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of `workspace.ts` (`e2e/clients/run.mts`).
// Each goes through a whole client, from `connect`: see `workspace.harness.ts`.
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  foldersAndDeletes,
  keepThenShare,
  keepADeletedFile,
  restoreOldVersion,
  restoreBytes,
  writeSharedAfterARename,
  writeANewPath,
  writeOnTheNextLine,
  writeWhileCreating,
} from "./workspace.harness";

declare namespace connect.restore {
  /**
   * A NEW WRITE, not a rewind: the old text goes out against the token that
   * is current NOW, so it is refused if somebody moved the file on. And it is
   * allowed on a file a shared document speaks for, because rule one closes
   * the door on text that came out of an editor, and this came out of the
   * server's own history.
   */
  export type NewWrite = Expect<
    Invoke<typeof restoreOldVersion, []>,
    "=",
    {
      request: { op: "write"; id: "MAIN"; against: "V-1"; text: "what it said then"; draft: false };
      sameTransaction: true;
      rejected: false;
    }
  >;

  /** putting bytes back is a copy rather than a write: refused, and nothing sent */
  export type Bytes = Expect<
    Invoke<typeof restoreBytes, []>,
    "=",
    { refusal: "Version PIC of this file is image/png"; requests: 0 }
  >;
}

declare namespace connect.keep {
  /**
   * A draft is recorded without becoming the file's content. It leaves the
   * outbox on its answer (no event will follow it) and that answer is written
   * down; the file still reads as it did; and the token it presented is NOT
   * consumed, so the write that eventually shares the work presents the same
   * one rather than one the server never issued.
   */
  export type Draft = Expect<
    Invoke<typeof keepThenShare, []>,
    "=",
    {
      answer: { rejected: false; draft: true };
      queueAfterDraft: 0;
      isRecorded: true;
      read: "server's MAIN";
      wire: [
        { id: "MAIN"; against: "V-1"; text: "reached nobody"; draft: true },
        { id: "MAIN"; against: "V-1"; text: "reached everybody"; draft: false },
      ];
    }
  >;

  /**
   * BY ENTRY, NOT BY PATH, and this is the case it exists for: a file
   * deleted underneath somebody has no path left to name, and that is
   * exactly when their unstored work needs keeping.
   */
  export type FileDeletedUnderneath = Expect<
    Invoke<typeof keepADeletedFile, []>,
    "=",
    { pathGone: true; keptRequest: { id: "MAIN"; against: "V-1"; text: "unstored work"; draft: true } }
  >;
}

declare namespace connect.write {
  /**
   * A write waits for its file's create. Creates go on the wire the moment
   * they are minted and writes go through the pump, so nothing else orders
   * the two -- and a write that overtakes its create is refused `no such
   * entry`, taking the text somebody typed with it. Once the create is
   * answered, the write goes against the create's own transaction, the only
   * name the file's content has yet.
   */
  export type AfterItsCreate = Expect<
    Invoke<typeof writeWhileCreating, []>,
    "=",
    { beforeTheAnswer: ["create"]; afterTheAnswer: ["create", "write"]; against: "the create" }
  >;

  /**
   * LOOKS WRONG, pinned as it is. A file made and written BY PATH on the very
   * next line -- the case `createFile` says it registers its barrier early for
   * -- is not found: the create is only captured into the outbox after its
   * payload has been hashed, so the path is not in the index yet, and `write`
   * makes a SECOND create for a new entry with the same name. The text goes
   * to that one, not to the file the caller is holding. (By entry it is no
   * better: `writeShared(made.entry)` throws `No such entry` in the same gap.)
   */
  export type OnTheNextLine = Expect<
    Invoke<typeof writeOnTheNextLine, []>,
    "=",
    [{ op: "create"; entry: "another" }, { op: "create"; entry: "the one made" }]
  >;

  /** a path nobody holds is a create, under the parent the path names, and shows at once */
  export type NewPath = Expect<
    Invoke<typeof writeANewPath, []>,
    "=",
    { op: "create"; type: "file"; name: "fresh.py"; parent: "LIB"; paths: ["lib", "lib/fresh.py", "main.py"] }
  >;

  /** a folder shows before it is answered; a delete presents every token it saw */
  export type FoldersAndDeletes = Expect<
    Invoke<typeof foldersAndDeletes, []>,
    "=",
    {
      paths: ["lib", "lib/sub", "main.py"];
      create: { op: "create"; type: "folder"; name: "sub"; parent: "LIB"; content: null };
      remove: {
        op: "delete";
        id: "MAIN";
        seen_versions: { name_version: "V-1"; parent_version: "V-1"; deleted_version: "V-1"; content_version: "V-1" };
      };
    }
  >;

  /**
   * `writeShared` is the route rule one leaves open, and it takes an ENTRY: the
   * document holds an id, and the file has been renamed under it. Only the
   * room itself says the text is already in the room; a panel storing text
   * the room has not got leaves it false.
   */
  export type SharedWrite = Expect<
    Invoke<typeof writeSharedAfterARename, []>,
    "=",
    {
      paths: ["lib", "renamed.py"];
      wire: [
        { id: "MAIN"; text: "from the room"; shared: true },
        { id: "MAIN"; text: "from a panel"; shared: false },
      ];
    }
  >;
}
