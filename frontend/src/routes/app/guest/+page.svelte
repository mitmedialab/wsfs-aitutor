<!--
  @component
  Opens a guest link, at `/app/guest/#<secret>`, and lands in its workspace.

  THE SECRET IS IN THE FRAGMENT, which the browser never sends anywhere, and
  is taken out of the address bar as soon as it is read. It is posted to
  `POST /workspace/guest-link/redeem`: somebody signed in comes in as
  themselves; anybody else is made a guest, signed in by the cookie that
  answer sets. Either way the answer says whose workspace in which activity,
  and the page goes there as any shared workspace is opened
  (`/app/?activity=…&user=…`).

  The loading screen in `app.html` covers this page while it works, and is
  taken down only to say why a link could not be opened.
-->
<script lang="ts">
  import { onMount } from "svelte";
  import { authorize } from "$lib/api";
  import { ApiError } from "$lib/client";
  import { guestSecret, redeemGuestLink, workspaceUrl } from "../sharing";

  let failure = $state<string | undefined>(undefined);

  const refuse = (reason: string) => {
    failure = reason;
    window.__starting?.done();
  };

  onMount(async () => {
    window.__starting?.at("identity");
    const secret = guestSecret(window.location.hash);
    /**
     * Read, so out of the address bar and this tab's history -- with the
     * browser's own `history.replaceState`, not SvelteKit's. This runs as
     * the page first mounts, before SvelteKit's router is ready, and its
     * `replaceState` throws then ("before router is initialized"), which
     * left every guest link at the loading screen with its secret still in
     * the address bar. The page leaves by a full load either way.
     */
    history.replaceState(history.state, "", window.location.pathname + window.location.search);
    if (!secret) {
      refuse("This link is missing its key. Ask whoever sent it for the whole link.");
      return;
    }
    try {
      // The session there is, if any: none is how a guest arrives.
      await authorize();
      window.__starting?.at("workspace");
      const { activity, owner } = await redeemGuestLink(secret);
      window.location.replace(workspaceUrl({ activity, user: owner }));
    } catch (reason) {
      refuse(
        reason instanceof ApiError && typeof reason.body?.detail === "string"
          ? reason.body.detail
          : "This guest link could not be opened. Try again in a moment.",
      );
    }
  });
</script>

{#if failure}
  <main class="mx-auto flex max-w-md flex-col gap-2 p-8" data-region="guest-link-refused">
    <h1 class="text-lg font-semibold">This guest link can't be opened</h1>
    <p class="text-muted-foreground text-sm">{failure}</p>
  </main>
{/if}
