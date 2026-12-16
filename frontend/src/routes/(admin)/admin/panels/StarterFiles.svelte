<!--
  @component
  Edits a course event's starter files. Each has a path, its content and
  optional metadata. The server gives each workspace each starter file once,
  when its owner next opens it (`backend/routes/workspace/starter_files.py`);
  the panel says what that means beside the files.

  "Save starter files" REPLACES the whole set: a file deleted here is deleted on the
  server. Workspaces keep the copies they have.

  **Calls** `GET /admin/fs/starter_files` and `POST /admin/fs/starter_files`.
  **For** platform admins, and a course's assistants and instructors for that course's events.
-->
<script lang="ts">
  import { request } from "$lib/api";
  import Executor from "./utils/Executor.svelte";
  import CourseEventSelect from "./utils/CourseEventSelect.svelte";
  import type { AddHistory } from "..";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import Input from "./utils/Input.svelte";
  import TextArea from "./utils/TextArea.svelte";

  let courseID = $state("");
  let courseEventID = $state("");

  class File {
    path = $state("");
    content = $state("");
    metadata = $state("");
  }

  let files = $state<File[]>([]);

  $effect(() => {
    if (courseEventID && courseID) {
      files.length = 0;
      request("getAdminFsStarter", "query", {
        courseEventId: courseEventID,
      }).then((response) => {
        for (const file in response) {
          const f = new File();
          f.path = file;
          f.content = response[file].content;
          f.metadata = response[file].metadata ?? "";
          files.push(f);
        }
      });
    }
  });

  const hasMetadata = (file: File) => file.metadata.trim().length > 0;

  const execute = async (addHistory: AddHistory) => {
    if (!courseEventID) {
      return addHistory("error", "Invalid input");
    }

    request("postAdminFsStarter", "body", {
      course_event_id: courseEventID,
      starter_files: Object.fromEntries(
        files.map((f) => [
          f.path,
          {
            content: f.content,
            metadata: hasMetadata(f) ? f.metadata : undefined,
          },
        ])
      ),
    })
      .then((response) => {
        addHistory("success", JSON.stringify(response));
      })
      .catch((e) => {
        console.error(e);
        addHistory("error", "Failed to set the starter files");
      });
  };
</script>

{#snippet fileEditor(file: File)}
  <div class="">
    <Input label="path" bind:value={file.path} />
    <span>content:</span>
    <TextArea bind:value={file.content} />
    <span>metadata:</span>
    <TextArea bind:value={file.metadata} />
    <button
      class="btn btn-error"
      onclick={() => files.splice(files.indexOf(file), 1)}>Delete</button
    >
  </div>
{/snippet}

<Executor {execute} action="Save starter files">
  Existing:
  <CourseSelect bind:courseID />
  <CourseEventSelect {courseID} bind:courseEventID />
  <button class="btn" onclick={() => files.push(new File())}>Add file</button>
  <p class="text-xs opacity-60">
    Each workspace is given each file once, when its owner next opens it. A file added here reaches
    workspaces that already exist. A file a student deleted, renamed or moved is not given back, and
    a student's own file at the same path is left alone. New text for a file reaches only workspaces
    not given it yet.
  </p>
  <div class="flex flex-col overflow-scroll h-full">
    {#each files as file}
      {@render fileEditor(file)}
    {/each}
  </div>
</Executor>
