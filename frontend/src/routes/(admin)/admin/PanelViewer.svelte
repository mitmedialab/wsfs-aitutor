<!--
  @component
  The admin panels this person is offered, listed under their headings
  (`catalog.ts`), and the one chosen, mounted beside the list with its title
  and what it does.

  The first choice comes from the address (`?panel=ActivityFiles`), and each
  choice is written back there, so a panel can be linked to. A retired
  panel's name opens the one that does its job now (`RETIRED` in
  `catalog.ts`). A panel named there that this person is not offered is not
  shown. Each panel is mounted with `addHistory` in its context, where
  `getAddHistory()` finds it.
-->
<script lang="ts">
  import { mount, unmount, type Component } from "svelte";
  import { replaceState } from "$app/navigation";
  import { page } from "$app/state";
  import { addHistory as addHistoryContext, type AddHistory, addHistoryContextKey } from ".";
  import { PANELS, grouped, panelNamed, type PanelName } from "./catalog";
  import { offered } from "./offered";

  interface Props {
    /** Where each panel reports what it did: the History pane. */
    addHistory: AddHistory;
    /** Every panel; otherwise only the course and activity ones (`offered.ts`). */
    platformAdmin: boolean;
  }

  let { addHistory, platformAdmin }: Props = $props();

  const names = $derived(offered(Object.keys(PANELS) as PanelName[], platformAdmin));

  addHistoryContext.value = addHistory;

  let container = $state<HTMLElement>();

  let selected: string | null = $state(panelNamed(page.url.searchParams.get("panel")));

  /** A panel named in the address but not offered is not shown. */
  const shown = (name: string | null): name is PanelName =>
    name !== null && (names as string[]).includes(name);

  const choose = (name: PanelName) => {
    selected = name;
    const url = new URL(page.url);
    url.searchParams.set("panel", name);
    replaceState(url, {});
  };

  let previousSelected: string | null = null;

  let current: ReturnType<typeof mount> | null = null;

  $effect(() => {
    if (shown(selected) && container && previousSelected != selected) {
      if (current) unmount(current);
      // Each panel takes no props: what it needs comes through the context.
      const panel: Component<any, any, string> = PANELS[selected].component;
      current = mount(panel, {
        target: container,
        context: new Map([[addHistoryContextKey, addHistory]]),
      });
      previousSelected = selected;
    }
  });
</script>

<div class="flex h-full min-h-0">
  <nav aria-label="Panels" class="border-base-300 w-60 shrink-0 overflow-y-auto border-r py-2">
    {#each grouped(names) as { group, names: inGroup } (group)}
      <h3 class="text-base-content/60 px-4 pt-3 pb-1 text-xs font-semibold tracking-wide uppercase">
        {group}
      </h3>
      <ul class="menu w-full px-2 py-0">
        {#each inGroup as name (name)}
          <li>
            <button
              type="button"
              class:menu-active={selected === name}
              aria-current={selected === name ? "true" : undefined}
              data-panel={name}
              onclick={() => choose(name)}
            >
              {PANELS[name].title}
            </button>
          </li>
        {/each}
      </ul>
    {/each}
  </nav>

  <div class="flex min-h-0 min-w-0 flex-1 flex-col">
    {#if shown(selected)}
      <header class="border-base-300 shrink-0 border-b px-4 py-3" data-region="panel-heading">
        <h2 class="text-lg font-semibold">{PANELS[selected].title}</h2>
        <p class="text-base-content/70 text-sm">{PANELS[selected].about}</p>
      </header>
    {:else}
      <div class="text-base-content/80 max-w-prose space-y-2 p-6 text-sm" data-region="no-panel">
        <p>Choose what to do from the list.</p>
        {#if (names as string[]).includes("CreateActivity")}
          <p data-region="getting-ready">
            To get a piece of coursework ready for students, make it in
            <button type="button" class="link link-primary" onclick={() => choose("CreateActivity")}>
              New activity</button
            >, then open it in
            <button type="button" class="link link-primary" onclick={() => choose("ActivityFiles")}>
              Activity settings and files</button
            >: its settings, its starter files and how the tutor teaches there.
          </p>
        {/if}
        <p>What each panel answers is kept in History, until you clear it.</p>
      </div>
    {/if}
    <div bind:this={container} class="min-h-0 flex-grow overflow-y-auto"></div>
  </div>
</div>
