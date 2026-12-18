<!--
  @component
  Blocks, or unblocks, one activity for one user (by their encoded id) or
  for one role in the activity's course.

  **Calls** `POST /admin/activity/block`.
  **For** platform admins, and a course's assistants and instructors for that course's activities.
-->
<script lang="ts">
  import { request } from "$lib/api";
  import Executor from "./utils/Executor.svelte";
  import ActivitySelect from "./utils/ActivitySelect.svelte";
  import type { AddHistory } from "..";
  import CourseSelect from "./utils/CourseSelect.svelte";
  import Input from "./utils/Input.svelte";
  import RoleSelect, { type Role } from "./utils/RoleSelect.svelte";

  let courseID = $state("");
  let activityID = $state("");
  let type: "user" | "role" = $state("user");
  let action: "add" | "remove" = $state("add");
  /** A user's id, for a user block. */
  let value: string = $state("");
  /** A role block hides the activity from that role in its course. */
  let role: Role = $state("student");

  const execute = async (addHistory: AddHistory) => {
    const target = type === "role" ? role : value;
    if (!activityID || !Boolean(target)) {
      return addHistory("error", "Invalid input");
    }

    request("activityBlockAdd", "body", {
      activity_id: activityID,
      action,
      value: target,
      type,
    })
      .then(() => {
        addHistory("success", "Activity block updated");
      })
      .catch((e) => {
        console.error(e);
        addHistory("error", "Failed to update activity block");
      });
  };
</script>

<Executor {execute} action="Apply">
  <CourseSelect bind:courseID />
  <ActivitySelect {courseID} bind:activityID />
  <select bind:value={type}>
    <option value="user">User</option>
    <option value="role">Role</option>
  </select>
  <select bind:value={action}>
    <option value="add">Add</option>
    <option value="remove">Remove</option>
  </select>
  {#if type === "role"}
    <RoleSelect bind:role />
  {:else}
    <Input label="value" bind:value />
  {/if}
</Executor>
