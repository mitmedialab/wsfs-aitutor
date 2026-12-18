<!--
  @component
  A course's or an activity's own files, and nothing around them, for a page
  of this app to frame: `/app/embed/?files=activity&activity=<id>`, or
  `?files=course&course=<id>`, with `&open=settings.json` for a file to open
  as it opens. The admin page's "Activity settings and files" and "Course
  settings and files" panels frame it; `lib/embedded.ts` says why a frame.

  The workspace is what the workspace page would show of the same files
  (`/app/?activity=…&files=activity`): the file tree, the editors,
  `settings.json` as its form, files dragged in. It is opened by the same
  component, `OpenWorkspace`, without the header: the panel around it says
  whose files they are. Each change to them is told to the page around this
  one, which shows what depends on them (what the tutor is told).

  Somebody not signed in is sent to `/login/` and brought back, inside the
  frame.
-->
<script lang="ts">
  import { onMount } from "svelte";
  import { page } from "$app/state";
  import { authorizeOrRedirect } from "$lib/api";
  import { parseFramedFiles, sayChanged } from "$lib/embedded";
  import OpenWorkspace from "../OpenWorkspace.svelte";
  import { describeFailure, type Target } from "../opening";

  /** Read once, as the page opens: another frame is another page. */
  const framedFiles = parseFramedFiles(page.url.search);

  let target = $state<Target>();
  let failure = $state<string>();

  onMount(async () => {
    try {
      if (!framedFiles) {
        failure = "This page shows a course's or an activity's files: its address names neither.";
        return window.__startup?.finish();
      }
      window.__startup?.at("identity");
      const url = new URL(page.url.href);
      // Not signed in: on its way to `/login/`, and still opening until then.
      if (!(await authorizeOrRedirect({ route: { id: url.pathname as any }, url }))) return;
      // `OpenWorkspace` takes it from here, and takes the loading screen down.
      target =
        framedFiles.files === "course"
          ? { files: "course", course: framedFiles.course }
          : { files: "activity", activity: framedFiles.activity };
    } catch (reason) {
      failure = describeFailure(reason);
      window.__startup?.finish();
    }
  });
</script>

<div class="bg-background text-foreground h-dvh w-full" data-region="embedded">
  {#if failure}
    <p class="text-destructive p-4 text-sm" data-region="open-failed">{failure}</p>
  {:else if target}
    <OpenWorkspace {target} openPath={framedFiles?.open} onchange={() => sayChanged(window)} />
  {/if}
</div>
