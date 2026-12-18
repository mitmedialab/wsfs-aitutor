<!--
  @component
  A file the app acts on, open as a form: its JSON Schema drawn by
  suede.schemer, over the file's shared JSON text (`model.svelte.ts`), with
  where the file stands at the top -- in effect, or not yet and why -- and
  each problem the server found at its field (`problems.ts`). Mounted by
  `FileView.svelte` for a file at a workspace's root that the workspace's
  watched list names with a schema (`watched.svelte.ts`); the file's text
  can be shown beside it, as any structured editor's can. Where the file
  stands follows what the workspace's stream says; nothing here asks.

  ```svelte
  <SettingsView entry={id} path="settings.json" {text} watchedFiles={watchedFiles(workspace)} />
  ```
-->
<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import { Schema, root, themes } from "../../../../suede.schemer";
  import type { RenderNode } from "../../../../suede.schemer/types";
  import type { Problem } from "../../client";
  import type { EditorProps } from "../../documents/views";
  import { JsonDocument, PLAIN_FORMAT } from "../../json/document";
  import type { Json } from "../../json/parse";
  import { DocumentModel } from "./model.svelte";
  import { pathOf } from "./pointers";
  import { blocks, placeProblems, problemsAbout, standingOf, standingWords } from "./problems";
  import type { WatchedFiles } from "./watched.svelte";
  import type Self from "./SettingsView.svelte";
  import type { Test, Widen } from "../../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./SettingsView.harness";

  let {
    path,
    text,
    readonly = false,
    onWrite,
    reveal,
    watchedFiles,
  }: EditorProps & {
    /** Where the workspace's watched files stand, this one among them. */
    watchedFiles: WatchedFiles;
  } = $props();

  /** Settled here, as every structured editor's document is; every string is text. */
  const doc = new JsonDocument<Json | undefined>(untrack(() => text), PLAIN_FORMAT, {
    readonly: untrack(() => readonly),
    onWrite: () => onWrite?.(),
  });

  /** What the text says now: nothing yet, a problem reading it, or something other than an object. */
  const read = () => {
    const blank = doc.text.toString().trim() === "";
    const problems = blank ? [] : doc.problems;
    const value = doc.value;
    const shape = value === undefined || (value !== null && typeof value === "object" && !Array.isArray(value)) ? "object" : "other";
    return { blank, problems, shape, hasValue: value !== undefined };
  };
  let reading = $state(read());
  const unwatch = doc.structuredEditor.subscribe(() => (reading = read()));

  /** The form changes the file only while its text reads as an object (or is empty), and only for somebody who may write it. */
  const editable = $derived(!readonly && reading.problems.length === 0 && reading.shape === "object");
  const model = $derived(new DocumentModel(doc, editable ? "edit" : "view"));
  const unsubscribe = doc.subscribe(() => model.mirror());

  onDestroy(() => {
    unsubscribe();
    unwatch();
    doc.destroy();
  });

  /**
   * Where the file stands, as the server last said: once a change to the
   * text is saved, the workspace shows the new version (checking), and the
   * stream says what came of it. Nothing here asks.
   */
  const status = $derived(watchedFiles.at(path));
  const standing = $derived(status ? standingOf(status) : undefined);
  /** Which version the problems shown are about, when it isn't the one the file holds. */
  const about = $derived(status ? problemsAbout(status) : undefined);

  /**
   * The schema and the problems by what they say, not by which state they
   * came in: every check the stream tells of is a new state, and the same
   * schema must not draw the form afresh each time.
   */
  const schemaText = $derived(JSON.stringify(status?.schema ?? null));
  const problemsText = $derived(JSON.stringify(status?.problems ?? []));
  const problems: Problem[] = $derived(JSON.parse(problemsText));

  let tree = $state.raw<RenderNode>();
  let undrawable = $state<string>();
  $effect(() => {
    const schema = JSON.parse(schemaText);
    if (!schema) return;
    let current = true;
    root(schema).then(
      (drawnTree) => {
        if (!current) return;
        tree = drawnTree;
        undrawable = undefined;
      },
      (error: unknown) => {
        if (current) undrawable = error instanceof Error ? error.message : String(error);
      },
    );
    return () => (current = false);
  });

  /**
   * EACH PROBLEM AT ITS FIELD, put there once the form is drawn, and again
   * whenever it is drawn differently: a field comes and goes with the data
   * (an optional one opted out, an item removed). The ones with no field on
   * the form go to the top, with the problems about the whole file.
   */
  let unplacedProblems = $state.raw<Problem[]>([]);
  /** The problems are a version's before the one the file holds: a check is on its way. */
  const stale = $derived(standing?.kind === "checking" || standing?.kind === "unsaved");
  $effect(() => {
    if (!tree || model.container === undefined) {
      unplacedProblems = problems;
      return;
    }
    void JSON.stringify(model.data);
    const placement = placeProblems((at) => model.element({ path: at }), problems, { stale });
    unplacedProblems = placement.unplacedProblems;
    return placement.undo;
  });

  /** Where the text does not read, to show it there. */
  const firstProblem = $derived(reading.problems[0]);
</script>

<div class="settings" data-region="settings">
  {#if standing || unplacedProblems.length > 0}
    <header data-region="settings-standing" data-standing={standing?.kind} data-in-effect={status?.in_effect?.version}>
      {#if standing}
        <p class="standing" data-region="settings-standing-words">{standingWords(standing)}</p>
      {/if}
      {#if about}
        <p class="about" data-region="settings-problems-about">{about}</p>
      {/if}
      {#each unplacedProblems as problem}
        <p class="problem" data-region="settings-problem" data-blocks={String(blocks(problem))} data-stale={stale || undefined}>
          {#if !blocks(problem)}Note:{/if}
          {#if problem.where !== ""}<code>{pathOf(problem.where)}</code>:{/if}
          {problem.what}
        </p>
      {/each}
    </header>
  {/if}

  {#if firstProblem}
    <p class="text-problem" data-region="settings-broken">
      The file's text has a problem on line {firstProblem.line}: {firstProblem.message}.
      {#if reading.hasValue}
        This is the file as it last read cleanly; fix the text to change it here.
      {/if}
      {#if reveal}
        <button type="button" data-region="settings-show-text" onclick={() => reveal(firstProblem.offset)}>
          Show the text
        </button>
      {/if}
    </p>
  {:else if reading.shape === "other"}
    <p class="text-problem" data-region="settings-broken">
      The file holds JSON that isn't an object, so there are no settings here to show.
      {#if reveal}
        <button type="button" data-region="settings-show-text" onclick={() => reveal(0)}>Show the text</button>
      {/if}
    </p>
  {/if}

  {#if undrawable}
    <p class="text-problem" data-region="settings-undrawable">
      This file's schema can't be drawn as a form ({undrawable}). Its text can still be edited.
    </p>
  {:else if !tree}
    <p class="waiting">Drawing the form…</p>
  {:else if reading.hasValue || reading.blank}
    <div class="form" data-region="settings-form">
      {#key model}
        <Schema root={tree} {model} theme={themes.minimal} />
      {/key}
    </div>
  {/if}
</div>

<style>
  .settings {
    flex: 1;
    min-width: 0;
    height: 100%;
    overflow: auto;
    padding: 16px clamp(16px, 4vw, 40px) 48px;
    color: var(--foreground);
    background: var(--background);

    /* suede.schemer's `minimal` theme, in the app's colors: they follow the
       app's light and dark, rather than the system's. */
    --schemer-font: var(--font-sans);
    --schemer-font-size: 14px;
    --schemer-text: var(--foreground);
    --schemer-muted: var(--muted-foreground);
    --schemer-background: var(--background);
    --schemer-surface: var(--background);
    --schemer-border: var(--input);
    --schemer-accent: var(--primary);
    --schemer-accent-contrast: var(--primary-foreground);
    --schemer-danger: var(--destructive);
    --schemer-radius: calc(var(--radius) * 0.8);
    --schemer-spacing: 12px;
  }
  /* The theme asks the system whether it is dark; the app says so itself. */
  .form :global(.minimal) {
    color-scheme: light;
    padding: 0;
    max-width: 44rem;
  }
  :global(.dark) .form :global(.minimal) {
    color-scheme: dark;
  }

  header {
    max-width: 44rem;
    margin-bottom: 16px;
  }
  .standing {
    font-size: 13px;
    color: var(--muted-foreground);
    padding: 8px 0;
    border-bottom: 1px solid var(--border);
    margin-bottom: 8px;
  }
  [data-standing="in-effect"] .standing {
    color: var(--foreground);
  }
  [data-standing="refused"] .standing {
    color: var(--destructive);
  }
  .about {
    font-size: 12px;
    color: var(--muted-foreground);
    margin: 0 0 4px;
  }

  .problem,
  .text-problem,
  .settings :global(.settings-problem) {
    font-size: 13px;
    line-height: 1.45;
    border-radius: calc(var(--radius) * 0.6);
    padding: 6px 10px;
    margin: 6px 0 0;
    color: var(--destructive);
    background: color-mix(in oklab, var(--destructive) 10%, transparent);
    border: 1px solid color-mix(in oklab, var(--destructive) 30%, transparent);
  }
  .text-problem {
    max-width: 44rem;
    margin-bottom: 16px;
  }
  /* A note: the version took effect all the same. */
  .problem[data-blocks="false"],
  .settings :global(.settings-problem[data-blocks="false"]) {
    color: var(--muted-foreground);
    background: var(--muted);
    border-color: var(--border);
  }
  /* About a version before the one the file holds now: a check is on its way. */
  .problem[data-stale],
  .settings :global(.settings-problem[data-stale]) {
    opacity: 0.6;
  }
  .settings :global([data-problem="blocks"] > .field :is(input, select)) {
    border-color: var(--destructive);
  }
  code {
    font-family: ui-monospace, monospace;
    font-size: 12px;
  }
  button {
    margin-left: 4px;
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .waiting {
    font-size: 13px;
    color: var(--muted-foreground);
  }
</style>

<!-- The form draws the file's values, and says the version it holds is in effect. -->
{#snippet drawsTheFileValues(SettingsView: typeof Self, pocket: { root: HTMLElement }, h: typeof harness, test: Test)}
  {@const fixture = h.createWatchedFiles([h.stateOf()])}
  <div bind:this={pocket.root}>
    <SettingsView entry="entry-1" path="settings.json" text={h.textOf()} watchedFiles={fixture.watchedFiles} />
  </div>
  {test(async ({ expect, waitFor }) => {
    await waitFor(() => expect(h.inputAt(pocket.root, "title")).not.toBe(null));
    expect(h.inputAt(pocket.root, "title")?.value).toBe("Loops, part 2");
    expect(h.inputAt(pocket.root, "slug")?.value).toBe("loops-2");
    expect(h.inputAt(pocket.root, "tags.0")?.value).toBe("loops");
    expect(h.inputAt(pocket.root, "tags.1")?.value).toBe("practice");
    expect(h.inputAt(pocket.root, "tutor.mode")?.value).toBe("hints");
    await waitFor(() => expect(h.standingIn(pocket.root)).toBe(`In effect since ${h.when(h.SINCE)}, saved by ${h.ADA}.`));
    expect(h.topProblems(pocket.root)).toEqual([]);
    expect(h.aboutIn(pocket.root)).toBe("");
  })}
{/snippet}

<!--
  An edit in the form is an edit to the file's text, and only where that
  field is: typing goes in as typing, a choice replaces one value, and the
  array's button adds an item.
-->
{#snippet anEditChangesTheText(
  SettingsView: typeof Self,
  pocket: { root: HTMLElement; writeCount: Widen<0> },
  h: typeof harness,
  test: Test,
)}
  {@const fixture = h.createWatchedFiles([h.stateOf()])}
  {@const text = h.textOf()}
  <div bind:this={pocket.root}>
    <SettingsView
      entry="entry-1"
      path="settings.json"
      {text}
      watchedFiles={fixture.watchedFiles}
      onWrite={() => (pocket.writeCount += 1)}
    />
  </div>
  {test(async ({ expect, waitFor, user }) => {
    await waitFor(() => expect(h.inputAt(pocket.root, "title")).not.toBe(null));
    const before = text.toString();

    await user.type(h.inputAt(pocket.root, "title")!, " (review)");
    expect(h.valueIn(text).title).toBe("Loops, part 2 (review)");
    // Only the title's line changed.
    expect(text.toString()).toBe(before.replace('"Loops, part 2"', '"Loops, part 2 (review)"'));

    await user.selectOptions(h.inputAt(pocket.root, "tutor.mode")!, "socratic");
    expect(h.valueIn(text).tutor).toEqual({ mode: "socratic" });

    await user.click(h.fieldAt(pocket.root, "tags")!.querySelector('[data-action="push"]')!);
    await waitFor(() => expect(h.inputAt(pocket.root, "tags.2")).not.toBe(null));
    await user.type(h.inputAt(pocket.root, "tags.2")!, "while");
    expect(h.valueIn(text).tags).toEqual(["loops", "practice", "while"]);

    expect(h.valueIn(text)).toEqual({ ...h.SETTINGS, title: "Loops, part 2 (review)", tags: ["loops", "practice", "while"], tutor: { mode: "socratic" } });
    expect(pocket.writeCount).toBeGreaterThan(0);
  })}
{/snippet}

<!-- Somebody else's change to the text is what the form shows. -->
{#snippet anotherEditShowsInTheForm(SettingsView: typeof Self, pocket: { root: HTMLElement }, h: typeof harness, test: Test)}
  {@const fixture = h.createWatchedFiles([h.stateOf()])}
  {@const text = h.textOf()}
  <div bind:this={pocket.root}>
    <SettingsView entry="entry-1" path="settings.json" {text} watchedFiles={fixture.watchedFiles} />
  </div>
  {test(async ({ expect, waitFor }) => {
    await waitFor(() => expect(h.inputAt(pocket.root, "slug")).not.toBe(null));
    const at = text.toString().indexOf("loops-2");
    text.insert(at + "loops".length, "-and-lists");
    await waitFor(() => expect(h.inputAt(pocket.root, "slug")?.value).toBe("loops-and-lists-2"));
  })}
{/snippet}

<!-- A new, empty file becomes an object at the first change. -->
{#snippet anEmptyFileBeginsAtTheFirstChange(SettingsView: typeof Self, pocket: { root: HTMLElement }, h: typeof harness, test: Test)}
  {@const fixture = h.createWatchedFiles([h.stateOf({ current: null, checked_version: null, in_effect: null, in_effect_since: null })])}
  {@const text = h.textOf("")}
  <div bind:this={pocket.root}>
    <SettingsView entry="entry-1" path="settings.json" {text} watchedFiles={fixture.watchedFiles} />
  </div>
  {test(async ({ expect, waitFor, user }) => {
    await waitFor(() => expect(h.inputAt(pocket.root, "title")).not.toBe(null));
    expect(text.toString()).toBe("");
    await user.type(h.inputAt(pocket.root, "title")!, "Recursion");
    expect(h.valueIn(text)).toEqual({ title: "Recursion" });
    await waitFor(() => expect(h.standingIn(pocket.root)).toContain("Not in effect yet: it hasn't been saved."));
  })}
{/snippet}

<!--
  A list of objects (an activity's starter files): each item draws each of
  its fields by its title, an optional one offered rather than drawn empty;
  the list's button adds an item with what it requires; and a problem with
  one item's field is at that field.
-->
{#snippet aListOfObjectsDrawsEachField(SettingsView: typeof Self, pocket: { root: HTMLElement }, h: typeof harness, test: Test)}
  {@const fixture = h.createWatchedFiles([
    h.stateOf({
      schema: h.STARTERS_SCHEMA as unknown as Record<string, unknown>,
      problems: [{ where: "/starter_files/0/metadata", what: "/activity/INSTRUCTIONS.md isn't there yet.", blocks: false }],
    }),
  ])}
  {@const text = h.textOf(h.STARTERS)}
  <div bind:this={pocket.root}>
    <SettingsView entry="entry-1" path="settings.json" {text} watchedFiles={fixture.watchedFiles} />
  </div>
  {test(async ({ expect, waitFor, user }) => {
    await waitFor(() => expect(h.inputAt(pocket.root, "starter_files.0.path")).not.toBe(null));
    expect(h.inputAt(pocket.root, "starter_files.0.path")?.value).toBe("/activity/main.py");
    expect(h.inputAt(pocket.root, "starter_files.0.metadata")?.value).toBe("/activity/INSTRUCTIONS.md");
    expect(h.inputAt(pocket.root, "starter_files.1.path")?.value).toBe("/activity/data/");
    expect(h.inputAt(pocket.root, "starter_files.1.metadata")).toBe(null);
    const second = h.fieldAt(pocket.root, "starter_files.1")!;
    expect(second.querySelector('[data-action="opt-in"]')?.textContent).toContain("Shown above it");
    const first = h.fieldAt(pocket.root, "starter_files.0")!.textContent ?? "";
    expect(first).toContain("File or folder");
    expect(first).toContain("Shown above it");
    expect(h.messagesAt(pocket.root, "starter_files.0.metadata")).toEqual([
      { text: "Note: /activity/INSTRUCTIONS.md isn't there yet.", blocks: "false" },
    ]);

    await user.click(h.fieldAt(pocket.root, "starter_files")!.querySelector('[data-action="push"]')!);
    await waitFor(() => expect(h.inputAt(pocket.root, "starter_files.2.path")).not.toBe(null));
    await user.type(h.inputAt(pocket.root, "starter_files.2.path")!, "/activity/notes.md");
    expect(h.valueIn(text).starter_files).toEqual([...h.STARTERS.starter_files, { path: "/activity/notes.md" }]);
  })}
{/snippet}

<!--
  A version that was refused: not in effect, the one before it is, and each
  problem is at its field; one about the whole file, or a part the form does
  not draw, is at the top.
-->
{#snippet problemsAtTheirFields(SettingsView: typeof Self, pocket: { root: HTMLElement }, h: typeof harness, test: Test)}
  {@const fixture = h.createWatchedFiles([
    h.createRefusedState([
      { where: "/slug", what: "A slug is lowercase letters, digits and dashes.", blocks: true },
      { where: "/tags/1", what: "No such tag in this course.", blocks: true },
      { where: "", what: "Another activity already has this slug.", blocks: true },
      { where: "/starter_files/0", what: "No such starter file.", blocks: true },
    ]),
  ])}
  <div bind:this={pocket.root}>
    <SettingsView entry="entry-1" path="settings.json" text={h.textOf()} watchedFiles={fixture.watchedFiles} />
  </div>
  {test(async ({ expect, waitFor }) => {
    await waitFor(() => expect(h.messagesAt(pocket.root, "slug")).toHaveLength(1));
    expect(h.messagesAt(pocket.root, "slug")).toEqual([{ text: "A slug is lowercase letters, digits and dashes.", blocks: "true" }]);
    expect(h.messagesAt(pocket.root, "tags.1")).toEqual([{ text: "No such tag in this course.", blocks: "true" }]);
    expect(h.messagesAt(pocket.root, "title")).toEqual([]);
    expect(h.fieldAt(pocket.root, "slug")?.dataset.problem).toBe("blocks");
    expect(h.topProblems(pocket.root)).toEqual([
      { text: "Another activity already has this slug.", blocks: "true" },
      { text: "starter_files.0: No such starter file.", blocks: "true" },
    ]);
    expect(h.standingIn(pocket.root)).toBe(
      `Not in effect yet: what is marked below has to be fixed first. Until then, the version in effect since ${h.when(h.SINCE)}, saved by ${h.ADA}, holds.`,
    );
    // The problems are the version's the file holds: nothing to say about which.
    expect(h.aboutIn(pocket.root)).toBe("");
  })}
{/snippet}

<!-- Notes don't keep a version from taking effect: it is in effect, and each note is said as one. -->
{#snippet notesAreNotes(SettingsView: typeof Self, pocket: { root: HTMLElement }, h: typeof harness, test: Test)}
  {@const fixture = h.createWatchedFiles([
    h.stateOf({
      problems: [
        { where: "/tags", what: "No starter file has these tags yet.", blocks: false },
        { where: "", what: "TUTOR.md isn't there yet; it is skipped until it is.", blocks: false },
      ],
    }),
  ])}
  <div bind:this={pocket.root}>
    <SettingsView entry="entry-1" path="settings.json" text={h.textOf()} watchedFiles={fixture.watchedFiles} />
  </div>
  {test(async ({ expect, waitFor }) => {
    await waitFor(() => expect(h.messagesAt(pocket.root, "tags")).toHaveLength(1));
    expect(h.messagesAt(pocket.root, "tags")).toEqual([{ text: "Note: No starter file has these tags yet.", blocks: "false" }]);
    expect(h.fieldAt(pocket.root, "tags")?.dataset.problem).toBe("note");
    expect(h.topProblems(pocket.root)).toEqual([
      { text: "Note: TUTOR.md isn't there yet; it is skipped until it is.", blocks: "false" },
    ]);
    expect(h.standingIn(pocket.root)).toBe(`In effect since ${h.when(h.SINCE)}, saved by ${h.ADA}.`);
  })}
{/snippet}

<!-- Read-only for this person: the values are shown, and nothing changes them. -->
{#snippet readOnlyChangesNothing(SettingsView: typeof Self, pocket: { root: HTMLElement }, h: typeof harness, test: Test)}
  {@const fixture = h.createWatchedFiles([h.stateOf()])}
  {@const text = h.textOf()}
  <div bind:this={pocket.root}>
    <SettingsView entry="entry-1" path="settings.json" {text} readonly watchedFiles={fixture.watchedFiles} />
  </div>
  {test(async ({ expect, waitFor, user }) => {
    await waitFor(() => expect(h.inputAt(pocket.root, "title")).not.toBe(null));
    const before = text.toString();
    expect(h.inputAt(pocket.root, "title")?.value).toBe("Loops, part 2");
    expect(h.inputAt(pocket.root, "title")?.disabled).toBe(true);
    expect(h.inputAt(pocket.root, "tutor.mode")?.disabled).toBe(true);
    expect(pocket.root.querySelector('[data-action="push"]')).toBe(null);
    expect(pocket.root.querySelector('[data-action="splice"]')).toBe(null);
    await user.type(h.inputAt(pocket.root, "title")!, "!");
    expect(text.toString()).toBe(before);
  })}
{/snippet}

<!--
  Text that doesn't read as JSON: the form says where, offers the text, and
  shows the file as it last read cleanly without changing it; fixed, it can
  change it again.
-->
{#snippet brokenTextIsSaid(
  SettingsView: typeof Self,
  pocket: { root: HTMLElement; revealedOffset: Widen<-1> },
  h: typeof harness,
  test: Test,
)}
  {@const fixture = h.createWatchedFiles([h.stateOf()])}
  {@const text = h.textOf()}
  <div bind:this={pocket.root}>
    <SettingsView
      entry="entry-1"
      path="settings.json"
      {text}
      watchedFiles={fixture.watchedFiles}
      reveal={(offset) => (pocket.revealedOffset = offset)}
    />
  </div>
  {test(async ({ expect, waitFor, user, capture }) => {
    await waitFor(() => expect(h.inputAt(pocket.root, "title")?.disabled).toBe(false));
    // The comma after the title's value.
    const comma = text.toString().indexOf('",') + 1;
    text.delete(comma, 1);

    await waitFor(() => expect(pocket.root.querySelector('[data-region="settings-broken"]')).not.toBe(null));
    expect(pocket.root.querySelector('[data-region="settings-broken"]')?.textContent).toContain("problem on line 3");
    expect(h.inputAt(pocket.root, "title")?.value).toBe("Loops, part 2");
    expect(h.inputAt(pocket.root, "title")?.disabled).toBe(true);
    await capture(pocket.root, "broken");
    await user.click(pocket.root.querySelector<HTMLElement>('[data-region="settings-show-text"]')!);
    expect(pocket.revealedOffset).toBeGreaterThan(0);

    text.insert(comma, ",");
    await waitFor(() => expect(h.inputAt(pocket.root, "title")?.disabled).toBe(false));
    expect(pocket.root.querySelector('[data-region="settings-broken"]')).toBe(null);
  })}
{/snippet}

<!--
  TOLD, NOT ASKED. After the list's one answer, where the file stands follows
  what the workspace says: a save landing is a version being checked, the
  stream says it was refused and why, and then that a later one took effect,
  saved by whom. While a later version is being checked, the last check's
  problems stay, faded, and say which version they are about. A state told
  late, checked before the one shown, changes nothing. Nothing is fetched
  again.
-->
{#snippet followsWhatTheWorkspaceSays(SettingsView: typeof Self, pocket: { root: HTMLElement }, h: typeof harness, test: Test)}
  {@const fixture = h.createWatchedFiles([h.stateOf()])}
  <div bind:this={pocket.root}>
    <SettingsView entry="entry-1" path="settings.json" text={h.textOf()} watchedFiles={fixture.watchedFiles} />
  </div>
  {test(async ({ expect, waitFor, user, capture }) => {
    await waitFor(() => expect(h.inputAt(pocket.root, "slug")).not.toBe(null));
    await waitFor(() => expect(h.standingIn(pocket.root)).toContain("In effect"));
    await user.type(h.inputAt(pocket.root, "slug")!, "B");

    // Saved: the workspace holds a version the server hasn't checked.
    fixture.hold("settings.json", h.LATER);
    await waitFor(() => expect(h.standingIn(pocket.root)).toContain("checking it now"));
    expect(h.standingIn(pocket.root)).toContain(`Until then, the version in effect since ${h.when(h.SINCE)}, saved by ${h.ADA}, holds.`);

    // Checked, and refused: the problem at its field.
    const slugProblem = { where: "/slug", what: "A link name is lowercase letters, digits and dashes.", blocks: true };
    const refusedState = h.stateOf({
      current: h.LATER,
      checked_at: h.LATER_SINCE,
      checked_version: h.createSaved(h.LATER, h.BOB, h.LATER_SINCE),
      problems: [slugProblem],
    });
    fixture.tell(refusedState);
    await waitFor(() => expect(h.messagesAt(pocket.root, "slug")).toHaveLength(1));
    expect(h.standingIn(pocket.root)).toContain("what is marked below has to be fixed first");
    expect(h.aboutIn(pocket.root)).toBe("");

    // Saved again: being checked, and the marks are the last check's, and say so.
    fixture.hold("settings.json", h.LAST);
    await waitFor(() => expect(h.standingIn(pocket.root)).toContain("checking it now"));
    expect(h.aboutIn(pocket.root)).toBe(
      `What is marked is about the version saved at ${h.when(h.LATER_SINCE)} by ${h.BOB}, not the text as it is now.`,
    );
    expect(pocket.root.querySelector('[data-region="field-problem"][data-stale]')).not.toBe(null);
    await capture(pocket.root, "checking, with the last check's problems");

    // Checked, and in effect: saved by whoever saved it.
    const inEffect = h.createSaved(h.LAST, h.BOB, h.LAST_SINCE);
    fixture.tell(h.stateOf({ current: h.LAST, checked_at: h.LAST_SINCE, checked_version: inEffect, in_effect: inEffect, in_effect_since: h.LAST_SINCE }));
    await waitFor(() => expect(h.standingIn(pocket.root)).toBe(`In effect since ${h.when(h.LAST_SINCE)}, saved by ${h.BOB}.`));
    expect(h.messagesAt(pocket.root, "slug")).toEqual([]);
    expect(h.aboutIn(pocket.root)).toBe("");

    // Told late: older than what is shown, so nothing changes.
    fixture.tell(refusedState);
    await h.frames(2);
    expect(h.standingIn(pocket.root)).toBe(`In effect since ${h.when(h.LAST_SINCE)}, saved by ${h.BOB}.`);
    expect(fixture.countAsks()).toBe(1);
  })}
{/snippet}

<!--
  A STATE WITH ANOTHER SCHEMA'S HASH, as after a deploy that changed the
  settings: the list is fetched again, once for that hash, and the form is
  drawn from the new schema.
-->
{#snippet aNewSchemaIsFetchedOnce(SettingsView: typeof Self, pocket: { root: HTMLElement }, h: typeof harness, test: Test)}
  {@const fixture = h.createWatchedFiles([h.stateOf()])}
  <div bind:this={pocket.root}>
    <SettingsView entry="entry-1" path="settings.json" text={h.textOf()} watchedFiles={fixture.watchedFiles} />
  </div>
  {test(async ({ expect, waitFor }) => {
    await waitFor(() => expect(h.inputAt(pocket.root, "slug")).not.toBe(null));
    expect(h.fieldAt(pocket.root, "summary")).toBe(null);
    fixture.answer([h.stateOf({ schema_hash: "schema-2", schema: h.SCHEMA_WITH_A_SUMMARY })]);
    fixture.tell(h.stateOf({ checked_at: h.LATER_SINCE, schema_hash: "schema-2", schema: undefined }));
    fixture.tell(h.stateOf({ checked_at: h.LAST_SINCE, schema_hash: "schema-2", schema: undefined }));
    await waitFor(() => expect(h.fieldAt(pocket.root, "summary")).not.toBe(null));
    expect(fixture.countAsks()).toBe(2);
  })}
{/snippet}
