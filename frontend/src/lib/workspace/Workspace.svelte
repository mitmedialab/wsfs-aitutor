<!--
  @component
  The whole workspace: a dock of files, the file tree, the terminal that runs
  them, and the tutor, over one open `Workspace`.

  Each open text file is bound to a shared document (a room), so what is
  typed reaches the file and everybody else with it open. Runs are recorded
  against a snapshot of what was on screen, and announced on `model` as
  `executed`. Most hosts want `shell/WorkspacePane.svelte`, which wraps this
  with the notices that belong above it.

  ```svelte
  <Workspace {workspace} {entering} model={new Model()} system="" />
  ```
-->
<script lang="ts" module>
  import { Output } from "../kernels/python";
  import { Editor } from "../editor";
  import { nameOf, holderOf } from "./paths";
  import {
    filesystem,
    MappedDebouncer,
    provider,
    type Submitting,
    type Workspace,
  } from "../wsfs";
  import {
    become,
    carryIn,
    Rooms,
    type Enter,
    type Room,
    type Sending,
    type Written,
  } from "./room.svelte";
  import { hostedIn, persisting } from "./collaborator";
  import { boards, isBoard } from "../whiteboard";
  import { boardShown, documentShown } from "../tutor/tools";
  import { code, placeOf, TUTOR_ORIGIN, type Applied, type CodeHands } from "../tutor/code.svelte";
  import { documents } from "../documents/registry.svelte";
  import type { editor } from "monaco-editor";
  import { UserEdits, type UserEdit } from "./edits";
  import * as unsaved from "../wsfs/unsaved";
  import { cleaner } from "./utils";


  /** Every editor prop except the file, which each panel supplies itself. */
  export type NonModelEditorProps = Omit<Editor.Props, "file">;

  /**
   * What a host's own side panel (an add-on's `aside`) may ask of this
   * workspace. Narrow on purpose: an activity that runs in stages needs the
   * code stored before it moves on, and a way to point at lines. An add-on's
   * `WorkspaceHandle` is this and more (`lib/addons`).
   */
  export type Studying = {
    /** Store whatever is typed and not yet saved, and wait for the server to
     *  answer -- at most `ms`. Text already sent is left to arrive on its own. */
    settle: (ms?: number) => Promise<void>;
    /** Open `path` in the dock (or bring it forward), as a click in the tree would. */
    open: (path: string) => Promise<void>;
    /**
     * Run `path` as it is on screen, out of sight: nothing in its terminal,
     * nothing recorded as a run. `input()` is answered from `inputs` in order
     * (then with nothing), echoed into the output as the terminal would. A run
     * still going after `ms` is interrupted. Undefined if there is no such file.
     */
    run: (
      path: string,
      inputs: string[],
      ms?: number,
    ) => Promise<{ code: string; outputs: Output.Specific[]; finished: boolean } | undefined>;
    /** Open `path` and mark lines `from` to `to` for `ms` milliseconds, or
     *  until the function this resolves to is called. */
    highlight: (path: string, from: number, to: number, ms: number) => Promise<() => void>;
  };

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

  const typingDebouncer = new MappedDebouncer({
    idleMs: 500,
    maxWaitMs: 2000,
  });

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

  class PsuedoParent {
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

  export class SharedTextFile {
    readonly id: Id;
    readonly workspace: Workspace;
    readonly file: Editor.Model;
    readonly parent: PsuedoParent;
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
    shared = $state<Room>();

    /** The room being opened, before `shared` is answered for. */
    opening = $state<Room>();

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
      this.parent = new PsuedoParent(holderOf(path));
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
       * unsynchronised document does not show an empty file, it MAKES one --
       * and the next store writes that over the real content.
       *
       * This is what the old `subscribe("status")` wiring got wrong. Liveblocks
       * says `connected` when the SOCKET is up, which is a strictly earlier
       * moment than the Yjs provider having the document.
       */
      this.rooms = rooms;
      this.opening = rooms.get(id);
      void rooms
        .open(id)
        .then((room) => {
          if (this.#disposed) return;
          this.#carryInWhatWasTypedWhileOpening(room);
          this.shared = room;
          this.file.sourceSync = room.text;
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
          const userEdits = this.#watching(editor, onUserEdit);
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
      const typed = this.editor?.getModel()?.getValue();
      if (typed === undefined) return;
      carryIn(room.text, this.#openedOn ?? this.initialContent, typed);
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
    #openedOn: string | undefined;

    /**
     * What the person at this keyboard did, and what it costs.
     */
    #watching(
      editor: editor.IStandaloneCodeEditor,
      announce?: (edit: UserEdit) => void,
    ): UserEdits {
      this.userEdits?.dispose();
      if (this.file.sourceSync === undefined) this.#openedOn = editor.getModel()?.getValue();
      const userEdits = new UserEdits(editor, this.file.sourceSync);
      this.userEdits = userEdits;
      userEdits.subscribe({
        edited: (edit) => {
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
    wrote() {
      this.dirty = true;
      typingDebouncer.enqueue(this.id, () => void this.store().catch(() => undefined));
    }

    /**
     * Stores a version now, and stops being dirty.
     */
    store(): Promise<Written> {
      const sent = this.send();
      if (sent.held) return Promise.resolve(sent);
      return sent.settled.then((answer) => ({
        held: false as const,
        transaction: sent.transaction,
        rejected: answer.rejected,
      }));
    }

    /**
     * The same write, answered with the transaction and not waited on.
     *
     * What a snapshot uses: it describes the moment it was asked for, and
     * waiting on the server would describe a later one.
     */
    send(): Sending {
      const { id, file } = this;
      const room = this.shared;
      const sent: Sending =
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
      if (!sent.held || sent.draft !== null) {
        typingDebouncer.clear(id);
        this.dirty = false;
      }
      return sent;
    }

    /** The transaction a snapshot can name for this file, if there is one. */
    /**
     * The version this file's text was put on the server as, whichever way.
     *
     * Undefined only when there was no text to put anywhere.
     */
    storing(): string | undefined {
      const sent = this.send();
      return sent.held ? (sent.draft ?? undefined) : sent.transaction;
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
     * `shares` is for.
     *
     * Not awaited, because a closing panel has nothing to wait with. It does
     * not need to: the transaction is in the durable outbox before this
     * returns, and the outbox is what promises delivery.
     */
    keepWhatWasTyped() {
      if (!this.dirty) return;
      if (this.shared !== undefined) return void this.store();
      const typed = this.editor?.getModel()?.getValue();
      if (typed === undefined || typed === this.initialContent) return;
      void this.workspace.shares(this.id, typed).settled.catch(() => undefined);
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

  /**
   * One entry, as anything about to describe this workspace needs it.
   *
   * All four tokens, not just the content one, because together they are the
   * entry: what it is called, where it lives, whether it is gone, and what is
   * in it. A snapshot naming all four can be rebuilt into the filesystem as
   * it stood -- and it stays rebuildable even if the server later refuses one
   * of those transactions, because what it records is what the user was
   * looking at, which happened whether or not anybody agreed to it.
   */
  export type EntrySnapshot = {
    entry: Id;
    path: string;
    name: string;
    versions: {
      name: string;
      parent: string;
      deleted: string;
      content: string | null;
    };
    open: boolean;
    /** On screen right now. Two panels side by side are both on screen. */
    visible: boolean;
    /**
     * What the user is looking at is not any of the versions above yet.
     *
     * True in a snapshot taken with `resolveDirty` only for a file whose room
     * is not open yet, and then `stored` names the draft its text was kept as.
     */
    dirty: boolean;
    /** How far opening this file's room has got. Diagnostic. */
    stage: string;
    /** Whether this file's editor is being watched for the user's own edits. */
    watching: boolean;
    /** Whether this file's room may write it back right now. Diagnostic. */
    speaks: boolean;
    /**
     * How many runs of this file go with it.
     *
     * On the snapshot rather than counted where it is shown, so the thing
     * that DECIDES what accompanies a question and the thing that displays it
     * read one number.
     */
    executions: number;
    /**
     * The transaction this snapshot submitted for it, if it submitted one.
     *
     * Its content version does not exist yet -- the token above is still the
     * old one -- so this is what names the version the user was actually
     * looking at.
     */
    stored?: string;
  };

  export type Snapshot = {
    taken: Date;
    entries: EntrySnapshot[];
    /** The subset the user can actually see, which is the useful default. */
    visible: EntrySnapshot[];
  };

  export type Taking = {
    /**
     * Submit every dirty editor first, in ONE pass, and record what was
     * submitted.
     *
     * Without it a caller has to check `dirty`, store, and check again --
     * and something typed in between leaves it looping, or worse, describing
     * a state that was never on screen. One pass says: this is what the user
     * had at the moment I asked. Anything typed after belongs to the next
     * snapshot.
     */
    resolveDirty?: boolean;
  };

  const ROOT = "/home/pyodide";

  export type KernelPool = WarmPool<Kernel>;

  /**
   * What runs C and C++. Not a `WarmPool`: a C++ kernel is nothing until it
   * runs (the compiler is shared by the whole page), so there is nothing to
   * keep warm, and warming would cost every Python-only student a download.
   */
  export type CppRunner = {
    use: <R>(use: (kernel: CppKernel) => Promise<R> | R) => Promise<R>;
  };

  /**
   * What a workspace tells its host. `executed` fires each time a file has
   * been run, with the snapshot it ran against, what it printed and how it
   * ended -- before the run is recorded on the server.
   */
  export class Model extends WithEvents<{
    executed: [
      entry: Id,
      snapshot: Submitting,
      output: Output.Specific[],
      outcome: Outcome,
    ];
  }> {}

  /**
   * Whether the documents have been given the whole workspace -- see
   * `maximized.svelte.ts`. Its own module so it can be made (and tested)
   * without loading everything this component does.
   */
  export { Maximized } from "./maximized.svelte";
</script>

<script lang="ts">
  import {
    type AuxiliaryDockPanelProps,
    DefaultDockTab,
    DockView,
    GridView,
    Orientation,
    type PanelProps,
    themes,
    type ViewAPI,
  } from "../dockview";
  import "../dockview/styles/dockview.css";
  import { LayoutPriority } from "dockview";
  import FileTree, { Model as FileTreeModel, type Id } from "./FileTree.svelte";
  import { Maximized } from "./maximized.svelte";
  import { appearance } from "./appearance.svelte";
  import FileView from "./FileView.svelte";
  import { onDestroy } from "svelte";
  import type { FileOverride } from "../wsfs/adapters";
  import { Kernel } from "../kernels/python";
  import { CppKernel } from "../kernels/cpp";
  import { asking } from "./asking";
  import { WarmPool } from "./pool";
  import fs from "../kernels/python/fs";
  import FileText from "@lucide/svelte/icons/file-text";
  import FolderTree from "@lucide/svelte/icons/folder-tree";
  import { InView } from "./inview.svelte";
  import PanelHeading from "./shell/PanelHeading.svelte";
  import TextSizeSlider from "./shell/TextSizeSlider.svelte";
  import { TextSizes } from "./textsize.svelte";
  import { RunHistory } from "./runs.svelte";
  import Assistant from "../tutor/Assistant.svelte";
  import { Thinking } from "../tutor/thinking.svelte";
  import { Conversation } from "../tutor/conversation.svelte";
  import type { Outcome } from "./Runner.svelte";
  import { WithEvents } from "../with-events";
  import { headerFor } from "./headers";
  import { Events, type WorkspaceAddOn, type WorkspaceEvents, type WorkspaceHandle } from "../addons";

  let {
    model,
    workspace,
    entering,
    onEditor,
    onSnapshot,
    oneFileAtATime = false,
    system,
    tutorModel,
    tutorThinking,
    readonly = false,
    addons = [],
  }: {
    /** Where this workspace announces runs. See {@link Model}. */
    model: Model;
    /** The open workspace, from `connect`. */
    workspace: Workspace;
    /**
     * How a room joins the shared document: the collaboration service, as
     * the host chose it (`collaboration/liveblocks.ts` today).
     *
     * `Provider` is this codebase's own type, not any service's, so the
     * service is swapped by handing in a different `Enter` -- and a test
     * that wants to say "given a room reaching nobody" answers the
     * provider's questions itself.
     */
    entering: Enter;
    /** Every editor as it mounts -- for type tracking later, and for a test
     *  that wants to drive one the way a person does. */
    onEditor?: NonModelEditorProps["onEditor"];
    /** Handed the snapshot taker once there is one, for anything outside
     *  this component that needs to describe what the user is looking at. */
    onSnapshot?: (take: (options?: Taking) => Snapshot) => void;
    /**
     * One file open at a time: opening a second closes the first.
     *
     * OFF BY DEFAULT, because a workspace where two files sit side by side is
     * the ordinary one.
     *
     * ON, it makes "what the student was looking at" a question with one
     * answer: anything that reads the FIRST visible file reads the program
     * the student was working on, rather than a coin toss between two panels.
     */
    oneFileAtATime?: boolean;
    /**
     * Standing instructions sent with every question to the tutor, after its
     * own system prompt. Empty for none.
     */
    system: string;
    /**
     * Which model answers questions here, by the name its provider gives it.
     *
     * `tutorModel` and not `model`, which is taken -- by this component's own
     * `Model`, the dock's state. Two unrelated things called the same word in
     * one prop list is how a caller ends up handing the editor layout to the
     * tutor, so this one says which model it means.
     *
     * UNDEFINED IS THE ORDINARY CASE and means the server's default. It is
     * carried rather than chosen here: which model a sitting runs is a host's
     * decision, and this component knows about files and panels and has never
     * heard of a provider. The
     * server refuses a name it does not offer, so a bad one is a failed
     * question rather than a silently different answer.
     */
    tutorModel?: string;
    /**
     * Which thinking levels this workspace may offer, least first.
     *
     * THE OPTIONS, NOT A SETTING. Which levels exist is a fact about
     * `tutorModel` -- no two models offer the same set, and one of them cannot
     * be told to stop thinking at all -- so it is settled on the server and
     * handed down with the model it belongs to. The person picks from these;
     * the first is where the slider opens, which is the fastest the model has.
     *
     * THE PAIR HAS TO AGREE. These are the levels of THAT model, so a caller
     * overriding one should override the other -- see the `?model=` and
     * `?thinking=` parameters on the route, which exist together for exactly
     * that reason. A level this model does not have is refused by the server
     * rather than quietly answered differently.
     *
     * Undefined or empty draws no control at all, and questions go at the
     * model's own default -- which is what every workspace did before any of
     * this existed.
     */
    tutorThinking?: string[];
    /**
     * Nothing can be changed: every editor is read-only, and the tree offers
     * no create, rename, delete or upload.
     */
    readonly?: boolean;
    /**
     * Experiments beside the workspace, each handed a `WorkspaceHandle` once
     * it is ready: see `lib/addons` and `ADDONS.md`. None is the ordinary
     * case, and then nothing here behaves any differently.
     */
    addons?: WorkspaceAddOn[];
  } = $props();

  /**
   * A host's own panel, drawn where the assistant would be: the first
   * add-on's that has one. For an activity that runs its own conversation:
   * the assistant is not shown, and the file tree is fixed -- nothing can be
   * created, renamed, deleted, uploaded or downloaded.
   */
  const aside = $derived(addons.find((addon) => addon.aside)?.aside);

  let studying = $state.raw<WorkspaceHandle>();

  /** What the add-ons hear. See `acted`, `finished` and the dock's panels. */
  const events = new Events<WorkspaceEvents>();

  const chrome = $derived(themes[appearance.theme].className);

  /**
   * How big the text in each panel is, and it is remembered.
   *
   * Held here rather than inside the panels because the dock builds and
   * discards them -- a file view is made when a tab opens and gone when it
   * shuts -- and a size that went with the tab would be a size somebody set
   * for the last file. See `textsize.svelte.ts`.
   */
  const textSizes = new TextSizes();

  /**
   * How much of a file's run history its terminal shows -- ONE answer for the
   * whole workspace, and remembered between visits. Held here for the same
   * reason the text sizes are: the panels that read it are built and thrown
   * away as tabs open and close. See `runs.svelte.ts`.
   */
  const runs = new RunHistory();

  /**
   * Whether the documents have been given the whole workspace, shared between
   * every open file's toolbar and every one of their tabs. See `Maximized`.
   */
  const maximized = new Maximized();

  const conversation = new Conversation();

  /**
   * How hard the tutor is asked to think, and what this model allows.
   *
   * Held here for the same reason the text sizes are: the panel that draws it
   * is built and thrown away as the dock rearranges, and a choice that went
   * with the panel would be a choice somebody made about a panel that is gone.
   */
  const thinking = new Thinking();

  /**
   * NO REQUEST HERE, and that is the point of the prop.
   *
   * This used to ask the server which levels the model had, which bought a
   * round trip, a loading state and a control that could not be drawn until
   * it landed -- all for a fact settled before the page was ever opened. Now
   * it arrives with the workspace and only has to be read.
   *
   * READ HERE RATHER THAN HANDED TO THE CONSTRUCTOR ABOVE, which would take a
   * copy of whatever the prop happened to be at the moment this component was
   * built and never look again. That is right today by luck -- the route has
   * the levels before it renders this -- and wrong the first time anything
   * sets them later.
   */
  $effect(() => thinking.told(tutorThinking ?? []));

  /**
   * A plain click, keystroke or scroll anywhere in the workspace.
   *
   * THE CATCH-ALL BEHIND `acted`, which is below. The named doors -- an edit,
   * a run, a question -- cover the things worth naming; this covers the rest,
   * because somebody reading their own traceback, scrolling through their
   * code or dragging a panel is there, and working.
   *
   * Said at most every couple of seconds: unthrottled, it would be one per
   * keystroke on top of the edits already said.
   */
  const STIR = 2_000;
  let stirred = 0;
  const stir = (how: string) => {
    const at = Date.now();
    if (at - stirred < STIR) return;
    stirred = at;
    acted("interaction", { how });
  };

  let shell = $state<HTMLElement | undefined>(undefined);

  /**
   * Listened for imperatively, and on the shell rather than on the window.
   *
   * ON THE SHELL because the workspace is one region of somebody else's page,
   * and a click in their header is not this student working. IN CAPTURE
   * because a handler further in may stop the event -- an editor that
   * swallows keystrokes would otherwise make typing look like idleness. And
   * ADDED IN CODE rather than as attributes because a `<div>` carrying key
   * handlers is a thing every a11y linter is right to ask about, and the
   * answer here -- it is not a control, it is a room -- is not one an
   * attribute can give.
   */
  $effect(() => {
    const on = shell;
    if (on === undefined) return;
    const pointer = () => stir("pointer");
    const key = () => stir("key");
    const wheel = () => stir("wheel");
    on.addEventListener("pointerdown", pointer, true);
    on.addEventListener("keydown", key, true);
    on.addEventListener("wheel", wheel, { capture: true, passive: true });
    return () => {
      on.removeEventListener("pointerdown", pointer, true);
      on.removeEventListener("keydown", key, true);
      on.removeEventListener("wheel", wheel, true);
    };
  });

  /**
   * Anything the person did, wherever they did it.
   *
   * ONE DOOR, and everything that counts as working goes through it: typing
   * in a file, typing to the tutor, running something, opening a tab, or a
   * plain click anywhere in the workspace.
   *
   * Said to the add-ons, as `acted`: the one place to hear what a person is
   * doing from.
   */
  const acted = (kind: string, what: Record<string, unknown> = {}) =>
    events.say("acted", { kind, what });

  const snippets = { explorer, dock, assistant };
  const tabs = { file: FileView };
  type Grid = ViewAPI<"grid", typeof snippets>;

  const cleanup = cleaner();

  const onAPI = async (api: Grid) => {
    cleanup();

    // A host's own panel (see `aside`) owns the file list, and the workspace
    // may not be carried off as a copy -- nor while an add-on says so.
    const tree = new FileTreeModel(workspace, {
      readonly: readonly || aside !== undefined,
      downloadable: addons.every((addon) => (addon.downloadable ?? addon.aside === undefined)),
    });

    /**
     * One registry for the whole workspace, and therefore ONE subscription to
     * the stream feeding every room. A room that subscribed for itself would
     * have to be open before it could hear anything -- which is exactly the
     * case `rooms.opening` exists to cover, and would leave every file that
     * was ever closed and reopened quietly behind.
     */
    const rooms = new Rooms(
      workspace,
      entering,
      hostedIn(workspace),
      persisting,
    );

    const openInProgress = new Set<Id>();
    const openFiles = new Map<Id, OpenFile>();
    const inView = new InView();
    cleanup.add(inView, () => rooms.dispose());

    /**
     * Everything this workspace holds, as it stands right now.
     *
     * Taken rather than watched: whoever asks is about to send it somewhere,
     * and what matters is that it describes the moment they asked. `dirty`
     * is the one to read first -- an entry showing it has a version named
     * here that the user has already moved past, so store before sending.
     */
    /**
     * Text that could go nowhere else, kept as a draft so a snapshot can name
     * it. Undefined for a file the workspace cannot write -- one just deleted,
     * say.
     */
    const keptAsDraft = (entry: Id, text: string | undefined) => {
      if (text === undefined) return undefined;
      try {
        return workspace.keep(entry, text).transaction;
      } catch {
        return undefined;
      }
    };

    /** Each entry's write a snapshot sent, for `workspace.snapshot` to name. */
    const storedIn = (held: Snapshot) =>
      new Map(
        held.entries.flatMap((one) =>
          one.stored === undefined ? [] : [[one.entry, one.stored] as const],
        ),
      );

    const snapshot = ({ resolveDirty = false }: Taking = {}): Snapshot => {
      // One pass, before anything is read, so every entry below is described
      // as of the same moment.
      const stored = new Map<Id, string>();
      if (resolveDirty)
        for (const [entry, open] of openFiles) {
          const shared = open.sharedText;
          if (!shared?.dirty) continue;
          /**
           * The transaction is known SYNCHRONOUSLY or not at all. A snapshot
           * describes the moment it was asked for, so waiting on the write
           * would describe a later one.
           *
           * A room that is holding its writes still names one: the draft the
           * text went into. That is the whole point of drafts -- the server
           * can rebuild it, so a snapshot naming it is as portable as one
           * naming a version. Text that went nowhere, because the file's room
           * is not open yet, is kept as a draft here instead, so it is named
           * too; the entry stays dirty, because that text still has to reach
           * the file once the room opens.
           */
          const transaction = shared.storing() ?? keptAsDraft(entry, shared.source);
          if (transaction !== undefined) stored.set(entry, transaction);
        }

      const index = workspace.index();
      // Copied up front: reading the set is what makes a live view of this
      // re-render, and reading it per entry would not happen at all in a
      // workspace that is still empty.
      const showing = new Set(inView.showing);
      const entries: EntrySnapshot[] = [];
      for (const entry of workspace.entries().values()) {
        const path = index.of(entry.id);
        if (path === undefined || entry.type === "folder") continue;
        const open = openFiles.get(entry.id);
        entries.push({
          entry: entry.id,
          path,
          name: entry.name,
          versions: {
            name: entry.name_version,
            parent: entry.parent_version,
            deleted: entry.deleted_version,
            content: entry.content_version ?? null,
          },
          open: open !== undefined,
          visible: showing.has(entry.id),
          dirty: open?.sharedText?.dirty === true,
          stage: open?.sharedText?.rooms?.get(entry.id)?.opening ?? "no room",
          watching: open?.sharedText?.userEdits !== undefined,
          speaks: open?.sharedText?.rooms?.get(entry.id)?.speaks === true,
          /** What the panel is SHOWING, not what the file has run. A student
           *  who has asked for the latest run only is telling the tutor which
           *  runs they mean, and the count beside the attachment has to be the
           *  same number the terminal is drawing. See `runs.svelte.ts`. */
          executions: runs.shown(open?.sharedText?.executions ?? []).length,
          ...(stored.has(entry.id) ? { stored: stored.get(entry.id) } : {}),
        });
      }
      return {
        taken: new Date(),
        entries,
        visible: entries.filter((held) => held.visible),
      };
    };

    type TabsAPI = ViewAPI<"dock", typeof tabs>;
    let _tabsAPI: TabsAPI | undefined = undefined;

    const dock = await api.addSnippetPanel(
      "dock",
      { onready: (api) => (_tabsAPI = api) },
      {
        priority: LayoutPriority.High,
      },
    );

    /** What the assistant panel lists as going with the next question. */
    const attachmentsShown = () => {
      const held = snapshot();
      return held.visible.map(({ entry, path, executions }) => ({
        entry,
        path,
        executions,
      }));
    };

    const [explorer, assistant] = await Promise.all([
      api.addSnippetPanel(
        "explorer",
        { model: tree },
        {
          size: 260,
          minimumWidth: 170,
          maximumWidth: 520,
          position: { direction: "left", referencePanel: dock.reference },
        },
      ),
      api.addSnippetPanel(
        "assistant",
        {
          snapshot,
          /** Lazy for the same reason `ask` below is. */
          attachments: () => attachmentsShown(),
          conversation,
          /**
           * Lazy on purpose: the panel exists before the function that
           * answers it does, and a person cannot click faster than the rest
           * of this setup runs.
           */
          ask: (text: string) => void askTheTutor(text),
          /**
           * The chat box counts as working too. Idleness is about a PERSON,
           * not about a pane, so somebody composing a long question to the
           * tutor is not idle -- and used to be told so after three minutes.
           *
           * The LENGTH is said and the text is not: what a student is
           * drafting to a tutor is theirs until they send it.
           */
          typed: (length: number) => acted("prompt typing", { length }),
        },
        {
          /* A host's own panel gets more room than the assistant. */
          size: aside ? 420 : 340,
          minimumWidth: 200,
          maximumWidth: 640,
          position: { direction: "right", referencePanel: dock.reference },
        },
      ),
    ]);

    if (_tabsAPI === undefined)
      throw new Error("Tabs API did not initialize in time");

    const tabsAPI: TabsAPI = _tabsAPI!;

    /**
     * WHAT MAXIMIZING ACTUALLY DOES: hides the two panels either side.
     *
     * Not `maximizeGroup`, which is the dock's own and only reaches inside
     * the dock -- a file maximized that way still has the tree on its left and
     * the tutor on its right, which is the width somebody double-clicking a
     * tab was asking for. Hiding is dockview's, not ours: the grid remembers
     * what each panel was and gives it back, so this is not a size to restore
     * by hand and a narrow window cannot lose the tree by rounding.
     *
     * The dock's own maximize is still asked for, because a workspace split
     * into two groups has a second file beside the one whose tab was clicked,
     * and that one was not being asked for either.
     */
    maximized.on = false;
    maximized.apply = (to: boolean) => {
      explorer.panel.api.setVisible(!to);
      assistant.panel.api.setVisible(!to);
      if (!to) {
        if (tabsAPI.hasMaximizedGroup()) tabsAPI.exitMaximizedGroup();
        return;
      }
      const active = tabsAPI.activePanel;
      if (active && tabsAPI.groups.length > 1) active.api.maximize();
    };
    cleanup.add(() => {
      maximized.on = false;
      maximized.apply = () => {};
    });

    const tab = (idOrEntry: FileTreeModel.Entry | FileTreeModel.Entry["id"]) =>
      tabsAPI.getPanel(
        typeof idOrEntry === "string" ? idOrEntry : idOrEntry.id,
      );

    /**
     * Close every file but this one. See `oneFileAtATime`.
     *
     * Nothing is disposed here: `onDidRemovePanel` is what keeps what was
     * typed and lets the room go, and it runs for a panel closed from here
     * exactly as it does for one closed by its own tab.
     */
    const onlyKeep = (id: Id) => {
      for (const panel of [...tabsAPI.panels])
        if (panel.id !== id) panel.api.close();
    };

    const override: FileOverride = {
      get: (path) => {
        const id = tree.mapping.of(path);
        if (id) return openFiles.get(id)?.sharedText?.source;
      },
      put: (path, value) => {
        const id = tree.mapping.of(path);
        if (!id) return false;
        const sharedText = openFiles.get(id)?.sharedText;
        /**
         * The editor writing back what it is already showing.
         *
         * It does this as it opens a file, and storing it is never right. At
         * best it is a version identical to the one before it. At worst --
         * and this is the one that cost somebody a line -- a write of this
         * person's own is still in flight, so what the panel opened on is the
         * text from BEFORE it, and putting that back is that write undone by
         * the act of looking at the file.
         *
         * Taken and dropped rather than passed on, because there is nothing
         * in it: it is a copy of what this panel is holding. A write that
         * says something new -- a script's, an assistant's -- is not this,
         * and goes on down.
         */
        if (sharedText !== undefined && value === sharedText.source)
          return true;
        /**
         * A room that has not said what it holds is not a room this write can
         * go into: editing a document that has not received its own content
         * merges the two rather than replacing one with the other, which is
         * how a file ends up saying everything twice. Refused, so the write
         * goes to the workspace the ordinary way and the room picks it up as
         * an ordinary gap when it does sync.
         *
         * This is the `ready` check that used to be commented out here. It
         * was right; what was missing was something that could answer it,
         * and `Room.ready` -- synced AND reconciled -- is that.
         */
        if (sharedText?.shared?.ready !== true) return false;

        // Only if it actually said something new. The editor writes what it
        // is showing back through here as it opens a file, and storing that
        // would be a version identical to the one before it -- which is waste
        // at best, and at worst a second write racing the first with the same
        // token to present.
        if (sharedText.forceReplace(value)) void sharedText.store();
        return true;
      },
      /**
       * Bytes replacing a file somebody has open as text.
       *
       * The remote case reaches the same conclusion by a different route: a
       * write from another client arrives over the stream and the room finds
       * out by READING the file, because nothing in a token says whether it
       * names text or bytes. This is that conclusion reached one step
       * earlier, by a caller already holding the bytes.
       */
      replaced: async (path, bytes, mime) => {
        const id = tree.mapping.of(path);
        if (!id) return false;
        const room = openFiles.get(id)?.sharedText?.shared;
        if (room === undefined) return false;

        /**
         * TAKEN, and that is the only reason to be here at all.
         *
         * Nothing is merged -- there is nothing to merge bytes into -- so the
         * write itself would be identical down the ordinary path. What taking
         * it buys is the TOKEN: the room has to be told which version ended
         * it, and the only way to know that before the round trip is to be
         * the one who sent it.
         *
         * Awaited because the kernel's caller is: a script that writes a file
         * and reads it back expects to have been told.
         */
        const { transaction, settled } = workspace.write(path, bytes, mime);
        const answer = await settled;
        if (!answer.rejected) room.tookAway(transaction, mime);
        return true;
      },
    };

    Editor.provideFiles(provider(workspace, override), { searchRoot: "" });

    /**
     * The transcript is the SERVER's, so the panel reads it back rather than
     * starting empty every time somebody opens the workspace. Entries are
     * named here because only this side knows where a file lives.
     */
    /**
     * Asked FRESH each time rather than closing over one index.
     *
     * `index` here used to name the local inside the snapshot builder, which
     * is a different scope -- so this threw `index is not defined` the moment
     * it was called, which is when a turn with a file attached to it is drawn.
     * The throw was caught by the read around it, so the whole transcript came
     * back as nothing and the panel opened empty on every reload.
     *
     * Fresh is also the right answer: a file can be renamed or moved between
     * a question being asked and it being read back, and what a person wants
     * to see is where the file is NOW.
     */
    conversation.attach(
      workspace,
      (entry) => workspace.index().of(entry) ?? entry,
    );

    onSnapshot?.(snapshot);

    /**
     * The entry at `path`, opened. Waits for it to exist: a workspace made a
     * moment ago may not have its starter files in the index yet.
     */
    const opening = async (path: string) => {
      const find = () =>
        snapshot().entries.find((one) => one.path === path || nameOf(one.path) === nameOf(path));
      let held = find();
      for (let tries = 0; !held && tries < 100; tries += 1) {
        await new Promise((done) => setTimeout(done, 100));
        held = find();
      }
      if (held) await openEntry({ id: held.entry, path: held.path });
      return held;
    };

    /**
     * WHAT AN ADD-ON IS HANDED, and its panel (`aside`) too: built whether or
     * not there are any, since building it does nothing until it is called.
     */
    const handle: WorkspaceHandle = {
      on: (event, listener) => events.on(event, listener),
      looking: () => {
        const first = snapshot().visible.at(0);
        if (first === undefined) return undefined;
        const text = openFiles.get(first.entry)?.sharedText?.source ?? "";
        return { entry: first.entry, path: first.path, text };
      },
      tutor: { ask: (prompt, context) => askTheTutor(prompt, { context }) },
      settle: async (ms = 8_000) => {
        /**
         * DIRTY FILES ONLY, as `keepWhatWasTyped` does: a file whose text
         * has already left needs nothing, and storing it again anyway would
         * be a second write of identical text that nothing else here makes.
         */
        const storing = [...openFiles.values()].map((open) =>
          open.sharedText?.dirty ? open.sharedText.store().catch(() => undefined) : undefined,
        );
        await Promise.race([
          Promise.all(storing),
          new Promise((done) => setTimeout(done, ms)),
        ]);
      },
      open: async (path) => void (await opening(path)),
      run: async (path, inputs, ms = 20_000) => {
        const held = await opening(path);
        if (!held) return undefined;
        let code = openFiles.get(held.entry)?.sharedText?.source;
        for (let tries = 0; code === undefined && tries < 50; tries += 1) {
          await new Promise((done) => setTimeout(done, 100));
          code = openFiles.get(held.entry)?.sharedText?.source;
        }
        if (code === undefined) {
          const read = await workspace.read(held.path).catch(() => undefined);
          code = read?.kind === "text" ? read.text : "";
        }
        const ran = code;
        const outputs: Output.Specific[] = [];
        const answers = [...inputs];
        let finished = true;
        const leased = kernelPool.use(async (kernel) => {
          asking.by(kernel, async (prompt) => {
            const answer = answers.shift() ?? "";
            outputs.push({ output_type: "stream", name: "stdout", text: prompt + answer } as Output.Specific);
            return answer;
          });
          const job = kernel.run({
            code: ran,
            path: held.path,
            on: {
              output: (out) => void outputs.push(out),
              // A redrawn figure replaces its image rather than adding one.
              // By display id, not index: `outputs` also holds the `input()` echoes.
              update: (out) => {
                const i = outputs.findIndex((x) => Output.displayId(x) === Output.displayId(out));
                if (i >= 0) outputs[i] = out;
              },
            },
          });
          const timer = setTimeout(() => ((finished = false), job.interrupt()), ms);
          try {
            await job.result;
          } catch (reason) {
            outputs.push({
              output_type: "error",
              ename: "Error",
              evalue: reason instanceof Error ? reason.message : String(reason),
              traceback: [],
            } as unknown as Output.Specific);
          } finally {
            clearTimeout(timer);
            asking.by(kernel, undefined);
          }
        });
        // A kernel that cannot even be had (the runtime still downloading
        // on a slow line) is not waited on for ever either.
        await Promise.race([
          leased,
          new Promise((done) => setTimeout(() => ((finished = false), done(undefined)), ms * 3)),
        ]);
        return { code: ran, outputs: [...outputs], finished };
      },
      highlight: async (path, from, to, ms) => (await marking(path, from, to, ms)) ?? (() => {}),
    };
    studying = handle;

    /**
     * The open file at `path` and its editor, once both are there: opened
     * if it was not, and waited for -- a file opened a moment ago has no
     * editor yet. The editor is undefined for a file shown in an editor of
     * its own (a deck, a notebook) rather than as text.
     */
    const editing = async (path: string) => {
      const held = await opening(path);
      if (!held) return undefined;
      let open = openFiles.get(held.entry)?.sharedText;
      for (let tries = 0; !(open?.shared && open.editor) && tries < 50; tries += 1) {
        await new Promise((done) => setTimeout(done, 100));
        open = openFiles.get(held.entry)?.sharedText;
      }
      return open && { open, editor: open.editor };
    };

    /** Lines `from` to `to` of `path`, opened and marked for `ms`; what clears them, or undefined if it never opened. */
    const marking = async (path: string, from: number, to: number, ms: number) => {
      const editor = (await editing(path))?.editor;
      if (!editor) return undefined;
      const marks = editor.createDecorationsCollection([
        {
          range: { startLineNumber: from, startColumn: 1, endLineNumber: to, endColumn: 1 },
          options: {
            isWholeLine: true,
            className: "wsfs-hinted-line",
            linesDecorationsClassName: "wsfs-hinted-gutter",
          },
        },
      ]);
      editor.revealLinesInCenterIfOutsideViewport(from, to);
      const timer = setTimeout(() => marks.clear(), ms);
      return () => (clearTimeout(timer), marks.clear());
    };

    /**
     * WHAT THE TUTOR'S CODE TOOLS MAY DO HERE (`tutor/code.svelte.ts`):
     * point at lines, and -- when the student presses a proposal's Apply --
     * change a file or make one. The same limits as the student's own: a
     * read-only workspace, or a file an add-on keeps read-only, is refused
     * before anything is offered, and again when Apply is pressed.
     */
    const SHOWN_MS = 30_000;
    const hands: CodeHands = {
      files: () => snapshot().entries.map((one) => one.path),
      refusal: (path) => {
        if (readonly) return "this workspace is read-only";
        if (aside !== undefined) return "files cannot be changed from the chat in this activity";
        if (addons.some((addon) => addon.readonly?.(path) === true)) return "this file is read-only here";
        return undefined;
      },
      text: async (path) => {
        const held = snapshot().entries.find((one) => one.path === path);
        if (!held) return undefined;
        const open = openFiles.get(held.entry)?.sharedText;
        if (open) return open.source;
        const read = await workspace.read(path).catch(() => undefined);
        return read?.kind === "text" ? read.text : undefined;
      },
      show: async (path, from, to) => (await marking(path, from, to, SHOWN_MS)) !== undefined,
      /**
       * THROUGH THE EDITOR, as one step of its undo history, so one Ctrl-Z
       * takes it back. Made in the editor, it is the binding's edit like any
       * keystroke, which is what the editor's history (`SharedUndo`) holds;
       * written into the shared `Y.Text` instead, it would be nobody's to
       * undo, and Ctrl-Z would take back the student's last keystroke rather
       * than this. The binding carries the change into the shared text.
       * A file with no text editor (a deck shown as cards) is written in
       * its shared text with {@link TUTOR_ORIGIN}; its own editor's undo
       * covers it there.
       */
      apply: async (path, find, replace): Promise<Applied> => {
        const refused = hands.refusal(path);
        if (refused) return { ok: false, why: refused };
        const found = await editing(path);
        const room = found?.open.shared;
        if (!found || !room) return { ok: false, why: `${path} could not be opened` };
        const { open, editor } = found;
        const model = editor?.getModel();
        const text = model ? model.getValue() : room.text.toString();
        const at = placeOf(text, find);
        if (typeof at === "string") return { ok: false, why: `${path} has changed since: ${at}` };
        if (editor && model) {
          const start = model.getPositionAt(at);
          const end = model.getPositionAt(at + find.length);
          open.file.syncUndo?.stopCapturing();
          editor.pushUndoStop();
          const done = editor.executeEdits("tutor", [
            {
              range: {
                startLineNumber: start.lineNumber,
                startColumn: start.column,
                endLineNumber: end.lineNumber,
                endColumn: end.column,
              },
              text: replace,
              forceMoveMarkers: true,
            },
          ]);
          editor.pushUndoStop();
          open.file.syncUndo?.stopCapturing();
          if (!done) return { ok: false, why: "the editor is read-only" };
          const after = model.getPositionAt(at + replace.length);
          editor.setPosition(after);
          editor.revealLinesInCenterIfOutsideViewport(start.lineNumber, after.lineNumber);
          editor.focus();
        } else {
          const shared = room.text;
          shared.doc?.transact(() => {
            shared.delete(at, find.length);
            shared.insert(at, replace);
          }, TUTOR_ORIGIN);
        }
        /** A programmatic change, which `UserEdits` rightly does not count as typing: stored by saying so. */
        open.wrote();
        acted("tutor change applied", { path });
        return { ok: true };
      },
      create: async (path, content): Promise<Applied> => {
        const refused = hands.refusal(path);
        if (refused) return { ok: false, why: refused };
        const index = workspace.index();
        if (index.at(path)) return { ok: false, why: `${path} already exists` };
        try {
          const parts = path.split("/");
          for (let depth = 1; depth < parts.length; depth += 1) {
            const folder = parts.slice(0, depth).join("/");
            if (!workspace.index().at(folder)) workspace.folder(folder);
          }
          workspace.create(path, content);
        } catch (reason) {
          return { ok: false, why: reason instanceof Error ? reason.message : String(reason) };
        }
        acted("tutor file created", { path });
        void opening(path);
        return { ok: true };
      },
    };
    cleanup.add(code.held(hands));

    const kernelPool = new WarmPool<Kernel>({
      /**
       * The kernel asks whichever terminal is running it, rather than the
       * browser.
       *
       * `window.prompt` was a modal over the whole page: it hid the output the
       * question was about, gave no sign of what had already been printed, and
       * left no trace afterwards of what was typed. A program that asks three
       * questions was three interruptions with nothing to read between them.
       * Now the question is drawn in the output itself, where the answer joins
       * the transcript in the order it happened -- see `Runner.svelte`.
       *
       * THE KERNEL IS NAMED THROUGH A HOLDER because it does not exist yet
       * when its own handler is written. Nothing calls this until a run is
       * under way, long after the assignment below.
       */
      create: () => {
        const held: { kernel?: Kernel } = {};
        held.kernel = new Kernel({
          fs: fs.readWrite({ ...filesystem(workspace, override), root: ROOT }),
          input: (prompt) => asking.ask(held.kernel, prompt),
        });
        return held.kernel;
      },
    });

    const cppRunner: CppRunner = {
      use: async (use) => {
        const held: { kernel?: CppKernel } = {};
        held.kernel = new CppKernel({
          fs: filesystem(workspace, override),
          input: (prompt) => asking.ask(held.kernel, prompt),
        });
        try {
          return await use(held.kernel);
        } finally {
          held.kernel.dispose();
        }
      },
    };

    /**
     * A run, finished, as its terminal reports it: said to the add-ons as
     * `ran`, the one place to hear how each run ended -- `acted` hears that
     * it started.
     */
    const finished = (entry: Id, outcome: Outcome) =>
      events.say("ran", { entry, path: pathOf(entry), ...outcome });

    /** Where an entry is now, for the add-ons, which know files by path. */
    const pathOf = (entry: Id) => openFiles.get(entry)?.path ?? workspace.index().of(entry) ?? "";

    /**
     * A run, recorded: a snapshot of what the person could see, and then the
     * output against it. Both are transactions, so both go through the outbox
     * and survive being offline -- which is the only reason either is worth
     * recording at all.
     *
     * The snapshot is taken as the run STARTS, because that is the state the
     * output is evidence about; taking it afterwards would name whatever the
     * file had become by then.
     */
    const onCodeExecution = async ({
      entry,
      at,
      result,
    }: {
      entry: string | undefined;
      at: string;
      result: Promise<Outcome>;
    }) => {
      if (entry === undefined) return;
      /**
       * STARTING a run is acting, and it is not the same event as finishing
       * one. A program that takes a minute used to leave the person who
       * started it looking idle for that minute.
       */
      acted("run", { entry });
      /**
       * What ran is what was on screen, so unsaved typing is stored first and
       * the snapshot names that write -- a version, or the draft the text went
       * into if it could not be shared. Writes already on their way are named
       * by `workspace.snapshot` itself.
       */
      const onScreen = snapshot({ resolveDirty: true });
      const files = onScreen.entries.map((one) => one.entry);
      const taken = workspace.snapshot(files, { stored: storedIn(onScreen) });
      const outcome = await result;
      const open = openFiles.get(entry)?.sharedText;
      const outputs = open?.executions.at(-1)?.outputs ?? [];
      model.fire("executed", entry, taken, outputs, outcome);
      /**
       * Awaited so an execution never names a snapshot that was refused.
       * EVERY RUN IS RECORDED: if the snapshot is refused anyway -- by a server
       * older than this client, say -- the run goes against one naming only
       * confirmed versions instead of being dropped.
       */
      let against = taken;
      let kept = await taken.settled;
      if (kept.rejected) {
        against = workspace.snapshot(files, { confirmedOnly: true });
        kept = await against.settled;
      }
      if (kept.rejected) return;
      const recorded = workspace.executed(
        entry,
        against.transaction,
        outputs,
        outcome.ok,
      );
      /**
       * Stamped onto the run it belongs to, by the marker the runner keyed it
       * with. Without this the panel knows a file has been run three times and
       * cannot name any of them, which is exactly what attaching one needs.
       */
      const held = openFiles.get(entry)?.sharedText;
      if (held !== undefined)
        held.executions = held.executions.map((one) =>
          one.at === at ? { ...one, transaction: recorded.transaction } : one,
        );
    };

    /**
     * Put a question to the tutor, with what the person is looking at.
     *
     * A SNAPSHOT FIRST, and awaited. The tutor is shown the files as they
     * stood when the question was asked, and a snapshot is what says which
     * versions those were -- so it has to have landed before the question
     * names it. `resolveDirty` is what makes that possible for a file being
     * typed into: it stores what is on screen and names the transaction,
     * rather than naming a version that does not exist yet. Writes already
     * sent are named by `workspace.snapshot`, which waits (a bounded while)
     * for the server to answer them -- the tutor is shown the code on screen,
     * not the code before the last few saves, which is what it used to be
     * shown whenever the student kept typing while their saves were queued.
     *
     * A REFUSED SNAPSHOT IS NOT A REFUSED QUESTION. It names a version this
     * server never issued, which happens when work has not arrived; the
     * question still goes, with nothing attached, and the tutor answers from
     * what was asked. A person waiting on an answer should not be given an
     * error about bookkeeping.
     */
    const askTheTutor = async (
      text: string,
      extra: { context?: string; message?: string } = {},
    ) => {
      /**
       * SENDING is acting, and it is not covered by typing.
       *
       * A question can be pasted and clicked, or taken from a suggestion, and
       * a student who has just asked for help is the least idle person in the
       * room. This used to be reachable only through the chat box's `oninput`.
       */
      acted("asked", { length: text.length });
      const held = snapshot({ resolveDirty: true });
      const taken = workspace.snapshot(
        held.entries.map((one) => one.entry),
        { stored: storedIn(held) },
      );
      const attached = held.visible.map((one) => ({
        entry: one.entry,
        path: one.path,
        /** THROUGH THE SAME FILTER THE TERMINAL DRAWS THROUGH. A run that
         *  has been hidden is a run the student is not talking about, and
         *  attaching it anyway would answer a question they did not ask. */
        executions: runs
          .shown(openFiles.get(one.entry)?.sharedText?.executions ?? [])
          .map((run) => run.transaction)
          .filter((named): named is string => named !== undefined),
      }));

      let named: string | undefined;
      try {
        const kept = await taken.settled;
        if (!kept.rejected) named = taken.transaction;
      } catch {
        /** Unsent. The question goes without it -- see above. */
      }
      const problemDescription = attached
        .map(({ path }) => {
          const header = headerFor(path);
          if (header)
            return `The user is currently working on the following problem: ${header}`;
        })
        .join("\n\n");
      /**
       * The problem travels WITH the question, not in `system`: it changes
       * from one question to the next, and a system prompt that changes is
       * one no provider can serve from its cache.
       */
      const context = [problemDescription, extra.context]
        .filter(Boolean)
        .join("\n\n");
      /**
       * A WHITEBOARD ON SCREEN goes along as itself -- a description and a
       * picture -- rather than as a file, whose text is empty. Only when one
       * is in view: a board in a background tab is not what they are asking
       * about. Its presence also offers the tutor the board's tools.
       */
      const onScreen = new Set(held.visible.map((one) => one.entry));
      const board =
        boards.current && onScreen.has(boards.current.entry)
          ? await boardShown(workspace).catch(() => undefined)
          : undefined;
      /**
       * A STRUCTURED DOCUMENT ON SCREEN -- a deck, a beat, a notebook, a
       * JSON file -- goes along as its text, its description and a picture
       * of its editor, when no board does; and not again as a file.
       */
      const shownDocument =
        !board && documents.current && onScreen.has(documents.current.entry)
          ? await documentShown(workspace).catch(() => undefined)
          : undefined;
      const files = (named === undefined ? [] : attached).filter(
        (one) => !isBoard(one.path) && one.entry !== shownDocument?.entry,
      );
      await conversation.ask(
        text,
        files,
        system,
        named,
        tutorModel,
        thinking.level,
        context || undefined,
        extra.message,
        board,
        shownDocument,
      );
    };

    const openEntry = async (entry: FileTreeModel.Entry) => {
      const panel = tab(entry);
      if (panel) return panel.api.setActive();
      const { id, path } = entry;
      if (openInProgress.has(id)) return;
      openInProgress.add(id);
      try {
        const title = nameOf(path);
        const opened = new OpenFile(
          entry,
          rooms,
          editorProps,
          workspace,
          readonly || addons.some((addon) => addon.readonly?.(path) === true),
        );
        openFiles.set(id, opened);
        await tabsAPI.addComponentPanel(
          "file",
          {
            opened,
            kernelPool,
            cppRunner,
            workspace,
            textSize: textSizes.documents,
            runs,
            maximized,
            onFinished: (outcome: Outcome) => finished(id, outcome),
            onRun: onCodeExecution,
          },
          { id, title },
        );
        /**
         * AFTER the new panel is up, not before.
         *
         * Closing first would leave the dock empty for as long as opening
         * takes, and -- worse -- would race two fast clicks: the file
         * being closed for is not added yet, so the one already on its
         * way in survives and there are two after all. Closing whatever
         * is not the panel just added is the same instruction written so
         * that arriving in either order gives the same answer.
         */
        if (oneFileAtATime) onlyKeep(id);
      } finally {
        // However it went. Left set, a file that has been opened once can
        // never be opened again -- and closing its panel is exactly when
        // somebody tries.
        openInProgress.delete(id);
      }
    };

    /** Go-to-definition into another file lands in a tab like a tree click. */
    cleanup.add(
      Editor.provideOpener((path) => {
        const held = snapshot().entries.find((one) => one.path === path);
        if (held) return openEntry({ id: held.entry, path });
      }),
    );

    const editorProps: EditorHooks = {
      onEditor,
      /** Typing is acting. */
      onUserEdit: (edit) => {
        acted("edit", {
          did: edit.did,
          via: edit.via,
          offset: edit.at,
          removed: edit.removed,
          inserted: edit.inserted.slice(0, 1_000),
          shared: edit.shared,
          version: edit.version,
        });
      },
    };

    /**
     * The page going away is a close that nobody clicked.
     *
     * A panel being shut is where unsaved typing is put away, and nothing
     * shuts the panels when the whole page goes -- but "I typed the last bit
     * and then closed the browser" is an ordinary way to stop working, and it
     * has to keep the last bit.
     *
     * `pagehide` rather than `beforeunload`, for the reason the debouncer
     * gives: registering `beforeunload` disqualifies the page from the
     * back/forward cache in several browsers, and this needs no prompt.
     *
     * RESCUE RATHER THAN THE ORDINARY KEEP, which is the whole of the fix
     * here: the ordinary one queues, and queueing is a round trip to
     * IndexedDB that a dying document never returns from. See
     * `rescueWhatWasTyped`.
     */
    const keepWhatNobodySaved = () => {
      openFiles.forEach((open) => open.sharedText?.rescueWhatWasTyped());
    };

    /**
     * HIDDEN IS THE LAST MOMENT ANYTHING IS PROMISED.
     *
     * `pagehide` is not guaranteed: a tab discarded under memory pressure, a
     * phone where the browser is swapped out, a window closed by the system
     * -- several of those get `visibilitychange` and nothing else, and it is
     * the only event the spec suggests treating as the end of a session.
     *
     * The ORDINARY keep here, not the rescue: the page is still alive and may
     * well come back, so this wants the outbox and its retries rather than a
     * single unacknowledged shot. Being cheap when nothing is dirty is what
     * makes it safe to run on every tab switch -- both of these start by
     * asking, and a file whose text has already left is not asked twice.
     */
    const keepBeforeHidden = () => {
      if (document.visibilityState !== "hidden") return;
      openFiles.forEach((open) => open.sharedText?.keepWhatWasTyped());
    };

    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", keepWhatNobodySaved);
      document.addEventListener("visibilitychange", keepBeforeHidden);
      cleanup.add(() => {
        window.removeEventListener("pagehide", keepWhatNobodySaved);
        document.removeEventListener("visibilitychange", keepBeforeHidden);
      });
    }

    /**
     * Which files the person can actually see, as a list of paths.
     *
     * Read off the same snapshot everything else reads, so "visible" means
     * here what it means everywhere else -- dockview shows one panel per
     * GROUP, so two groups side by side are two visible files.
     */
    const onScreen = () => snapshot().visible.map((one) => one.path);

    cleanup.add(
      () => (
        openFiles.forEach((open) => open.sharedText?.dispose()),
        /* Whatever is left claiming the prompt is claiming it for files that
           no longer exist. */
        unsaved.forgetAll()
      ),
      tabsAPI.onDidActivePanelChange(({ panel }) => {
        tree.select(panel?.id);
        acted("panel active", { entry: panel?.id, visible: onScreen() });
      }),
      tabsAPI.onDidAddPanel((panel) => {
        inView.watch(panel);
        acted("panel opened", { entry: panel.id, visible: onScreen() });
        events.say("opened", { entry: panel.id, path: pathOf(panel.id) });
      }),
      tabsAPI.onDidRemovePanel((panel) => {
        tree.deselect(panel.id);
        inView.forget(panel.id);
        acted("panel closed", { entry: panel.id, visible: onScreen() });
        // Closing is the last chance to keep what was typed, and letting the
        // file go is what makes reopening it start clean rather than resume.
        openFiles.get(panel.id)?.sharedText?.dispose();
        openFiles.delete(panel.id);
        /**
         * NOTHING LEFT TO GIVE THE WORKSPACE TO.
         *
         * Both ways out of maximized live on an open file -- its tab and its
         * toolbar -- so closing the last one while maximized leaves a person
         * looking at an empty dock with no tree to open a file from and no
         * control anywhere that would bring it back. Closing the last file is
         * the one case where this undoes itself.
         */
        if (maximized.on && tabsAPI.panels.length === 0) maximized.toggle();
      }),
      tree.subscribe({
        open: openEntry,
        renamed: ({ id, path }) => {
          openFiles.get(id)?.move(path);
          const panel = tab(id);
          if (panel === undefined) return;
          panel.api.updateParameters({ workspace, path });
          panel.api.setTitle(nameOf(path));
        },
        removed: ({ id }) => {
          tab(id)?.api.close();
          openFiles.get(id)?.sharedText?.dispose();
          openFiles.delete(id);
        },
      }),
    );

    /**
     * THE ADD-ONS, LAST: everything their handle reaches is in place by now.
     * One that fails to attach, or to detach, is reported and left out; it
     * does not take the workspace with it.
     */
    for (const addon of addons)
      try {
        const detach = addon.attach(handle);
        cleanup.add(() => {
          try {
            detach();
          } catch (reason) {
            console.error("An add-on failed to detach", reason);
          }
        });
      } catch (reason) {
        console.error("An add-on failed to attach", reason);
      }
  };

  onDestroy(() => {
    cleanup();
    conversation.dispose();
  });
</script>

{#snippet explorer({
  params: { model },
}: PanelProps<"grid", { model: FileTreeModel }>)}
  <section
    class="bg-sidebar grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)] border-r"
    data-region="explorer"
    data-text-scale
    style:--wsfs-text-scale={textSizes.explorer.scale}
  >
    <PanelHeading label="Explorer" icon={FolderTree}>
      {#snippet controls()}
        <TextSizeSlider size={textSizes.explorer} label="Explorer text size" />
      {/snippet}
    </PanelHeading>
    <FileTree {model} />
  </section>
{/snippet}

{#snippet dock({
  params: { onready },
}: PanelProps<
  "grid",
  { onready: (api: ViewAPI<"dock", typeof tabs>) => void }
>)}
  <div class="h-full min-h-0 w-full min-w-0" data-region="documents">
    <DockView
      theme={appearance.theme}
      components={tabs}
      defaultTab={{ snippet: fileTab }}
      watermark={{ snippet: nothingOpen }}
      onReady={({ api }) => onready(api)}
    />
  </div>
{/snippet}

<!--
  The dock's own tab, with one gesture added.

  DOUBLE-CLICK TO MAXIMIZE is what every editor a student has used already
  does, so it is the one worth having even though nothing on screen advertises
  it -- the file's toolbar carries the button that does advertise it, and the
  two drive the same object. Wrapping the library's tab rather than writing
  one keeps the close button, the title that follows a rename, and the drag
  behaviour that makes two files sit side by side.
-->
{#snippet fileTab(props: AuxiliaryDockPanelProps["tab"])}
  <DefaultDockTab {...props} ondblclick={maximized.toggle} />
{/snippet}

{#snippet nothingOpen()}
  <div
    class="bg-background text-muted-foreground grid h-full w-full place-items-center gap-2 text-sm"
    data-region="nothing-open"
  >
    <div class="flex flex-col items-center gap-2">
      <FileText class="size-6" />
      Open a file from the explorer.
    </div>
  </div>
{/snippet}

{#snippet assistant({
  params: { snapshot, attachments, conversation, ask, typed },
}: PanelProps<
  "grid",
  {
    snapshot: () => Snapshot;
    attachments: () => { entry: Id; path: string; executions: number }[];
    conversation: Conversation;
    ask: (text: string) => void;
    typed: (length: number) => void;
  }
>)}
  <div class="h-full min-h-0 border-l" data-region="assistant">
    {#if aside}
      {#if studying}{@render aside(studying)}{/if}
    {:else}
    <Assistant
      {conversation}
      thinking={tutorThinking === undefined ? undefined : thinking}
      textSize={textSizes.assistant}
      onAsk={ask}
      oninput={(event: Event) =>
        typed(
          (event.currentTarget as HTMLTextAreaElement | null)?.value.length ??
            0,
        )}
      attached={attachments()}
    />
    {/if}
  </div>
{/snippet}

<div
  class="bg-background h-full min-h-0 w-full {chrome}"
  data-region="shell"
  bind:this={shell}
>
  <GridView
    {snippets}
    orientation={Orientation.HORIZONTAL}
    proportionalLayout={false}
    onReady={({ api }) => onAPI(api)}
  />
</div>

<style>
  /* Lines marked by `Studying.highlight`. Global because Monaco draws them,
     not this component. */
  :global(.wsfs-hinted-line) {
    background: color-mix(in oklab, #f59e0b 22%, transparent);
  }
  :global(.wsfs-hinted-gutter) {
    border-left: 3px solid #f59e0b;
    margin-left: 3px;
  }
</style>
