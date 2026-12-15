<script lang="ts">
  import { request } from "$lib/api";
  import type { AddHistory } from "..";
  import Checkbox from "./utils/Checkbox.svelte";
  import Executor from "./utils/Executor.svelte";
  import Input from "./utils/Input.svelte";
  let email = $state("");
  /**
   * The one role a user has outside a course. Sent either way, so this panel
   * can also take it away; a role in a course is given when enrolling.
   */
  let platformAdmin = $state(false);

  const execute = async (add: AddHistory) => {
    if (!email) return;
    const response = await request("userCreate", "body", {
      email,
      platform_admin: platformAdmin,
    });

    add(`Create User -- ${email}${platformAdmin ? " (platform admin)" : ""}`, response);
  };
</script>

<Executor {execute}>
  <div>
    <Input bind:value={email} label="Email" />
    <Checkbox bind:checked={platformAdmin} label="Platform admin" />
  </div>
</Executor>
