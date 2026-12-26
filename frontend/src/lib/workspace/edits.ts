/**
 * What the person at this keyboard did to a Monaco editor.
 *
 * `onDidChangeModelContent` fires for everything: the user typing, a peer's
 * keystroke arriving through the binding, a formatter, a chat edit, the binding
 * seeding the model on attach. Focus is a poor way to tell those apart -- it
 * says where the caret is, not who caused the edit, so anything landing while
 * the caret sits here is attributed to this person whether they did it or not.
 *
 * Two signals do better, and this uses both because neither is sufficient on
 * its own:
 *
 *  1. `detailedReasons` -- VS Code tags every model edit with what caused it
 *     (`cursor`/`type`, `cursor`/`paste`, `applyEdits`, `setValue`, `suggest`,
 *     `Chat.applyEdits`, ...). This is the only signal that names the gesture,
 *     and it works before there is any shared document at all. It is also the
 *     fragile half: the field is on the runtime event but absent from the
 *     public typings, so it is read defensively and its absence is survivable.
 *
 *  2. The Yjs transaction origin -- the binding applies a peer's edit to the
 *     model from inside a Yjs transaction, so any model change occurring while
 *     a transaction that is NOT this editor's own binding is in flight did not
 *     come from this person. This half is public, stable Yjs API, and it
 *     catches remote edits even if the first signal ever goes away.
 *
 * The Y.Text is optional and attachable later, because the interesting case is
 * an editor that opens on server content and only joins the shared document
 * once the provider has synced. Before it is attached, signal 1 does the work
 * alone and every edit is reported with `shared: false` -- the person is still
 * editing, their edits just are not going anywhere yet. They go when the room
 * is joined: the workspace carries what was typed into it (`carryIn` in
 * `room-text.ts`), and stores it.
 *
 * WATCH FROM THE MOMENT THE EDITOR EXISTS. Being reported here is how an edit
 * comes to be carried in and stored at all; one nobody was watching for is
 * neither, even though the binding may already have put it in the room. So
 * `Editor.svelte` hands the editor out before it binds it or anybody can type.
 *
 * Undo and redo in a bound editor are a Yjs transaction too, by the editor's
 * own `SharedUndo` (`lib/editors/code/undo.ts`) rather than Monaco's stack. A
 * transaction by an undo history of this editor's binding is the person's
 * `undid` or `redid`, not somebody else's edit.
 */

import type { Doc, Text, Transaction } from "yjs";
import { WithEvents } from "../with-events";
import type { Editor } from "../editors/code";
import { detectUndoStep } from "../editors/code/undo";

/** The editor as the rest of the app already has it -- see `Editor.Props`. */
type CodeEditor = Parameters<NonNullable<Editor.Props["onEditor"]>>[0];

type ContentChange = Parameters<
  Parameters<CodeEditor["onDidChangeModelContent"]>[0]
>[0];

/** One replaced span, as Monaco reports it. */
export type ModelChange = ContentChange["changes"][number];

/**
 * What VS Code says caused an edit.
 *
 * Hand-declared because it is missing from the public surface: `editor.api.d.ts`
 * declares `detailedReasonsChangeLengths` and its doc comment refers to a
 * `detailedReasons` it never declares. The field is on the object at runtime
 * (see `textModel.js`, where every `_emitContentChangedEvent` carries one), and
 * this is the shape it has -- but it is internal, so everything below treats it
 * as something that might one day not be there.
 */
type EditSource = {
  readonly metadata: {
    readonly source: string;
    readonly kind?: string;
    readonly detailedSource?: string | null;
  };
};

type ReportedChange = ContentChange & {
  readonly detailedReasons?: readonly EditSource[];
};

/**
 * A gesture, named.
 *
 * `ran` is the catch-all for edits an editor command made on the person's
 * behalf -- backspace, tab, Enter, delete-word, re-indent -- and `via` carries
 * which. `accepted` is the person taking something the editor offered them: a
 * completion, a snippet, an inline suggestion, a code action. `changed` is the
 * honest answer when the editor did not say: see `reported`.
 */
export type Did =
  | "typed"
  | "pasted"
  | "cut"
  | "composed"
  | "ran"
  | "undid"
  | "redid"
  | "accepted"
  | "changed";

/** One edit the person at this keyboard made, as {@link UserEdits} reports it. */
export type UserEdit<D extends Did = Did> = {
  /** The gesture. */
  did: D;
  /** Everything this edit inserted, in the order the document reads it. */
  insertedText: string;
  /** How much text it removed. */
  removedLength: number;
  /** The offset of the earliest span it touched. */
  at: number;
  /** The command or trigger behind it, when the editor named one. */
  via?: string;
  /**
   * Whether a shared document was attached, and therefore whether this edit
   * is on its way to everybody else or is still only in this browser.
   */
  shared: boolean;
  /**
   * Whether the editor NAMED the gesture, or it was inferred.
   *
   * True is the normal case. False means `detailedReasons` was not on the
   * event -- a Monaco version that no longer carries it -- and `did` fell back
   * to what the public events could establish, which is much less. Worth
   * asserting on in a test: the day this starts coming back false, the naming
   * above has quietly stopped working.
   */
  reported: boolean;
  /** The model version this edit produced. */
  version: number;
  /** The raw spans, end-of-document first, as Monaco ordered them. */
  changes: readonly ModelChange[];
};

/** Why a change was not reported as the person's. */
export type IgnoreReason =
  | "remote"
  | "programmatic"
  | "reset"
  | "assistant"
  | "unwitnessed";

type Gestures = { [K in Did]: [edit: UserEdit<K>] };

type Events = Gestures & {
  /** Every user edit, whatever the gesture. The one to reach for first. */
  edit: [edit: UserEdit];
  /**
   * A model change that was somebody or something else. Not an error -- this
   * is the majority of traffic in a busy room -- but it is the only window
   * onto what is being filtered out, which is what makes the filtering
   * testable rather than merely trusted.
   */
  ignoredChange: [why: IgnoreReason, event: ContentChange];
  attachment: [text: Text];
  detachment: [];
};

/**
 * What a single edit source means, or why it is not this person's doing.
 *
 * The source strings are VS Code's own (`EditSources` in
 * `textModelEditSource.js`) and the set is closed, so an unrecognized one is
 * treated as programmatic: better to drop an edit that was the user's than to
 * attribute one that was not.
 */
const gestureOf = (
  source: EditSource,
): { did: Did; via?: string } | IgnoreReason => {
  const { source: what, kind, detailedSource } = source.metadata;
  const via = detailedSource ?? undefined;
  switch (what) {
    case "cursor":
      switch (kind) {
        case "type":
          return { did: "typed", via };
        case "paste":
          return { did: "pasted", via };
        case "cut":
          return { did: "cut", via };
        case "compositionType":
        case "compositionEnd":
          return { did: "composed", via };
        case "executeCommand":
        case "executeCommands":
          return { did: "ran", via };
        default:
          return { did: "changed", via };
      }
    // Offered by the editor, taken by the person. Their doing, and the
    // distinction between them is worth keeping, so `via` names which.
    case "suggest":
    case "snippet":
    case "codeAction":
    case "inlineCompletionAccept":
    case "inlineCompletionPartialAccept":
      return { did: "accepted", via: what };
    // Written on the person's behalf by an assistant. Not nobody, but not
    // them either, which is the distinction this class exists to make.
    case "Chat.applyEdits":
    case "Chat.undoEdits":
    case "Chat.reset":
    case "inlineChat.applyEdits":
      return "assistant";
    // The whole buffer swapped out -- most often `EditorBinding` seeding the
    // model with the room's contents the moment it attaches.
    case "setValue":
      return "reset";
    default:
      return "programmatic";
  }
};

/**
 * Whether a Yjs transaction origin is an `EditorBinding` driving THIS model.
 *
 * Structural rather than `instanceof`, deliberately: it costs no runtime
 * import of `binding.ts`, and it keeps working if two copies of that module ever
 * end up in the graph, where `instanceof` would quietly answer false and every
 * one of this person's own edits would be discarded as somebody else's.
 */
const bindsModel = (origin: unknown, model: unknown) =>
  typeof origin === "object" &&
  origin !== null &&
  "ytext" in origin &&
  "monacoModel" in origin &&
  (origin as { monacoModel: unknown }).monacoModel === model;

/**
 * Watches one Monaco editor and reports only the edits its own user made,
 * each named by gesture: `edit` for every one, and `typed`, `pasted`, …
 * for each kind. Everything else -- a peer's keystrokes, a formatter, the
 * binding seeding the model -- is reported as `ignoredChange`, with why.
 *
 * @example
 * const edits = new UserEdits(editor, room.text);
 * edits.subscribe({ edit: (edit) => log(edit.did, edit.insertedText) });
 */
export class UserEdits extends WithEvents<Events> {
  readonly editor: CodeEditor;

  #text: Text | undefined;
  #doc: Doc | undefined;
  #subscriptions: { dispose: () => void }[] = [];

  /**
   * The Yjs transactions currently in flight that are not the binding's own,
   * oldest first, each with whether it is this person stepping back or
   * forward through their own edits (`did`) or somebody else's edit.
   *
   * A list rather than a flag because an observer may open a transaction of
   * its own while one is being cleaned up -- and the binding does:
   * reading a `YTextEvent`'s `delta` is a transaction, empty and with no
   * origin. Yjs guarantees the pairing -- `afterTransaction` is called
   * through `callAll`, which runs the remaining callbacks even when one
   * throws -- so this cannot be left stuck open by a listener that fails.
   */
  #openTransactions: { transaction: Transaction; did?: "undid" | "redid" }[] = [];

  /**
   * A paste announces itself just before the change it causes. Only used when
   * the editor did not name the gesture itself; see `reported`.
   */
  #pastePending = false;

  #disposed = false;

  constructor(editor: CodeEditor, text?: Text) {
    super();
    this.editor = editor;
    this.#subscriptions.push(
      editor.onDidPaste(() => (this.#pastePending = true)),
      editor.onDidChangeModelContent((event) => this.#handleChange(event)),
    );
    if (text) this.attach(text);
  }

  /** Whether edits made now will reach anybody else. */
  get shared() {
    return this.#text !== undefined;
  }

  /** The shared text this is watching, if one has been attached. */
  get text() {
    return this.#text;
  }

  /**
   * Starts using the shared document as a second opinion on who edited.
   *
   * Made separate from construction because the editor is worth watching
   * before the room has answered -- the person can type into server content
   * while the provider is still syncing, and those keystrokes are theirs.
   * Attaching later is the same call.
   */
  attach(text: Text) {
    if (this.#disposed || this.#text === text) return this;
    const doc = text.doc;
    if (doc === null)
      throw new Error("Cannot watch a Y.Text that is not in a document");
    this.#unwire();
    this.#text = text;
    this.#doc = doc;
    doc.on("beforeTransaction", this.#trackTransaction);
    doc.on("afterTransaction", this.#untrackTransaction);
    this.fire("attachment", text);
    return this;
  }

  /** Goes back to naming edits from the editor alone. */
  detach() {
    if (this.#text === undefined) return this;
    this.#unwire();
    this.fire("detachment");
    return this;
  }

  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const attachment of this.#subscriptions) attachment.dispose();
    this.#subscriptions = [];
    this.#unwire();
    this.clear();
  }

  #unwire() {
    this.#doc?.off("beforeTransaction", this.#trackTransaction);
    this.#doc?.off("afterTransaction", this.#untrackTransaction);
    this.#openTransactions = [];
    this.#text = undefined;
    this.#doc = undefined;
  }

  #trackTransaction = (transaction: Transaction) => {
    const model = this.editor.getModel();
    if (bindsModel(transaction.origin, model)) return;
    const direction = detectUndoStep(transaction.origin, (origin) => bindsModel(origin, model));
    this.#openTransactions.push(direction ? { transaction, did: direction } : { transaction });
  };

  #untrackTransaction = (transaction: Transaction) => {
    const at = this.#openTransactions.findIndex((one) => one.transaction === transaction);
    if (at >= 0) this.#openTransactions.splice(at, 1);
  };

  /**
   * The transaction being applied to this model right now, if any.
   *
   * Anything the model reports while one is open is that transaction reaching
   * the screen, not a person -- unless it is the person's own Ctrl+Z, which
   * is named as such. `local` separates a peer's edit arriving through the
   * provider from this app writing into the shared text itself.
   *
   * THE OLDEST STILL OPEN, not the newest. Yjs cleans transactions up in the
   * order they were opened, and the binding writes to the model from inside
   * one's cleanup; one opened meanwhile (the `delta` read above) is cleaned
   * up after it. Asking the newest named that empty read, and a person's
   * Ctrl+Z came out as nobody's: shown, and never stored.
   */
  get #foreign(): IgnoreReason | { did: "undid" | "redid" } | undefined {
    const oldest = this.#openTransactions[0];
    if (oldest === undefined) return undefined;
    if (oldest.did) return { did: oldest.did };
    return oldest.transaction.local ? "programmatic" : "remote";
  }

  #handleChange(event: ContentChange) {
    const wasPasted = this.#pastePending;
    this.#pastePending = false;

    // Signal 2 first: it is the one that cannot be fooled, and it is the only
    // one that stays true if the reasons below ever stop being reported.
    const foreign = this.#foreign;
    if (typeof foreign === "string") return this.fire("ignoredChange", foreign, event);
    if (foreign !== undefined) return this.#report(event, foreign);

    // The whole buffer replaced. `setValue` says the same thing, but this flag
    // is public API and so worth checking on its own.
    if (event.isFlush) return this.fire("ignoredChange", "reset", event);

    // Undo and redo are flagged on the event, and they have to be read before
    // the reasons below: VS Code routes both through a plain `applyEdits`,
    // which is indistinguishable by source from a peer's edit landing.
    const undoDirection = event.isUndoing
      ? "undid"
      : event.isRedoing
        ? "redid"
        : undefined;

    const attribution = undoDirection
      ? { did: undoDirection as Did }
      : this.#name(event as ReportedChange, wasPasted);
    if (typeof attribution === "string") return this.fire("ignoredChange", attribution, event);
    this.#report(event, attribution);
  }

  #report(event: ContentChange, attribution: { did: Did; via?: string; reported?: false }) {
    const edit = this.#describe(event, attribution);
    this.fire("edit", edit);
    // Fired second, and separately, so a subscriber can take the whole stream
    // or just the one gesture it cares about without filtering.
    this.fire(edit.did, edit as never);
  }

  /** Signal 1, with the fallback for when it is not there. */
  #name(
    event: ReportedChange,
    wasPasted: boolean,
  ): { did: Did; via?: string; reported?: false } | IgnoreReason {
    const reasons = event.detailedReasons;

    if (reasons === undefined || reasons.length === 0) {
      // No provenance. All that is left is the public surface, which can say
      // that a paste happened and that the caret is here -- the old heuristic,
      // kept only as the floor rather than as the mechanism.
      if (!this.editor.hasTextFocus()) return "unwitnessed";
      return { did: wasPasted ? "pasted" : "changed", reported: false };
    }

    // One event can carry several reasons. The person's gesture wins if any
    // of them is one; otherwise the first reason explains the refusal.
    let firstRefusal: IgnoreReason | undefined;
    for (const reason of reasons) {
      const gesture = gestureOf(reason);
      if (typeof gesture !== "string") return gesture;
      firstRefusal ??= gesture;
    }
    return firstRefusal ?? "programmatic";
  }

  #describe(
    event: ContentChange,
    attribution: { did: Did; via?: string; reported?: false },
  ): UserEdit {
    const { changes } = event;
    // Monaco orders these from the end of the document backwards. Read in
    // reverse they spell what the person actually inserted.
    let insertedText = "";
    for (let index = changes.length - 1; index >= 0; index--)
      insertedText += changes[index]?.text ?? 0;

    return {
      did: attribution.did,
      insertedText: insertedText,
      removedLength: changes.reduce((total, change) => total + change.rangeLength, 0),
      at: changes.at(-1)?.rangeOffset ?? 0,
      ...(attribution.via === undefined ? {} : { via: attribution.via }),
      shared: this.shared,
      reported: attribution.reported !== false,
      version: event.versionId,
      changes,
    };
  }
}

/**
 * Watches one editor and reports what the person using it did.
 *
 * ```ts
 * const edits = watchEdits(editor);          // before the room has answered
 * edits.subscribe({
 *   edit: (edit) => store(edit),
 *   pasted: (edit) => noticeThatMuchArrivedAtOnce(edit.insertedText),
 * });
 * provider.once("synced", () => edits.attach(text));   // and now it is shared
 * ```
 *
 * The return value disposes, so it can be handed straight back from `onEditor`.
 */
export const watchEdits = (editor: CodeEditor, text?: Text) =>
  new UserEdits(editor, text);

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests. The editor is stood in for by what
// it reports, and bound the way `EditorBinding` binds one: see `edits.harness.ts`.
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { nameEachInTurn } from "./edits.harness";

declare namespace UserEdits {
  /**
   * The person's typing is theirs, a peer's edit and this app's own writes
   * are not -- and the person's Ctrl+Z and Ctrl+Y, which reach the model
   * through the shared text like a peer's edit, are theirs again, so they
   * are stored like typing.
   */
  export type GesturesInTurn = Expect<Invoke<typeof nameEachInTurn, []>, "=", ["typed", "remote", "programmatic", "undid", "redid"]>;
}
