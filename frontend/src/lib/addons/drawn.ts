import { createRawSnippet, mount, unmount, type Component, type Snippet } from "svelte";

/**
 * A component, with its props, as a snippet: for an add-on written in
 * TypeScript, whose `banner` is a component rather than markup in a page.
 *
 * Props are given once. A component that has to change what it shows reads
 * state it is handed (a class with `$state` fields, say) rather than props.
 * Drawn in an element of its own that takes no room (`display: contents`),
 * so it lays out as if it were the component alone.
 */
export const createComponentSnippet = <Props extends Record<string, unknown>>(
  component: Component<Props>,
  props: Props,
): Snippet =>
  createRawSnippet(() => ({
    render: () => `<div style="display: contents"></div>`,
    setup: (target) => {
      const instance = mount(component, { target, props });
      return () => void unmount(instance);
    },
  }));
