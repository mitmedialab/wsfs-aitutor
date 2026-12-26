<!--
  @component
  The assistant panel: what has been said, and the box that says the next
  thing.

  It is handed the files rather than asking for them, so what a question
  carries is decided by whoever knows what is on screen -- and so this can
  be looked at, in a test, with any set of files at all.

  WHAT IT SAYS BEFORE THE FIRST QUESTION is handed in too (`chat`): the
  course's and the activity's settings say it (`chat_title` and the rest,
  `backend/routes/tutor_settings.py`), and the workspace's load carries it.
-->
<script lang="ts" module>
  /** What the chat says before anything is asked: its title, the line under it, and the empty box's hint. */
  export type ChatText = { title: string; description: string; placeholder: string };

  /**
   * The server's own defaults (`CHAT_TITLE` and the rest in
   * `backend/database/models/course.py`), for a host that asked no server.
   * The workspace page always has the server's words, defaults or not.
   */
  export const CHAT_TEXT: ChatText = {
    title: "Ask the tutor",
    description: "It can read your files in this activity.",
    placeholder: "Ask a question…",
  };
</script>

<script lang="ts">
  import { untrack } from "svelte";
  import MessagesSquare from "@lucide/svelte/icons/messages-square";
  import {
    Conversation as Transcript,
    ConversationContent,
    ConversationEmptyState,
    ConversationScrollButton,
  } from "../components/ai-elements/conversation";
  import { Loader } from "../components/ai-elements/loader";
  import {
    Message,
    MessageContent,
    MessageResponse,
  } from "../components/ai-elements/message";
  import {
    PromptInput,
    PromptInputBody,
    PromptInputHeader,
    PromptInputSubmit,
    PromptInputTextarea,
    PromptInputToolbar,
    PromptInputTools,
    type PromptInputMessage,
  } from "../components/ai-elements/prompt-input";
  //import { Suggestion, Suggestions } from "../components/ai-elements/suggestion";
  import PanelHeading from "../workspace/shell/PanelHeading.svelte";
  import TextSizeSlider from "../workspace/shell/TextSizeSlider.svelte";
  import FilesOnScreen from "./FilesOnScreen.svelte";
  import ConsentToggle from "./ConsentToggle.svelte";
  import ToolPart from "./ToolPart.svelte";
  import ThinkingSlider from "./ThinkingSlider.svelte";
  import type { Conversation } from "./conversation.svelte";
  import type { ThinkingLevels } from "./thinking.svelte";
  import type { Id } from "../wsfs/contract";
  import type Self from "./Assistant.svelte";
  import type { Test } from "../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./Assistant.harness";
  import { Button } from "../components/ui/button";
  import { TextSize } from "../workspace/textsize.svelte";

  let {
    conversation,
    filesOnScreen,
    thinking,
    oninput,
    onAsk,
    textSize = new TextSize("assistant"),
    chat = CHAT_TEXT,
  }: {
    /** The transcript shown, and where a question asked here goes. */
    conversation: Conversation;
    /** The files on screen that go with the next question, and how many runs with each. */
    filesOnScreen: { entry: Id; path: string; executions: number }[];
    /**
     * How hard the tutor is asked to think, and what this model allows.
     *
     * Optional, and absent draws no control -- so this panel is still
     * something a test, or any other host, can put on a page without having
     * asked a server what its models offer.
     */
    thinking?: ThinkingLevels;
    /** Each keystroke in the question box, as the textarea's `input` event. */
    oninput?: (input: Event) => void;
    /**
     * Called with the question's text when it is sent. The panel does not
     * ask itself: whoever knows what is on screen calls
     * {@link Conversation.ask} with it.
     */
    onAsk?: (text: string) => void;
    /**
     * How big this panel's text is.
     *
     * Handed in, because a workspace remembers one size for this panel and
     * the panel is drawn by whoever is holding that. Its own when nobody
     * says -- which is what makes this component something a test, or any
     * other host, can put on a page by itself.
     */
    textSize?: TextSize;
    /** What the chat says before anything is asked. `CHAT_TEXT` when nobody says. */
    chat?: ChatText;
  } = $props();

  /** Streamdown's shadcn base leaves lists unmarked. These are the markers. */
  const LISTS =
    "[&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:my-0.5";

  const openers = ["Explain this file", "Why did it fail?", "Write a test"];

  /** The names of files just put in the question box, which it can't carry. */
  let filesNotTaken = $state<string[]>([]);

  const ask = (text: string) => {
    filesNotTaken = [];
    onAsk?.(text);
  };

  const inWords = new Intl.ListFormat("en", { type: "conjunction" });

  /** What is in the question box. */
  let draft = $state("");

  /** A question the tutor would not take goes back in the box it was typed in, ahead of anything typed since. */
  $effect(() => {
    const refused = conversation.refused;
    if (refused === undefined) return;
    untrack(() => (draft = [refused.text, draft].filter((one) => one.trim() !== "").join("\n")));
  });

  /**
   * Asking for older turns when somebody scrolls to the top of them.
   *
   * A sentinel and an observer rather than a scroll handler, for the same
   * reason the version history uses one: it fires once when the top comes into
   * view instead of on every pixel of every scroll.
   */
  let earlierSentinel = $state<HTMLElement | undefined>(undefined);
  $effect(() => {
    const sentinel = earlierSentinel;
    if (sentinel === undefined || !conversation.more) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((one) => one.isIntersecting)) void conversation.loadEarlier();
    });
    observer.observe(sentinel);
    return () => observer.disconnect();
  });
</script>

<section
  class="bg-sidebar grid h-full min-h-0 w-full min-w-0 grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden"
  data-region="assistant"
  data-text-scale
  style:--wsfs-text-scale={textSize.scale}
>
  <PanelHeading label="Assistant" icon={MessagesSquare}>
    {#snippet controls()}
      <ConsentToggle />
      <TextSizeSlider size={textSize} label="Assistant text size" />
    {/snippet}
  </PanelHeading>

  <Transcript class="min-h-0 min-w-0">
    <ConversationContent class="gap-6 p-3">
      {#if conversation.failure}
        <!--
          An unreadable transcript must not look like an empty one. What is on
          the server is still there; this says so, and offers to go again.
        -->
        <div
          class="border-destructive/30 bg-destructive/10 flex items-center justify-between gap-3 rounded-md border px-3 py-2"
          data-region="transcript-failed"
        >
          <p class="text-destructive min-w-0 text-xs">
            Your earlier conversation could not be loaded. It has not been
            lost — {conversation.failure}
          </p>
          <Button
            variant="outline"
            size="sm"
            class="shrink-0"
            data-region="transcript-retry"
            disabled={conversation.isReading}
            onclick={() => conversation.reload()}
          >
            {conversation.isReading ? "Trying…" : "Try again"}
          </Button>
        </div>
      {/if}
      {#if conversation.more}
        <!-- Seeing this is asking for the page before it; the button is for
             a browser that never fires the observer, and for somebody who
             would rather click than scroll. -->
        <div bind:this={earlierSentinel} class="flex justify-center">
          <Button
            variant="outline"
            size="sm"
            data-region="earlier"
            disabled={conversation.isReading}
            onclick={() => conversation.loadEarlier()}
          >
            {conversation.isReading ? "Loading…" : "Earlier questions"}
          </Button>
        </div>
      {/if}
      {#each conversation.turns as turn, i (turn.id)}
        {@const canAskAgain = i === conversation.turns.length - 1 && conversation.status === "ready"}
        <Message from={turn.from} data-turn={turn.id} data-from={turn.from}>
          <!-- An answer with a graph or a figure in it takes the whole width
               (the bubble is otherwise only as wide as its text, which is no
               width at all while a graph is the first thing in it) and never
               shrinks: the bubble hides its overflow, and in a conversation
               taller than the panel the column would squeeze it, cutting the
               bottom off a graph -- "Add to board" with it. -->
          <MessageContent class={turn.parts ? "w-full shrink-0" : ""}>
            {#if turn.parts}
              <!-- An answer that used tools: its words and its tools, in order. -->
              {#each turn.parts as part, at (part.type === "tool" ? part.id : `text-${at}`)}
                {#if part.type === "text"}
                  <MessageResponse content={part.text} class={LISTS} />
                {:else}
                  <ToolPart
                    {part}
                    workspace={conversation.workspace}
                    recordChoice={(choice) => conversation.recordChoice(turn.id, part.id, choice)}
                    remake={() => conversation.remakeTool(turn.id, part.id)}
                  />
                {/if}
              {/each}
            {:else}
              <MessageResponse content={turn.text} class={LISTS} />
            {/if}
            {#if turn.failure}
              <p
                class="text-destructive mt-2 text-xs"
                data-region="answer-failed"
              >
                The tutor stopped before finishing: {turn.failure}
              </p>
            {:else if turn.cutShort}
              <p class="text-muted-foreground mt-2 text-xs" data-region="answer-cut-short" data-how={turn.cutShort}>
                {turn.cutShort === "stopped"
                  ? "You stopped the tutor here."
                  : "The tutor was cut off here: the server restarted."}
                <!-- The same words as a new question. Asking the old one again
                     (its id) would be answered with this: a question has one answer. -->
                {#if turn.cutShort === "interrupted" && canAskAgain}
                  <button
                    type="button"
                    class="text-foreground ml-1 underline underline-offset-2"
                    onclick={() => ask(conversation.turns.at(-2)?.text ?? "")}
                  >
                    Ask again
                  </button>
                {/if}
              </p>
            {/if}
          </MessageContent>
          <!-- What went with a question, once the server says: the files
               that were on screen and the tabs behind, what it was given
               marked, each opening to show exactly that. -->
          {#if turn.sent && (turn.sent.length > 0 || (turn.screen?.length ?? 0) > 0)}
            <div class="self-end">
              <FilesOnScreen
                files={(turn.screen ?? []).map(({ path, runs, editor, focused }) => ({
                  path,
                  executions: runs,
                  ...(editor ? { editor } : {}),
                  ...(focused ? { focused } : {}),
                }))}
                behind={turn.behind ?? []}
                sent={turn.sent}
                read={(one) => conversation.readSent(turn.id, one)}
              />
            </div>
          {/if}
        </Message>
      {:else}
        <ConversationEmptyState
          data-region="chat-empty"
          title={chat.title}
          description={chat.description}
        >
          {#snippet icon()}
            <MessagesSquare class="size-6" />
          {/snippet}
        </ConversationEmptyState>
      {/each}
      {#if conversation.pending}
        <Message from="assistant" data-region="pending">
          <MessageContent>
            <Loader />
          </MessageContent>
        </Message>
      {/if}
    </ConversationContent>
    <ConversationScrollButton />
  </Transcript>

  <div class="flex min-w-0 flex-col gap-2 border-t p-3">
    <!-- {#if conversation.turns.length === 0}
      <Suggestions>
        {#each openers as opener (opener)}
          <Suggestion suggestion={opener} onclick={ask} />
        {/each}
      </Suggestions>
    {/if} -->
    {#if conversation.refused}
      <p class="text-destructive text-xs" role="status" data-region="question-refused">
        {conversation.refused.sentence}
      </p>
    {/if}
    {#if filesNotTaken.length > 0}
      <p class="text-destructive text-xs wrap-anywhere" role="status" data-region="files-not-taken">
        A question can't carry files. Add {inWords.format(filesNotTaken)} to your files, and the tutor can read
        {filesNotTaken.length === 1 ? "it" : "them"} there.
      </p>
    {/if}
    <PromptInput
      onSubmit={(message: PromptInputMessage) => ask(message.text)}
      onFiles={(files) => (filesNotTaken = files.map(({ name }) => name))}
    >
      <PromptInputHeader class="border-b px-3 py-2">
        <FilesOnScreen files={filesOnScreen} />
      </PromptInputHeader>
      <PromptInputBody>
        <PromptInputTextarea bind:value={draft} placeholder={chat.placeholder} {oninput} />
      </PromptInputBody>
      <!--
        `flex-1 min-w-0` on the tools, because the toolbar lays its two
        children out with `justify-between` and would otherwise give the
        slider only the width its own contents asked for -- which for a range
        input is a browser default of about 130px, whatever room is going
        spare. The submit button keeps its natural size beside it.

        THE RULE IS THE SAME ONE THE HEADER DRAWS, and for the same reason:
        without it the three rows of the thinking control sit directly under
        the textarea inside one border, and read as part of the box somebody
        is typing in. A line says the settings are about the message rather
        than in it.

        ONLY WHEN THERE IS A CONTROL TO SEPARATE. A composer whose toolbar
        holds nothing but the send button has nothing to divide off, and
        drawing the rule anyway would change the look of every workspace that
        has no level to choose: its model has one or none, or its course offers
        only one. See `backend/routes/tutor_settings.py`.
      -->
      <PromptInputToolbar
        class="gap-2 px-2 pb-2 {thinking?.choosable ? 'mt-1 border-t pt-2' : ''}"
      >
        <PromptInputTools class="min-w-0 flex-1">
          {#if thinking}
            <ThinkingSlider {thinking} />
          {/if}
        </PromptInputTools>
        <PromptInputSubmit status={conversation.status} onStop={() => void conversation.stop()} />
      </PromptInputToolbar>
    </PromptInput>
  </div>
</section>

<!--
  A question the tutor would not take is not in the transcript: the panel says
  why, in the server's words, and what was typed is back in the box, ahead of
  anything typed since, to be sent again.
-->
{#snippet aQuestionPastALimitGoesBackInTheBox(
  Assistant: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const conversation = h.makeLimited()}
  <div bind:this={pocket.panel}>
    <Assistant {conversation} filesOnScreen={[]} onAsk={(text) => void conversation.ask(text, { filesOnScreen: [] })} />
  </div>
  {test(async ({ expect }) => {
    h.type(pocket.panel, "why?");
    h.press(pocket.panel, "Submit");
    await h.sleep(20);
    expect(h.describe(pocket.panel)).toMatchObject({ turns: [], box: "why?", refused: "Ask again in 10 minutes." });
    h.press(pocket.panel, "Submit");
    await h.sleep(20);
    expect(h.describe(pocket.panel)).toMatchObject({ turns: ["why?", "Because."], box: "", refused: null });
  })}
{/snippet}

<!--
  A question carries words only. A file dropped on the box, or a picture
  pasted, is not taken in silence: the panel says where the tutor can read it.
  The browser never gets the drop, which would open the file in place of the
  app. Text that was copied with a picture of itself is pasted as text.
-->
{#snippet aFilePutInTheBoxIsToldWhereToGo(
  Assistant: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const conversation = h.makeLimited()}
  <div bind:this={pocket.panel}><Assistant {conversation} filesOnScreen={[]} /></div>
  {test(async ({ expect }) => {
    expect(h.paste(pocket.panel, ["image.png"], "a\tb")).toBe(false);
    await h.sleep(10);
    expect(h.describe(pocket.panel).files).toBe(null);

    expect(h.drop(pocket.panel, ["cat.png", "data.csv"])).toBe(true);
    await h.sleep(10);
    expect(h.describe(pocket.panel).files).toBe(
      "A question can't carry files. Add cat.png and data.csv to your files, and the tutor can read them there.",
    );

    h.type(pocket.panel, "what is this?");
    h.press(pocket.panel, "Submit");
    await h.sleep(20);
    expect(h.describe(pocket.panel)).toMatchObject({ files: null, box: "" });

    expect(h.paste(pocket.panel, ["image.png"])).toBe(true);
    await h.sleep(10);
    expect(h.describe(pocket.panel).files).toBe(
      "A question can't carry files. Add image.png to your files, and the tutor can read it there.",
    );
  })}
{/snippet}

<!--
  Stop ends the answer on the server, and wherever it is being heard: the
  tab that asked, and one opened since, which hears the answer from its
  beginning and carries out none of its tools. What is typed meanwhile, Enter
  and all, stays in the box.
-->
{#snippet stopEndsTheAnswerInEveryTab(
  Assistant: typeof Self,
  pocket: { asker: HTMLElement; other: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const { asker, openAnother, stops, toolAnswers } = h.makeStoppable()}
  {@const other = openAnother()}
  <div bind:this={pocket.asker}>
    <Assistant conversation={asker} filesOnScreen={[]} onAsk={(text) => void asker.ask(text, { filesOnScreen: [] })} />
  </div>
  <div bind:this={pocket.other}><Assistant conversation={other} filesOnScreen={[]} /></div>
  {test(async ({ expect }) => {
    h.type(pocket.asker, "why?");
    h.press(pocket.asker, "Submit");
    await h.sleep(50);
    for (const panel of [pocket.asker, pocket.other])
      expect(h.describe(panel)).toMatchObject({ button: "Stop", box: "", turns: ["why?", expect.stringMatching(/^Half/)] });
    expect(toolAnswers).toEqual(["c1"]);

    h.type(pocket.asker, "and then?");
    h.enter(pocket.asker);
    await h.sleep(10);
    expect(h.describe(pocket.asker)).toMatchObject({ button: "Stop", box: "and then?" });

    h.press(pocket.other, "Stop");
    await h.sleep(50);
    expect(stops).toEqual(["M-1"]);
    for (const panel of [pocket.asker, pocket.other]) {
      expect(h.describe(panel).button).toBe("Submit");
      expect(panel.querySelector('[data-how="stopped"]')?.textContent?.trim()).toBe("You stopped the tutor here.");
      expect(panel.querySelector('[data-region="answer-failed"]')).toBe(null);
    }
    expect(h.describe(pocket.asker).box).toBe("and then?");
  })}
{/snippet}

<!--
  An answer whose connection is lost is found again: heard from its beginning
  while it is still being given, its tools not carried out a second time, and
  read back when the server went away in the middle of it. Then it can be asked
  again, as a new question.
-->
{#snippet anAnswerThatWasCutOffSaysSoAndMayBeAskedAgain(
  Assistant: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const { conversation, submitted, questions, ask } = h.makeDropping()}
  <div bind:this={pocket.panel}><Assistant {conversation} filesOnScreen={[]} onAsk={ask} /></div>
  {test(async ({ expect }) => {
    h.type(pocket.panel, "why?");
    h.press(pocket.panel, "Submit");
    await h.sleep(200);
    expect(h.describe(pocket.panel)).toMatchObject({ button: "Stop" });
    await h.sleep(1500);
    expect(h.describe(pocket.panel)).toMatchObject({ button: "Submit", turns: ["why?", expect.stringMatching(/^Half an /)] });
    const [told, ...more] = submitted;
    expect(more).toEqual([told]);
    expect(pocket.panel.querySelector('[data-region="answer-failed"]')).toBe(null);
    const note = pocket.panel.querySelector('[data-how="interrupted"]')!;
    expect(note.textContent).toContain("The tutor was cut off here: the server restarted.");
    note.querySelector("button")!.click();
    expect(questions).toEqual(["why?", "why?"]);
  })}
{/snippet}
