<!--
  @component
  What the tutor is told is in front of the person with the next message,
  and -- under a question already asked -- what it was GIVEN before it said
  a word: every file on screen, side-by-side panels included, a whiteboard or
  a structured document as much as a text file; the runs the terminal
  showed; the tabs behind.

  TOLD, NOT SENT, unless it says so. The tutor gets each file's name, its
  size and where the person is in it (the lines in view, the cursor, a
  selection), or what a board or document holds and how much, and reads what
  it needs with its tools, as the files were when the question was asked
  (`llms/tutor/screen.py`). A tab behind is named and nothing more.

  UNDER A QUESTION ALREADY ASKED, given `sent`, it says which reads went
  with it (the prefill, `llms/tutor/prefill.py`): a file's text, a board's or
  a document's picture, what a run printed. Each is marked on its file, and
  the file opens to show exactly what the tutor was given, made again at the
  question's snapshot (`read`). A file that went from off the screen (a file
  the question names, say) is named after the rest. Whatever the tutor read
  for itself while answering is in the answer, one line per tool
  (`ToolPart.svelte`), each opening the same way.
-->
<script lang="ts">
  import EyeIcon from "@lucide/svelte/icons/eye";
  import FileTextIcon from "@lucide/svelte/icons/file-text";
  import ImageIcon from "@lucide/svelte/icons/image";
  import TerminalIcon from "@lucide/svelte/icons/square-terminal";
  import { Badge } from "../components/ui/badge";
  import * as Popover from "../components/ui/popover";
  import * as Tooltip from "../components/ui/tooltip";
  import { nameOf } from "../workspace/paths";
  import type { Reading, Sent } from "./conversation.svelte";
  import type Self from "./FilesOnScreen.svelte";
  import type { Test } from "../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./FilesOnScreen.harness";

  type File = {
    path: string;
    /** How many of its runs the terminal shows. */
    executions: number;
    /** The editor that shows it: `code`, `board`, a document's format. */
    editor?: string;
    /** The one in focus. */
    focused?: boolean;
  };

  let {
    files,
    behind = [],
    sent,
    read,
  }: {
    /** Each file on screen as the message goes. */
    files: File[];
    /** The files open in tabs behind those: named, never shown. */
    behind?: { path: string }[];
    /** For a question already asked: every read that went with it. */
    sent?: Sent[];
    /** What one of those reads gave the tutor. Without it, a file says what went but does not open. */
    read?: (one: Sent) => Promise<Reading>;
  } = $props();

  type Item = File & { where: "screen" | "behind" | "elsewhere"; reads: Sent[] };

  /** The files on screen, then any that went from off it, then the tabs behind that did not. */
  const items = $derived.by((): Item[] => {
    const readsOf = (path: string) => (sent ?? []).filter((one) => one.path === path);
    const onScreen = files.map((one): Item => ({ ...one, where: "screen", reads: readsOf(one.path) }));
    const named = new Set(files.map((one) => one.path));
    const tabs = new Set(behind.map((one) => one.path));
    const offScreen = [...new Set((sent ?? []).map((one) => one.path))]
      .filter((path) => !named.has(path))
      .map((path): Item => ({
        path,
        executions: 0,
        where: tabs.has(path) ? "behind" : "elsewhere",
        reads: readsOf(path),
      }));
    const quiet = behind
      .filter((one) => !named.has(one.path) && !offScreen.some((other) => other.path === one.path))
      .map((one): Item => ({ path: one.path, executions: 0, where: "behind", reads: [] }));
    return [...onScreen, ...offScreen, ...quiet];
  });

  /** What one read is, in a few words. */
  const kindOf = (one: Sent, editor: string | undefined) =>
    one.execution ? "run" : one.picture ? "picture" : !editor || editor === "code" ? "text" : "contents";

  const labels = {
    text: "its text",
    contents: "everything in it, as its editor showed it",
    picture: "a picture of it",
    run: "what a run printed",
  } as const;

  /** How `item` reached the tutor, for its tooltip or its heading. */
  const saying = ({ where, reads, editor, focused }: Item) => {
    const place =
      where === "behind"
        ? "a tab behind the ones on screen"
        : where === "elsewhere"
          ? "not on screen"
          : focused
            ? "on screen, in focus"
            : "on screen";
    if (reads.length === 0)
      return where === "behind" ? `${place}: named to the tutor, not shown` : `${place}: named to the tutor, not sent`;
    const kinds = [...new Set(reads.map((one) => labels[kindOf(one, editor)]))];
    return `${place}. Went with the question: ${kinds.join(", ")}`;
  };

  /** What each read gave, once asked for, by `keyOf`. */
  let readings = $state<Record<string, Reading | "reading">>({});
  const keyOf = (one: Sent) => `${one.entry}|${one.execution ?? ""}|${one.picture ? 1 : 0}`;
  const open = (item: Item) => {
    if (!read) return;
    for (const one of item.reads) {
      const key = keyOf(one);
      if (readings[key]) continue;
      readings = { ...readings, [key]: "reading" };
      void read(one).then((reading) => (readings = { ...readings, [key]: reading }));
    }
  };
</script>

{#snippet face(item: Item)}
  {@const kinds = new Set(item.reads.map((one) => kindOf(one, item.editor)))}
  {#if kinds.has("text") || kinds.has("contents")}
    <FileTextIcon class="size-3 shrink-0" aria-label="sent as text" />
  {/if}
  {#if kinds.has("picture")}
    <ImageIcon class="size-3 shrink-0" aria-label="sent as a picture" />
  {/if}
  {#if kinds.has("run")}
    <TerminalIcon class="size-3 shrink-0" aria-label="what a run printed was sent" />
  {/if}
  <span class="truncate">{nameOf(item.path)}</span>
  <!-- The runs the terminal shows go too: the tutor is told how the latest
       ended, and can read what they printed. -->
  {#if item.executions > 0}
    <span class="opacity-70" data-region="screen-file-runs">
      · {item.executions}
      {item.executions === 1 ? "run" : "runs"}
    </span>
  {/if}
{/snippet}

<div
  class="text-muted-foreground flex min-w-0 flex-wrap items-center gap-1 text-xs"
  data-region={sent ? "sent-files" : "files-on-screen"}
>
  <EyeIcon
    class="size-3.5 shrink-0"
    aria-label={sent ? "On screen with this question" : "On screen for the tutor"}
  />
  {#each items as item (item.path)}
    {@const kinds = [...new Set(item.reads.map((one) => kindOf(one, item.editor)))]}
    {@const look = `max-w-40 font-mono ${item.focused ? "ring-1 ring-foreground/30" : ""} ${
      item.where === "behind" || (sent && kinds.length === 0) ? "opacity-60" : ""
    } ${item.where === "behind" ? "border-dashed" : ""}`}
    {@const marks = {
      "data-path": item.path,
      "data-where": item.where,
      "data-focused": item.focused ? "" : undefined,
      "data-sent": sent ? kinds.map((kind) => (kind === "contents" ? "text" : kind)).join(" ") || undefined : undefined,
    }}
    {#if item.reads.length > 0}
      <Popover.Root onOpenChange={(isOpen) => isOpen && open(item)}>
        <Popover.Trigger>
          {#snippet child({ props })}
            <Badge
              {...props}
              {...marks}
              variant="secondary"
              class="{look} cursor-pointer"
              title="{item.path}: what went with the question"
            >
              {@render face(item)}
            </Badge>
          {/snippet}
        </Popover.Trigger>
        <Popover.Content
          side="top"
          class="flex max-h-[28rem] w-[min(32rem,90vw)] flex-col gap-2 overflow-y-auto p-3 text-xs"
          data-region="sent-reading"
          data-path={item.path}
        >
          <p>
            <span class="font-mono">{item.path}</span>
            <span class="text-muted-foreground">— {saying(item)}</span>
          </p>
          {#each item.reads as one (keyOf(one))}
            {@const reading = readings[keyOf(one)]}
            <section class="flex flex-col gap-1" data-read={kindOf(one, item.editor)}>
              <h4 class="text-muted-foreground font-medium">
                {labels[kindOf(one, item.editor)][0].toUpperCase() + labels[kindOf(one, item.editor)].slice(1)}, as the tutor was given it
              </h4>
              {#if !read}
                <p class="text-muted-foreground">Not shown here.</p>
              {:else if reading === undefined || reading === "reading"}
                <p class="text-muted-foreground">Reading it again…</p>
              {:else}
                {#each reading.pictures as url (url)}
                  <img src={url} alt="what the tutor was shown of {item.path}" class="w-full rounded border" />
                {/each}
                {#if reading.text}
                  <pre
                    class="bg-muted max-h-64 overflow-auto rounded p-2 font-mono text-[11px] leading-snug whitespace-pre-wrap {reading.ok ? '' : 'text-destructive'}"
                    data-region="sent-text">{reading.text}</pre>
                {/if}
              {/if}
            </section>
          {/each}
        </Popover.Content>
      </Popover.Root>
    {:else}
      <Tooltip.Provider delayDuration={200}>
        <Tooltip.Root>
          <Tooltip.Trigger>
            {#snippet child({ props })}
              <Badge {...props} {...marks} variant="secondary" class={look}>
                {@render face(item)}
              </Badge>
            {/snippet}
          </Tooltip.Trigger>
          <Tooltip.Content side="top" class="font-mono">
            <!-- One element: the tooltip lays its children out apart. -->
            <span>{item.path}<span class="font-sans">: {saying(item).replace(/^[^:]*: /, "")}</span></span>
          </Tooltip.Content>
        </Tooltip.Root>
      </Tooltip.Provider>
    {/if}
  {:else}
    <span data-region="no-files-on-screen">no files in view</span>
  {/each}
</div>

<!--
  Under a question already asked: which files went with it, and how. The one
  whose text went says so, the one too large to send is only named, dimmed;
  a run's output is marked on its file; a board whose picture went from a tab
  behind is named after the files on screen, and a tab behind that did not
  go is named last, dimmed.
-->
{#snippet marksWhatWent(
  FilesOnScreen: typeof Self,
  pocket: { el: HTMLDivElement },
  test: Test,
)}
  <div bind:this={pocket.el}>
    <FilesOnScreen
      files={[
        { path: "main.py", executions: 1, editor: "code", focused: true },
        { path: "large.py", executions: 0, editor: "code" },
      ]}
      behind={[{ path: "left.board" }, { path: "notes.md" }]}
      sent={[
        { entry: "E-main", path: "main.py", picture: false },
        { entry: "E-main", path: "main.py", execution: "X-1", picture: false },
        { entry: "E-left", path: "left.board", picture: true },
      ]}
    />
  </div>
  {test(({ expect }) => {
    const region = pocket.el.querySelector('[data-region="sent-files"]');
    expect(region).not.toBe(null);
    expect(pocket.el.querySelector('[data-region="files-on-screen"]')).toBe(null);
    const badges = [...pocket.el.querySelectorAll<HTMLElement>("[data-path]")];
    expect(badges.map((one) => [one.dataset.path, one.dataset.where, one.dataset.sent ?? null])).toEqual([
      ["main.py", "screen", "text run"],
      ["large.py", "screen", null],
      ["left.board", "behind", "picture"],
      ["notes.md", "behind", null],
    ]);
    expect(badges[0].dataset.focused).toBe("");
    expect(badges[0].querySelector('[aria-label="sent as text"]')).not.toBe(null);
    expect(badges[0].querySelector('[aria-label="what a run printed was sent"]')).not.toBe(null);
    expect(badges[1].classList.contains("opacity-60")).toBe(true);
    expect(badges[2].querySelector('[aria-label="sent as a picture"]')).not.toBe(null);
    expect(badges[3].classList.contains("opacity-60")).toBe(true);
  })}
{/snippet}

<!--
  A file that went opens to show exactly what the tutor was given: its text
  and what a run printed, each as it was read again.
-->
{#snippet opensToWhatWent(
  FilesOnScreen: typeof Self,
  pocket: { el: HTMLDivElement },
  test: Test,
)}
  {@const asked = [] as string[]}
  <div bind:this={pocket.el}>
    <FilesOnScreen
      files={[{ path: "main.py", executions: 1, editor: "code" }]}
      sent={[
        { entry: "E-main", path: "main.py", picture: false },
        { entry: "E-main", path: "main.py", execution: "X-1", picture: false },
      ]}
      read={async (one) => {
        asked.push(one.execution ?? "text");
        return {
          ok: true,
          text: one.execution ? "main.py raised an error. What it printed:\nZeroDivisionError" : "1\tprint(1 / 0)",
          pictures: [],
        };
      }}
    />
  </div>
  {test(async ({ expect }) => {
    pocket.el.querySelector<HTMLElement>('[data-path="main.py"]')?.click();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const shown = document.querySelector<HTMLElement>('[data-region="sent-reading"][data-path="main.py"]');
    expect(shown).not.toBe(null);
    const texts = [...(shown?.querySelectorAll('[data-region="sent-text"]') ?? [])].map((one) => one.textContent);
    expect(texts).toEqual(["1\tprint(1 / 0)", "main.py raised an error. What it printed:\nZeroDivisionError"]);
    expect(asked).toEqual(["text", "X-1"]);
  })}
{/snippet}

<!--
  Against the input, with no `sent`, it is as it was: what is on screen, no
  marks, and the region scripts look for.
-->
{#snippet unmarkedBeforeAsking(
  FilesOnScreen: typeof Self,
  pocket: { el: HTMLDivElement },
  test: Test,
)}
  <div bind:this={pocket.el}>
    <FilesOnScreen files={[{ path: "main.py", executions: 2 }]} />
  </div>
  {test(({ expect }) => {
    expect(pocket.el.querySelector('[data-region="files-on-screen"]')).not.toBe(null);
    const badge = pocket.el.querySelector<HTMLElement>('[data-path="main.py"]');
    expect(badge?.dataset.sent).toBe(undefined);
    expect(badge?.classList.contains("opacity-60")).toBe(false);
    expect(badge?.querySelector("[aria-label^='sent']")).toBe(null);
    expect(badge?.textContent).toContain("2");
  })}
{/snippet}

<!--
  A question read back from the transcript is drawn from what the server
  kept, by entry: the file on screen in focus with its run, the board in a
  tab behind whose picture went, and each opens to what went, read again for
  that question.
-->
{#snippet aQuestionReadBackOpensToWhatWent(
  FilesOnScreen: typeof Self,
  pocket: { el: HTMLDivElement },
  h: typeof harness,
  test: Test,
)}
  {@const talk = h.makeConversation()}
  <div bind:this={pocket.el}>
    {#each talk.conversation.turns as turn (turn.id)}
      {#if turn.sent}
        <FilesOnScreen
          files={(turn.screen ?? []).map(({ path, runs, editor, focused }) => ({ path, executions: runs, editor, focused }))}
          behind={turn.behind ?? []}
          sent={turn.sent}
          read={(one) => talk.conversation.readSent(turn.id, one)}
        />
      {/if}
    {/each}
  </div>
  {test(async ({ expect }) => {
    await h.sleep(50);
    const badges = [...pocket.el.querySelectorAll<HTMLElement>("[data-path]")];
    expect(badges.map((one) => [one.dataset.path, one.dataset.where, one.dataset.sent, one.dataset.focused])).toEqual([
      ["main.py", "screen", "text run", ""],
      ["left.board", "behind", "picture", undefined],
    ]);
    expect(badges[0].textContent?.replace(/\s+/g, " ")).toContain("1 run");
    badges[1].click();
    await h.sleep(50);
    const shown = document.querySelector<HTMLElement>('[data-region="sent-reading"][data-path="left.board"]');
    expect(shown?.querySelector("img")?.getAttribute("src")).toMatch(/^blob:/);
    expect(talk.asked).toEqual([["M-1", { entry: "E-board", picture: true }]]);
  })}
{/snippet}
