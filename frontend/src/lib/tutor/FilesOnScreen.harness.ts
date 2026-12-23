/**
 * What `FilesOnScreen.svelte`'s test snippets are handed, as `h`: a
 * conversation over a stand-in workspace whose transcript holds one question
 * asked with main.py on screen (one run in its terminal), a board in a tab
 * behind, and what went with it: main.py's text, that run's output, and the
 * board's picture. It keeps every read it is asked to make again.
 *
 * Imported by the component as a type only, so it never reaches a build.
 */
import type { Turn as TurnRecord, Workspace } from "../wsfs/";
import { Conversation } from "./conversation.svelte";

export { sleep } from "$lib/harness";

const EXCHANGE: TurnRecord = {
  message_id: "M-1",
  at: { minted_at: null, offset: null, accepted_at: "2026-12-18T10:00:00Z" },
  text: "why does it crash?",
  files_on_screen: [
    { entry: "E-main", editor: "code", focused: true, executions: [{ id: "X-1" } as never] },
  ],
  tabs_behind: ["E-board"],
  sent: [
    { entry: "E-main", picture: false },
    { entry: "E-main", execution: "X-1", picture: false },
    { entry: "E-board", picture: true },
  ],
  answer: "It divides by zero.",
};

const PATHS: Record<string, string> = { "E-main": "main.py", "E-board": "left.board" };

/** The conversation, attached, and every read it asked the workspace to make again. */
export const makeConversation = () => {
  const asked: unknown[] = [];
  const workspace = {
    tutor: {
      transcript: async () => ({ turns: [EXCHANGE], more: false }),
      readSent: async (message: string, read: { entry: string; execution?: string; picture: boolean }) => {
        asked.push([message, read]);
        return read.picture
          ? { ok: true, text: "left.board, as they had it when they asked.", images: ["sha-board"] }
          : { ok: true, text: read.execution ? "main.py raised an error." : "1\tprint(1 / 0)", images: [] };
      },
    },
    assets: { get: async () => new Blob(["png"], { type: "image/png" }) },
    watch: () => () => undefined,
  } as unknown as Workspace;
  const conversation = new Conversation();
  conversation.attach(workspace, (entry) => PATHS[entry] ?? entry);
  return { conversation, asked };
};
