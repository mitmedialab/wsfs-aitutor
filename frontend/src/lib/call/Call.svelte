<!--
  @component
  A shared workspace's call: a button on the header strip, and a panel in
  the corner of the page.

  THE PANEL STAYS while the person works. It is portalled to the page
  rather than drawn under the button, because a call is something you keep
  going beside the files, not a menu you dismiss. Closing it hides it and
  leaves the call up; only Leave, or leaving the page, ends it.

  THE NAME IS ASKED FOR, not taken from the account. It is what everybody
  else in the call sees, and what Zoom receives, so it is the person's to
  choose. It is remembered in this browser for next time.

  See `zoom.svelte.ts` for the call itself, and `backend/routes/call.py`
  for who may join one.
-->
<script lang="ts">
  import PhoneIcon from "@lucide/svelte/icons/phone";
  import PhoneOffIcon from "@lucide/svelte/icons/phone-off";
  import MicIcon from "@lucide/svelte/icons/mic";
  import MicOffIcon from "@lucide/svelte/icons/mic-off";
  import VideoIcon from "@lucide/svelte/icons/video";
  import VideoOffIcon from "@lucide/svelte/icons/video-off";
  import XIcon from "@lucide/svelte/icons/x";
  import LoaderIcon from "@lucide/svelte/icons/loader-circle";
  import { Portal } from "bits-ui";
  import { onDestroy } from "svelte";
  import { Button } from "$lib/components/ui/button";
  import { Input } from "$lib/components/ui/input";
  import { request } from "$lib/api";
  import { Call } from "./zoom.svelte";
  import type Self from "./Call.svelte";
  import type { Test } from "../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./zoom.harness";

  let {
    workspaceId,
    open = $bindable(false),
    call: providedCall,
  }: {
    /** This workspace, spelled the way the endpoints expect it. */
    workspaceId: string;
    /** Whether the panel is showing. Bindable; hiding it leaves the call up. */
    open?: boolean;
    /**
     * The call to show, read once when the panel mounts. A test passes one
     * that talks to a fake Zoom; by default, one for `workspaceId`.
     */
    call?: Call;
  } = $props();

  // Once, for the life of the panel: a call is not handed over mid-way.
  // svelte-ignore state_referenced_locally
  const call =
    providedCall ??
    new Call(() => request("callToken", "query", { workspace: workspaceId }));

  const NAME = "wsfs-call-name";
  const remembered = () => {
    try {
      return localStorage.getItem(NAME) ?? "";
    } catch {
      return "";
    }
  };
  let name = $state(remembered());
  const busy = $derived(call.phase === "joining");
  const inCall = $derived(call.phase === "joined");

  const join = (event: SubmitEvent) => {
    event.preventDefault();
    const displayName = name.trim();
    if (!displayName) return;
    try {
      localStorage.setItem(NAME, displayName);
    } catch {
      // A browser that will not remember it asks again next time.
    }
    void call.join(displayName);
  };

  onDestroy(() => {
    void call.leave();
  });
</script>

<Button
  variant={inCall ? "secondary" : "ghost"}
  size="sm"
  aria-expanded={open}
  aria-label={inCall ? `In a call with ${call.people.length}` : "Call"}
  onclick={() => (open = !open)}
>
  <PhoneIcon class={inCall ? "text-green-600" : ""} />
  {#if inCall}{call.people.length}{:else}Call{/if}
</Button>

{#if open}
  <Portal>
    <section
      aria-label="Call"
      data-call-panel
      class="bg-background fixed right-4 bottom-4 z-50 flex w-80 flex-col gap-2 rounded-lg border p-3 shadow-lg"
    >
      <header class="flex items-center justify-between">
        <h2 class="text-sm font-medium">
          Call{#if inCall}&nbsp;· {call.people.length} here{/if}
        </h2>
        <Button
          variant="ghost"
          size="icon"
          class="size-7"
          aria-label={inCall ? "Hide the call (you stay in it)" : "Close"}
          onclick={() => (open = false)}
        >
          <XIcon />
        </Button>
      </header>

      {#if inCall}
        <video-player-container class="grid grid-cols-2 gap-1">
          {#each call.people as person (person.id)}
            <div
              data-person={person.name}
              class="bg-muted relative aspect-video overflow-hidden rounded"
            >
              {#if person.video}
                <video-player
                  class="block size-full"
                  {@attach call.render(person.id)}
                ></video-player>
              {:else}
                <span
                  class="text-muted-foreground absolute inset-0 grid place-items-center text-xs"
                >
                  {person.name}
                </span>
              {/if}
              <span
                class="absolute bottom-0.5 left-1 flex items-center gap-0.5 rounded bg-black/50 px-1 text-[10px] text-white"
              >
                {#if person.muted}<MicOffIcon class="size-2.5" aria-label="muted" />{/if}
                {person.name}{person.self ? " (you)" : ""}
              </span>
            </div>
          {/each}
        </video-player-container>
        <div class="flex justify-center gap-2">
          <Button
            variant={call.microphone ? "secondary" : "outline"}
            size="icon"
            aria-pressed={call.microphone}
            aria-label={call.microphone ? "Mute" : "Unmute"}
            onclick={call.toggleMicrophone}
          >
            {#if call.microphone}<MicIcon />{:else}<MicOffIcon />{/if}
          </Button>
          <Button
            variant={call.camera ? "secondary" : "outline"}
            size="icon"
            aria-pressed={call.camera}
            aria-label={call.camera ? "Turn camera off" : "Turn camera on"}
            onclick={call.toggleCamera}
          >
            {#if call.camera}<VideoIcon />{:else}<VideoOffIcon />{/if}
          </Button>
          <Button variant="destructive" size="sm" onclick={call.leave}>
            <PhoneOffIcon /> Leave
          </Button>
        </div>
      {:else}
        <form class="flex flex-col gap-2" onsubmit={join}>
          <label class="flex flex-col gap-1 text-xs">
            Your name in the call
            <Input bind:value={name} maxlength={64} disabled={busy} autocomplete="name" />
          </label>
          <Button type="submit" size="sm" disabled={busy || !name.trim()}>
            {#if busy}<LoaderIcon class="animate-spin" /> Joining…{:else}Join{/if}
          </Button>
        </form>
        {#if call.failure}
          <p role="alert" class="text-destructive text-xs">{call.failure}</p>
        {/if}
        <p class="text-muted-foreground text-[11px]">
          Everyone in this shared workspace can join. Audio and video go through
          Zoom.
        </p>
      {/if}

      {#if call.notice}
        <p role="status" class="text-xs text-amber-700">{call.notice}</p>
      {/if}
    </section>
  </Portal>
{/if}

<!--
  TESTS, against a fake Zoom (see `zoom.harness.ts`). The panel is portalled,
  so it is looked for in the document rather than under the snippet.
-->

<!-- Join needs a name; joining shows who is here, muted; Leave goes back to the form. -->
{#snippet joinsShowsPeopleAndLeaves(
  CallView: typeof Self,
  h: typeof harness,
  test: Test,
)}
  {@const fake = h.fake()}
  <CallView workspaceId="WS-1" call={fake.call} open />
  {test(async ({ expect, user }) => {
    const panel = () => document.querySelector("[data-call-panel]") as HTMLElement;
    const field = panel().querySelector("input")!;
    const joinButton = () =>
      [...panel().querySelectorAll("button")].find((b) => b.textContent?.trim() === "Join")!;

    await user.clear(field);
    expect(joinButton().disabled).toBe(true);
    await user.type(field, "Ada");
    await user.click(joinButton());
    await h.sleep(20);
    expect(fake.client().joinedAs).toEqual(["TOPIC", "SIGNED", "Ada"]);

    fake.client().arrive(2, "Grace");
    await h.sleep(20);
    const people = [...panel().querySelectorAll("[data-person]")].map((tile) =>
      tile.getAttribute("data-person"),
    );
    expect(people).toEqual(["Ada", "Grace"]);
    expect(panel().textContent).toContain("Ada (you)");
    expect(panel().querySelector('[aria-label="Unmute"]')).not.toBeNull();

    await user.click(panel().querySelector('[aria-label="Unmute"]')!);
    expect(panel().querySelector('[aria-label="Mute"]')?.getAttribute("aria-pressed")).toBe("true");

    const leave = [...panel().querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Leave"),
    )!;
    await user.click(leave);
    await h.sleep(20);
    expect(panel().querySelector("input")).not.toBeNull();
    expect(fake.destroyed()).toBe(1);
  })}
{/snippet}

<!-- A refusal is said in the panel, and the form stays to try again. -->
{#snippet refusalIsSaid(
  CallView: typeof Self,
  h: typeof harness,
  test: Test,
)}
  {@const fake = h.fake(async () => {
    throw { body: { detail: "Only a shared workspace has a call. Share it first." } };
  })}
  <CallView workspaceId="WS-1" call={fake.call} open />
  {test(async ({ expect, user }) => {
    const panel = document.querySelector("[data-call-panel]") as HTMLElement;
    const field = panel.querySelector("input")!;
    await user.clear(field);
    await user.type(field, "Ada");
    await user.keyboard("{Enter}");
    await h.sleep(20);
    expect(panel.querySelector('[role="alert"]')?.textContent).toBe(
      "Only a shared workspace has a call. Share it first.",
    );
    expect(fake.loaded()).toBe(false);
    expect(panel.querySelector("input")).not.toBeNull();
  })}
{/snippet}

<!-- Hiding the panel keeps the call; the button says you are in it. -->
{#snippet hidingKeepsTheCall(
  CallView: typeof Self,
  pocket: { el: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const fake = h.fake()}
  <div bind:this={pocket.el}>
    <CallView workspaceId="WS-1" call={fake.call} open />
  </div>
  {test(async ({ expect, user }) => {
    await fake.call.join("Ada");
    await h.sleep(20);
    const hide = document.querySelector(
      '[data-call-panel] [aria-label="Hide the call (you stay in it)"]',
    ) as HTMLElement;
    await user.click(hide);
    await h.sleep(20);
    expect(document.querySelector("[data-call-panel]")).toBeNull();
    expect(fake.call.phase).toBe("joined");
    expect(pocket.el.querySelector("button")?.getAttribute("aria-label")).toBe(
      "In a call with 1",
    );
  })}
{/snippet}
