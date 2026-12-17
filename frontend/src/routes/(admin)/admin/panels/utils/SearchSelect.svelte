<!--
  A select you can type into: the list narrows to the options whose label has
  every word typed, in any case and any order. Arrow keys move, Enter chooses,
  Escape puts it back as it was; a click chooses too.

  For the admin panels' lists that grow (courses, course events, the panels
  themselves), where a native <select> means scrolling through all of them.
-->
<script module lang="ts">
  /** One choice: `label` is shown and searched, `value` is what choosing it sets. */
  export type Option = { value: string; label: string };

  /** The options whose label contains every word of `query`, in their order. */
  export const matching = (options: Option[], query: string): Option[] => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return options;
    return options.filter(({ label }) => {
      const text = label.toLowerCase();
      return words.every((word) => text.includes(word));
    });
  };

  let instances = 0;
</script>

<script lang="ts">
  import type Self from "./SearchSelect.svelte";
  import type { Test, Widen } from "../../../../../../suede.sweater-vest/dsl.import.meta.vitest";

  interface Props {
    /** What may be chosen, in the order listed. */
    options: Option[];
    /** The chosen option's `value`; bindable. A value no option has shows as nothing chosen. */
    value: string;
    /** Shown in the empty box while nothing is chosen. */
    placeholder?: string;
    /** What it chooses ("Course"), for screen readers and tests: its accessible name. */
    label?: string;
    /** Told when a choice changes the value, with the value chosen. */
    onchange?: (value: string) => void;
  }

  let {
    options,
    value = $bindable(),
    placeholder = "Type to search",
    label,
    onchange,
  }: Props = $props();

  const id = `search-select-${++instances}`;

  let input = $state<HTMLInputElement>();
  let open = $state(false);
  let query = $state("");
  let active = $state(0);

  const selected = $derived(options.find((option) => option.value === value));
  const matches = $derived(matching(options, query));

  const show = () => {
    if (open) return;
    open = true;
    query = "";
    active = Math.max(0, matches.findIndex((option) => option.value === value));
  };

  const close = () => {
    open = false;
    query = "";
  };

  // As a native select: told only of a change, not of choosing again what is chosen.
  const choose = (option: Option | undefined) => {
    if (!option) return;
    close();
    if (option.value === value) return;
    value = option.value;
    onchange?.(option.value);
  };

  const keydown = (event: KeyboardEvent) => {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        if (!open) return show();
        active = Math.min(active + 1, matches.length - 1);
        break;
      case "ArrowUp":
        event.preventDefault();
        if (!open) return show();
        active = Math.max(active - 1, 0);
        break;
      case "Enter":
        if (!open) return;
        event.preventDefault();
        choose(matches[active]);
        break;
      case "Escape":
        if (!open) return;
        event.preventDefault();
        close();
        break;
    }
  };

  $effect(() => {
    if (!open) return;
    document
      .getElementById(`${id}-${active}`)
      ?.scrollIntoView?.({ block: "nearest" });
  });
</script>

<div class="relative w-full max-w-xs">
  <input
    bind:this={input}
    type="text"
    role="combobox"
    aria-label={label}
    class="input input-bordered w-full"
    aria-expanded={open}
    aria-controls={`${id}-list`}
    aria-autocomplete="list"
    aria-activedescendant={open && matches[active] ? `${id}-${active}` : undefined}
    placeholder={selected?.label ?? placeholder}
    value={open ? query : (selected?.label ?? "")}
    oninput={(event) => {
      if (!open) show();
      query = event.currentTarget.value;
      active = 0;
    }}
    onfocus={show}
    onclick={show}
    onblur={close}
    onkeydown={keydown}
  />
  {#if open}
    <ul
      id={`${id}-list`}
      role="listbox"
      class="absolute z-20 mt-1 max-h-64 w-full overflow-y-auto rounded-box border border-base-300 bg-base-100 p-1 shadow"
    >
      {#each matches as option, index (option.value)}
        <!-- The keys are the input's, as a combobox's are: it holds the focus throughout. -->
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <li
          id={`${id}-${index}`}
          role="option"
          aria-selected={option.value === value}
          class="cursor-pointer rounded px-3 py-1.5"
          class:bg-base-200={index === active}
          class:font-semibold={option.value === value}
          onmousedown={(event) => event.preventDefault()}
          onmouseenter={() => (active = index)}
          onclick={() => choose(option)}
        >
          {option.label}
        </li>
      {:else}
        <li class="px-3 py-1.5 opacity-60">Nothing matches "{query}"</li>
      {/each}
    </ul>
  {/if}
</div>

<!-- TESTS -->

<!-- Typing narrows the list to the labels that have every word, in any case and order. -->
{#snippet typingNarrows(
  SearchSelect: typeof Self,
  pocket: { el: HTMLDivElement; value: Widen<""> },
  test: Test,
)}
  <div bind:this={pocket.el}>
    <SearchSelect
      bind:value={pocket.value}
      options={[
        { value: "a", label: "Week 1: Hello, Python" },
        { value: "b", label: "Week 1: Hello, C++" },
        { value: "c", label: "Week 2: Loops in Python" },
      ]}
    />
  </div>
  {test(async ({ expect, user }) => {
    const box = pocket.el.querySelector("input")!;
    const labels = () =>
      [...pocket.el.querySelectorAll('[role="option"]')].map((li) => li.textContent?.trim());

    await user.click(box);
    expect(labels()).toHaveLength(3);

    await user.type(box, "python");
    expect(labels()).toEqual(["Week 1: Hello, Python", "Week 2: Loops in Python"]);

    await user.clear(box);
    await user.type(box, "PYTHON week 2");
    expect(labels()).toEqual(["Week 2: Loops in Python"]);

    await user.clear(box);
    await user.type(box, "java");
    expect(labels()).toEqual([]);
    expect(pocket.el.textContent).toContain('Nothing matches "java"');
    expect(pocket.value).toBe("");
  })}
{/snippet}

<!-- Arrow keys and Enter choose; the box then shows the choice, and onchange hears it, once. -->
{#snippet keysChoose(
  SearchSelect: typeof Self,
  pocket: { el: HTMLDivElement; value: Widen<""> },
  test: Test,
)}
  {@const picks = [] as string[]}
  <div bind:this={pocket.el}>
    <SearchSelect
      bind:value={pocket.value}
      onchange={(value) => picks.push(value)}
      options={[
        { value: "a", label: "Intro to Programming" },
        { value: "b", label: "Data Structures" },
        { value: "c", label: "Intro to Data Science" },
      ]}
    />
  </div>
  {test(async ({ expect, user }) => {
    const box = pocket.el.querySelector("input")!;

    await user.click(box);
    await user.type(box, "intro");
    await user.keyboard("{ArrowDown}{Enter}");

    expect(pocket.value).toBe("c");
    expect(box.value).toBe("Intro to Data Science");
    expect(pocket.el.querySelector('[role="listbox"]')).toBeNull();
    expect(picks).toEqual(["c"]);

    await user.click(box);
    await user.type(box, "science");
    await user.keyboard("{Enter}");
    expect(pocket.value).toBe("c");
    expect(picks).toEqual(["c"]);
  })}
{/snippet}

<!-- Escape puts it back: the value stays, and so does what the box shows. -->
{#snippet escapeKeepsTheValue(
  SearchSelect: typeof Self,
  pocket: { el: HTMLDivElement; value: Widen<"b"> },
  test: Test,
)}
  <div bind:this={pocket.el}>
    <SearchSelect
      bind:value={pocket.value}
      options={[
        { value: "a", label: "admin" },
        { value: "b", label: "student" },
      ]}
    />
  </div>
  {test(async ({ expect, user }) => {
    const box = pocket.el.querySelector("input")!;
    expect(box.value).toBe("student");

    await user.click(box);
    await user.type(box, "adm");
    await user.keyboard("{Escape}");

    expect(pocket.value).toBe("b");
    expect(box.value).toBe("student");
    expect(pocket.el.querySelector('[role="listbox"]')).toBeNull();
  })}
{/snippet}

<!-- A click on an option chooses it. -->
{#snippet clickChooses(
  SearchSelect: typeof Self,
  pocket: { el: HTMLDivElement; value: Widen<""> },
  test: Test,
)}
  <div bind:this={pocket.el}>
    <SearchSelect
      bind:value={pocket.value}
      options={[
        { value: "x", label: "CreateCourse" },
        { value: "y", label: "CloneCourseEvent" },
      ]}
    />
  </div>
  {test(async ({ expect, user }) => {
    const box = pocket.el.querySelector("input")!;
    await user.click(box);
    const clone = [...pocket.el.querySelectorAll('[role="option"]')].find(
      (li) => li.textContent?.trim() === "CloneCourseEvent",
    )!;
    await user.click(clone);

    expect(pocket.value).toBe("y");
    expect(box.value).toBe("CloneCourseEvent");
  })}
{/snippet}

<!-- Its label is its accessible name: what a screen reader says, and what a test finds it by. -->
{#snippet foundByItsLabel(
  SearchSelect: typeof Self,
  pocket: { el: HTMLDivElement; value: Widen<""> },
  test: Test,
)}
  <div bind:this={pocket.el}>
    <SearchSelect bind:value={pocket.value} label="Panel" options={[{ value: "x", label: "CreateCourse" }]} />
    <SearchSelect bind:value={pocket.value} label="Course" options={[{ value: "a", label: "Intro" }]} />
  </div>
  {test(async ({ expect }) => {
    const boxes = [...pocket.el.querySelectorAll('[role="combobox"]')];
    expect(boxes.map((box) => box.getAttribute("aria-label"))).toEqual(["Panel", "Course"]);
  })}
{/snippet}
