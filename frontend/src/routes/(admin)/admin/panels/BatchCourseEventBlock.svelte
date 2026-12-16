<!--
  @component
  Blocks, or unblocks, a list of people from one course event, by email: one
  to a line, with "Email Suffix" added after an `@` when given. Emails with no
  account here are skipped by the server without a word.

  **Calls** `POST /admin/course_event/block/batch`.
  **For** platform admins, and a course's assistants and instructors for that course's events.
-->
<script lang="ts">
  import { request } from "$lib/api";
  import type { AddHistory } from "..";
  import CourseEventSelect from "./utils/CourseEventSelect.svelte";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import Executor from "./utils/Executor.svelte";
  import Input from "./utils/Input.svelte";

  let courseID = $state("");
  let courseEventID = $state("");
  let suffix = $state("");
  let content = $state("");
  let action: "add" | "remove" = $state("add");

  const execute = async (add: AddHistory) => {
    const emails = content
      .split("\n")
      .filter((x) => x.trim())
      .map((x) => (suffix ? `${x}@${suffix}` : x));

    await request("courseEventBlockBatch", "body", {
      action,
      course_event_id: courseEventID,
      emails,
    })
      .then(() => {
        add("success", "Course event block updated");
      })
      .catch((e) => {
        console.error(e);
        add("error", "Failed to update course event block");
      });
  };
</script>

<Executor {execute} action="Apply">
  <div>
    <CourseSelect bind:courseID />
    <CourseEventSelect {courseID} bind:courseEventID />
    <Input label="Email Suffix" bind:value={suffix} />
    <select bind:value={action}>
      <option value="add">Add</option>
      <option value="remove">Remove</option>
    </select>
    <textarea
      class="textarea textarea-bordered w-full"
      placeholder="Emails, one to a line"
      bind:value={content}
    ></textarea>
  </div>
</Executor>
