/**
 * One file open in the dock: `OpenFile`, what its tab holds, and
 * `SharedTextFile`, its editor's model bound to the file's room.
 *
 * Everything between a keystroke and the server passes through here: typing
 * marks the file dirty and queues a store, the document's text is bound once it
 * is here, and closing the tab or leaving the page keeps what was typed.
 * `Workspace.svelte` makes one `OpenFile` per tab and keeps them by entry;
 * `FileView.svelte` and `Runner.svelte` draw them. The room itself is
 * `room.svelte.ts`; telling typing from other changes is `edits.ts`.
 */
import type { Output } from "../kernels/python";
import type { Editor } from "../editors/code";
import { EditableFile } from "../editors/code/models.svelte";
import type { Awareness } from "../editors/code/presence";
import { chosenName } from "../call/name.svelte";
import { lineFeeds } from "../line-ends";
import { nameOf, holderOf } from "./paths";
import { MappedDebouncer, type contract, type Submission, type Workspace } from "../wsfs";
import type { Room } from "./room.svelte";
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

/**
 * Typing is stored once it has been quiet for half a second, and at least every
 * two seconds while it goes on. A page that is hidden or goes is `leaving.ts`'s.
 */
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

  /** `content` is what the file said at `version`. */
  share(content: string, version: contract.Version | null) {
    const { id, path, rooms, editorProps } = this;
    this.sharedText ??= new SharedTextFile(
      id,
      path,
      content,
      version ?? undefined,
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
 * An open file's editor model, bound to the file's document once that is
 * here, and the one place that decides when its text is stored.
 */
export class SharedTextFile {
  readonly id: Id;
  readonly workspace: Workspace;
  readonly file: Editor.Model;
  readonly parent: PseudoParent;
  readonly props: EditorHooks;

  /** Every room the containing workspace holds -- one event stream feeds all of them. */
  readonly rooms: Rooms;

  /**
   * Every run of this file, oldest first.
   */
  executions = $state<Execution[]>([]);

  /**
   * The file's room. Undefined until there is a document to bind to, which is
   * also how anything rendering this knows not to show an editor yet.
   */
  room = $state<Room>();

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

  /** When the oldest typing that has not been submitted was typed. */
  #dirtySince: number | undefined;

  get dirty(): boolean {
    return this.#dirty;
  }

  /**
   * When the oldest thing on screen that the server has not answered for was
   * typed, or undefined when it has answered for all of it: typing not sent
   * yet, a write waiting for its answer, or one that was kept or refused
   * rather than becoming the file. Asked rather than announced: it is a
   * matter of how long, which nothing says.
   */
  unansweredSince(): number | undefined {
    const sinces = [
      this.#dirtySince,
      this.workspace.unansweredSince(this.id),
      this.room?.unsavedSince(),
    ].filter((since) => since !== undefined);
    return sinces.length === 0 ? undefined : Math.min(...sinces);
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
    this.#dirtySince = value ? Date.now() : undefined;
    if (value) unsaved.hold(this.id);
    else unsaved.release(this.id);
  }

  constructor(
    id: Id,
    path: string,
    content: string,
    /** The version that `content` is from: on screen until the document is here. */
    readonly firstVersion: contract.Version | undefined,
    rooms: Rooms,
    props: EditorHooks,
    workspace: Workspace,
    /** Whether this person may only read the file. `file.readonly` is true for anybody until the document is here. */
    readonly readonly: boolean,
  ) {
    this.id = id;
    this.workspace = workspace;
    this.parent = new PseudoParent(holderOf(path));
    this.file = new EditableFile({
      name: nameOf(path),
      parent: this.parent,
      source: content,
      readonly: true,
    });

    /**
     * Until its document is here the editor shows what the file says and takes no
     * typing: there is nothing yet to type it in.
     */
    this.rooms = rooms;
    void rooms
      .open(id)
      .then((room) => room && this.#show(room))
      .catch(() => undefined);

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
   * The document is here: the editor is on it from now on, or until the file is
   * given another. Then what was typed is where the first room put it.
   */
  #show(room: Room) {
    if (this.#disposed) return;
    this.room = room;
    typingDebouncer.clear(this.id);
    this.dirty = false;
    void room.next.then((next) => this.#show(next));
    this.file.sourceSync = room.text;
    this.file.presence = {
      awareness: room.awareness as Awareness | undefined,
      // A getter, so the editor follows a name given later.
      get name() {
        return chosenName.value;
      },
    };
    this.userEdits?.attach(room.text);
    this.file.readonly = this.readonly;
  }

  /**
   * What the person at this keyboard did, and what it costs.
   */
  #watchEdits(
    editor: editor.IStandaloneCodeEditor,
    announce?: (edit: UserEdit) => void,
  ): UserEdits {
    this.userEdits?.dispose();
    const userEdits = new UserEdits(editor, this.file.sourceSync);
    this.userEdits = userEdits;
    userEdits.subscribe({
      edit: (edit) => {
        this.reportWrite();
        announce?.(edit);
      },
    });
    return userEdits;
  }

  /**
   * This person changed the shared text, and it is to be saved.
   *
   * A keystroke in Monaco is noticed by `UserEdits`. A write straight into the
   * `Y.Text`, as the structured JSON editor makes (`lib/json`), is, correctly,
   * "programmatic" to `UserEdits` -- it is not somebody typing -- so whatever
   * makes one has to say so here. Otherwise it is saved only once the document
   * has been still for some seconds (`RoomStore.look`).
   */
  reportWrite() {
    this.dirty = true;
    typingDebouncer.enqueue(this.id, () => void this.store().catch(() => undefined));
  }

  /** Saves what was typed, and answers once the server has. `origin`: why, if not for a pause in the typing. */
  async store(origin?: contract.StatedOrigin): Promise<void> {
    await this.send(origin)?.settled;
  }

  /**
   * The same, named at once and not waited for: a snapshot describes the moment
   * it was asked for, and waiting would describe a later one. Nothing while there
   * is no document, since nobody can have typed.
   */
  send(origin?: contract.StatedOrigin): Submission | undefined {
    const submission = this.room?.send(origin);
    if (submission === undefined) return undefined;
    typingDebouncer.clear(this.id);
    this.dirty = false;
    return submission;
  }

  path(path: string) {
    this.file.name = nameOf(path);
    this.parent.path = holderOf(path);
  }

  get source() {
    return (
      this.file.sourceSync?.toString() ??
      this.editor?.getModel()?.getValue() ??
      this.file.source
    );
  }

  /**
   * THE VERSION THAT SAYS WHAT IS ON SCREEN, which is what a snapshot names; undefined
   * if none does yet, or nobody here knows of one. Not a matter of being `dirty`,
   * which is about this person's typing: what a classmate typed a moment ago is on
   * screen as well.
   *
   * Asked of what the screen's text came from, and never worked out from what the
   * file is at. Until the document is here that is the text as the panel first read
   * it, however far the file has moved on. Once the file is no text any more it is
   * what was last kept of it.
   */
  get version(): contract.Version | undefined {
    const { room } = this;
    if (room === undefined) return this.firstVersion;
    if (room.replacement !== undefined) return room.keptAs();
    const shown = this.workspace.shown(this.id);
    if (shown?.version == null || shown.payload?.kind !== "text") return undefined;
    return lineFeeds(shown.payload.text) === room.text.toString() ? shown.version : undefined;
  }

  #disposed = false;

  /** Save what was typed and not saved yet: the tab is closed, or the page hidden, which may be the last that happens to it. */
  keepWhatWasTyped() {
    if (this.dirty) void this.store("leaving").catch(() => undefined);
  }

  /**
   * The same intent as `keepWhatWasTyped`, for the moment the page goes.
   *
   * `keepWhatWasTyped` is the right thing everywhere the page is still
   * alive -- a panel shutting, a tab being switched away from -- because it
   * goes through the outbox, which is what promises the text will arrive
   * eventually even if this attempt does not. It is the WRONG thing on the
   * way out of the document: the outbox hashes the text before anything
   * reaches the network, and a document being torn down does not come back
   * from that wait. Which is how "created a file,
   * typed into it, reloaded" ended with an empty file and no version to
   * recover: the write never left, and the queue that was supposed to
   * remember it never got written down either.
   *
   * Asked of the SERVER'S ANSWERS and not of `dirty`: typing that was saved
   * a moment ago may be in that same queue, and no further. See `RoomStore.rescue`.
   */
  rescueWhatWasTyped() {
    this.room?.rescue();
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

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `open-file.harness.ts`.
import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { openWhileTheBackendIsAway, saveBecauseOf } from "./open-file.harness";

declare namespace SharedTextFile {
  /**
   * EVERY VERSION SAYS WHY IT WAS MADE, from where the save is caused to where the
   * server keeps it: also one that waits for a connection until the page is gone,
   * and is sent by the next. What two people typed at once is merged by the
   * documents' host, and says that.
   */
  export type SaysWhyItWasMade = Table<
    typeof saveBecauseOf,
    [
      [args: ["a pause"], expected: "typing"],
      [args: ["a run"], expected: "run"],
      [args: ["a question"], expected: "question"],
      [args: ["the tab is closed"], expected: "leaving"],
      [args: ["the page is hidden"], expected: "leaving"],
      [args: ["the page goes"], expected: "leaving"],
      [args: ["a program here"], expected: "write"],
      [args: ["an older version"], expected: "restore"],
      [args: ["a run", withNoConnection: true], expected: "run"],
      [args: ["a question", withNoConnection: true], expected: "question"],
      [args: ["the tab is closed", withNoConnection: true], expected: "leaving"],
      [args: ["the page goes", withNoConnection: true], expected: "leaving"],
      [args: ["typing at once"], expected: "merge"],
    ]
  >;

  /**
   * An editor shows what the file says at once, and takes no typing until the
   * file's document is here, which it then shows. A document that nobody has
   * typed in begins here, so nobody waits for that. For somebody who may only
   * read, the editor never takes any.
   */
  export type TypedInOnceItsDocumentIsHere = Table<
    typeof openWhileTheBackendIsAway,
    [
      [
        args: [{ isTypedIn: true }],
        expected: {
          waiting: { mine: { says: "a\n"; readonly: true }; readers: { says: "a\n"; readonly: true } };
          here: { mine: { says: "a\ntyped\nwritten\n"; readonly: false }; readers: { says: "a\ntyped\nwritten\n"; readonly: true } };
        },
      ],
      [
        args: [{}],
        expected: {
          waiting: { mine: { says: "a\n"; readonly: false }; readers: { says: "a\n"; readonly: true } };
          here: { mine: { says: "a\nwritten\n"; readonly: false }; readers: { says: "a\nwritten\n"; readonly: true } };
        },
      ],
    ]
  >;
}
