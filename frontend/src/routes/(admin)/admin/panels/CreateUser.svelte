<!--
  @component
  Makes an account for an email, or finds the one there is, and sets whether
  it is a platform admin. The box is sent ticked or not, so this panel also
  takes the role away.

  **Calls** `POST /admin/user/create`.
  **For** platform admins only (`PLATFORM_ONLY` in `offered.ts`).
-->
<script lang="ts">
  import { request } from "$lib/api";
  import type { AddHistory } from "..";
  import Checkbox from "./utils/Checkbox.svelte";
  import Executor from "./utils/Executor.svelte";
  import Input from "./utils/Input.svelte";
  import type Self from "./CreateUser.svelte";
  import type { Test } from "../../../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./panel.harness";

  let email = $state("");
  /**
   * The one role a user has outside a course. Sent either way, so this panel
   * can also take it away (`sendsTheAdminBoxEitherWay`); a role in a course
   * is given when enrolling.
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

<Executor {execute} action="Save account">
  <div>
    <Input bind:value={email} label="Email" />
    <Checkbox bind:checked={platformAdmin} label="Platform admin" />
  </div>
</Executor>

<!-- TESTS, against the admin routes in memory (see `panel.harness.ts`). -->

<!--
  The admin box is sent whether it is ticked or not: ticked makes a platform
  admin, and unticked takes the role away from one.
-->
{#snippet sendsTheAdminBoxEitherWay(Panel: typeof Self, h: typeof harness, test: Test)}
  {test(async ({ expect, user }) => {
    const server = h.serve({ userCreate: () => ({ id: "U1" }) });
    const panel = h.mountPanel(Panel);
    try {
      const box = panel.root.querySelector('input[type="checkbox"]') as HTMLInputElement;
      await user.type(panel.root.querySelector('input[type="text"]')!, "ada@example.edu");
      await user.click(panel.button("Save account"));
      await user.click(box);
      await user.click(panel.button("Save account"));
      await user.click(box);
      await user.click(panel.button("Save account"));
      await h.sleep(10);

      expect(server.to("userCreate").map(({ args }) => args.requestBody)).toEqual([
        { email: "ada@example.edu", platform_admin: false },
        { email: "ada@example.edu", platform_admin: true },
        { email: "ada@example.edu", platform_admin: false },
      ]);
      expect(panel.history.map(({ title }) => title)).toEqual([
        "Create User -- ada@example.edu",
        "Create User -- ada@example.edu (platform admin)",
        "Create User -- ada@example.edu",
      ]);
    } finally {
      panel.cleanUp();
      server.restore();
    }
  })}
{/snippet}
