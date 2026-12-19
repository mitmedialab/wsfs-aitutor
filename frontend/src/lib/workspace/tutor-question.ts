/**
 * A question put to the tutor, with where the person is.
 *
 * What goes with it: a snapshot naming the files (`snapshot.ts`), every
 * file on screen -- side-by-side panels included, each once -- with what
 * its editor shows and the runs its terminal is showing, which one is in
 * focus and which are open in tabs behind. A whiteboard or a structured
 * document on screen goes as itself rather than as a file, with a picture
 * of it, stored and named by its hash (`tutor/screen-files.ts`). The tutor
 * is told where the person is, and is sent small boards and documents whole
 * (and the pictures of boards with handwriting); it fetches the rest with
 * its tools when it needs it: the files from the snapshot, a larger board
 * or document, and a picture, as they were when the question was asked
 * (`screen.py` in `backend/llms/tutor/`). What is shown above a starter
 * file is not sent: the server names its path to the tutor, which reads it.
 * The conversation it joins is `tutor/conversation.svelte.ts`; the assistant
 * panel and an add-on's `tutor.ask` both ask through here.
 */
import { editorView } from "./editor-view";
import type { Workspace } from "../wsfs";
import { boards } from "../editors/whiteboard/registry.svelte";
import { chooseView } from "../documents/views";
import { documents } from "../documents/registry.svelte";
import type { Conversation } from "../tutor/conversation.svelte";
import { buildFilesOnScreen, CODE } from "../tutor/screen-files";
import type { Id } from "./tree-model";
import type { OpenFile } from "./open-file.svelte";
import type { RunHistory } from "./runs.svelte";
import { describeTabs, submitSnapshot, type Snapshot, type SnapshotOptions } from "./snapshot";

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
 * question still goes, without the text files it would have named -- the
 * tutor could not read them -- but with the boards and documents on
 * screen, which carry themselves, and the tutor answers from what was
 * asked. A person waiting on an answer should not be given an error about
 * bookkeeping.
 */
export const createTutorAsker = ({
  workspace,
  snapshot,
  openFiles,
  runs,
  conversation,
  reportAction,
  settings,
  focusedEntry = () => undefined,
}: {
  workspace: Workspace;
  snapshot: (options?: SnapshotOptions) => Snapshot;
  /** The files open in the dock, by entry. */
  openFiles: ReadonlyMap<Id, OpenFile>;
  /** The file in focus: the dock's active panel, the one last worked in. */
  focusedEntry?: () => Id | undefined;
  /** Which runs each terminal is showing: the ones that go along. */
  runs: RunHistory;
  conversation: Conversation;
  /** Said to the add-ons as `action`. */
  reportAction: (kind: string, what?: Record<string, unknown>) => void;
  /**
   * The model and the thinking level, read as the question goes: either may
   * have changed since this was made.
   *
   * NO INSTRUCTIONS: how the tutor teaches is the course's and the
   * activity's to say, in their `TUTOR.md`, and the server reads those itself
   * (`backend/llms/tutor/briefing.py`).
   */
  settings: () => { model: string | undefined; thinking: string | undefined };
}) =>
  async (text: string, extra: { context?: string; messageId?: string } = {}) => {
    /**
     * SENDING is acting, and it is not covered by typing.
     *
     * A question can be pasted and clicked, or taken from a suggestion, and
     * a student who has just asked for help is the least idle person in the
     * room. This used to be reachable only through the chat box's `oninput`.
     */
    reportAction("asked", { length: text.length });
    const { snapshot: current, submission } = submitSnapshot(workspace, snapshot);
    /**
     * EVERY FILE ON SCREEN, each as its editor has it, read now -- before
     * the snapshot is awaited -- so it is what was on screen as they asked.
     * A board's or a document's picture is taken and stored meanwhile.
     */
    const screenFiles = buildFilesOnScreen(current.visible, {
      boardOf: (entry) => boards.all.find((one) => one.entry === entry),
      documentOf: (entry) => documents.all.find((one) => one.entry === entry),
      /** A board still opening; a `.board` file this deployment opens as text is text. */
      isBoardPath: (path) => chooseView(path) === "board",
      /** Where they are in it: the lines in view, the cursor, a selection.
       *  The tutor is told this rather than sent the file, and reads from
       *  there. See `editor-view.ts`. */
      visibleRegionOf: (entry) => editorView(openFiles.get(entry)?.sharedText?.editor),
      /** THROUGH THE SAME FILTER THE TERMINAL DRAWS THROUGH. A run that
       *  has been hidden is a run the student is not talking about, and
       *  naming it anyway would answer a question they did not ask. */
      executionIdsOf: (entry) =>
        runs
          .selectShown(openFiles.get(entry)?.sharedText?.executions ?? [])
          .map((run) => run.transaction)
          .filter((transaction): transaction is string => transaction !== undefined),
      storePicture: async (picture, purpose) =>
        workspace.assets.put(new Uint8Array(await picture.arrayBuffer()), "image/png", purpose),
    });

    let snapshotTransaction: string | undefined;
    try {
      const answer = await submission.settled;
      if (!answer.rejected) snapshotTransaction = submission.transaction;
    } catch {
      /** Unsent. The question goes without it -- see above. */
    }
    const files = await screenFiles;
    const { focusedPath, backgroundTabPaths } = describeTabs(current.entries, focusedEntry());
    const { model, thinking } = settings();
    await conversation.ask(text, {
      filesOnScreen:
        snapshotTransaction === undefined ? files.filter((one) => one.editor.kind !== CODE) : files,
      workspaceSnapshotId: snapshotTransaction,
      focusedPath,
      backgroundTabPaths,
      model,
      thinking,
      context: extra.context || undefined,
      messageId: extra.messageId,
    });
  };
