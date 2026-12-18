<!--
  @component
  Blocks, or unblocks, a list of people from one activity, by email: one
  to a line, with "Email Suffix" added after an `@` when given. Emails with no
  account here are skipped by the server without a word.

  **Calls** `POST /admin/activity/block/batch`.
  **For** platform admins, and a course's assistants and instructors for that course's activities.
-->
<script lang="ts">
  import { request } from "$lib/api";
  import type { AddHistory } from "..";
  import ActivitySelect from "./utils/ActivitySelect.svelte";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import Executor from "./utils/Executor.svelte";
  import Input from "./utils/Input.svelte";

  let courseID = $state("");
  let activityID = $state("");
  let suffix = $state("");
  let content = $state("");
  let action: "add" | "remove" = $state("add");

  const execute = async (add: AddHistory) => {
    const emails = content
      .split("\n")
      .filter((x) => x.trim())
      .map((x) => (suffix ? `${x}@${suffix}` : x));

    await request("activityBlockBatch", "body", {
      action,
      activity_id: activityID,
      emails,
    })
      .then(() => {
        add("success", "Activity block updated");
      })
      .catch((e) => {
        console.error(e);
        add("error", "Failed to update activity block");
      });
  };
</script>

<Executor {execute} action="Apply">
  <div>
    <CourseSelect bind:courseID />
    <ActivitySelect {courseID} bind:activityID />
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
