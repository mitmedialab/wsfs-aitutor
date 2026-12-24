<!--
  @component
  A button listing the file systems that go with the activity on screen:
  the work itself, the activity's and the course's own files, the tutor's
  notes beside the work, and what every tutor keeps across the course. See
  `backend/routes/filesystems.py` for who may read and write each.

  AND ONE PAGE OF WRITING, last: how the workspace works (`platform/`), the
  same for every activity.

  LINKS, AND FULL LOADS. Each is an ordinary link the person can open in a
  new tab, and `data-sveltekit-reload` makes following one start the page
  over: the workspace is booted once, in `onMount`, and nothing rebuilds it
  when only the query string changes (see `SubscribedWorkspaces`).

  EACH FOLDER NAMED AS THE TUTOR NAMES IT. `/course`, `/tutor` and the rest
  are where the tutor finds these beside the work (`llms/tutor/mounts.py`),
  so when it mentions `/course/README.md` the student can see which entry
  that is. The work has no prefix: its files are `main.py` to both.

  WHOSE WORK CARRIES OVER where it means something. Looking at somebody
  else's work, `user` stays on the links to the tutor's notes and memory,
  naming the work they go with; the activity's and the course's files are
  nobody's, so it is dropped there. WHOSE NOTES those are the server decides
  as it does for the tutor (`filesystems.learner`): staff get the student's,
  a classmate in a shared workspace their own beside it. So the labels say
  neither, and the page that opens says which.

  NO NOTES, NO NOTE FOLDERS. An activity whose tutor settings turn notes off
  (`notes: false`, see `backend/routes/tutor_settings.py`) has a tutor that
  neither reads nor writes `/tutor` or `/memory`, so the menu leaves them
  out. They are not locked: anything written before the switch is still
  where it was, at the same link.
-->
<script lang="ts">
  import FolderIcon from "@lucide/svelte/icons/folder-open";
  import { Button } from "$lib/components/ui/button";
  import * as Popover from "$lib/components/ui/popover";
  import type Self from "./FilesMenu.svelte";
  import type { Test } from "../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./backend.harness";
  import { workspaceUrl, type Files } from "./sharing";

  type Props = {
    /** The activity on screen, by slug or encoded id. */
    activity: string;
    /** Whose work, notes or memory, when not the viewer's own. */
    user?: string;
    /** Which of these is open; none for the work itself. */
    files?: Files;
    /** Whether the tutor keeps notes here: false leaves out `/tutor` and `/memory`. */
    notes?: boolean;
  };

  let { activity, user, files, notes = true }: Props = $props();

  const theirs = $derived(user !== undefined);

  const entries = $derived<{ files?: Files; label: string; whose: boolean }[]>([
    { label: theirs ? "Their work" : "Your work", whose: true },
    { files: "activity", label: "Activity files", whose: false },
    { files: "course", label: "Course files", whose: false },
    ...(notes
      ? [
          { files: "tutor" as const, label: theirs ? "Tutor's notes" : "Your tutor's notes", whose: true },
          {
            files: "memory" as const,
            label: theirs ? "What tutors remember" : "What your tutors remember",
            whose: true,
          },
        ]
      : []),
  ]);

  /** Where the tutor finds each beside the work: the same name, so the two agree. */
  const folderOf = (files?: Files) => (files ? `/${files}` : "");

  const href = (entry: { files?: Files; whose: boolean }) =>
    workspaceUrl({ activity, user: entry.whose ? user : undefined, files: entry.files });
</script>

<Popover.Root>
  <Popover.Trigger>
    {#snippet child({ props })}
      <Button {...props} variant="ghost" size="default" aria-label="Files that go with this activity">
        <FolderIcon class="size-4.5" />
        Files
      </Button>
    {/snippet}
  </Popover.Trigger>
  <Popover.Content align="start" class="w-64 p-1" data-region="files-menu">
    <nav class="flex flex-col">
      {#each entries as entry (entry.files ?? "work")}
        <a
          href={href(entry)}
          data-sveltekit-reload
          aria-current={entry.files === files ? "page" : undefined}
          class="hover:bg-muted focus-visible:bg-muted aria-[current=page]:bg-muted flex items-baseline justify-between gap-2 rounded-sm px-2 py-1.5 text-sm outline-none aria-[current=page]:font-medium"
        >
          <span>{entry.label}</span>
          {#if entry.files}
            <code class="text-muted-foreground text-xs font-normal" data-region="files-folder">{folderOf(entry.files)}</code>
          {/if}
        </a>
      {/each}
      <!-- A tab of its own: it is read beside the work, not instead of it. -->
      <a
        href="/app/platform/"
        target="_blank"
        rel="noopener"
        data-region="platform-link"
        class="hover:bg-muted focus-visible:bg-muted mt-1 rounded-sm border-t px-2 py-1.5 text-sm outline-none"
      >
        How this workspace works
      </a>
    </nav>
  </Popover.Content>
</Popover.Root>

<!--
  TESTS. The panel is portaled into the top layer, so it is looked for in
  the document rather than under the snippet.
-->

<!-- One's own: every link is for the activity, none names anybody, and the
     open one is marked. -->
{#snippet ownLinks(
  FilesMenu: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  <div bind:this={pocket.panel} class="p-2">
    <FilesMenu activity="lab-2" files="course" />
  </div>
  {test(async ({ expect, note, user }) => {
    await user.click(h.clickable(pocket.panel, "Files that go with this activity"));
    await h.sleep(200);
    const links = [...h.surface("files-menu")!.querySelectorAll("a:not([data-region])")];
    const lines = links.map((link) => `${h.text(link)} → ${link.getAttribute("href")}`);
    note(lines.join("\n"));
    expect(lines).toEqual([
      "Your work → /app/?activity=lab-2",
      "Activity files /activity → /app/?activity=lab-2&files=activity",
      "Course files /course → /app/?activity=lab-2&files=course",
      "Your tutor's notes /tutor → /app/?activity=lab-2&files=tutor",
      "What your tutors remember /memory → /app/?activity=lab-2&files=memory",
    ]);
    expect(links.filter((link) => link.getAttribute("aria-current")).map(h.text)).toEqual([
      "Course files /course",
    ]);
    expect(links.every((link) => link.hasAttribute("data-sveltekit-reload"))).toBe(true);
  })}
{/snippet}

<!-- Somebody else's: their work and the notes beside it keep `user`; the
     activity's and the course's own files don't. Whose notes, the page that
     opens says. -->
{#snippet theirLinks(
  FilesMenu: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  <div bind:this={pocket.panel} class="p-2">
    <FilesMenu activity="lab-2" user="ENCODED" />
  </div>
  {test(async ({ expect, note, user }) => {
    await user.click(h.clickable(pocket.panel, "Files that go with this activity"));
    await h.sleep(200);
    const links = [...h.surface("files-menu")!.querySelectorAll("a:not([data-region])")];
    const lines = links.map((link) => `${h.text(link)} → ${link.getAttribute("href")}`);
    note(lines.join("\n"));
    expect(lines).toEqual([
      "Their work → /app/?activity=lab-2&user=ENCODED",
      "Activity files /activity → /app/?activity=lab-2&files=activity",
      "Course files /course → /app/?activity=lab-2&files=course",
      "Tutor's notes /tutor → /app/?activity=lab-2&user=ENCODED&files=tutor",
      "What tutors remember /memory → /app/?activity=lab-2&user=ENCODED&files=memory",
    ]);
    expect(links.filter((link) => link.getAttribute("aria-current")).map(h.text)).toEqual([
      "Their work",
    ]);
  })}
{/snippet}

<!-- Notes off: the work and the activity's and course's files, and not the
     tutor's folders, which it neither reads nor writes here. -->
{#snippet withoutNotes(
  FilesMenu: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  <div bind:this={pocket.panel} class="p-2">
    <FilesMenu activity="lab-2" notes={false} />
  </div>
  {test(async ({ expect, note, user }) => {
    await user.click(h.clickable(pocket.panel, "Files that go with this activity"));
    await h.sleep(200);
    const links = [...h.surface("files-menu")!.querySelectorAll("a:not([data-region])")];
    const lines = links.map((link) => `${h.text(link)} → ${link.getAttribute("href")}`);
    note(lines.join("\n"));
    expect(lines).toEqual([
      "Your work → /app/?activity=lab-2",
      "Activity files /activity → /app/?activity=lab-2&files=activity",
      "Course files /course → /app/?activity=lab-2&files=course",
    ]);
  })}
{/snippet}
