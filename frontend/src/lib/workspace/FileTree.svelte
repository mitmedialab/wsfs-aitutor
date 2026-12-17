<!--
  @component
  The workspace's files as a tree: open, create, rename, move, delete,
  upload and download, each sent to the workspace as a transaction. Drawn
  from `model`, which also announces what happened (`added`, `removed`,
  `renamed`, `open`) for the dock to follow.

  ```svelte
  <FileTree model={new Model(workspace)} />
  ```
-->
<script lang="ts" module>
  /*
   * The tree's state, and the types its users name: made in `tree-model.ts`,
   * and exported here as they always were.
   */
  export { Model } from "./tree-model";
  export type { Directory, Entry, Id, Snapshot } from "./tree-model";
  import type { Model } from "./tree-model";

  export type Props = {
    /** The tree's state, over one workspace. Make one per workspace and keep it. */
    model: Model;
    /**
     * Whether this panel offers anything that CHANGES the workspace.
     *
     * Read-only leaves the tree entirely usable -- expanding, selecting,
     * opening, downloading -- and takes away the four that write: new file,
     * new folder, rename, delete. Upload goes with them, being a create by
     * another name. What is left says so, in the menu and under the tree,
     * because a menu that is quietly shorter reads as a bug.
     *
     * Defaults to what the model was built with. See `Model.readonly`.
     */
    readonly?: boolean;
    /** Whether Download is offered at all. Defaults to `Model.downloadable`. */
    downloadable?: boolean;
  };
</script>

<script lang="ts">
  import { onDestroy } from "svelte";
  import { ContextMenu, Tree, entries } from "../filetree";
  import { themes } from "../filetree/themes";
  import { appearance } from "./appearance.svelte";
  import MenuLayer from "./MenuLayer.svelte";
  import { Button } from "../components/ui/button";
  import DownloadIcon from "@lucide/svelte/icons/download";
  import UploadIcon from "@lucide/svelte/icons/upload";
  import FilePlusIcon from "@lucide/svelte/icons/file-plus";
  import FolderPlusIcon from "@lucide/svelte/icons/folder-plus";
  import LockIcon from "@lucide/svelte/icons/lock";
  import { chosen, download, foldersFor } from "./transfer";
  import { bothSpellings, numbered, renames, type Path } from "./tree-paths";
  import { syncingTree } from "./tree-sync.svelte";
  import { READ_ONLY, root, treeMenu } from "./tree-menu.svelte";
  import type Self from "./FileTree.svelte";
  import type { Test } from "../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./FileTree.harness";

  let {
    model,
    readonly = model.readonly,
    downloadable = model.downloadable,
  }: Props = $props();

  /**
   * The tree's palette, which is a fetch rather than a class: its themes are
   * split out of the bundle, so the shell paints its own way for the frame or
   * two before this arrives.
   */
  let theme = $state("");

  $effect(() => {
    const name = appearance.treeTheme;
    let live = true;
    themes.css(name).then((css) => live && (theme = css));
    return () => (live = false);
  });

  const { workspace, tree } = $derived(model);

  /**
   * The tree and the workspace, kept in step: changes from the workspace
   * drawn, gestures in the tree sent to it (or put back). See
   * `tree-sync.svelte.ts`.
   */
  const sync = syncingTree({
    model: () => model,
    readonly: () => readonly,
    renames,
  });

  onDestroy(() => tree.dispose());

  /**
   * Keeps a copy of what is at `path` -- the file, or the folder as a zip.
   *
   * `""` is the workspace itself, which is what the buttons below and the
   * menu on the tree's own empty space both act on.
   */
  const keepACopy = (path: Path) => {
    if (!downloadable) return;
    void download(workspace, path).catch((trouble) =>
      console.error(`could not download ${path || "the workspace"}`, trouble),
    );
  };

  /**
   * A path no row in the tree is using, under either spelling -- and that
   * nothing else in the same upload has already been promised.
   */
  const vacant = (path: Path, reservations: ReadonlySet<Path>): Path => {
    const taken = (candidate: Path) =>
      bothSpellings(candidate).some(
        (spelling) => tree.item(spelling) !== null || reservations.has(spelling),
      );
    let suffix = 0;
    let candidate = path;
    while (taken(candidate)) candidate = numbered(path, ++suffix);
    return candidate;
  };

  /**
   * Where an uploaded path lands.
   *
   * Only its FIRST segment can collide with anything already here -- what is
   * below that is inside something this upload is bringing with it -- so that
   * is the only segment renamed, and every file under a folder renamed this
   * way follows it. Merging into an existing folder of the same name would be
   * the other answer, and it is the one that can overwrite somebody's work.
   */
  const placing = () => {
    const placements = new Map<string, string>();
    // Nothing in the tree yet, because nothing has been added yet -- so the
    // names this upload has already spoken for are only written down here.
    const reservations = new Set<string>();
    return (path: Path): Path => {
      const [head = "", ...rest] = path.split("/");
      const inFolder = rest.length > 0;
      const key = inFolder ? `${head}/` : head;
      let free = placements.get(key);
      if (free === undefined) {
        free = vacant(key, reservations);
        placements.set(key, free);
        for (const spelling of bothSpellings(free)) reservations.add(spelling);
      }
      return inFolder ? `${free}${rest.join("/")}` : free;
    };
  };

  /**
   * Files from a disk, added exactly as a person adds them.
   *
   * Folders first and shallowest first, because a create names its parent by
   * id and the parent has to exist before the child asks for it. Everything
   * after that is `tree.add`, which is the same call the tree makes when a
   * draft is finally named -- so the workspace, the mapping and the outbox
   * hear about these the one way they hear about anything.
   */
  const receive = async (files: readonly File[]) => {
    if (files.length === 0) return;
    const place = placing();
    const landing = (await chosen(files)).map((one) => ({
      ...one,
      path: place(one.path),
    }));

    // One at a time, and waiting: see `lastSubmitted` in `tree-sync`. The
    // ROW appears at once either way -- what is being waited for is the
    // server's answer, and only so that what goes inside has somewhere to go.
    for (const folder of foldersFor(landing.map((one) => one.path))) {
      if (tree.item(folder) !== null) continue;
      await sync.addFolderAndWait(folder);
    }

    for (const one of landing) sync.addRow(one.path, one);
  };

  let picker = $state<HTMLInputElement>();

  const askForFiles = () => picker?.click();

  const picked = (event: Event) => {
    const input = event.currentTarget as HTMLInputElement;
    const files = [...(input.files ?? [])];
    // Cleared before the work starts, so choosing the same file twice in a
    // row is still a change the input reports.
    input.value = "";
    void receive(files).catch((trouble) =>
      console.error("could not upload", trouble),
    );
  };

  /** The right-click menu, for a row and for the space around them. See `tree-menu.svelte.ts`. */
  const menu = treeMenu({
    tree: () => tree,
    readonly: () => readonly,
    downloadable: () => downloadable,
    keepACopy,
    askForFiles,
  });
</script>

<!-- Three rows: the two that MAKE something, the tree, which fills what is
     left so the empty space below the last entry is still the tree's --
     which is the whole point of the menu above -- and the two that move the
     workspace on and off this machine.

     THE MAKING PAIR IS AT THE TOP because it is the only half of this panel
     nothing else announces. Download and Upload are about a workspace that
     already exists and can wait to be found; a student who has not learnt
     that a right click offers anything has no way to make their first file,
     and an explorer they cannot put a file into is not an explorer. The
     right click still does everything these do, and more precisely -- these
     two say the root, that one says wherever you clicked. -->
<div class="explorer" class:readonly>
  <!-- Chrome: about the workspace rather than part of what the panel shows,
       so it keeps its size while the tree grows.

       GONE ENTIRELY when the panel is read-only, rather than disabled in
       place. Two greyed buttons at the top of a panel are a promise that
       something elsewhere will turn them on, and nothing will; the strip
       under the tree says why they are not there. -->
  {#if !readonly}
    <div
      class="flex shrink-0 gap-1 border-b p-1.5"
      data-region="tree-new"
      data-text-scale="chrome"
    >
      <Button
        variant="ghost"
        size="sm"
        class="flex-1"
        title="New file at the top level of the workspace"
        onclick={() => entries.add(tree, root, "file")}
      >
        <FilePlusIcon />
        New file
      </Button>
      <Button
        variant="ghost"
        size="sm"
        class="flex-1"
        title="New folder at the top level of the workspace"
        onclick={() => entries.add(tree, root, "folder")}
      >
        <FolderPlusIcon />
        New folder
      </Button>
    </div>
  {/if}

  <div
    class="tree"
    data-region="tree"
    bind:this={menu.surface}
    oncontextmenu={menu.asked}
    role="presentation"
  >
    <!--
      THE ONE PANEL THAT IS SCALED RATHER THAN RESIZED, and it has to be.

      Everywhere else, `--wsfs-text-scale` moves font sizes and leaves the
      layout alone. The tree cannot be asked that: it is virtualised, so its
      row positions are computed in JavaScript from an item height fixed when
      the model was built, and a stylesheet that grows the type without
      growing the rows gets text in 30px slots -- clipped, and overlapping the
      moment anything scrolls. The height is not ours to move; there is no
      setter for it, and rebuilding the model to change it would throw away
      every expansion, selection and half-typed rename in the panel.

      `zoom` moves both together, because it scales the coordinate space the
      tree does its own arithmetic in -- rows, indents, icons and type at
      once, all still consistent with each other. It is applied HERE, to the
      tree alone, and not to the region around it: the menu is drawn on that
      region and places itself from viewport coordinates, which a zoom would
      multiply a second time.

      And no `contextMenu` snippet, which is what leaves the tree composed
      without a menu at all -- see the surface above.
    -->
    <Tree.Component
      model={tree}
      style="height: 100%; zoom: var(--wsfs-text-scale, 1); {theme}"
    />

    {#if menu.context}
      <MenuLayer anchor={menu.context.anchorRect}>
        <!--
          The tree's palette, on a menu that is not inside the tree: it reads
          `--trees-*` for its colours, and would otherwise wear the neutral
          fallbacks while everything around it wore the theme. Its SIZE comes
          from the panel -- see the stylesheet below.
        -->
        <div class="menu" style={theme}>
          <ContextMenu.Component
            context={menu.context}
            actions={menu.actionsOn(menu.on, menu.context)}
          />
        </div>
      </MenuLayer>
    {/if}
  </div>

  <!-- Chrome, the same way, and the mirror of the strip at the top.

       READ-ONLY KEEPS ITS DOWNLOAD AND SAYS WHY IT KEPT ONLY THAT. This is
       the bottom of the panel, which is where a reader ends up once they have
       looked for the thing they wanted and not found it -- and the one line
       here answers the question the whole panel raises, so it is a sentence
       and not a badge. Upload goes with the making pair above: it is a create
       with a file picker in front of it. -->
  <div
    class="flex shrink-0 flex-col gap-1 border-t p-1.5"
    data-region="tree-actions"
    data-text-scale="chrome"
  >
    {#if downloadable || !readonly}
      <div class="flex gap-1">
        {#if downloadable}
          <Button
            variant="ghost"
            size="sm"
            class="flex-1"
            title="Download the whole workspace"
            onclick={() => keepACopy("")}
          >
            <DownloadIcon />
            Download
          </Button>
        {/if}
        {#if !readonly}
          <Button
            variant="ghost"
            size="sm"
            class="flex-1"
            title="Add files from this machine"
            onclick={askForFiles}
          >
            <UploadIcon />
            Upload
          </Button>
        {/if}
      </div>
    {/if}
    {#if readonly}
      <p
        class="text-muted-foreground flex items-start gap-1.5 px-1 pb-0.5 text-(length:--text-2xs) leading-snug"
        data-region="tree-readonly"
      >
        <LockIcon class="mt-px size-3 shrink-0" aria-hidden="true" />
        <span>{READ_ONLY}</span>
      </p>
    {/if}
  </div>
</div>

<!-- Outside the tree, because the tree is where a right click means the root
     and a click landing on this would be one. Nobody ever sees it: the
     buttons and the menu both reach it by asking it to open. -->
<input
  class="picker"
  type="file"
  multiple
  bind:this={picker}
  onchange={picked}
  tabindex="-1"
  aria-hidden="true"
/>

<!--
  TESTS. The panel against a workspace that holds three entries and refuses
  every gesture (see `FileTree.harness.ts`), one panel per test: a draft row
  is held open by FOCUS, and a document has one focus between all of them --
  in the old harness, run side by side, the click that started the next test
  blurred the input the last one was still looking at, the tree read that as
  a name submitted empty ("Name cannot be empty") and took the row away again.
  Under Vitest they run one after another; on the dev server each is a page.
-->

{#snippet folderMenuMakesThingsInside(
  FileTree: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const model = h.writable()}
  <div bind:this={pocket.panel} style="height: 320px; width: 260px">
    <FileTree {model} />
  </div>
  {test(async ({ expect, note, capture }) => {
    await h.drawn();
    h.rightClick(h.rowFor(pocket.panel, "lib/"));
    await h.frames(2);

    const labels = h.labelsIn(pocket.panel);
    note(`lib/ → ${labels.join(" · ")}`);
    await capture(pocket.panel);

    // A folder's menu offers the two that make something inside it.
    expect(labels).toContain("New file");
    expect(labels).toContain("New folder");
    expect(labels).toContain("Rename");
    expect(labels).toContain("Delete");
  })}
{/snippet}

{#snippet fileMenuDoesNot(
  FileTree: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const model = h.writable()}
  <div bind:this={pocket.panel} style="height: 320px; width: 260px">
    <FileTree {model} />
  </div>
  {test(async ({ expect, note, capture }) => {
    await h.drawn();
    h.rightClick(h.rowFor(pocket.panel, "main.py"));
    await h.frames(2);

    const labels = h.labelsIn(pocket.panel);
    note(`main.py → ${labels.join(" · ")}`);
    await capture(pocket.panel);

    expect(labels).not.toContain("New file");
    expect(labels).not.toContain("New folder");
    // Still the rest of the menu, so this is a subtraction and not a break.
    expect(labels).toContain("Rename");
    expect(labels).toContain("Download");
    expect(labels).toContain("Delete");
  })}
{/snippet}

<!--
  The regression this replaces: a chain of custom properties that resolved to
  nothing at all, leaving the rows behind the menu legible through it. A
  computed colour, so it needs the real stylesheet in a real browser.
-->
{#snippet menuIsASurface(
  FileTree: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const model = h.writable()}
  <div bind:this={pocket.panel} style="height: 320px; width: 260px">
    <FileTree {model} />
  </div>
  {test(async ({ expect, note, capture, context }) => {
    h.needsRealLayout(context, "it reads the menu's computed background");
    await h.drawn();
    h.rightClick(h.rowFor(pocket.panel, "main.py"));
    await h.frames(2);

    const menu = h.menuIn(pocket.panel);
    expect(menu).not.toBe(null);
    const background = getComputedStyle(menu!).backgroundColor;
    note(`background: ${background}`);
    await capture(pocket.panel);

    expect(background).not.toBe("rgba(0, 0, 0, 0)");
    expect(background).not.toBe("transparent");
  })}
{/snippet}

{#snippet stripNamesANewFile(
  FileTree: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const model = h.writable()}
  <div bind:this={pocket.panel} style="height: 320px; width: 260px">
    <FileTree {model} />
  </div>
  {test(async ({ expect, note, capture, user }) => {
    await h.drawn();
    const before = h.rows(pocket.panel).length;

    // The top strip names a new file at the root.
    await user.click(h.buttonNamed(pocket.panel, "New file"));
    await h.sleep(150);

    const naming = h.naming(pocket.panel);
    note(`rows ${before} → ${h.rows(pocket.panel).length}, naming: ${!!naming}`);
    await capture(pocket.panel);

    // A draft: one more row than there was, waiting to be typed into.
    expect(h.rows(pocket.panel).length).toBe(before + 1);
    expect(naming).not.toBe(null);
  })}
{/snippet}

{#snippet stripNamesANewFolder(
  FileTree: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const model = h.writable()}
  <div bind:this={pocket.panel} style="height: 320px; width: 260px">
    <FileTree {model} />
  </div>
  {test(async ({ expect, capture, user }) => {
    await h.drawn();
    const before = h.rows(pocket.panel).length;

    // And a new folder beside it.
    await user.click(h.buttonNamed(pocket.panel, "New folder"));
    await h.sleep(150);
    await capture(pocket.panel);

    expect(h.rows(pocket.panel).length).toBe(before + 1);
    expect(h.naming(pocket.panel)).not.toBe(null);
  })}
{/snippet}

{#snippet readonlyFileMenu(
  FileTree: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const model = h.sealed()}
  <div bind:this={pocket.panel} style="height: 320px; width: 260px">
    <FileTree {model} />
  </div>
  {test(async ({ expect, note, capture }) => {
    await h.drawn();
    h.rightClick(h.rowFor(pocket.panel, "main.py"));
    await h.frames(2);

    const labels = h.labelsIn(pocket.panel);
    const notes = h.notesIn(pocket.panel);
    note(`main.py → ${labels.join(" · ")}`);
    note(`saying → ${notes.join(" / ")}`);
    await capture(pocket.panel);

    // Read-only offers a file nothing but Download, and says why.
    expect(labels).toEqual(["Download"]);
    // The whole point of the note: a menu this short has to answer for itself.
    expect(notes.join(" ")).toContain("Read-only");
  })}
{/snippet}

{#snippet readonlyFolderMenu(
  FileTree: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const model = h.sealed()}
  <div bind:this={pocket.panel} style="height: 320px; width: 260px">
    <FileTree {model} />
  </div>
  {test(async ({ expect, note, capture }) => {
    await h.drawn();
    h.rightClick(h.rowFor(pocket.panel, "lib/"));
    await h.frames(2);

    const labels = h.labelsIn(pocket.panel);
    note(`lib/ → ${labels.join(" · ")}`);
    await capture(pocket.panel);

    // And offers a folder no more than it offers a file.
    expect(labels).toEqual(["Download"]);
    expect(h.notesIn(pocket.panel).join(" ")).toContain("Read-only");
  })}
{/snippet}

{#snippet readonlyChrome(
  FileTree: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const model = h.sealed()}
  <div bind:this={pocket.panel} style="height: 320px; width: 260px">
    <FileTree {model} />
  </div>
  {test(async ({ expect, note, capture }) => {
    await h.drawn();
    const labels = h.chromeLabels(pocket.panel);
    const readonlyNote = pocket.panel.querySelector('[data-region="tree-readonly"]');
    note(`chrome → ${labels.join(" · ")}`);
    note(`under the tree → ${(readonlyNote?.textContent ?? "").trim()}`);
    await capture(pocket.panel);

    // Read-only draws no making pair and no Upload, and says why under the tree.
    expect(labels).toEqual(["Download"]);
    expect(pocket.panel.querySelector('[data-region="tree-new"]')).toBe(null);
    expect(readonlyNote).not.toBe(null);
    expect((readonlyNote?.textContent ?? "").trim()).toContain("Read-only");
  })}
{/snippet}

{#snippet writableChrome(
  FileTree: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const model = h.writable()}
  <div bind:this={pocket.panel} style="height: 320px; width: 260px">
    <FileTree {model} />
  </div>
  {test(async ({ expect }) => {
    await h.drawn();
    // A writable panel still draws all four of its chrome buttons.
    expect(h.chromeLabels(pocket.panel)).toEqual([
      "New file",
      "New folder",
      "Download",
      "Upload",
    ]);
    expect(pocket.panel.querySelector('[data-region="tree-readonly"]')).toBe(
      null,
    );
  })}
{/snippet}

<!--
  A model built writable, a panel told read-only: the gesture still exists,
  so the backstop in the bridge is the only thing refusing it.
-->
{#snippet readonlyPropAloneRefusesADrag(
  FileTree: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const model = h.writable()}
  <div bind:this={pocket.panel} style="height: 320px; width: 260px">
    <FileTree {model} readonly />
  </div>
  {test(async ({ expect, note, capture }) => {
    await h.drawn();
    model.tree.move("main.py", "lib/main.py");
    await h.sleep(150);

    const paths = h.pathsIn(pocket.panel);
    note(`after a move to lib/ → ${paths.join(", ")}`);
    await capture(pocket.panel);

    expect(paths).toContain("main.py");
  })}
{/snippet}

<!--
  A menu opened with the mouse lights nothing until the mouse is on it.

  The first item IS focused -- that is what makes the arrow keys work the
  moment the menu opens -- and it must not be painted for it. Lighting it on
  `:focus` left every mouse-opened menu with its first action looking
  hovered, and a second one lit beside it once the pointer moved. Computed
  colours, so a real browser.
-->
{#snippet menuLightsNothingUntilAsked(
  FileTree: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const model = h.writable()}
  <div bind:this={pocket.panel} style="height: 320px; width: 260px">
    <FileTree {model} />
  </div>
  {test(async ({ expect, note, capture, context }) => {
    h.needsRealLayout(context, "it reads the items' computed backgrounds");
    await h.drawn();
    h.rightClick(h.rowFor(pocket.panel, "main.py"));
    await h.frames(2);

    const menu = h.menuIn(pocket.panel)!;
    const first = menu.querySelector("button")!;
    const background = getComputedStyle(first).backgroundColor;
    note(`focused: ${document.activeElement === first}`);
    note(`first item background: ${background}`);
    await capture(pocket.panel);

    expect(document.activeElement).toBe(first);
    expect(background).toBe("rgba(0, 0, 0, 0)");

    // An arrow key is what makes a highlight worth drawing, and then it
    // follows the keyboard rather than sticking to the first row.
    menu.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    await h.frames(2);

    const second = [...menu.querySelectorAll("button")][1]!;
    note(
      `after ArrowDown → first ${getComputedStyle(first).backgroundColor}, second ${getComputedStyle(second).backgroundColor}`,
    );
    expect(document.activeElement).toBe(second);
    expect(getComputedStyle(second).backgroundColor).not.toBe(
      "rgba(0, 0, 0, 0)",
    );
    expect(getComputedStyle(first).backgroundColor).toBe("rgba(0, 0, 0, 0)");
  })}
{/snippet}

<!--
  A file with a problem attached cannot be renamed. The table is by NAME and
  global to the module, which is exactly why the rename has to go: the file
  is that name wherever it is, and renaming it is how the question it answers
  stops being findable.
-->
{#snippet spokenForCannotBeRenamed(
  FileTree: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const model = h.spokenFor()}
  <div bind:this={pocket.panel} style="height: 320px; width: 260px">
    <FileTree {model} />
  </div>
  {test(async ({ expect, note, capture }) => {
    await h.drawn();
    h.rightClick(h.rowFor(pocket.panel, h.SPOKEN_FOR));
    await h.frames(2);

    const labels = h.labelsIn(pocket.panel);
    note(`${h.SPOKEN_FOR} (has a problem) → ${labels.join(" · ")}`);
    await capture(pocket.panel);

    expect(labels).not.toContain("Rename");
    // Delete goes with it (`entryActions` withholds both), and Download
    // stays -- with no "Read-only" note, so this is the spoken-for menu and
    // not the read-only one arriving by another route. (The old harness
    // expected Delete to stay, which the component no longer does.)
    expect(labels).toEqual(["Download"]);
    expect(h.notesIn(pocket.panel)).toEqual([]);
  })}
{/snippet}

<!--
  And the tree's own rename of one is put back. Taking Rename out of the menu
  does not take the gesture off the row: a move that changes the last segment
  IS a rename, whichever of the tree's two events carries it -- see `renames`
  above.
-->
{#snippet spokenForRenameIsPutBack(
  FileTree: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const model = h.spokenFor()}
  <div bind:this={pocket.panel} style="height: 320px; width: 260px">
    <FileTree {model} />
  </div>
  {test(async ({ expect, note, capture }) => {
    await h.drawn();
    model.tree.move(h.SPOKEN_FOR, "answer.py");
    await h.sleep(150);

    const paths = h.pathsIn(pocket.panel);
    note(`after a rename → ${paths.join(", ")}`);
    await capture(pocket.panel);

    expect(paths).toContain(h.SPOKEN_FOR);
    expect(paths).not.toContain("answer.py");
  })}
{/snippet}

<style>
  .explorer {
    display: grid;
    grid-template-rows: auto minmax(0, 1fr) auto;
    height: 100%;
    min-height: 0;
  }

  /* No making pair at the top, so no row for it -- otherwise the tree takes
     the `auto` track meant for that strip and the strip below it takes the
     `1fr`, which is the panel upside down. */
  .explorer.readonly {
    grid-template-rows: minmax(0, 1fr) auto;
  }

  .tree {
    position: relative;
    height: 100%;
    min-height: 0;
  }

  /*
   * THE MENU READS AT THE SIZE THE PANEL IS SET TO.
   *
   * Everything else in a scaled panel grows because `app.css` restates
   * Tailwind's sizes against `--wsfs-text-scale`; the menu is drawn by the
   * tree's own component, which names its size in `--trees-*` and has never
   * heard of any of that. So it is told here, in the one declaration it does
   * read -- and told a MULTIPLE of the size it already was, so a panel nobody
   * has touched is unchanged. An explorer turned up for a lecture theatre
   * whose menu still whispers is half a feature.
   *
   * The size and the surface. The padding and the corners are the same as
   * every other menu in the app, which is the trade the rest of this makes
   * too: what is read grows, what holds it stays where it was.
   *
   * Both reach the menu because `MenuLayer` leaves it in the DOM where it was
   * written -- the top layer moves where a thing PAINTS, not what it
   * inherits.
   */
  .menu {
    --trees-menu-font-size: calc(0.875rem * var(--wsfs-text-scale, 1));

    /*
     * AND THE COLOURS, WHICH THE MENU CANNOT REACH ON ITS OWN.
     *
     * The menu asks for `--trees-search-bg` and the tree's other resolved
     * variables, and the note above its own rule says why: it expects to be a
     * light-DOM child of the tree's host, where those inherit. Here it is a
     * SIBLING of the tree -- the layer is drawn beside the component, not
     * inside it -- so it inherits none of them and falls all the way through
     * to the neutral fallbacks the package ships. In light mode that is pure
     * white, which on this panel reads as no background at all: a menu with a
     * border, a shadow, and nothing in it.
     *
     * `theme` on this element carries the `--trees-theme-*` half of the
     * palette, which is the half a consumer CAN see. So the chains the tree
     * would have resolved are resolved here instead, from those, ending on
     * the app's own popover colours so a menu opened before the theme's fetch
     * lands is still a surface rather than a hole.
     */
    --trees-menu-bg: var(
      --trees-theme-input-bg,
      var(--trees-theme-sidebar-bg, var(--popover))
    );
    --trees-menu-fg: var(--trees-theme-sidebar-fg, var(--popover-foreground));
    --trees-menu-border-color: var(--trees-theme-sidebar-border, var(--border));
  }

  /* Present rather than displayed: `display: none` makes an input one some
     browsers refuse to open a picker for. */
  .picker {
    position: fixed;
    width: 0;
    height: 0;
    opacity: 0;
    pointer-events: none;
  }
</style>
