<!--
  @component
  A stripped-down copy of the workspace's three-column layout, for the tests
  of "maximize the editor" below. Nothing in the app uses it.
-->
<script lang="ts">
  /**
   * The part of `Workspace.svelte`'s layout that "maximize the editor" is
   * built out of, and nothing else: three columns with the dock in the
   * middle, the tree and the tutor standing in as colored boxes, and the
   * dock's tab drawn by our own `DefaultDockTab` so a double-click on it
   * reaches `maximization.toggle`.
   *
   * IT EXISTS FOR ITS TESTS, below. Nothing in the app imports it, so it is
   * never built; it is here because the two library behaviors it proves are
   * only meaningful against a real arrangement:
   *
   * NEITHER IS OURS. Hiding a grid panel is dockview's `api.setVisible`, and a
   * double-click on a tab only reaches anything because the dock is given a
   * `defaultTab` snippet to render instead of its own built-in tab. Both are
   * the kind of thing that goes quietly wrong on a version bump -- the panel
   * stays where it was, or the tab is drawn by upstream and the handler is
   * never attached -- and neither failure says anything in a console.
   */
  import {
    type AuxiliaryDockPanelProps,
    DefaultDockTab,
    DockView,
    GridView,
    Orientation,
    type PanelProps,
    type ViewAPI,
  } from "../dockview";
  import "../dockview/styles/dockview.css";
  import { LayoutPriority } from "dockview";
  import type { Maximization } from "./maximized.svelte";
  import type Self from "./MaximizeArrangement.svelte";
  import type {
    Test,
    Widen,
  } from "../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./MaximizeArrangement.harness";

  let {
    maximization,
    onready,
  }: {
    maximization: Maximization;
    /** Once the grid has built itself, so a test knows when to look. */
    onready?: () => void;
  } = $props();
</script>

{#snippet tree()}
  <div class="bg-sidebar grid h-full place-items-center" data-region="tree">
    Explorer
  </div>
{/snippet}
{#snippet tutor()}
  <div class="bg-sidebar grid h-full place-items-center" data-region="tutor">
    Tutor
  </div>
{/snippet}
{#snippet fileTab(props: AuxiliaryDockPanelProps["tab"])}
  <DefaultDockTab {...props} ondblclick={maximization.toggle} />
{/snippet}
{#snippet file()}
  <div class="grid h-full place-items-center" data-region="file">
    exercise.py
  </div>
{/snippet}
{#snippet dock({
  params: { onready: docked },
}: PanelProps<
  "grid",
  { onready: (api: ViewAPI<"dock", { file: typeof file }>) => void }
>)}
  <div class="h-full min-h-0 w-full min-w-0" data-region="documents">
    <DockView
      theme="githubLight"
      snippets={{ file }}
      defaultTab={{ snippet: fileTab }}
      onReady={({ api }) => docked(api)}
    />
  </div>
{/snippet}

<div
  class="dockview-theme-github-light bg-background"
  style="height: 260px; width: 100%"
>
  <GridView
    snippets={{ tree, dock, tutor }}
    orientation={Orientation.HORIZONTAL}
    proportionalLayout={false}
    onReady={async ({ api }) => {
      let tabs: ViewAPI<"dock", { file: typeof file }> | undefined;
      const middle = await api.addSnippetPanel(
        "dock",
        { onready: (dockApi) => (tabs = dockApi) },
        { priority: LayoutPriority.High },
      );
      const [left, right] = await Promise.all([
        api.addSnippetPanel(
          "tree",
          {},
          {
            size: 160,
            position: { direction: "left", referencePanel: middle.reference },
          },
        ),
        api.addSnippetPanel(
          "tutor",
          {},
          {
            size: 160,
            position: { direction: "right", referencePanel: middle.reference },
          },
        ),
      ]);
      maximization.apply = (to) => {
        left.panel.api.setVisible(!to);
        right.panel.api.setVisible(!to);
      };
      await tabs?.addSnippetPanel("file", {}, { title: "exercise.py" });
      onready?.();
    }}
  />
</div>

<!--
  The tab's double-click is ours, and reaches the workspace. What it toggles
  is `Maximization`, and what `apply` does is dockview's -- this is the half
  that needs no layout: the gesture arrives, and the grid is told.
-->
{#snippet doubleClickToggles(
  MaximizeArrangement: typeof Self,
  pocket: { shell: HTMLElement; ready: Widen<false> },
  h: typeof harness,
  test: Test,
)}
  {@const maximization = h.createMaximization()}
  {@const recorder = h.recordApplies(maximization)}
  <div bind:this={pocket.shell}>
    <MaximizeArrangement {maximization} onready={() => (pocket.ready = true)} />
  </div>
  {test(async ({ expect, waitFor }) => {
    await waitFor(() => expect(pocket.ready).toBe(true), { timeout: 2_000 });

    h.doubleClick(pocket.shell);
    expect(maximization.on).toBe(true);
    expect(recorder).toEqual([true]);

    h.doubleClick(pocket.shell);
    expect(maximization.on).toBe(false);
    expect(recorder).toEqual([true, false]);
  })}
{/snippet}

<!--
  And the half that does: a double-click on the tab takes the workspace, and
  gives it back -- the neighbors go to zero width, the documents take what
  they gave up, and come back at exactly the size they were.
-->
{#snippet takesTheWorkspaceAndGivesItBack(
  MaximizeArrangement: typeof Self,
  pocket: { shell: HTMLElement; ready: Widen<false> },
  h: typeof harness,
  test: Test,
)}
  {@const maximization = h.createMaximization()}
  <div bind:this={pocket.shell}>
    <MaximizeArrangement {maximization} onready={() => (pocket.ready = true)} />
  </div>
  {test(async ({ expect, note, capture, context, waitFor }) => {
    h.needsRealLayout(context, "it measures the columns' widths");
    await waitFor(() => expect(pocket.ready).toBe(true), { timeout: 2_000 });
    await h.sleep(400);

    const before = h.widths(pocket.shell);
    note(
      `before: tree ${before.tree}, documents ${before.documents}, tutor ${before.tutor}`,
    );
    await capture(pocket.shell, "before");
    expect(before.tree).toBeGreaterThan(0);
    expect(before.tutor).toBeGreaterThan(0);

    h.doubleClick(pocket.shell);
    await h.sleep(200);

    const during = h.widths(pocket.shell);
    note(
      `maximized: tree ${during.tree}, documents ${during.documents}, tutor ${during.tutor}`,
    );
    await capture(pocket.shell, "maximized");

    expect(maximization.on).toBe(true);
    expect(during.tree).toBe(0);
    expect(during.tutor).toBe(0);
    // The width the two gave up went to the documents, which is the whole ask
    // -- hiding them without widening the editor would be a bug that looked
    // like the feature.
    expect(during.documents).toBeGreaterThan(before.documents);

    h.doubleClick(pocket.shell);
    await h.sleep(200);

    const after = h.widths(pocket.shell);
    note(`restored: tree ${after.tree}, tutor ${after.tutor}`);
    await capture(pocket.shell, "restored");

    expect(maximization.on).toBe(false);
    // BACK AT THE SIZE THEY WERE, which is dockview's doing rather than a
    // number kept here: a restore that guessed would be a workspace that
    // drifted a little every time somebody used this.
    expect(after.tree).toBe(before.tree);
    expect(after.tutor).toBe(before.tutor);
  })}
{/snippet}

<!--
  A file closes when it is asked to: Delete on its tab, or a click on the
  tab's cross. Any other key is somebody passing by. Nothing inside the tab
  takes the keyboard's focus, so Tab goes on to what is after it.
-->
{#snippet onlyDeleteOrTheCrossCloses(
  MaximizeArrangement: typeof Self,
  pocket: { shell: HTMLElement; ready: Widen<false> },
  h: typeof harness,
  test: Test,
)}
  <div bind:this={pocket.shell}>
    <MaximizeArrangement maximization={h.createMaximization()} onready={() => (pocket.ready = true)} />
  </div>
  {test(async ({ expect, note, waitFor }) => {
    await waitFor(() => expect(pocket.ready).toBe(true), { timeout: 2_000 });
    const open = () => pocket.shell.querySelectorAll(".dv-default-tab").length;
    const inTab = [...pocket.shell.querySelectorAll<HTMLElement>(".dv-tab, .dv-tab *")];
    const focusable = inTab.filter((element) => element.tabIndex >= 0);

    note(`takes the focus → ${focusable.map((element) => element.className).join(", ")}`);
    expect(focusable.map((element) => element.getAttribute("role"))).toEqual(["tab"]);

    for (const key of ["Tab", "ArrowDown", "a", "Escape", "Enter"]) {
      for (const element of inTab) h.press(element, key);
      expect({ key, open: open() }).toEqual({ key, open: 1 });
    }

    h.press(focusable[0], "Delete");
    expect(open()).toBe(0);
  })}
{/snippet}

<!-- And the cross, which only the pointer has. -->
{#snippet theCrossCloses(
  MaximizeArrangement: typeof Self,
  pocket: { shell: HTMLElement; ready: Widen<false> },
  h: typeof harness,
  test: Test,
)}
  <div bind:this={pocket.shell}>
    <MaximizeArrangement maximization={h.createMaximization()} onready={() => (pocket.ready = true)} />
  </div>
  {test(async ({ expect, waitFor }) => {
    await waitFor(() => expect(pocket.ready).toBe(true), { timeout: 2_000 });
    pocket.shell.querySelector<HTMLElement>(".dv-default-tab-action")?.click();
    expect(pocket.shell.querySelectorAll(".dv-default-tab")).toHaveLength(0);
  })}
{/snippet}
