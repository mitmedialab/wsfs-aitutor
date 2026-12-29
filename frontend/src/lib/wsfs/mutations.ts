/**
 * Every way to change a workspace's files -- `write`, `save`, `keep`,
 * `restore`, `create`, `folder`, `move` and `remove` -- each minted, queued
 * in the outbox and sent (`submit`). A write or save of a file's content goes through
 * the pump instead (`flight`, see `writes.ts`), behind any write of this
 * client's own still in front of it. `undelete` is only asked of the server,
 * and is not queued.
 *
 * `connect` (`workspace.ts`) lends these its state as `Wiring`, hands the
 * operations out on the `Workspace` it returns, and uses `submit` and `flight`
 * itself.
 */
import { digestOf, toBase64, type Store } from "./bytes";
import type { ConfirmedView } from "./confirmed";
import type { Content, Payload } from "./content";
import {
  changesNothing,
  ID_TAKEN,
  isSettledHere,
  UNSOUND,
  type Body,
  type Id,
  type Metadata,
  type Response,
  type Save,
  type SnapshotRequest,
  type StatedOrigin,
  type SubmittedRequest,
  type Transaction,
  type Version,
  type Write,
} from "./contract";
import type * as effective from "./effective";
import { mint } from "./identity";
import { jitter } from "./loop";
import { offset } from "./minted";
import * as outbox from "./outbox";
import { MOST_TEXT, sizeInJson } from "./outbox";
import * as paths from "./paths";
import { sayIfDropped } from "./snapshots";
import { NotReached, NotStored, type Transport } from "./transport";
import type { Creation, Options, Saving, Submission, Typed, Workspace } from "./types";
import { Withdrawn, type Answers } from "./waiting";
import * as writes from "./writes";
import { RETRY, toPayload } from "./writes";

/** What a write's content is when nobody says otherwise. */
export const TEXT = "text/plain";

const isText = (content: string | Uint8Array): content is string =>
  typeof content === "string";

/**
 * Whether a text is more than one request may carry (`MOST_TEXT`). Queued, it
 * would be first in every `initialize` after it, and refused in each.
 *
 * A character takes six bytes at most (`\u0007`), so a short text needs no measuring.
 */
const isTooLong = (text: string) =>
  text.length > MOST_TEXT ||
  (text.length > MOST_TEXT / 6 && sizeInJson(text) > MOST_TEXT);

/** The most characters `Save.update` may have, in base64: `LONGEST_UPDATE` in `backend/wsfs/service.py`. */
export const MOST_UPDATE = 16 * 2 ** 20;

/** A save, as the server is asked for it. */
export const toSave = (entry: Id, transaction: Transaction, { text, document, since, update, origin }: Typed): Save => ({
  op: "save", transaction, id: entry, document, content_version: since, content: text, update: toBase64(update), origin,
});

/** A text to be kept beside its file, in its author's history. `version`: what the file was at. */
export const toKept = (entry: Id, transaction: Transaction, version: Version, text: string, origin: StatedOrigin): Write => ({
  op: "write", transaction, id: entry, content_version: version, content: { type: "text", content: text }, draft: true, origin,
});

/** What the operations read and send through, lent by `connect`. */
export type Wiring = {
  workspace: Id;
  transport: Transport;
  /** What `connect` was given: `onLoss` is handed to the pump. */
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
  answers: Answers;
  /** Resolves once the server has told of an entry, or it never seems to. */
  knownToTheServer: (entry: Id) => Promise<void>;
  /** Go back through Initialize now: the sync loop's `nudge`. */
  nudge: () => void;
  /** Have this file's content fetched before it is asked for. */
  warm: (entry: Id) => void;
};

/** What `mutations` hands back: the operations, and what `connect` itself sends through. */
export type Mutations = Pick<
  Workspace,
  "restore" | "write" | "save" | "keep" | "create" | "folder" | "move" | "remove" | "undelete" | "outcome" | "withdraw"
> & {
  /** Queue a transaction, announce what it changes, and send it. Content writes go through `flight` instead. */
  submit: (
    request: SubmittedRequest,
    payload?: string | Uint8Array,
    mime?: string,
  ) => Promise<Response>;
  /**
   * The last text this page gave an entry and has not heard back about, from
   * the moment it is minted. Reaching the queue takes a few awaits, and until
   * then nothing else knows of it.
   */
  unheard: (entry: Id) => Transaction | undefined;
  /**
   * Make a file again that the server has lost: under its name, in the folder it
   * was in or else at the top level. Resolves to what queues and sends that.
   *
   * EVERYBODY WHO HAS IT OPEN DOES THIS, AND ONE FILE COMES OF IT, since the
   * create has the file's own id. Whoever isn't the first is refused, and goes on
   * showing its own until the first one's is heard of.
   */
  createAgain: (lost: Metadata, parent: Id | null, text: string) => Promise<() => void>;
  /** The pump content writes go through (`writes.ts`): resumed after each Initialize. */
  flight: writes.Pump;
  /** Whether it was withdrawn: it is not to be put on the wire any more. */
  isWithdrawn: (transaction: Transaction) => boolean;
  /** Cancel every retry waiting to be made, the pump's included. */
  stop: () => void;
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
    answers: { answeredTransactions, recordAnswer, awaitAnswer, finalAnswer, giveUp },
    knownToTheServer,
    nudge,
    warm,
  } = wiring;
  let isStopped = false;
  /** What nobody wants any more, which may not have been queued yet (`withdraw`). */
  const withdrawnTransactions = new Set<Transaction>();
  const isWithdrawn = (transaction: Transaction) => withdrawnTransactions.has(transaction);
  const stopIfWithdrawn = (transaction: Transaction) => {
    if (isWithdrawn(transaction)) throw new Withdrawn("It was withdrawn.");
  };

  /** Tried as often as the transport does, for as long as it is wanted. */
  const putOnTheWire = (request: SubmittedRequest) => transport.submit(workspace, request, { isWanted: () => !isWithdrawn(request.transaction) });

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
   * created. What no event will ever follow this evicts itself: a rejection, a
   * draft, which was never going to become content, and a snapshot or a run,
   * which changes nothing.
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
    stopIfWithdrawn(request.transaction);
    queue.capture(request, digest);
    if (payload !== undefined) await bytes.put(payload, digest);
    if (payload !== undefined)
      content.remember(request.id, request.transaction, toPayload(payload, mime));
    recompute();
    try {
      return await sendInTurn(request);
    } catch (reason) {
      void sendUntilAnswered(request);
      throw reason;
    }
  };

  const sendInTurn = async (request: SubmittedRequest): Promise<Response> => {
    const creates = needs(request).flatMap((entry) => findBarrier(entry) ?? []);
    if (creates.length > 0) await Promise.all(creates);
    /** A run is kept against its snapshot, which the server has to have first. */
    if (request.op === "execute" && queue.find(request.snapshot) !== undefined) await awaitAnswer(request.snapshot);
    stopIfWithdrawn(request.transaction);
    const response = await putOnTheWire(request);
    recordAnswer(request.transaction, response);
    if (response.rejected && response.reason === ID_TAKEN) await knownToTheServer(request.id);
    // Not again, if a reconnect was told the same meanwhile.
    if (response.rejected) sayIfDropped(queue.find(request.transaction)?.request, response.reason);
    if (isSettledHere(response) || changesNothing(request)) {
      if (response.rejected && response.reason === UNSOUND) nudge();
      bytes.forget(queue.evict([request.transaction]));
      recompute();
    }
    return response;
  };

  /**
   * TRIED AGAIN ON ITS OWN, at the pace the pump tries a write, once the first
   * attempt has failed and its caller has been told. It used to wait for the
   * stream to reconnect, which a server that was only busy never makes it
   * do, while the writes behind it went out, were refused for naming an entry
   * nobody had made, and left the outbox.
   *
   * Over when anybody hears the answer: a reconnect presents the outbox too.
   */
  const sendUntilAnswered = async (request: SubmittedRequest): Promise<void> => {
    for (let wait = RETRY.minMs; ; wait = Math.min(wait * 2, RETRY.maxMs)) {
      if (await awaitAnswer(request.transaction, jitter(wait))) return;
      if (isStopped || queue.find(request.transaction) === undefined) return;
      const answer = await sendInTurn(request).catch(() => undefined);
      if (answer !== undefined) return;
    }
  };

  /**
   * The entries a request cannot be applied without. Of a snapshot, every one it
   * names: the server leaves out an entry it has never heard of, and nothing would
   * put that back. A version it has never heard of it keeps the name of.
   */
  const needs = (request: SubmittedRequest): Id[] =>
    request.op === "snapshot" ? (request as SnapshotRequest).entries.map(({ id }) => id) : [
      request.op !== "create" && "id" in request ? request.id : undefined,
      "parent" in request ? request.parent : undefined,
    ].filter((id) => id != null);

  /**
   * A write names bytes by hash, so the bytes have to be stored before the
   * write that names them -- and storing is idempotent, so a retry is free.
   */
  const stage = async (
    payload: string | Uint8Array,
    mime: string,
  ): Promise<Body> => {
    if (isText(payload)) {
      if (isTooLong(payload)) throw new NotStored("A text file can be 64 MB at most.");
      return { type: "text", content: payload };
    }
    const hash = await digestOf(payload);
    await transport.store(workspace, hash, payload, mime).catch((reason) => {
      if (reason instanceof NotStored) throw reason;
      throw new NotReached(reason instanceof Error ? reason.message : String(reason), { cause: reason });
    });
    return { type: "binary", hash, size: payload.byteLength, mime };
  };

  /**
   * Creates this page made, from the moment each is minted until it is
   * answered.
   *
   * Creates do not go through the pump -- `submit` puts them on the wire as
   * soon as they are minted -- so this is what knows that something has a
   * create in front of it.
   */
  const pendingCreates = new Map<Id, Promise<unknown>>();

  /**
   * What to wait for before asking anything of `entry`: its create, until the
   * server has answered it. A refusal is an answer, and what waits then goes
   * and is refused in its turn. A failure is not one.
   */
  const findBarrier = (entry: Id): Promise<unknown> | undefined => {
    const pending = pendingCreates.get(entry);
    if (pending !== undefined) return pending;
    const left = queue.entries().find(({ request }) => request.op === "create" && request.id === entry)?.request.transaction;
    return left === undefined || answeredTransactions.has(left) ? undefined : awaitLeftCreate(left);
  };
  /**
   * A create that an earlier page left is Initialize's to send, and the first one
   * may have had no room for it (`presentQueue`). One whose text turns out to be
   * lost leaves the queue with no answer.
   */
  const awaitLeftCreate = async (transaction: Transaction) => {
    while (!isStopped && queue.find(transaction) !== undefined && !(await awaitAnswer(transaction, RETRY.maxMs)));
  };

  const flight = writes.pump({
    queue,
    bytes,
    send: putOnTheWire,
    announce: recompute,
    answered: recordAnswer,
    token: (entry) => confirmedView().get(entry)?.content_version ?? null,
    unsound: () => nudge(),
    /**
     * The same door Initialize reports through. Which path FINDS the loss is
     * an accident of whether the stream happened to drop, so a consumer that
     * implements one has implemented both.
     */
    onLoss: (entries) => {
      for (const { transaction, why } of entries) giveUp(transaction, new Error(why));
      options.onLoss?.(entries);
    },
    findBarrier,
    stopIfWithdrawn,
  });

  const unheardWrites = new Map<Transaction, Id>();

  /**
   * One text of an entry's, queued and sent through the pump.
   *
   * Whoever made this had read the file (`Workspace.read`), so it was made
   * from what a reader is shown at this moment, and said to be, before
   * anything is awaited: or from `madeFrom`, if they say which version they had
   * read. The text is remembered at once for the same reason: the next reader is
   * shown this.
   */
  const send = (
    entry: Metadata,
    payload: string | Uint8Array,
    mime: string,
    draft: boolean,
    request: (transaction: Transaction, made: outbox.Made) => Promise<Write | Save>,
    { typedOn, madeFrom }: { typedOn?: Version; madeFrom?: Version } = {},
  ): Saving => {
    const version = entry.content_version;
    if (version == null) throw new Error(`Not a file: ${entry.name}`);
    const transaction = mint();
    const onShown = queue.makingOn(entry.id, version);
    const isOnShown = madeFrom === undefined || madeFrom === (onShown.after ?? onShown.version);
    const made = typedOn !== undefined ? { version: typedOn } : isOnShown ? onShown : { version: madeFrom! };
    queue.begin({ op: typedOn === undefined ? "write" : "save", transaction, id: entry.id, draft }, made);
    // Asked for before the text is remembered, which lets go of the one it was made from.
    const making = request(transaction, made);
    if (!draft) {
      content.remember(entry.id, transaction, toPayload(payload, mime));
      content.keepOnly(entry.id, [version, transaction, queue.makingOn(entry.id, version).after ?? null]);
    }
    const answered = finalAnswer(transaction);
    const settled = making.then((one) => flight.write(entry.id, one, payload));
    void settled.catch((reason) => {
      // Never queued: it is too large, or its bytes could not be put on the server first.
      queue.drop(transaction);
      if (queue.find(transaction) === undefined) giveUp(transaction, reason);
    });
    return { transaction, settled, answered };
  };

  /** Until its answer, a page asked whether an entry's text is all sent says no. */
  const awaitHearing = (entry: Id, { transaction, settled }: Submission) => {
    unheardWrites.set(transaction, entry);
    const forget = () => void unheardWrites.delete(transaction);
    void settled.then(forget, forget);
  };

  const writeEntry = (
    entry: Metadata,
    payload: string | Uint8Array,
    mime: string,
    { draft = false, origin = "write", madeFrom }: { draft?: boolean; origin?: StatedOrigin; madeFrom?: Version } = {},
  ): Saving => {
    const submission = send(entry, payload, mime, draft, async (transaction, made) => {
      return {
        op: "write",
        transaction,
        id: entry.id,
        content_version: made.version,
        content: await stage(payload, mime),
        draft,
        origin,
      } as Write;
    }, { madeFrom });
    if (isText(payload) && !draft) awaitHearing(entry.id, submission);
    return submission;
  };

  const save: Workspace["save"] = (entry, typed) => {
    const submission = send(heldEntry(entry), typed.text, TEXT, false, async (transaction) => {
      const request = toSave(entry, transaction, typed);
      if (isTooLong(typed.text)) throw new NotStored("A text file can be 64 MB at most.");
      if (request.update.length > MOST_UPDATE) throw new NotStored("One save can carry about 12 MB that the server doesn't have yet.");
      return request;
    }, { typedOn: typed.since });
    awaitHearing(entry, submission);
    return submission;
  };

  return {
    submit,
    save,
    createAgain: async ({ id, name }, parent, text) => {
      const transaction = mint();
      const request = { op: "create", transaction, id, type: "file", name, parent, content: await stage(text, TEXT), offset: offset() } as SubmittedRequest;
      const digest = await digestOf(text);
      return () => {
        queue.capture(request, digest);
        const outcome = bytes.put(text, digest).then(() => sendInTurn(request));
        holdUntilAnswered(id, transaction, outcome.catch((reason) => {
          void sendUntilAnswered(request);
          throw reason;
        }));
      };
    },
    unheard: (entry) => [...unheardWrites].findLast(([, one]) => one === entry)?.[0],
    flight,
    isWithdrawn,
    stop: () => {
      isStopped = true;
      flight.stop();
    },

    restore: async (entry, version, kept) => {
      const payload = await transport.content(workspace, entry, version, kept);
      if (payload.kind !== "text")
        throw new Error(
          `Version ${version} of this file is ${payload.mime}, and putting bytes ` +
            "back is a copy rather than a write. Not yet supported.",
        );
      // An ordinary write: in a file somebody has open, the server makes the change in its document.
      return writeEntry(heldEntry(entry), payload.text, TEXT, { origin: "restore" });
    },

    write: (path, payload, mime = TEXT, madeFrom?: Version) => {
      const entry = index().at(path);
      if (entry === undefined) return createFile(path, payload, mime);
      return writeEntry(entry, payload, mime, { madeFrom });
    },

    keep: (entry, payload, mime = TEXT, origin) => writeEntry(heldEntry(entry), payload, mime, { draft: true, origin }),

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
      holdUntilAnswered(entry, transaction, outcome);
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

    outcome: ({ transaction, settled }) => {
      const outcome = finalAnswer(transaction);
      // Not in the queue after a failure: it never got there, and never goes.
      void settled.catch((reason) => {
        if (queue.find(transaction) === undefined) giveUp(transaction, reason);
      });
      return outcome;
    },

    withdraw: (transaction) => {
      const request = queue.find(transaction)?.request;
      const isBuiltOn = (one: outbox.Entry) =>
        one.after === transaction || (request?.op === "create" && needs(one.request as SubmittedRequest).includes(request.id));
      if (request === undefined || !queue.entries().some(isBuiltOn)) {
        withdrawnTransactions.add(transaction);
        bytes.forget(queue.evict([transaction]));
        flight.withdraw(transaction, new Withdrawn("It was withdrawn."));
        recompute();
      }
      giveUp(transaction, new Withdrawn("It was withdrawn."));
    },

    undelete: (entry) =>
      transport.submit(workspace, { op: "undelete", transaction: mint(), id: entry, offset: offset() }),
  };

  function heldEntry(entry: Id): Metadata {
    const metadata = view().get(entry);
    if (metadata === undefined) throw new Error(`No such entry: ${entry}`);
    return metadata;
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

    holdUntilAnswered(entry, transaction, outcome);
    return { entry, transaction, settled: outcome };
  }

  /**
   * Hold what is asked of `entry` until its create is answered.
   *
   * Recorded BEFORE the create's caller has it, so it is already there when
   * they write to the file on the next line -- which is what somebody making a
   * file and typing into it does.
   *
   * Rejections are folded away because this is an ordering barrier and not
   * an answer: whoever asked for the create is holding `settled` and hears
   * about a refusal there. One that never reached the outbox (its bytes could
   * not be put on the server first) will never be answered, and is let go.
   */
  function holdUntilAnswered(entry: Id, transaction: Transaction, outcome: Promise<unknown>): void {
    const there = outcome.catch(() =>
      queue.find(transaction) === undefined ? undefined : awaitAnswer(transaction),
    );
    pendingCreates.set(entry, there);
    void there.then(() => pendingCreates.delete(entry));
  }
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of `workspace.ts` (`e2e/clients/run.mts`).
// Each goes through a whole client, from `connect`: see `workspace.harness.ts`.
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  createThroughAnOutage,
  foldersAndDeletes,
  keepThenShare,
  keepADeletedFile,
  restoreOldVersion,
  restoreBytes,
  saveAfterARename,
  saveBehindASave,
  saveKeptBeside,
  writeANewPath,
  writeMoreThanARequestHolds,
  writeOnTheNextLine,
  writeWhileCreating,
  undeleteAFile,
} from "./workspace.harness";

declare namespace connect.undelete {
  /** Asked of the server and not queued; shown where the stream says it is, and not before. */
  export type BackWhenTheServerSays = Expect<
    Invoke<typeof undeleteAFile, []>,
    "=",
    {
      whileAway: "threw";
      queued: 0;
      answer: { rejected: false };
      request: { op: "undelete"; id: "MAIN" };
      beforeTheStream: false;
      after: ["main (2).py"];
    }
  >;
}

declare namespace connect.create {
  /**
   * What was made while the server was away arrives once it is back, with
   * nothing to prompt it, and in an order it can be applied in: the folder,
   * the file in it, and only then what was typed. A write that overtook its
   * create was refused, and what was typed left the outbox with it. A create
   * the server REFUSED lets go of the writes behind it, to be refused in turn.
   */
  export type ThroughAnOutage = [
    Expect<
      Invoke<typeof createThroughAnOutage, ["accepted"]>,
      "=",
      { caller: "told it failed"; whileAway: 0; then: ["create folder", "create file", "typed", "typed on"]; waiting: undefined }
    >,
    Expect<
      Invoke<typeof createThroughAnOutage, ["refused"]>,
      "=",
      { caller: "told it failed"; whileAway: 0; then: ["create folder", "create file", "typed", "typed on"]; waiting: undefined }
    >,
  ];
}

declare namespace connect.restore {
  /**
   * A NEW WRITE, not a rewind: the old text goes out against the token that
   * is current NOW, so it is refused if somebody moved the file on. It says that
   * it was put back.
   */
  export type NewWrite = Expect<
    Invoke<typeof restoreOldVersion, []>,
    "=",
    {
      request: { op: "write"; id: "MAIN"; against: "V-1"; text: "what it said then"; draft: false; origin: "restore" };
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
        { id: "MAIN"; against: "V-1"; text: "reached nobody"; draft: true; origin: "write" },
        { id: "MAIN"; against: "V-1"; text: "reached everybody"; draft: false; origin: "write" },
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
    { pathGone: true; keptRequest: { id: "MAIN"; against: "V-1"; text: "unstored work"; draft: true; origin: "run" } }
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
   * next line -- the case `holdUntilAnswered` is called early for
   * -- is not found: the create is only captured into the outbox after its
   * payload has been hashed, so the path is not in the index yet, and `write`
   * makes a SECOND create for a new entry with the same name. The text goes
   * to that one, not to the file the caller is holding. (By entry it is no
   * better: `save(made.entry)` throws `No such entry` in the same gap.)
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
   * A save takes an ENTRY: a document holds an id, and the file has been
   * renamed under it. It is sent with the text on screen, the version that was
   * typed on, and what the document has that the server may not.
   */
  export type SaveAfterARename = Expect<
    Invoke<typeof saveAfterARename, []>,
    "=",
    {
      paths: ["lib", "renamed.py"];
      wire: [
        {
          op: "save";
          transaction: "the save";
          id: "MAIN";
          document: "D-1";
          content_version: "V-1";
          content: "from the room";
          update: "Bwg=";
          origin: "typing";
          offset: "filled";
        },
      ];
    }
  >;
}

declare namespace connect.save {
  /**
   * ONE TYPED WITH NO CONNECTION, behind another, waits as text in the byte
   * store, and its row in the outbox has none. Both go once there is a
   * connection, or in the next page: each with its own text to the letter, and
   * its own version, whatever became of the one in front, and still saying why it
   * was made.
   */
  export type BehindAnother = Table<
    typeof saveBehindASave,
    [
      [args: ["the connection is back"], expected: SentAsTyped],
      [args: ["the page is opened again"], expected: SentAsTyped],
    ]
  >;
  type SentAsTyped = {
    waiting: [
      { transaction: "first"; content: null; isWhole: true; readsBack: true },
      { transaction: "second"; content: null; isWhole: false; readsBack: true },
    ];
    sent: [
      { transaction: "first"; against: "V-1"; origin: "run"; isExact: true },
      { transaction: "second"; against: "V-7"; origin: "question"; isExact: true },
    ];
  };

  /**
   * A save that is kept beside the file is no failure, and no event follows
   * it: it leaves the outbox with its answer, whoever made it is told which it
   * was, and the file is shown as the server has it. By a reconnect, too.
   */
  export type KeptBeside = Table<
    typeof saveKeptBeside,
    [
      [args: ["sent"], expected: Told],
      [args: ["presented by a reconnect"], expected: Told],
    ]
  >;
  type Told = { answer: { rejected: false; draft: true }; waiting: 0; isAnswered: true; isUnanswered: false; read: "server's MAIN" };
}

declare namespace connect.create {
  /**
   * A text no request could carry is refused here, and never queued: once in
   * the outbox it would be sent with every `initialize` and refused with it,
   * and the workspace would not open again in this browser. Quotes and line
   * ends take two bytes each on the way, so it is what is sent that counts.
   */
  export type TooLong = Table<
    typeof writeMoreThanARequestHolds,
    [
      [args: [text: "x"], expected: { refusal: "A text file can be 64 MB at most."; requests: 0; queued: 0 }],
      [args: [text: "\n"], expected: { refusal: "A text file can be 64 MB at most."; requests: 0; queued: 0 }],
      [args: [text: "x", megabytes: 1], expected: { refusal: null; requests: 1; queued: 1 }],
    ]
  >;
}
