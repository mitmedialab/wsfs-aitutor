/**
 * One file open in the dock: `OpenFile`, what its tab holds, and
 * `SharedTextFile`, its editor's model bound to the file's room.
 *
 * Everything between a keystroke and the server passes through here: typing
 * marks the file dirty and queues a store, the room's text is bound once it
 * has synced, and closing the tab or leaving the page keeps what was typed.
 * `Workspace.svelte` makes one `OpenFile` per tab and keeps them by entry;
 * `FileView.svelte` and `Runner.svelte` draw them. The room itself is
 * `room.svelte.ts`; telling typing from other changes is `edits.ts`.
 */
import type { Output } from "../kernels/python";
import { Editor } from "../editors/code";
import type { Awareness } from "../editors/code/presence";
import { chosenName } from "../call/name.svelte";
import { nameOf, holderOf } from "./paths";
import { MappedDebouncer, type Workspace } from "../wsfs";
import {
  become,
  carryIn,
  type Room,
  type OutgoingWrite,
  type WriteResult,
} from "./room.svelte";
import type { Rooms } from "./rooms";
import type { editor } from "monaco-editor";
import { UserEdits, type UserEdit } from "./edits";
import * as unsaved from "../wsfs/unsaved";
import { cleaner } from "./utils";
import type { Id, Model as FileTreeModel } from "./tree-model";

/** Every editor prop except the file, which each panel supplies itself. */
export type NonModelEditorProps = Omit<Editor.Props, "file">;

/**
 * Everything an open file's editor is wired with.
 *
 * `onUserEdit` is separated from the editor's own props because it is not
 * one: it is answered by `UserEdits`, which only exists once there is an
 * editor to watch, and it names the person at the keyboard rather than
 * every change the model reports.
 */
export type EditorHooks = NonModelEditorProps & {
  onUserEdit?: (edit: UserEdit) => void;
};

/** Typing is stored once it has been quiet for half a second, and at least every two seconds while it goes on. */
const typingDebouncer = new MappedDebouncer({
  idleMs: 500,
  maxWaitMs: 2000,
});

/**
 * A file open in a tab, before and after its text is shared.
 *
 * `sharedText` is made by `share`, once the panel has the file's content;
 * until then this is only an entry and where it is.
 */
export class OpenFile {
  readonly id: Id;
  readonly rooms: Rooms;
  readonly editorProps: EditorHooks;
  readonly workspace: Workspace;
  readonly readonly: boolean;

  sharedText = $state<SharedTextFile>();
  path = $state("");

  constructor(
    { id, path }: FileTreeModel.Entry,
    rooms: Rooms,
    editorProps: EditorHooks,
    workspace: Workspace,
    readonly: boolean,
  ) {
    this.id = id;
    this.path = path;
    this.rooms = rooms;
    this.editorProps = editorProps;
    this.workspace = workspace;
    this.readonly = readonly;
  }

  move(path: string) {
    this.path = path;
    this.sharedText?.path(path);
  }

  share(content: string) {
    const { id, path, rooms, editorProps } = this;
    this.sharedText ??= new SharedTextFile(
      id,
      path,
      content,
      rooms,
      editorProps,
      this.workspace,
      this.readonly,
    );
  }
}

/** The folder an editor's model says it sits in, followed through moves. */
class PseudoParent {
  path: string;

  constructor(path: string) {
    this.path = $state(path);
  }
}

/** One run of this file, and what it produced. */
export type Execution = {
  at: string;
  outputs: Output.Specific[];
  ok: boolean;
  /** What the kernel said if it ended badly and did not say so in outputs. */
  failure?: string;
  /**
   * The transaction this run was recorded as, once it has been.
   *
   * Undefined while it is still on its way, and for a run whose snapshot was
   * refused -- so anything naming runs to somebody else has to skip the ones
   * that have no name yet. That is not a gap to paper over: a tutor cannot
   * be shown output the server has never heard of.
   */
  transaction?: string;
};

/**
 * An open file's editor model, bound to the file's room once the room has
 * synced, and the one place that decides when its text is stored.
 */
export class SharedTextFile {
  readonly id: Id;
  readonly workspace: Workspace;
  readonly file: Editor.Model;
  readonly parent: PseudoParent;
  readonly props: EditorHooks;
  readonly initialContent: string;

  /** Every room the containing workspace holds -- one event stream feeds all of them. */
  readonly rooms: Rooms;

  /**
   * Every run of this file, oldest first.
   */
  executions = $state<Execution[]>([]);

  /**
   * The protocol, shared with the two-browser suite.
   *
   * Undefined until the room has synced AND reconciled, which is also how
   * anything rendering this knows not to show an editor yet.
   */
  room = $state<Room>();

  /** The room being opened, before `room` is answered for. */
  openingRoom = $state<Room>();

  readonly cleanup = cleaner();

  editor = $state<editor.IStandaloneCodeEditor>();
  userEdits = $state<UserEdits>();

  /**
   * Whether this holds anything that has NOT been submitted as a version.
   *
   * The question it answers is "does what the user is looking at exist
   * anywhere else yet" -- which is what anything about to send this file
   * somewhere needs to know, so it can store first.
   */
  #dirty = $state(false);

  get dirty(): boolean {
    return this.#dirty;
  }

  /**
   * Every transition through one door, so the prompt cannot drift.
   *
   * Whether to warn a person on their way out is the same question as this
   * flag, asked of every open file at once -- so it is answered here rather
   * than at the four places that set it. A setter and not a call at each
   * site because the sites are the problem: one of them forgetting is a
   * page that asks about work it already sent, or worse, one that does not
   * ask about work it did not. See `unsaved.ts`.
   */
  set dirty(value: boolean) {
    if (this.#dirty === value) return;
    this.#dirty = value;
    if (value) unsaved.hold(this.id);
    else unsaved.release(this.id);
  }

  constructor(
    id: Id,
    path: string,
    content: string,
    rooms: Rooms,
    props: EditorHooks,
    workspace: Workspace,
    readonly: boolean,
  ) {
    this.id = id;
    this.initialContent = content;
    this.workspace = workspace;
    this.parent = new PseudoParent(holderOf(path));
    this.file = new Editor.Model({
      name: nameOf(path),
      parent: this.parent,
      source: content,
      readonly,
    });

    /**
     * Opened, then bound -- and never the other way about.
     *
     * `Rooms.open` does not resolve until the document has been RECEIVED and
     * reconciled against what the server holds. Binding before that is not a
     * cosmetic race: `MonacoBinding` makes the model say whatever the
     * `Y.Text` says the moment it is constructed, so binding an
     * unsynchronized document does not show an empty file, it MAKES one --
     * and the next store writes that over the real content.
     *
     * This is what the old `subscribe("status")` wiring got wrong. Liveblocks
     * says `connected` when the SOCKET is up, which is a strictly earlier
     * moment than the Yjs provider having the document.
     */
    this.rooms = rooms;
    this.openingRoom = rooms.get(id);
    void rooms
      .open(id)
      .then((room) => {
        if (this.#disposed) return;
        this.#carryInWhatWasTypedWhileOpening(room);
        this.room = room;
        this.file.sourceSync = room.text;
        // Getters, so the editor follows a reconnect's new awareness, and a name given later.
        this.file.presence = {
          get awareness() {
            return room.awareness as Awareness | undefined;
          },
          get name() {
            return chosenName.value;
          },
        };
        this.userEdits?.attach(room.text);
        /**
         * And store it, because the store it already asked for was refused.
         *
         * Typing enqueues a debounced store, and a store made before the
         * room is open is answered "the room is not open yet" and held --
         * correctly, since there was nowhere to put it. But nothing asked
         * again. The file stayed dirty until the person typed one more
         * character, and if they did not, what they had written sat in a
         * model on one machine: not on the server, not in the room, not in
         * a draft, and gone with the tab.
         *
         * Opening is the moment that stops being true, so it is the moment
         * to ask again.
         */
        if (this.dirty) void this.store().catch(() => undefined);
      })
      /**
       * A room that never syncs leaves the editor on the content the
       * workspace handed it, unshared and unbound -- which is a worse
       * experience than collaborating and a much better one than an empty
       * file. `sourceSync` stays undefined, so `source` falls back to the
       * model, and `store` answers that it was held.
       */
      .catch((reason) => {
        /**
         * Silent when the registry has gone: the open was interrupted by
         * the workspace being put away, and there is nobody left to show
         * the document to. Anything else is worth saying.
         */
        if (rooms.gone) return;
        console.error(`room ${id} did not open`, reason);
      });

    const { onUserEdit, ...editorProps } = props;
    this.props = {
      ...editorProps,
      onEditor: (editor) => {
        this.editor = editor;
        const disposable = editorProps.onEditor?.(editor);
        const userEdits = this.#watchEdits(editor, onUserEdit);
        return {
          dispose: () => {
            disposable?.dispose();
            userEdits.dispose();
          },
        };
      },
    };
  }

  /**
   * Typing that happened while the room was still opening.
   *
   * Opening is two round trips and a socket, and a person who opens a file
   * and types straight away is typing into a model that is bound to
   * nothing yet. `MonacoBinding` makes the model say whatever the `Y.Text`
   * says the moment it is constructed -- so without this, that typing is
   * not lost slowly or quietly at the far end. It is discarded on screen,
   * at the moment collaboration starts, in front of the person who typed
   * it, and the only sign is that the characters go away.
   *
   * Carried in as EDITS rather than as a value, because the document is the
   * shared one: what arrives has to be the insertions it actually was, so
   * that everybody else's copy merges them rather than being overwritten.
   * If the room moved on while this was opening -- somebody typed, or it
   * holds work from a session that closed before a store landed -- the two
   * are merged, and neither is dropped. See `carryIn`.
   *
   * Known only because the typing was watched: `dirty` is set by
   * `UserEdits`, which the editor is handed the moment it exists.
   */
  #carryInWhatWasTypedWhileOpening(room: Room) {
    if (!this.dirty) return;
    const editorText = this.editor?.getModel()?.getValue();
    if (editorText === undefined) return;
    carryIn(room.text, this.#typingBase ?? this.initialContent, editorText);
  }

  /**
   * What the editor said when it was handed over, before anybody could type
   * in it: what the person's typing is a change to.
   *
   * NOT `initialContent`. The editor reads the file again as it is made,
   * which can be a second later, and a store that landed in between is in
   * both the model and the room. Counted as the person's typing too, it
   * would be carried in a second time.
   */
  #typingBase: string | undefined;

  /**
   * What the person at this keyboard did, and what it costs.
   */
  #watchEdits(
    editor: editor.IStandaloneCodeEditor,
    announce?: (edit: UserEdit) => void,
  ): UserEdits {
    this.userEdits?.dispose();
    if (this.file.sourceSync === undefined) this.#typingBase = editor.getModel()?.getValue();
    const userEdits = new UserEdits(editor, this.file.sourceSync);
    this.userEdits = userEdits;
    userEdits.subscribe({
      edit: (edit) => {
        this.dirty = true;
        typingDebouncer.enqueue(this.id, () => void this.store().catch(() => undefined));
        announce?.(edit);
      },
    });
    return userEdits;
  }

  /**
   * Something other than the editor wrote into the shared text: the
   * structured JSON editor (`lib/json`).
   *
   * A keystroke in Monaco is noticed by `UserEdits`, which marks the file
   * dirty and queues a store. A write straight into the `Y.Text` is,
   * correctly, "programmatic" to `UserEdits` -- it is not somebody typing
   * -- so whatever makes one has to say so here. Otherwise it reaches
   * everybody's screen through the room and is never stored as a version.
   */
  reportWrite() {
    this.dirty = true;
    typingDebouncer.enqueue(this.id, () => void this.store().catch(() => undefined));
  }

  /**
   * Stores a version now, and stops being dirty.
   */
  store(): Promise<WriteResult> {
    const outgoing = this.send();
    if (outgoing.held) return Promise.resolve(outgoing);
    return outgoing.settled.then((answer) => ({
      held: false as const,
      transaction: outgoing.transaction,
      rejected: answer.rejected,
    }));
  }

  /**
   * The same write, answered with the transaction and not waited on.
   *
   * What a snapshot uses: it describes the moment it was asked for, and
   * waiting on the server would describe a later one.
   */
  send(): OutgoingWrite {
    const { id, file } = this;
    const room = this.room;
    const outgoing: OutgoingWrite =
      room === undefined
        ? {
            held: true,
            why: "the room is not open yet",
            draft: null,
            settled: null,
          }
        : room.send();
    /**
     * Cleared once the text has left this machine, whichever way it left.
     */
    if (!outgoing.held || outgoing.draft !== null) {
      typingDebouncer.clear(id);
      this.dirty = false;
    }
    return outgoing;
  }

  /** The transaction a snapshot can name for this file, if there is one. */
  /**
   * The version this file's text was put on the server as, whichever way.
   *
   * Undefined only when there was no text to put anywhere.
   */
  sendTransaction(): string | undefined {
    const outgoing = this.send();
    return outgoing.held ? (outgoing.draft ?? undefined) : outgoing.transaction;
  }

  /**
   * Makes the shared text say `value`, changing as little as possible.
   *
   * This shouldn't be used with changes coming from the server
   * (we rely on yjs and the collaboration service for that).
   *
   * Instead, this is for cases when a user's local environment wants to update
   * their content (and thus they are responsible for it -- e.g. python writes, monaco refactors)
   */
  forceReplace(value: string): boolean {
    if (this.source === value) return false;
    const yText = this.file.sourceSync;
    if (yText) become(yText, value);
    else if (this.editor) this.editor.getModel()?.setValue(value);
    return true;
  }

  path(path: string) {
    this.file.name = nameOf(path);
    this.parent.path = holderOf(path);
  }

  get source() {
    return (
      this.file.sourceSync?.toString() ??
      this.editor?.getModel()?.getValue() ??
      this.initialContent
    );
  }

  #disposed = false;

  /**
   * Put away anything typed here that is not anywhere else yet.
   *
   * Closing a tab is not a decision to throw work away, and this is the one
   * moment where it was: what a person types lives in the editor's model
   * until a document holds it, and the model goes with the panel.
   *
   * WHEN A DOCUMENT HOLDS IT this is one ordinary store -- the text is
   * already in the shared document, so there is nothing to carry and no
   * question of clobbering anybody.
   *
   * WHEN NONE DOES YET, which is the fast case -- opened, typed and shut
   * inside the second or so a room takes to open -- the text is in the
   * model and nowhere at all. It cannot go by the ordinary write, because a
   * document is on its way and writing around one is refused. So it goes
   * the way the document itself would have sent it: this panel is, at this
   * instant, the only thing holding the file's text, which is exactly what
   * `writeShared` is for.
   *
   * Not awaited, because a closing panel has nothing to wait with. It does
   * not need to: the transaction is in the durable outbox before this
   * returns, and the outbox is what promises delivery.
   */
  keepWhatWasTyped() {
    if (!this.dirty) return;
    if (this.room !== undefined) return void this.store();
    const editorText = this.editor?.getModel()?.getValue();
    if (editorText === undefined || editorText === this.initialContent) return;
    void this.workspace.writeShared(this.id, editorText).settled.catch(() => undefined);
    /**
     * No longer holding anything nobody else has. The transaction is in the
     * outbox, which is a better place than this model -- and saying so
     * matters when the page does not actually go after all, as a page put
     * into the back/forward cache and then come back to has not.
     */
    typingDebouncer.clear(this.id);
    this.dirty = false;
  }

  /**
   * The same intent as `keepWhatWasTyped`, for the moment the page goes.
   *
   * `keepWhatWasTyped` is the right thing everywhere the page is still
   * alive -- a panel shutting, a tab being switched away from -- because it
   * goes through the outbox, which is what promises the text will arrive
   * eventually even if this attempt does not. It is the WRONG thing on the
   * way out of the document: the outbox hashes and writes to IndexedDB
   * before anything reaches the network, and a document being torn down
   * does not come back from those awaits. Which is how "created a file,
   * typed into it, reloaded" ended with an empty file and no version to
   * recover: the write never left, and the queue that was supposed to
   * remember it never got written down either.
   *
   * `dirty` is exactly the right question to ask. It is cleared the moment
   * text leaves this machine by any route, so a file that is still dirty is
   * one whose text is nowhere else yet -- whether or not a room holds it.
   *
   * `source` rather than the editor's model, because it prefers the shared
   * document when there is one and falls back to the model when there is
   * not, and this has to work in both.
   */
  rescueWhatWasTyped() {
    if (!this.dirty) return;
    const text = this.source;
    if (text === undefined || text === this.initialContent) return;
    this.workspace.rescue(this.id, text);
  }

  dispose() {
    if (this.#disposed) return;
    this.keepWhatWasTyped();
    this.#disposed = true;
    this.cleanup();
    this.userEdits?.dispose();
    this.rooms.close(this.id);
  }
}
