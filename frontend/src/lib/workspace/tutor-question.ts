/**
 * A question put to the tutor, with what the person is looking at.
 *
 * What goes with it: a snapshot naming the files on screen (`snapshot.ts`),
 * the runs their terminals are showing, the problem each file answers
 * (`headers.ts`), and a whiteboard or structured document on screen as
 * itself rather than as a file. The conversation it joins is
 * `tutor/conversation.svelte.ts`; the assistant panel and an add-on's
 * `tutor.ask` both ask through here.
 */
import { editorView } from "./editor-view";
import type { Workspace } from "../wsfs";
import { boards, isBoard } from "../editors/whiteboard";
import { boardShown, documentShown } from "../tutor/tools";
import { documents } from "../documents/registry.svelte";
import type { Conversation } from "../tutor/conversation.svelte";
import type { Id } from "./tree-model";
import { headerFor } from "./headers";
import type { OpenFile } from "./open-file.svelte";
import type { RunHistory } from "./runs.svelte";
import { submitted, type Snapshot, type Taking } from "./snapshot";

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
export const questionsToTheTutor = ({
  workspace,
  snapshot,
  openFiles,
  runs,
  conversation,
  acted,
  settings,
}: {
  workspace: Workspace;
  snapshot: (options?: Taking) => Snapshot;
  /** The files open in the dock, by entry. */
  openFiles: ReadonlyMap<Id, OpenFile>;
  /** Which runs each terminal is showing: the ones that go along. */
  runs: RunHistory;
  conversation: Conversation;
  /** Said to the add-ons as `acted`. */
  acted: (kind: string, what?: Record<string, unknown>) => void;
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
  async (text: string, extra: { context?: string; message?: string } = {}) => {
    /**
     * SENDING is acting, and it is not covered by typing.
     *
     * A question can be pasted and clicked, or taken from a suggestion, and
     * a student who has just asked for help is the least idle person in the
     * room. This used to be reachable only through the chat box's `oninput`.
     */
    acted("asked", { length: text.length });
    const { snapshot: current, submission } = submitted(workspace, snapshot);
    const attachments = current.visible.map((one) => ({
      entry: one.entry,
      path: one.path,
      /** Where they are in it: the lines in view, the cursor, a selection.
       *  The tutor is told this rather than sent the file, and reads from
       *  there. See `editor-view.ts`. */
      seen: editorView(openFiles.get(one.entry)?.sharedText?.editor),
      /** THROUGH THE SAME FILTER THE TERMINAL DRAWS THROUGH. A run that
       *  has been hidden is a run the student is not talking about, and
       *  attaching it anyway would answer a question they did not ask. */
      executions: runs
        .shown(openFiles.get(one.entry)?.sharedText?.executions ?? [])
        .map((run) => run.transaction)
        .filter((transaction): transaction is string => transaction !== undefined),
    }));

    let snapshotTransaction: string | undefined;
    try {
      const answer = await submission.settled;
      if (!answer.rejected) snapshotTransaction = submission.transaction;
    } catch {
      /** Unsent. The question goes without it -- see above. */
    }
    const problemDescription = attachments
      .map(({ path }) => {
        const header = headerFor(path);
        if (header)
          return `The user is currently working on the following problem: ${header}`;
      })
      .join("\n\n");
    /**
     * The problem travels WITH the question, not in the system prompt: it changes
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
    const onScreen = new Set(current.visible.map((one) => one.entry));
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
    const files = (snapshotTransaction === undefined ? [] : attachments).filter(
      (one) => !isBoard(one.path) && one.entry !== shownDocument?.entry,
    );
    const { model, thinking } = settings();
    await conversation.ask(
      text,
      files,
      snapshotTransaction,
      model,
      thinking,
      context || undefined,
      extra.message,
      board,
      shownDocument,
    );
  };
