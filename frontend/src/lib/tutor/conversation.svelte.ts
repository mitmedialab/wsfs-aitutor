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
import { Refusal, type ScreenFile, type SentRead, type Turn as TurnRecord, type Workspace } from "../wsfs/";
import { buildQuestionScreen, type QuestionScreen } from "./screen-files";
import { fitAnswer } from "./fit-answer";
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

/** How an answer ended that neither finished nor failed (`CutShort` in `backend/llms/tutor/contract.py`). */
export type CutShort = NonNullable<TurnRecord["cut_short"]>;

/** A file that was in front of the person with a question. */
export type Shown = {
  /** Its entry, when known: what names it again as the workspace learns its files, or after a move. */
  entry?: string;
  path: string;
  /** The editor that showed it (`code`, `board`, a document's format); absent for a tab behind. */
  editor?: string;
  /** Whether it was the one in focus: the panel last worked in. */
  focused?: boolean;
  /** How many of its runs the terminal showed. */
  runs: number;
};

/** One read that went with a question before the tutor saw it (`Turn.sent`), and its file's path. */
export type Sent = SentRead & { path: string };

/**
 * What one of those reads gave the tutor, made again at the question's
 * snapshot (`Conversation.readSent`): its text, and its pictures as URLs
 * this page can show.
 */
export type Reading = { ok: boolean; text: string; pictures: string[] };

/**
 * One bubble in the panel: a question, or its answer. A question and its
 * answer are one turn on the server and two here.
 */
export type Turn = {
  /**
   * `<message_id>:asked` or `<message_id>:answered`. A question still on
   * its way is `asking-<n>` until the server names it, and why one could
   * not be asked is `asking-<n>-failed`.
   */
  id: string;
  from: "user" | "assistant";
  /** The question, or the answer so far: markdown. */
  text: string;
  /** The files on screen with it, each once. Only ever set on a question. */
  screen?: Shown[];
  /** The files open in tabs behind those: named to the tutor, never shown. Only on a question. */
  behind?: Shown[];
  /**
   * What went with it before the tutor saw it -- a file's text, a picture, a
   * run's output (`Turn.sent`) -- once the server says. Only ever set on a
   * question; absent when it kept none.
   */
  sent?: Sent[];
  /** Why an answer went wrong, so the panel can say so. */
  failure?: string;
  /** Set on one that neither finished nor failed: stopped by the person, or cut off by the server going away. */
  cutShort?: CutShort;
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

/** A question the server would not take: what was asked, and why not, in the server's words. */
export type Refused = { text: string; sentence: string };

const PAGE = 10;

/** The end of an answer's turn id: `<message_id>:answered`. */
const ANSWER_SUFFIX = ":answered";
/** The end of a question's: `<message_id>:asked`. */
const QUESTION_SUFFIX = ":asked";

/** How many goes a transcript read gets before the panel says it failed. */
const TRIES = 3;
const BACKOFF_MS = 400;

/**
 * How long to wait before each look for an answer whose connection was lost.
 * A minute in all: a server that is being replaced is back within it.
 */
const PICK_UP_MS = [500, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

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
  const turns: Turn[] = [
    {
      id: `${exchange.message_id}${QUESTION_SUFFIX}`,
      from: "user",
      text: exchange.text,
      screen: (exchange.files_on_screen ?? []).map((one) => ({
        entry: one.entry,
        path: paths(one.entry),
        ...(one.editor ? { editor: one.editor } : {}),
        ...(one.focused ? { focused: true } : {}),
        runs: one.executions?.length ?? 0,
      })),
      behind: (exchange.tabs_behind ?? []).map((entry) => ({ entry, path: paths(entry), runs: 0 })),
      ...(exchange.sent ? { sent: exchange.sent.map((one) => ({ ...one, path: paths(one.entry) })) } : {}),
    },
  ];
  if (exchange.answer || exchange.failure || exchange.cut_short)
    turns.push({
      id: `${exchange.message_id}${ANSWER_SUFFIX}`,
      from: "assistant",
      text: exchange.answer ?? "",
      ...(exchange.failure ? { failure: exchange.failure } : {}),
      ...(exchange.cut_short ? { cutShort: exchange.cut_short } : {}),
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

  /**
   * The last question, when the tutor would not take it: its asker is past a
   * limit (`backend/llms/tutor/limits.py`). NOT A TURN, because the server
   * wrote nothing: the panel says why, and puts what was typed back in the
   * box. Until the next question.
   */
  refused = $state<Refused | undefined>(undefined);

  /** The question being answered, once the server has it: what `stop` stops. */
  #answering: string | undefined;
  /** Stop was pressed. Before the server has the question, there is nothing yet to stop. */
  #isStopping = false;

  #workspace: Workspace | undefined;
  #pathOf: (entry: string) => string = (entry) => entry;
  #oldest: string | undefined;
  #isDisposed = false;
  #unwatch: (() => void) | undefined;
  /** What each read that went with a question gave, once asked for: by question and read. */
  #readings = new Map<string, Promise<Reading>>();
  /** What each of the tutor's reads kept by reference gave, once asked for: by answer and call. */
  #remade = new Map<string, Promise<ToolAnswer>>();
  /** What each tool carried out here answered: by question and call. An answer heard again asks for its tools again. */
  #carriedOut = new Map<string, Promise<ToolAnswer>>();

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
          void this.#rejoin(workspace, page.turns);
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
   * The question appears immediately and is never taken back once the server
   * has it: a panel that hid it again on a slow answer would be lying about
   * what happened. One the server would not take at all is (`refused`).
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
    const shown = [...new Map(filesOnScreen.map((one) => [one.path, one])).values()].map(
      (one): Shown => ({
        entry: one.entry,
        path: one.path,
        editor: one.editor.kind,
        ...(one.path === focusedPath ? { focused: true } : {}),
        runs: one.editor.execution_ids?.length ?? 0,
      }),
    );
    const behind = backgroundTabPaths.map((path): Shown => ({ path, runs: 0 }));
    /** A file that went is named as it was on screen, else as the workspace names it. */
    const pathOf = (entry: string) => filesOnScreen.find((one) => one.entry === entry)?.path ?? this.#pathOf(entry);
    this.status = "submitted";
    this.refused = undefined;
    /** A stop pressed on a question that never reached the server is not for this one. */
    this.#isStopping = false;
    const pendingId = `asking-${this.turns.length}`;
    this.turns = [...this.turns, { id: pendingId, from: "user", text: trimmedText, screen: shown, behind }];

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
      this.#rename(
        pendingId,
        `${messageId}${QUESTION_SUFFIX}`,
        sent?.map((one) => ({ ...one, path: pathOf(one.entry) })),
      );
      await this.#follow(workspace, token, messageId, screen);
    } catch (reason) {
      if (this.#isDisposed) return;
      if (reason instanceof Refusal && reason.sentence !== undefined) {
        this.turns = this.turns.filter((turn) => turn.id !== pendingId);
        this.refused = { text: trimmedText, sentence: reason.sentence };
        return;
      }
      this.#showAnswer(
        `${pendingId}-failed`,
        "",
        reason instanceof Error ? reason.message : String(reason),
      );
    } finally {
      if (!this.#isDisposed) this.status = "ready";
    }
  }

  /**
   * Stop the answer being given: the tutor says no more, and what it has said
   * stays, marked (`Turn.cutShort`), here and wherever else it is being heard.
   *
   * Does nothing while no question is in flight. Never rejects: a stop that
   * could not be said leaves the answer coming, and may be pressed again.
   */
  async stop() {
    if (this.status === "ready") return;
    this.#isStopping = true;
    if (this.#answering === undefined) return;
    await this.#workspace?.tutor.stop(this.#answering).catch(() => (this.#isStopping = false));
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

  /**
   * What one read that went with the question `turn` gave the tutor, made
   * again at the snapshot it was asked at: the text, the picture or the
   * run's output exactly as the tutor was given it. Asked for once per read,
   * and kept.
   *
   * Never rejects: a read that cannot be made again says why, in `text`.
   */
  readSent(turn: string, read: SentRead): Promise<Reading> {
    const workspace = this.#workspace;
    const messageId = turn.endsWith(QUESTION_SUFFIX) ? turn.slice(0, -QUESTION_SUFFIX.length) : undefined;
    if (workspace === undefined || messageId === undefined)
      return Promise.resolve({ ok: false, text: "This question is not on the server yet.", pictures: [] });
    const key = JSON.stringify([messageId, read.entry, read.execution ?? null, Boolean(read.picture)]);
    const known = this.#readings.get(key);
    if (known) return known;
    const reading = (async (): Promise<Reading> => {
      try {
        const answer = await workspace.tutor.readSent(messageId, {
          entry: read.entry,
          ...(read.execution ? { execution: read.execution } : {}),
          picture: Boolean(read.picture),
        });
        const pictures = await Promise.all(
          (answer.images ?? []).map(async (digest) => URL.createObjectURL(await workspace.assets.get(digest))),
        );
        return { ok: answer.ok ?? true, text: answer.text ?? "", pictures };
      } catch (reason) {
        this.#readings.delete(key);
        return { ok: false, text: `Could not read it again: ${reason instanceof Error ? reason.message : String(reason)}`, pictures: [] };
      }
    })();
    this.#readings.set(key, reading);
    return reading;
  }

  /**
   * The whole of what one of the tutor's own reads gave it, in the answer
   * `turn`, the call `call`. A read of a file or a run is kept by reference
   * (`backend/llms/tutor/kept.py`): a transcript read back says only what it
   * was of, and this makes the rest again. Asked for once, and kept.
   *
   * Never rejects: a read that cannot be made again says why, in `text`.
   */
  remakeTool(turn: string, call: string): Promise<ToolAnswer> {
    const workspace = this.#workspace;
    const messageId = turn.endsWith(ANSWER_SUFFIX) ? turn.slice(0, -ANSWER_SUFFIX.length) : undefined;
    if (workspace === undefined || messageId === undefined)
      return Promise.resolve({ ok: false, text: "This answer is not on the server yet.", images: [] });
    const key = JSON.stringify([messageId, call]);
    const known = this.#remade.get(key);
    if (known) return known;
    const remade = workspace.tutor.readTool(messageId, call).then(
      (answer): ToolAnswer => ({ ok: answer.ok ?? true, text: answer.text ?? "", images: answer.images ?? [], data: answer.data ?? null }),
      (reason): ToolAnswer => {
        this.#remade.delete(key);
        return { ok: false, text: `Could not read it again: ${reason instanceof Error ? reason.message : String(reason)}`, images: [] };
      },
    );
    this.#remade.set(key, remade);
    return remade;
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

  /**
   * Hear an answer to its end, as the one question in flight, however often
   * the connection is lost on the way. Never rejects: one that cannot be
   * found again says why, where its words end.
   */
  async #follow(workspace: Workspace, token: string, messageId: string, screen?: QuestionScreen) {
    this.#answering = messageId;
    try {
      if (this.#isStopping) void this.stop();
      for (let at: string | undefined = token; at !== undefined; ) {
        let lost: unknown = new Error("The connection to the tutor was lost.");
        try {
          if (await this.#hear(workspace, at, messageId, screen)) return;
        } catch (reason) {
          lost = reason;
        }
        at = await this.#pickUp(workspace, messageId, lost);
      }
    } catch (reason) {
      if (this.#isDisposed) return;
      const id = `${messageId}${ANSWER_SUFFIX}`;
      const heard = this.turns.find((turn) => turn.id === id);
      this.#showAnswer(id, heard?.text ?? "", reason instanceof Error ? reason.message : String(reason), heard?.parts);
    } finally {
      this.#answering = undefined;
      this.#isStopping = false;
    }
  }

  /**
   * The connection an answer was being heard on was lost: the network's, or
   * the server went away. The transcript says what became of it. Still being
   * given: this is the token to hear it with, from its beginning. Over: it is
   * shown as it is written down, and there is nothing more to hear.
   *
   * Rejects with `lost`, what the connection said, when nothing is found.
   */
  async #pickUp(workspace: Workspace, messageId: string, lost: unknown): Promise<string | undefined> {
    for (const wait of PICK_UP_MS) {
      await new Promise((carry) => setTimeout(carry, wait));
      if (this.#isDisposed) return undefined;
      const page = await workspace.tutor.transcript({ limit: PAGE }).catch(() => undefined);
      const exchange = page?.turns.find((one) => one.message_id === messageId);
      if (exchange?.token) return exchange.token;
      const answer = exchange && splitTurn(exchange, this.#pathOf)[1];
      if (answer === undefined) continue;
      this.#show(answer);
      return undefined;
    }
    throw lost;
  }

  /**
   * An answer still being given when the transcript was read is heard from
   * its beginning: this page was loaded in the middle of it, or is another
   * tab.
   */
  async #rejoin(workspace: Workspace, exchanges: TurnRecord[]) {
    const exchange = exchanges.find((one) => one.token);
    if (!exchange?.token || this.status !== "ready") return;
    this.status = "submitted";
    try {
      await this.#follow(workspace, exchange.token, exchange.message_id);
    } finally {
      if (!this.#isDisposed) this.status = "ready";
    }
  }

  /**
   * `screen` is what this question's board and document tools are carried out
   * against. Without it, none is: only the page that asked does what the tutor
   * asks of the browser, or two tabs would each do it.
   *
   * Whether there is no more to hear: not when the stream stopped short of
   * the answer's end, or it rejects.
   */
  async #hear(workspace: Workspace, token: string, messageId: string, screen?: QuestionScreen): Promise<boolean> {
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
      if (this.#isDisposed) return true;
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
        if (tool.client && screen) {
          // Once, however often the answer is heard. What came of it is said
          // each time: the last time may not have arrived.
          const key = JSON.stringify([messageId, tool.id]);
          const carriedOut = this.#carriedOut.get(key) ?? carryOut(workspace, tool.name, tool.input, screen);
          this.#carriedOut.set(key, carriedOut);
          // Not awaited: the stream stays open (and quiet) until the result
          // is posted, because the server is waiting for it.
          void carriedOut.then((answer) =>
            workspace.tutor
              .submitToolAnswer(token, tool.id, fitAnswer(answer))
              .catch(() => undefined),
          );
        }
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
      if (event.type === "end") {
        this.#showAnswer(id, event.text, event.failure ?? undefined, parts, event.cut_short ?? undefined);
        return true;
      }
    }
    return false;
  }

  #showAnswer(
    id: string,
    text: string,
    failure: string | undefined,
    parts?: Part[],
    cutShort?: CutShort,
  ) {
    /** A card pressed while the answer is still arriving stays pressed as the rest of it comes. */
    const choices = readChoices(this.turns.find((turn) => turn.id === id)?.parts);
    this.#show({
      id,
      from: "assistant",
      text,
      ...(failure ? { failure } : {}),
      ...(cutShort ? { cutShort } : {}),
      ...(parts ? { parts: applyChoices(parts, choices) } : {}),
    });
  }

  /** `turn`, in the place of the one with its id, or last. */
  #show(turn: Turn) {
    const at = this.turns.findIndex((existing) => existing.id === turn.id);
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
    /** `files`, each named again, or `files` itself when none has moved. */
    const rename = <T extends { entry?: string; path: string }>(files: T[] | undefined): T[] | undefined => {
      if (!files) return files;
      const named = files.map((one) => (one.entry === undefined ? one : { ...one, path: this.#pathOf(one.entry) }));
      if (named.every((one, i) => one.path === files[i].path)) return files;
      changed = true;
      return named;
    };
    const turns = this.turns.map((turn) => {
      if (turn.from !== "user") return turn;
      const [screen, behind, sent] = [rename(turn.screen), rename(turn.behind), rename(turn.sent)];
      return screen === turn.screen && behind === turn.behind && sent === turn.sent
        ? turn
        : { ...turn, screen, behind, sent };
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

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `conversation.harness.ts`.
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { askAfterAStoppedFailure, failTwice } from "./conversation.harness";

declare namespace Conversation {
  /** each question that could not be asked keeps its own answer saying why */
  export type Failures = Expect<
    Invoke<typeof failTwice, []>,
    "=",
    { shown: ["first", "offline 1", "second", "offline 2"]; named: 4 }
  >;

  /** a stop is for the question it was pressed on: the next one is answered */
  export type StoppedFailure = Expect<Invoke<typeof askAfterAStoppedFailure, []>, "=", []>;
}
