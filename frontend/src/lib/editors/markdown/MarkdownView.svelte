<!--
  @component
  A Markdown file as GitHub would draw it, beside its text or in its place
  (`BESIDE` in `documents/views.ts`), and as an old version in the History
  dialog.

  ONLY A VIEW: it reads the shared text and never writes it. What it puts in
  the page comes from `render.ts`, which says why that is safe. Only the
  blocks that changed are put there again (`blocks.ts`), so a selection, an
  open `<details>` and the reader's place live through somebody's typing.

  ```svelte
  <MarkdownView path="notes.md" text={room.text} {workspace} {open} {editor} />
  ```
-->
<script lang="ts">
  import { flushSync, onDestroy, untrack } from "svelte";
  import "katex/dist/katex.min.css";
  import "./preview.css";
  import type { BesideProps } from "../../documents/views";
  import { ID_PREFIX, targetOf } from "./addresses";
  import { keep, type Kept } from "./blocks";
  import { startDrawer, type Drawer } from "./draw";
  import { Pictures } from "./pictures";
  import { keepTogether } from "./together";
  import type Self from "./MarkdownView.svelte";
  import type { Test, Widen } from "../../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./MarkdownView.harness";

  type Props = Pick<BesideProps, "path" | "text" | "workspace" | "open" | "editor" | "shown"> & {
    /** What makes the blocks of a file. A worker, except in tests, which have none. */
    drawer?: Drawer;
  };

  let { path, text, workspace, open, editor, shown = true, drawer = startDrawer() }: Props = $props();

  let scroller = $state<HTMLElement>();
  let page = $state<HTMLElement>();
  let blocks = $state.raw<Kept[]>();
  let failure = $state<string>();

  /**
   * Often enough to be live. A file that takes longer than this to draw rests
   * as long as it took, one given up on too, so that half of the time at least
   * is left for everything else.
   */
  const PAUSE_MS = 80;

  let isBehind = true;
  let pause = PAUSE_MS;
  let isDrawing = false;
  let isGone = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let together: ReturnType<typeof keepTogether> | undefined;
  let pictures: Pictures | undefined;

  /** Which `<details>` in a block are open, before it is drawn again. */
  const openIn = (block: Element | undefined) => [...(block?.querySelectorAll("details") ?? [])].map((one) => one.open);

  const put = (next: Kept[]) => {
    const was = new Map((blocks ?? []).map((block, at) => [block.key, { html: block.html, open: openIn(page?.children[at]) }]));
    blocks = next;
    flushSync();
    next.forEach(({ key, html }, at) => {
      const before = was.get(key);
      if (!before || before.html === html || before.open.length === 0) return;
      page?.children[at]?.querySelectorAll("details").forEach((one, index) => (one.open = before.open[index] ?? one.open));
    });
    if (page) pictures?.show(page, path);
    together?.stay();
  };

  const redraw = async () => {
    if (!isBehind || isDrawing || isGone || !shown) return;
    [isBehind, isDrawing] = [false, true];
    const began = performance.now();
    const result = await drawer.draw(text.toString()).then(
      (drawn) => ({ drawn }),
      (reason: unknown) => ({ reason: reason instanceof Error ? reason.message : String(reason) }),
    );
    isDrawing = false;
    pause = Math.max(PAUSE_MS, performance.now() - began);
    if (isGone) return;
    const isNewer = isBehind;
    if ("drawn" in result) put(keep(blocks ?? [], result.drawn));
    failure = "reason" in result ? result.reason : undefined;
    // Tried again when it is next looked at, not over and over: it may be the network, or the computer, that was slow.
    isBehind ||= failure !== undefined;
    if (isNewer) redrawSoon();
  };
  const redrawSoon = () => {
    timer ??= setTimeout(() => {
      timer = undefined;
      void redraw();
    }, pause);
  };

  $effect(() => {
    const changed = () => {
      isBehind = true;
      redrawSoon();
    };
    text.observe(changed);
    return () => text.unobserve(changed);
  });
  /** Out of sight it is not drawn, only caught up when it is looked at. */
  $effect(() => {
    if (shown) untrack(() => void redraw());
  });

  $effect(() => {
    if (!page || !scroller) return;
    const [now, preview] = [editor, { scroller, page }];
    return untrack(() => {
      const both = (together = keepTogether({ ...preview, lines: () => blocks ?? [], isBehind: () => isBehind || isDrawing }, now));
      both.stay();
      return () => {
        both.dispose();
        together = undefined;
      };
    });
  });

  $effect(() => {
    const [root, at] = [page, path];
    if (!root) return;
    const mine = (pictures = new Pictures(workspace, () => mine.show(root, at)));
    mine.show(root, at);
    return () => {
      mine.dispose();
      pictures = undefined;
    };
  });

  onDestroy(() => {
    isGone = true;
    drawer.end();
    clearTimeout(timer);
    clearTimeout(noticeTimer);
  });

  /** Said once and then let go of: a link that leads nowhere. */
  let notice = $state<string>();
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  const say = (message: string) => {
    notice = message;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => (notice = undefined), 4000);
  };

  const goTo = (id: string) => {
    const name = CSS.escape(`${ID_PREFIX}${id}`);
    const target = page?.querySelector<HTMLElement>(`[id="${name}"], [name="${name}"]`);
    if (!scroller) return;
    if (!target && !["", "top"].includes(id)) return say(`There is no heading here called ${id}.`);
    if (!target) return void (scroller.scrollTop = 0);
    for (let around = target.closest("details"); around; around = around.parentElement?.closest("details") ?? null) around.open = true;
    scroller.scrollTop += target.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    // The keyboard goes on from there, as it does after a link to a part of any page.
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
  };

  /**
   * A link to a file opens it here, and one to a heading goes there. Heard on
   * the page itself, not where Svelte hears clicks, so that it is answered
   * before the app's router asks whether anybody has.
   */
  const follow = (element: HTMLElement) => {
    const clicked = (event: MouseEvent) => {
      const link = event.target instanceof Element ? event.target.closest<HTMLElement>("a[data-address]") : null;
      if (!link) return;
      event.preventDefault();
      if (event.type === "auxclick" && event.button !== 1) return;
      const target = targetOf(link.dataset.address ?? "", path);
      if (target?.to === "here") goTo(target.id);
      else if (target?.to === "file") {
        if (!open) say("Links to files are followed from the file itself, not from an old version.");
        else if (!open(target.path)) say(`There is no file here called ${target.path || "that"}.`);
      }
    };
    element.addEventListener("click", clicked);
    element.addEventListener("auxclick", clicked);
    return () => {
      element.removeEventListener("click", clicked);
      element.removeEventListener("auxclick", clicked);
    };
  };
</script>

<div class="markdown-preview" data-region="markdown-preview">
  {#if failure !== undefined}
    <p class="text-destructive shrink-0 border-b px-3 py-1.5 text-xs" data-region="markdown-failure" role="status">
      This file can't be drawn as it is now{blocks?.length ? ", so this is how it was" : ""}. Its text is safe.
      <span class="opacity-70">({failure})</span>
    </p>
  {/if}
  <!-- Reached by Tab, so that somebody without a mouse can scroll it. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div class="scroller" bind:this={scroller} tabindex="0" role="region" aria-label="Preview of {path}">
    <article class="markdown-body" bind:this={page} {@attach follow}>
      {#each blocks ?? [] as block (block.key)}
        <div>{@html block.html}</div>
      {/each}
    </article>
    {#if blocks?.length === 0}
      <p class="text-muted-foreground px-6 text-sm">Nothing is written here yet.</p>
    {/if}
  </div>
  {#if notice}
    <p class="notice bg-popover text-popover-foreground rounded-md border px-3 py-1.5 text-xs shadow-sm" data-region="markdown-notice" role="status">
      {notice}
    </p>
  {/if}
</div>

<!--
  Somebody types in one paragraph: it is drawn again and nothing else is, and
  what the reader opened inside it stays open.
-->
{#snippet onlyWhatChangedIsDrawnAgain(MarkdownView: typeof Self, pocket: { root: HTMLElement }, h: typeof harness, test: Test)}
  {@const fixture = h.fixture(h.NOTES)}
  <div bind:this={pocket.root} style="height: 400px"><MarkdownView {...fixture.props} /></div>
  {test(async ({ expect, waitFor, capture }) => {
    await waitFor(() => expect(pocket.root.querySelectorAll("h1, details")).toHaveLength(2));
    const [heading, details] = [pocket.root.querySelector("h1"), () => pocket.root.querySelector("details")!];
    details().open = true;
    await capture?.(pocket.root);

    fixture.type("hidden", "well hidden");
    await waitFor(() => expect(details().textContent).toContain("well hidden"));
    expect(details().open).toBe(true);
    expect(pocket.root.querySelector("h1")).toBe(heading);
  })}
{/snippet}

<!--
  A link to a file of the workspace opens it, found from where this one is.
  One to nothing says so. One to a heading takes the keyboard there, opening
  the `<details>` it is in. None of them moves the page.
-->
{#snippet linksAreFollowedHere(MarkdownView: typeof Self, pocket: { root: HTMLElement }, h: typeof harness, test: Test)}
  {@const fixture = h.fixture(h.LINKS)}
  <div bind:this={pocket.root}><MarkdownView {...fixture.props} /></div>
  {test(async ({ expect, waitFor }) => {
    await waitFor(() => expect(pocket.root.querySelectorAll("a")).toHaveLength(6));
    const click = (text: string) => {
      const link = [...pocket.root.querySelectorAll("a")].find((one) => one.textContent === text)!;
      return link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    };
    expect(click("the plan")).toBe(false);
    expect(fixture.opened).toEqual(["notes/plan.md"]);
    expect(click("gone")).toBe(false);
    await waitFor(() => expect(pocket.root.querySelector('[data-region="markdown-notice"]')?.textContent).toContain("notes/gone.md"));
    expect(click("the end")).toBe(false);
    expect(document.activeElement?.textContent).toBe("The end");
    expect(click("the hidden")).toBe(false);
    expect(document.activeElement?.textContent).toBe("Hidden");
    expect([...pocket.root.querySelectorAll("details")].map((one) => one.open)).toEqual([true, true]);
    expect(click("no part")).toBe(false);
    await waitFor(() => expect(pocket.root.querySelector('[data-region="markdown-notice"]')?.textContent).toContain("no heading here called nowhere"));
    expect(location.hash).toBe("");
    const outside = [...pocket.root.querySelectorAll("a")].at(-1)!;
    expect([outside.target, outside.rel, outside.href]).toEqual(["_blank", "noopener noreferrer", "https://example.com/"]);
  })}
{/snippet}

<!--
  Pictures are the workspace's own files, shown again when one changes. An SVG
  is never at an address of the app's, and one that isn't there is its name.
-->
{#snippet picturesAreFilesOfTheWorkspace(MarkdownView: typeof Self, pocket: { root: HTMLElement }, h: typeof harness, test: Test)}
  {@const fixture = h.fixture("![A chart](chart.png) ![A plan](/plan.svg) ![Lost](lost.png)")}
  <div bind:this={pocket.root}><MarkdownView {...fixture.props} /></div>
  {test(async ({ expect, waitFor }) => {
    const sources = () => [...pocket.root.querySelectorAll("img")].map((one) => one.getAttribute("src"));
    await waitFor(() => expect(sources()).toEqual(["blob:1 image/png", "data:image/svg+xml,%3Csvg%2F%3E", null]));
    fixture.change("notes/chart.png");
    await waitFor(() => expect(sources()[0]).toBe("blob:2 image/png"));
    expect(fixture.revoked).toEqual(["blob:1 image/png"]);
  })}
{/snippet}

<!--
  Out of sight it draws nothing, and catches up when it is turned to. A file
  that can't be drawn says so, over the file as it last was.
-->
{#snippet drawnOnlyWhenLookedAt(MarkdownView: typeof Self, pocket: { root: HTMLElement; isShown: Widen<false> }, h: typeof harness, test: Test)}
  {@const fixture = h.fixture("First")}
  <div bind:this={pocket.root}><MarkdownView {...fixture.props} shown={pocket.isShown} /></div>
  {test(async ({ expect, waitFor }) => {
    fixture.type("First", "Second");
    await h.sleep(200);
    expect(fixture.drawn).toEqual([]);
    pocket.isShown = true;
    await waitFor(() => expect(pocket.root.querySelector("p")?.textContent).toBe("Second"));
    expect(fixture.drawn).toEqual(["Second"]);

    fixture.type("Second", h.UNDRAWABLE);
    await waitFor(() => expect(pocket.root.querySelector('[data-region="markdown-failure"]')).not.toBe(null));
    expect(pocket.root.querySelector("article")?.textContent).toContain("Second");
    fixture.type(h.UNDRAWABLE, "Third");
    await waitFor(() => expect(pocket.root.querySelector("article")?.textContent).toContain("Third"));
    expect(pocket.root.querySelector('[data-region="markdown-failure"]')).toBe(null);
  })}
{/snippet}

<!--
  What couldn't be drawn is tried again when it is looked at again, once each
  time, though nobody has typed: the worker may not have loaded.
-->
{#snippet triedAgainAtTheNextLook(MarkdownView: typeof Self, pocket: { root: HTMLElement; isShown: Widen<true> }, h: typeof harness, test: Test)}
  {@const fixture = h.fixture("First")}
  {@const drawer = h.failingOnce(fixture.props.drawer)}
  <div bind:this={pocket.root}><MarkdownView {...fixture.props} {drawer} shown={pocket.isShown} /></div>
  {test(async ({ expect, waitFor }) => {
    pocket.isShown = true;
    const failure = () => pocket.root.querySelector('[data-region="markdown-failure"]');
    await waitFor(() => expect(failure()).not.toBe(null));
    await h.sleep(300);
    expect(fixture.drawn).toEqual([]);
    pocket.isShown = false;
    await h.sleep(20);
    pocket.isShown = true;
    await waitFor(() => expect(pocket.root.querySelector("p")?.textContent).toBe("First"));
    expect(failure()).toBe(null);
    expect(fixture.drawn).toEqual(["First"]);
  })}
{/snippet}

<!--
  A file slow to draw rests as long as it took before it is drawn again, with
  what was typed meanwhile, and closing the preview ends what draws it.
-->
{#snippet slowFilesRest(MarkdownView: typeof Self, pocket: { root: HTMLElement; isClosed: Widen<false> }, h: typeof harness, test: Test)}
  {@const fixture = h.fixture("First", 300)}
  <div bind:this={pocket.root}>
    {#if !pocket.isClosed}<MarkdownView {...fixture.props} />{/if}
  </div>
  {test(async ({ expect, waitFor }) => {
    await waitFor(() => expect(fixture.drawn).toEqual(["First"]));
    fixture.type("First", "Second");
    await waitFor(() => expect(fixture.times).toHaveLength(2), { timeout: 4000 });
    const [first, second] = fixture.times as [{ from: number; to: number }, { from: number; to: number }];
    expect(fixture.drawn).toEqual(["First", "Second"]);
    expect(second.from - first.to).toBeGreaterThan(250);
    expect(fixture.ended).toBe(0);
    pocket.isClosed = true;
    await waitFor(() => expect(fixture.ended).toBe(1));
  })}
{/snippet}

<style>
  /*
   * `contain` is the last word on what a file may cover: nothing in here is
   * painted outside this box, however it is placed.
   */
  .markdown-preview {
    position: relative;
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 100%;
    min-width: 0;
    min-height: 0;
    contain: content;
    background: var(--background);
  }
  .scroller {
    position: relative;
    flex: 1;
    min-height: 0;
    overflow: auto;
    overflow-anchor: none;
  }
  .scroller:focus-visible {
    outline: 2px solid var(--ring);
    outline-offset: -2px;
  }
  article {
    box-sizing: border-box;
    max-width: 56rem;
    margin: 0 auto;
    padding: 1.25rem 1.5rem 3rem;
  }
  .notice {
    position: absolute;
    right: 1rem;
    bottom: 1rem;
    left: 1rem;
    width: fit-content;
    margin: 0 auto;
  }
</style>
