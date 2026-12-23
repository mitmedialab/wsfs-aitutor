<!--
  @component
  Who is signed in, and the places only a signed-in person goes: a menu
  button showing the account's email, with "Your courses", "Course admin" (for
  somebody `/admin` has something for) and "Sign out". A guest, let in by a
  guest link, is shown as "Guest" and offered only "Sign out": they have no
  courses to go to.

  ```svelte
  <AccountMenu account={{ email: "ada@example.edu", administers: false }} />
  ```

  The host finds the account (`fetchAccount()` in `$lib/account`) and draws this
  once it has one. Signing out ends every session of the person's, on every
  device, as the server does; if the server refuses (an AI agent's session
  may not sign out), the menu says so and stays open. Work the server has not
  answered for is waited for first, a few seconds; if it is still waiting then,
  the menu says so and asks again, since only this person can send it from
  here.
-->
<script lang="ts">
  import CircleUserRoundIcon from "@lucide/svelte/icons/circle-user-round";
  import GraduationCapIcon from "@lucide/svelte/icons/graduation-cap";
  import LogOutIcon from "@lucide/svelte/icons/log-out";
  import SettingsIcon from "@lucide/svelte/icons/settings";
  import { Button } from "./ui/button";
  import * as DropdownMenu from "./ui/dropdown-menu";
  import { displayNameOf, signOut as endSessions, type Account } from "../account";
  import { everythingSent as hasSentEverything } from "../wsfs/unsaved";
  import type Self from "./AccountMenu.svelte";
  import type { Test } from "../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./AccountMenu.harness";

  let {
    account,
    signOut = endSessions,
    everythingSent = hasSentEverything,
  }: {
    /** Who is signed in. */
    account: Account;
    /**
     * Ends the sessions and leaves the page; false if it couldn't. The real
     * one by default; a test hands in its own.
     */
    signOut?: () => Promise<boolean>;
    /** Whether the server has all that was done on this page, waiting a little for it. */
    everythingSent?: () => Promise<boolean>;
  } = $props();

  let isLeaving = $state(false);
  let isSignOutRefused = $state(false);
  /** Told that work is still waiting here; asked again, the answer is taken. */
  let isWarned = $state(false);

  const leave = async () => {
    isLeaving = true;
    isSignOutRefused = false;
    if (!isWarned && !(await everythingSent())) isWarned = true;
    else isSignOutRefused = !(await signOut());
    isLeaving = false;
  };
</script>

<DropdownMenu.Root onOpenChange={(isOpen) => isOpen && (isWarned = false)}>
  <DropdownMenu.Trigger>
    {#snippet child({ props })}
      <Button {...props} variant="ghost" size="icon-sm" aria-label="Account" data-region="account">
        <CircleUserRoundIcon />
      </Button>
    {/snippet}
  </DropdownMenu.Trigger>
  <DropdownMenu.Content align="end" class="min-w-56" data-region="account-menu">
    <DropdownMenu.Label class="font-normal">
      Signed in as
      <span class="text-foreground block truncate font-medium" data-region="account-email">
        {displayNameOf(account)}
      </span>
      {#if account.guest}
        <span class="text-muted-foreground block text-xs" data-region="account-guest">
          No account: a guest link let you in here.
        </span>
      {/if}
    </DropdownMenu.Label>
    <DropdownMenu.Separator />
    <!--
      FULL PAGE LOADS (`data-sveltekit-reload`): the workspace starts with its
      own start-up screen, and the admin pages with their own stylesheet,
      neither of which a client-side navigation would give them.
    -->
    {#if !account.guest}
      <DropdownMenu.Item>
        {#snippet child({ props })}
          <a {...props} href="/app/" data-sveltekit-reload>
            <GraduationCapIcon /> Your courses
          </a>
        {/snippet}
      </DropdownMenu.Item>
    {/if}
    {#if account.administers}
      <DropdownMenu.Item>
        {#snippet child({ props })}
          <a {...props} href="/admin/" data-sveltekit-reload>
            <SettingsIcon /> Course admin
          </a>
        {/snippet}
      </DropdownMenu.Item>
    {/if}
    <DropdownMenu.Separator />
    {#if isWarned}
      <p class="max-w-64 px-2 pt-1.5 pb-1 text-xs" role="alert" data-region="unsent-work">
        Some of your work is not saved yet: it is only in this browser. Keep
        this page open until each file says “Synced”. If you sign out, it is
        sent when you next open this workspace on this computer.
      </p>
    {/if}
    <DropdownMenu.Item closeOnSelect={false} disabled={isLeaving} onSelect={leave}>
      <LogOutIcon />
      {isLeaving ? "Signing out…" : isWarned ? "Sign out anyway" : "Sign out"}
    </DropdownMenu.Item>
    {#if isSignOutRefused}
      <p class="text-destructive px-2 pb-1.5 text-xs" role="alert">
        Couldn't sign out. An AI agent's session can't sign out.
      </p>
    {/if}
  </DropdownMenu.Content>
</DropdownMenu.Root>

<!--
  The menu names who is signed in and offers the courses page; the admin page
  only to somebody it has something for.
-->
{#snippet showsWhoAndWhereToGo(
  AccountMenu: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  <div bind:this={pocket.panel} class="flex gap-2 p-2">
    <AccountMenu account={{ email: "ada@example.edu", administers: false }} />
  </div>
  {test(async ({ expect, user, note }) => {
    await user.click(h.clickable(pocket.panel, "Account"));
    await h.sleep(100);
    note(h.textIn("account-menu"));
    expect(h.textIn("account-email")).toBe("ada@example.edu");
    expect(h.links("account-menu")).toEqual([["Your courses", "/app/"]]);
    // Closed again: an open menu holds the page's pointer events.
    await user.keyboard("{Escape}");
    await h.sleep(300);
  })}
{/snippet}

<!--
  A guest is shown as "Guest", never by their made-up email, and offered no
  courses: they have none.
-->
{#snippet aGuestIsShownAsAGuest(
  AccountMenu: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  <div bind:this={pocket.panel} class="flex gap-2 p-2">
    <AccountMenu account={{ email: "made-up", administers: false, guest: true }} />
  </div>
  {test(async ({ expect, user, note }) => {
    await user.click(h.clickable(pocket.panel, "Account"));
    await h.sleep(100);
    note(h.textIn("account-menu"));
    expect(h.textIn("account-email")).toBe("Guest");
    expect(h.textIn("account-menu")).not.toContain("made-up");
    expect(h.links("account-menu")).toEqual([]);
    expect(h.textIn("account-menu")).toContain("Sign out");
    await user.keyboard("{Escape}");
    await h.sleep(300);
  })}
{/snippet}

<!-- Somebody who administers a course is also offered the admin page. -->
{#snippet staffAreOfferedTheAdminPage(
  AccountMenu: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  <div bind:this={pocket.panel} class="flex gap-2 p-2">
    <AccountMenu account={{ email: "grace@example.edu", administers: true }} />
  </div>
  {test(async ({ expect, user }) => {
    await user.click(h.clickable(pocket.panel, "Account"));
    await h.sleep(100);
    expect(h.links("account-menu")).toEqual([
      ["Your courses", "/app/"],
      ["Course admin", "/admin/"],
    ]);
    await user.keyboard("{Escape}");
    await h.sleep(300);
  })}
{/snippet}

<!--
  "Sign out" signs out; when the server refuses, the menu stays open and says
  why, rather than closing as if it had worked.
-->
{#snippet aRefusedSignOutSaysSo(
  AccountMenu: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const signOuts = h.signOuts(false)}
  <div bind:this={pocket.panel} class="flex gap-2 p-2">
    <AccountMenu account={{ email: "ada@example.edu", administers: false }} signOut={signOuts.signOut} />
  </div>
  {test(async ({ expect, user }) => {
    await user.click(h.clickable(pocket.panel, "Account"));
    await h.sleep(100);
    expect(document.querySelector('[data-region="account-menu"] [role="alert"]')).toBeNull();
    await user.click(h.item("account-menu", "Sign out"));
    await h.sleep(100);
    expect(signOuts.count).toBe(1);
    expect(h.surface("account-menu")).not.toBeNull();
    expect(h.text(document.querySelector('[data-region="account-menu"] [role="alert"]')!)).toBe(
      "Couldn't sign out. An AI agent's session can't sign out.",
    );
    await user.keyboard("{Escape}");
    await h.sleep(300);
  })}
{/snippet}

<!--
  With work the server has not answered for, "Sign out" says so instead, and
  signs out when it is chosen again.
-->
{#snippet unsentWorkIsSaidBeforeSigningOut(
  AccountMenu: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const signOuts = h.signOuts(true)}
  <div bind:this={pocket.panel} class="flex gap-2 p-2">
    <AccountMenu
      account={{ email: "ada@example.edu", administers: false }}
      signOut={signOuts.signOut}
      everythingSent={async () => false}
    />
  </div>
  {test(async ({ expect, user }) => {
    await user.click(h.clickable(pocket.panel, "Account"));
    await h.sleep(100);
    await user.click(h.item("account-menu", "Sign out"));
    await h.sleep(100);
    expect(signOuts.count).toBe(0);
    expect(h.textIn("unsent-work")).toContain("Some of your work is not saved yet");
    await user.click(h.item("account-menu", "Sign out anyway"));
    await h.sleep(100);
    expect(signOuts.count).toBe(1);
    await user.keyboard("{Escape}");
    await h.sleep(300);
  })}
{/snippet}
