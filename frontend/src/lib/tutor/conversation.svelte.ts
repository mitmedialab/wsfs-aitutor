/**
 * The transcript, as the panel shows it and as the server holds it.
 *
 * ONE LIST, TWO SOURCES. What was said before this page existed is read back
 * a page at a time; what is being said now arrives delta by delta. They meet
 * in `turns`, so the panel draws one thing and never has to know which half a
 * line came from.
 *
 * NOTHING HERE IS THE RECORD. The server writes the question down when it is
 * asked and the answer when it finishes, whether or not this panel is still
 * open -- so losing the stream loses the live text and nothing else. That is
 * why `reload` exists and why failing to hear an answer is not an error worth
 * showing: the transcript has it.
 */
import type { ChatStatus } from "../components/ai-elements/prompt-input";
import type { ScreenFile, Turn as TurnRecord, Workspace } from "../wsfs/";
import { buildQuestionScreen, type QuestionScreen } from "./screen-files";
import { carryOut, type ToolAnswer } from "./tools";

/** What the person did with a change the tutor offered as a card: Apply (and it worked), or Dismiss. */
export type Choice = "applied" | "dismissed";

/**
 * One piece of an answer that used tools, in the order it happened: words,
 * or a tool the tutor used (a graph it showed, a figure it drew, a change to
 * the board) with what came of it.
 */
export type Part =
  | { type: "text"; text: string }
  | {
      type: "tool";
      id: string;
      name: string;
      input: Record<string, any>;
      result?: ToolAnswer;
      /**
       * For a change offered as a card, what the person did with it, as the
       * server keeps it (`Turn.choices`): a reload draws the card as it was
       * left. Absent while they have done neither.
       */
      choice?: Choice;
    };
/**
 * One bubble in the panel: a question, or its answer. A question and its
 * answer are one turn on the server and two here.
 */
export type Turn = {
  /**
   * `<message_id>:asked` or `<message_id>:answered`. A question still on
   * its way is `asking-<n>` until the server names it.
   */
  id: string;
  from: "user" | "assistant";
  /** The question, or the answer so far: markdown. */
  text: string;
  /** The paths of the files on screen with it. Only ever set on a question. */
  screenPaths: string[];
  /** Their entries, for a question read back: named again as the workspace learns its files. */
  screenEntries?: string[];
  /**
   * The files that went with it, as text or as pictures (`Turn.sent`), once
   * the server says. Only ever set on a question; absent when it kept none.
   */
  sent?: { path: string; picture: boolean }[];
  /** Set on an answer that never finished, so the panel can say so. */
  failure?: string;
  /** Present only for an answer that used tools. */
  parts?: Part[];
};

/**
 * What goes with a question besides its text: every file on screen
 * (`screen-files.ts`), the snapshot they are read at, and where the person
 * is besides.
 */
export type QuestionContext = {
  /** Every file on screen, each once, side-by-side panels included. */
  filesOnScreen: ScreenFile[];
  /** The id of the workspace snapshot taken for this question: the files as they were when it was asked. */
  workspaceSnapshotId?: string;
  /** The path of the file in focus: the dock's active panel, the one last worked in. */
  focusedPath?: string;
  /** The paths open in tabs behind the ones on screen. */
  backgroundTabPaths?: string[];
  /** Which model answers; the server chooses when absent. */
  model?: string;
  /** How hard it thinks: a level the model offers. */
  thinking?: string;
  /** What goes with this question only (the problem, an open page). */
  context?: string;
  /** Minted by the caller when something else needs to name this question. */
  messageId?: string;
};

const PAGE = 10;

/** The end of an answer's turn id: `<message_id>:answered`. */
const ANSWER_SUFFIX = ":answered";

/** How many goes a transcript read gets before the panel says it failed. */
const TRIES = 3;
const BACKOFF_MS = 400;

/** Each tool part with what the person did with it, where `choices` (by call id) says. */
const applyChoices = (parts: Part[], choices: Partial<Record<string, Choice>>): Part[] =>
  parts.map((part) => {
    const choice = part.type === "tool" ? choices[part.id] : undefined;
    return part.type === "tool" && choice ? { ...part, choice } : part;
  });

/** What was done with each tool part of `parts` that has a choice, by call id. */
const readChoices = (parts: Part[] | undefined): Partial<Record<string, Choice>> =>
  Object.fromEntries(
    (parts ?? []).flatMap((part) => (part.type === "tool" && part.choice ? [[part.id, part.choice]] : [])),
  );

/**
 * A turn's two halves, as the panel draws them.
 *
 * A question and its answer are one row on the server -- there is exactly one
 * answer per question -- and two bubbles on screen. Splitting here rather than
 * in the panel keeps the panel a list.
 */
const splitTurn = (exchange: TurnRecord, paths: (entry: string) => string): Turn[] => {
  const screenEntries = (exchange.files_on_screen ?? []).map((one) => one.entry);
  const turns: Turn[] = [
    {
      id: `${exchange.message_id}:asked`,
      from: "user",
      text: exchange.text,
      screenPaths: screenEntries.map(paths),
      screenEntries,
      ...(exchange.sent ? { sent: exchange.sent } : {}),
    },
  ];
  if (exchange.answer || exchange.failure)
    turns.push({
      id: `${exchange.message_id}${ANSWER_SUFFIX}`,
      from: "assistant",
      text: exchange.answer ?? "",
      screenPaths: [],
      ...(exchange.failure ? { failure: exchange.failure } : {}),
      ...(exchange.parts ? { parts: applyChoices(exchange.parts as Part[], exchange.choices ?? {}) } : {}),
    });
  return turns;
};

/**
 * The assistant panel's transcript and the one question in flight: read back
 * from the server once attached, and added to as answers stream in.
 * Reactive, for the panel (`Assistant.svelte`).
 */
export class Conversation {
  /** Every turn shown, oldest first. */
  turns = $state<Turn[]>([]);
  /**
   * `ready` to ask, `submitted` while waiting for the first word, `streaming`
   * while the answer arrives. One question at a time: `ask` does nothing
   * unless `ready`.
   */
  status = $state<ChatStatus>("ready");

  /** Whether anything older is worth asking for. Drives the scroll-back. */
  more = $state(false);
  /** True while a page of older turns is on its way. */
  isReading = $state(false);

  /**
   * Why the transcript could not be read, if it could not be.
   *
   * SHOWN RATHER THAN SWALLOWED. This used to be a bare `catch {}`, on the
   * reasoning that a panel with no history still works -- which is true and
   * beside the point: the failure is indistinguishable from having never said
   * anything, so a person whose conversation is right there on the server
   * sees an empty panel and concludes it was lost. One failed read at load
   * used to mean empty for the life of the tab.
   */
  failure = $state<string | undefined>(undefined);

  #workspace: Workspace | undefined;
  #pathOf: (entry: string) => string = (entry) => entry;
  #oldest: string | undefined;
  #isDisposed = false;
  #unwatch: (() => void) | undefined;

  /**
   * Where the questions go.
   *
   * Handed in rather than constructed, because a panel with no workspace yet
   * is an ordinary state -- the shell builds this before it has connected --
   * and a transcript that cannot be asked for is still a transcript.
   */
  attach(workspace: Workspace, pathOf: (entry: string) => string) {
    this.#workspace = workspace;
    this.#pathOf = pathOf;
    this.#unwatch?.();
    this.#unwatch = workspace.watch(() => this.#namePaths());
    void this.reload();
  }

  /**
   * The most recent turns, replacing whatever is shown.
   *
   * TRIED MORE THAN ONCE. This runs as the workspace is opening, alongside
   * everything else a page does on load, and one read losing that race left
   * the panel empty with nothing to say and nothing that would ask again.
   * Whatever is still wrong after a few goes is reported, and `failure` is
   * what the panel offers a retry from.
   */
  async reload() {
    const workspace = this.#workspace;
    if (workspace === undefined || this.isReading) return;
    this.isReading = true;
    this.failure = undefined;
    try {
      for (let attempt = 0; ; attempt += 1) {
        try {
          const page = await workspace.tutor.transcript({ limit: PAGE });
          if (this.#isDisposed) return;
          this.turns = this.#buildTurns(page.turns);
          this.more = page.more;
          this.#oldest = page.turns.at(-1)?.at.accepted_at ?? undefined;
          return;
        } catch (reason) {
          if (this.#isDisposed) return;
          if (attempt >= TRIES - 1) {
            this.failure =
              reason instanceof Error ? reason.message : String(reason);
            return;
          }
          await new Promise((carry) =>
            setTimeout(carry, BACKOFF_MS * (attempt + 1)),
          );
          if (this.#isDisposed) return;
        }
      }
    } finally {
      this.isReading = false;
    }
  }

  /** One page further back. What scrolling to the top asks for. */
  async loadEarlier() {
    const workspace = this.#workspace;
    if (workspace === undefined || this.isReading || !this.more) return;
    this.isReading = true;
    try {
      const page = await workspace.tutor.transcript({
        before: this.#oldest,
        limit: PAGE,
      });
      if (this.#isDisposed) return;
      this.turns = [...this.#buildTurns(page.turns), ...this.turns];
      this.more = page.more;
      this.#oldest = page.turns.at(-1)?.at.accepted_at ?? this.#oldest;
    } catch (reason) {
      /** Leave what is already shown, and say why there is no more of it. */
      this.failure = reason instanceof Error ? reason.message : String(reason);
    } finally {
      this.isReading = false;
    }
  }

  /**
   * Ask, and show the answer as it is written.
   *
   * The question appears immediately and is never taken back: it was asked,
   * the server has it, and a panel that hid it again on a slow answer would be
   * lying about what happened.
   *
   * Does nothing for blank text, before {@link attach}, or while another
   * question is in flight. Never rejects: a failure is shown on the answer
   * (`Turn.failure`). Tool calls the answer makes in the browser are carried
   * out as they arrive (`tools.ts`), against the files on this question's
   * screen; every question is offered tools.
   */
  async ask(text: string, question: QuestionContext) {
    const trimmedText = text.trim();
    const workspace = this.#workspace;
    if (trimmedText === "" || this.status !== "ready" || workspace === undefined)
      return;

    const { filesOnScreen, focusedPath, backgroundTabPaths = [] } = question;
    /** What this question's board and document tools resolve `file_path` against. */
    const screen = buildQuestionScreen(filesOnScreen, focusedPath);
    const screenPaths = [...new Set(filesOnScreen.map((one) => one.path))];
    this.status = "submitted";
    const pendingId = `asking-${this.turns.length}`;
    this.turns = [...this.turns, { id: pendingId, from: "user", text: trimmedText, screenPaths }];

    try {
      const { message_id: messageId, token, sent } = await workspace.tutor.ask({
        ...(question.messageId === undefined ? {} : { message_id: question.messageId }),
        text: trimmedText,
        /**
         * Which model answers this one, when the caller has an opinion.
         *
         * Passed per question rather than held on this object, so a host that
         * changes the setting has it apply to the NEXT question and not
         * retroactively to a conversation already half answered by something
         * else. `null` is the server's "you choose", which is what it did
         * before anybody could say.
         */
        model: question.model ?? null,
        /**
         * How hard that model should think about this one.
         *
         * A LEVEL THE MODEL ACTUALLY HAS, always. The panel draws its control
         * from what the server said this model offers, so what arrives here
         * is supported by construction -- and a level from a configuration
         * has already been moved to the nearest supported one before it ever
         * reached the control. The server refuses anything else outright, so
         * an unsupported level is a bug rather than a slower answer.
         */
        thinking_level: question.thinking ?? null,
        /**
         * What goes with this question but not ahead of the conversation --
         * the problem, an open page. Kept out of the system prompt so that it
         * reads the same every time, which is what lets a provider cache it.
         */
        context: question.context ?? null,
        workspace_snapshot_id: question.workspaceSnapshotId ?? null,
        files_on_screen: filesOnScreen,
        ...(focusedPath ? { focused_path: focusedPath } : {}),
        ...(backgroundTabPaths.length ? { background_tab_paths: backgroundTabPaths.slice(0, 100) } : {}),
      });
      if (this.#isDisposed) return;
      this.#rename(pendingId, `${messageId}:asked`, sent ?? undefined);
      await this.#hear(workspace, token, messageId, screen);
    } catch (reason) {
      if (this.#isDisposed) return;
      this.#showAnswer(
        "asking",
        "",
        reason instanceof Error ? reason.message : String(reason),
      );
    } finally {
      if (!this.#isDisposed) this.status = "ready";
    }
  }

  /**
   * The person applied (and it worked), or dismissed, a change the tutor
   * offered as a card in the answer `turn`, the tool call `call`.
   *
   * KEPT TWICE. Here, on the part, so the card is drawn as it was left if it
   * is drawn again; and on the server, against the question, so a reload
   * reads it back with the transcript (`Turn.choices`). A card may be
   * pressed while its answer is still arriving, and the server keeps it all
   * the same.
   *
   * Never rejects. A choice the server could not keep leaves the card as it
   * is on this page, and offers the change again after a reload.
   */
  async recordChoice(turn: string, call: string, choice: Choice) {
    this.turns = this.turns.map((one) =>
      one.id === turn && one.parts ? { ...one, parts: applyChoices(one.parts, { [call]: choice }) } : one,
    );
    const workspace = this.#workspace;
    const messageId = turn.endsWith(ANSWER_SUFFIX) ? turn.slice(0, -ANSWER_SUFFIX.length) : undefined;
    if (workspace === undefined || messageId === undefined) return;
    await workspace.tutor.submitCardChoice({ message_id: messageId, call, choice }).catch(() => undefined);
  }

  /** The workspace this conversation is in, once attached. */
  get workspace(): Workspace | undefined {
    return this.#workspace;
  }

  /** Whether anything is waiting on a reply, which is what the loader shows. */
  get pending(): boolean {
    return this.status === "submitted";
  }

  /** Stop: nothing that arrives afterwards (a page, a delta, a failure) changes what is held. */
  dispose() {
    this.#unwatch?.();
    this.#isDisposed = true;
  }

  async #hear(workspace: Workspace, token: string, messageId: string, screen: QuestionScreen) {
    const id = `${messageId}${ANSWER_SUFFIX}`;
    let text = "";
    /** Undefined until the first tool: a plain answer stays a plain turn. */
    let parts: Part[] | undefined;
    const addText = (delta: string) => {
      if (!parts) return;
      const last = parts.at(-1);
      if (last?.type === "text")
        parts = [...parts.slice(0, -1), { ...last, text: last.text + delta }];
      else parts = [...parts, { type: "text", text: delta }];
    };
    for await (const event of workspace.tutor.hear(token)) {
      if (this.#isDisposed) return;
      if (event.type === "delta") {
        this.status = "streaming";
        text += event.delta;
        addText(event.delta);
        this.#showAnswer(id, text, undefined, parts);
        continue;
      }
      if (event.type === "tool" && event.tool) {
        const tool = event.tool as {
          id: string;
          name: string;
          input: Record<string, any>;
          client?: boolean;
        };
        parts = [
          ...(parts ?? (text ? [{ type: "text" as const, text }] : [])),
          { type: "tool", id: tool.id, name: tool.name, input: tool.input },
        ];
        this.status = "streaming";
        this.#showAnswer(id, text, undefined, parts);
        if (tool.client)
          // Not awaited: the stream stays open (and quiet) until the result
          // is posted, because the server is waiting for it.
          void carryOut(workspace, tool.name, tool.input, screen).then((answer) =>
            workspace.tutor
              .submitToolAnswer(token, tool.id, answer)
              .catch(() => undefined),
          );
        continue;
      }
      if (event.type === "tool_result" && event.tool && parts) {
        const result = event.tool as ToolAnswer & { id: string };
        parts = parts.map((part) =>
          part.type === "tool" && part.id === result.id
            ? { ...part, result }
            : part,
        );
        this.#showAnswer(id, text, undefined, parts);
        continue;
      }
      if (event.type === "end")
        this.#showAnswer(id, event.text, event.failure ?? undefined, parts);
    }
  }

  #showAnswer(
    id: string,
    text: string,
    failure: string | undefined,
    parts?: Part[],
  ) {
    const at = this.turns.findIndex((turn) => turn.id === id);
    /** A card pressed while the answer is still arriving stays pressed as the rest of it comes. */
    const choices = at === -1 ? {} : readChoices(this.turns[at].parts);
    const turn: Turn = {
      id,
      from: "assistant",
      text,
      screenPaths: [],
      ...(failure ? { failure } : {}),
      ...(parts ? { parts: applyChoices(parts, choices) } : {}),
    };
    this.turns =
      at === -1
        ? [...this.turns, turn]
        : this.turns.map((existing, i) => (i === at ? turn : existing));
  }

  /**
   * Each question read back has its files named again. A transcript can be
   * read before the workspace knows every file, and a file not yet known is
   * named by its entry; a file moved since is named where it is now.
   */
  #namePaths() {
    let changed = false;
    const turns = this.turns.map((turn) => {
      if (!turn.screenEntries) return turn;
      const screenPaths = turn.screenEntries.map(this.#pathOf);
      if (screenPaths.every((path, i) => path === turn.screenPaths[i])) return turn;
      changed = true;
      return { ...turn, screenPaths };
    });
    if (changed) this.turns = turns;
  }

  /** The question `from` is now `to`, and went with `sent` when the server said so. */
  #rename(from: string, to: string, sent?: Turn["sent"]) {
    this.turns = this.turns.map((turn) =>
      turn.id === from ? { ...turn, id: to, ...(sent ? { sent } : {}) } : turn,
    );
  }

  #buildTurns(exchanges: TurnRecord[]): Turn[] {
    /** Newest first on the wire, oldest first on screen. */
    return [...exchanges].reverse().flatMap((one) => splitTurn(one, this.#pathOf));
  }
}
