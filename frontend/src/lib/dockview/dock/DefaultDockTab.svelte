<!--
  @component
  A dock tab like dockview's own built-in one (title, close button, drag), as
  a Svelte component, so a tab can be given more than the library's has: a
  handler such as `ondblclick`, or `content` to draw instead of the title. The
  title follows the panel's renames.
-->
<script lang="ts" module>
  import type { HTMLAttributes } from "svelte/elements";
  import { onDestroy, type Snippet } from "svelte";
  import type {
    IDockviewPanelHeaderProps,
    DockviewIDisposable,
    DockviewPanelApi,
  } from "dockview";

  class ReactiveTitle implements DockviewIDisposable {
    title = $state("");
    private disposable?: DockviewIDisposable;

    set api(api: DockviewPanelApi) {
      this.disposable = api.onDidTitleChange(
        ({ title }) => (this.title = title)
      );
    }

    dispose() {
      this.disposable?.dispose();
    }
  }

  /** The props dockview's own built-in tab takes, less its React specifics. */
  type DockviewDefaultTabProps = IDockviewPanelHeaderProps & {
    hideClose?: boolean;
    closeActionOverride?: () => void;
  } & HTMLAttributes<HTMLDivElement>;

  type CustomProps = {
    /** Drawn in place of the title, and handed the title. */
    content?: Snippet<[title: string]>;
  };

  export type Props = DockviewDefaultTabProps & CustomProps;
</script>

<script lang="ts">
  let {
    api,
    containerApi: _containerApi,
    params,
    tabLocation: _tabLocation,
    hideClose,
    closeActionOverride,
    children: _,
    content,
    ...rest
  }: Props = $props();

  const reactive = new ReactiveTitle();

  $effect.pre(() => {
    reactive.api = api;
  });

  const onClose = (event: MouseEvent) => {
    event.preventDefault();
    closeActionOverride ? closeActionOverride() : api.close();
  };

  onDestroy(() => reactive.dispose());
</script>

<div data-testid="dockview-dv-default-tab" {...rest} class="dv-default-tab">
  <span class="dv-default-tab-content">
    {#if content}
      {@render content(reactive.title)}
    {:else}
      {reactive.title}
    {/if}
  </span>
  {#if !hideClose}
    <!--
      For the pointer only. It sits inside the tab, where nothing may take the
      keyboard's focus: the tab has it, and dockview closes a focused tab on
      Delete. This took the focus itself once, and closed the file on any key
      at all, Tab and the arrows included.
    -->
    <span
      aria-hidden="true"
      title="Close (Delete)"
      class="dv-default-tab-action"
      onpointerdown={(e) => e.preventDefault()}
      onclick={onClose}
    >
      <svg
        height="11"
        width="11"
        viewBox="0 0 28 28"
        aria-hidden={"false"}
        focusable={"false"}
        class="dv-svg"
      >
        <path
          d="M2.1 27.3L0 25.2L11.55 13.65L0 2.1L2.1 0L13.65 11.55L25.2 0L27.3 2.1L15.75 13.65L27.3 25.2L25.2 27.3L13.65 15.75L2.1 27.3Z"
        ></path>
      </svg>
    </span>
  {/if}
</div>
