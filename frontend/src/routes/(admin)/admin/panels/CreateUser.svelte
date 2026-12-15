<script lang="ts">
  import { request, type APIRequestBody } from "$lib/api";
  import type { AddHistory } from "..";
  import Executor from "./utils/Executor.svelte";
  import Input from "./utils/Input.svelte";
  let email = $state("");
  let role = $state("");

  type Role = APIRequestBody<"userCreate">[1]["role"];

  const validRoles: Role[] = ["admin", "instructor", "student", "assistant"];

  const execute = async (add: AddHistory) => {
    if (!email || !role) return;
    if (!validRoles.includes(role as Role)) {
      alert("Invalid role, must be one of: " + validRoles.join(", "));
      return;
    }
    const response = await request("userCreate", "body", {
      email,
      role: role as Role,
    });

    add(`Create User -- ${email}`, response);
  };
</script>

<Executor {execute}>
  <div>
    <Input bind:value={email} label="Email" />
    <Input bind:value={role} label="Role ({validRoles.join(', ')})" />
  </div>
</Executor>
