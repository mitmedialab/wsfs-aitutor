/** What `conversation.svelte.ts`'s tests call: questions put to a tutor that cannot be reached, or can again. */
import { vi } from "vitest";
import type { Workspace } from "../wsfs/";
import { Conversation, type QuestionContext } from "./conversation.svelte";

// The browser's tools bring in the whiteboard, whose styles are for a page; no answer here uses one.
vi.mock("./tools", () => ({ carryOut: async () => ({ ok: false, text: "", images: [] }) }));

const NOTHING_ON_SCREEN: QuestionContext = { filesOnScreen: [] } as unknown as QuestionContext;

/** A conversation whose questions are answered by `ask`, and every answer it was asked to stop. */
const converse = async (ask: () => Promise<{ message_id: string; token: string }>) => {
  const stopped: string[] = [];
  const conversation = new Conversation();
  const workspace = {
    watch: () => () => {},
    tutor: {
      transcript: async () => ({ turns: [], more: false }),
      ask,
      stop: async (messageId: string) => void stopped.push(messageId),
      hear: async function* () {},
    },
  } as unknown as Workspace;
  conversation.attach(workspace, (entry) => entry);
  await vi.waitUntil(() => !conversation.isReading);
  return { conversation, stopped };
};

/** Two questions in a row that never reach the tutor: every bubble shown, and whether each has a name of its own. */
export const failTwice = async () => {
  let asked = 0;
  const { conversation } = await converse(async () => {
    throw new Error(`offline ${(asked += 1)}`);
  });
  await conversation.ask("first", NOTHING_ON_SCREEN);
  await conversation.ask("second", NOTHING_ON_SCREEN);
  const { turns } = conversation;
  conversation.dispose();
  return {
    shown: turns.map((turn) => turn.failure ?? turn.text),
    named: new Set(turns.map((turn) => turn.id)).size,
  };
};

/** Stop pressed on a question that then never reaches the tutor, and another asked: the answers stopped. */
export const askAfterAStoppedFailure = async () => {
  let isReachable = false;
  const { conversation, stopped } = await converse(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (!isReachable) throw new Error("offline");
    return { message_id: "M-2", token: "T" };
  });
  const first = conversation.ask("first", NOTHING_ON_SCREEN);
  await conversation.stop();
  await first;
  isReachable = true;
  void conversation.ask("second", NOTHING_ON_SCREEN);
  await new Promise((resolve) => setTimeout(resolve, 50));
  conversation.dispose();
  return stopped;
};
