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
import { chooseView } from "../documents/views";
import { documents } from "../documents/registry.svelte";
import type { Conversation } from "../tutor/conversation.svelte";
import { buildFilesOnScreen, CODE } from "../tutor/screen-files";
import type { Id } from "./tree-model";
import type { OpenFile } from "./open-file.svelte";
import type { RunHistory } from "./runs.svelte";
import { describeTabs, submitSnapshot, type Snapshot, type SnapshotOptions } from "./snapshot";

/**
 * How long a question waits for the server to have its snapshot and the text on
 * screen. The snapshot may be there before the saves it names, and a tutor that
 * reads the files then finds that their text has not come. A save is answered in
 * well under a second, so this is only used up when the server is slow or away,
 * and it is as long as somebody can be left with no sign of an answer.
 */
const SAVES_WAIT_MS = 15_000;

/**
 * Put a question to the tutor, with what the person is looking at.
 *
 * A SNAPSHOT FIRST, and awaited. The tutor is shown the files as they
 * stood when the question was asked, and a snapshot is what says which
 * versions those were -- so it has to have landed before the question
 * names it. `resolveDirty` is what makes that possible for a file being
 * typed into: it stores what is on screen and names the transaction,
 * rather than naming a version that does not exist yet. Writes already
 * sent are named by `workspace.snapshot`, and waited for too
 * (`workspace.whenAnswered`) -- the tutor is shown the code on screen,
 * not the code before the last few saves, which is what it used to be
 * shown whenever the student kept typing while their saves were queued.
 *
 * NOT FOR EVER (`SAVES_WAIT_MS`). After that the question goes with its snapshot
 * if the server has it, though not all of its saves, and without one otherwise.
 *
 * A REFUSED SNAPSHOT IS NOT A REFUSED QUESTION. It names nothing the server
 * has, as in a workspace with no files; the question still goes, without the
 * text files it would have named -- the tutor could not read them -- but with
 * the boards and documents on screen, which carry themselves, and the tutor
 * answers from what was asked. A person waiting on an answer should not be given an error about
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
    const { snapshot: current, files: named, submission } = submitSnapshot(workspace, snapshot, "question");
    // Asked now: what is typed from here on is not part of the question.
    const saved = workspace.whenAnswered(named);
    const { focusedPath, backgroundTabPaths } = describeTabs(current.entries, focusedEntry());
    /**
     * EVERY FILE ON SCREEN, each as its editor has it, read now -- before
     * the snapshot is awaited -- so it is what was on screen as they asked.
     * A board's or a document's picture is taken and stored meanwhile.
     */
    const screenFiles = buildFilesOnScreen(current.visible, {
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
    const arrived = submission.settled.then(async ({ rejected }) => {
      if (rejected) return;
      snapshotTransaction = submission.transaction;
      await saved;
    });
    await Promise.race([
      /** Unsent, it goes without one -- see above. */
      arrived.catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, SAVES_WAIT_MS)),
    ]);
    const files = await screenFiles;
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

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `tutor-question.harness.ts`.
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { askWhile, lookElsewhere } from "./tutor-question.harness";

declare namespace createTutorAsker {
  /**
   * A question names its snapshot, and goes once the server has that and the saves
   * that it names. When its time is up it goes with the snapshot alone if the
   * server has it, and it doesn't wait for the saves of one that was refused.
   */
  export type WithItsSnapshot = Table<
    typeof askWhile,
    [
      [args: [{ snapshot: "taken"; saves: "answered" }], expected: [{ names: "S-1"; afterSeconds: 0 }]],
      [args: [{ snapshot: "taken"; saves: "unanswered" }], expected: [{ names: "S-1"; afterSeconds: 15 }]],
      [args: [{ snapshot: "unanswered"; saves: "unanswered" }], expected: [{ names: null; afterSeconds: 15 }]],
      [args: [{ snapshot: "refused"; saves: "unanswered" }], expected: [{ names: null; afterSeconds: 0 }]],
      [args: [{ snapshot: "not sent"; saves: "unanswered" }], expected: [{ names: null; afterSeconds: 0 }]],
    ]
  >;

  /** The file in focus is the one that was as they asked, wherever they go while the question waits. */
  export type FocusAsTheyAsked = Expect<Invoke<typeof lookElsewhere, []>, "=", { focusedPath: "main.py" }>;
}
