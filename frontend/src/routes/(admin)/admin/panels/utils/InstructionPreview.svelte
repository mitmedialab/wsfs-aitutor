<!--
  @component
  What the tutor is told about how to teach, for one activity or one course,
  as it is now (`POST /admin/tutor/instructions/preview`, for the list in
  effect): each part in the order it is told, under the path it comes from
  (or "The default teaching", where nothing from the course's files says how
  to teach), how long it all is, and what the list names that is not told.
  See "How a course sets its tutor up" in `TUTOR.md`.

  Asked again when the activity or course changes, when Refresh is pressed,
  and when the panel around it calls `refresh()` (after the files change).
  What was there stays, faded, while the next answer is on its way.
-->
<script lang="ts">
  import { request } from "$lib/api";
  import { ApiError, type routes__admin__activity__PreviewInstructions__Response as Preview } from "$lib/client";

  interface Props {
    /** The activity's encoded id: its course's files and its own are read. */
    activityID?: string;
    /** Or the course's: its own files only. */
    courseID?: string;
  }

  let { activityID, courseID }: Props = $props();

  let preview = $state<Preview>();
  let isAsking = $state(false);
  let failure = $state<string>();

  /** Why it failed: the server's own words when it gave some. */
  const describeFailure = (reason: unknown) =>
    reason instanceof ApiError && typeof reason.body?.detail === "string"
      ? reason.body.detail
      : reason instanceof Error
        ? reason.message
        : String(reason);

  /** A counter, so a slow answer for an earlier question never lands over a later one. */
  let requestCount = 0;

  /** Asks again, for the activity or course given now. */
  export const refresh = async () => {
    const which = activityID ? { activity_id: activityID } : courseID ? { course_id: courseID } : undefined;
    if (!which) return;
    const mine = ++requestCount;
    isAsking = true;
    try {
      const answer = await request("tutorInstructionsPreview", "body", which);
      if (mine !== requestCount) return;
      preview = answer;
      failure = undefined;
    } catch (reason) {
      if (mine === requestCount) failure = describeFailure(reason);
    } finally {
      if (mine === requestCount) isAsking = false;
    }
  };

  $effect(() => {
    void activityID;
    void courseID;
    preview = undefined;
    failure = undefined;
    void refresh();
  });

  const formatCharacterCount = (count: number) => `${count.toLocaleString("en-US")} character${count === 1 ? "" : "s"}`;
</script>

<section class="flex flex-col gap-2" aria-labelledby="instruction-preview-heading" data-region="instruction-preview">
  <div class="flex items-center justify-between gap-2">
    <h3 id="instruction-preview-heading" class="font-semibold">What the tutor is told about teaching</h3>
    <button type="button" class="btn btn-sm" data-region="instruction-refresh" disabled={isAsking} onclick={refresh}>
      {#if isAsking}<span class="loading loading-spinner loading-xs"></span>{/if}
      Refresh
    </button>
  </div>
  <p class="text-xs opacity-70">
    The files the settings list under the tutor's instructions, in order: the tutor follows the later where
    they differ. Without a list, <code>/course/TUTOR.md</code> then <code>/activity/TUTOR.md</code>.
    <a class="link" href="/app/platform/tutor/" target="_blank" rel="noopener">How to set up the tutor</a>
  </p>

  {#if failure}
    <div class="alert alert-error text-sm" role="alert" data-region="instruction-failed">{failure}</div>
  {/if}

  {#if preview}
    <div class="flex flex-col gap-2" class:opacity-60={isAsking}>
      <p class="text-sm" data-region="instruction-characters">
        {formatCharacterCount(preview.characters)} in all, in {preview.parts.length}
        {preview.parts.length === 1 ? "part" : "parts"}.
      </p>
      <ol class="flex flex-col gap-1">
        {#each preview.parts as part, index (index)}
          <li data-region="instruction-part" data-path={part.path ?? ""}>
            <details class="rounded-box border border-base-300">
              <summary class="flex cursor-pointer items-baseline justify-between gap-2 px-3 py-1.5 text-sm">
                {#if part.path === null}
                  <span>The default teaching</span>
                {:else}
                  <code class="break-all">{part.path}</code>
                {/if}
                <span class="shrink-0 text-xs opacity-60">{formatCharacterCount(part.text.length)}</span>
              </summary>
              <pre class="max-h-80 overflow-auto border-t border-base-300 px-3 py-2 text-xs whitespace-pre-wrap">{part.text}</pre>
            </details>
          </li>
        {/each}
      </ol>
      {#if preview.skipped_paths.length}
        <div class="text-sm" data-region="instruction-skipped">
          <p>Listed, and not told:</p>
          <ul class="list-inside list-disc">
            {#each preview.skipped_paths as path (path)}
              <li><code class="break-all">{path}</code></li>
            {/each}
          </ul>
          <p class="text-xs opacity-70">
            A file that isn't there yet or says nothing, or a path outside <code>/course/</code> and
            <code>/activity/</code>.
          </p>
        </div>
      {/if}
    </div>
  {:else if isAsking}
    <span class="loading loading-dots loading-sm"></span>
  {/if}
</section>
