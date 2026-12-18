import type { DockviewApi } from "dockview";

/** What maximizing asks of the dock: its own maximize, for a dock split in two. */
type Dock = Pick<DockviewApi, "hasMaximizedGroup" | "exitMaximizedGroup" | "activePanel" | "groups">;

/**
 * Whether the documents have been given the whole workspace.
 *
 * A WORKSPACE-WIDE FACT held in one place, because the two things that can
 * change it are in different panels: the toolbar button inside an open file,
 * and a double-click on that file's tab. Each has to draw itself according
 * to what the other did, and neither can see the other -- a dock panel and
 * its own tab are separate mounts. One object, handed to both.
 *
 * `apply` is what actually hides the tree and the tutor, and it is filled in
 * once the grid exists rather than at construction: this is made before
 * there is a layout to act on, and a button pressed in the half-second
 * before there is one should do nothing rather than throw. `over` is what
 * fills it in.
 */
export class Maximization {
  on = $state(false);
  apply: (to: boolean) => void = () => {};

  /** An arrow, so it survives being handed to a tab that was mounted
   *  somewhere else entirely. */
  toggle = () => {
    this.on = !this.on;
    this.apply(this.on);
  };

  /**
   * WHAT MAXIMIZING ACTUALLY DOES: hides the two panels either side.
   *
   * Not `maximizeGroup`, which is the dock's own and only reaches inside
   * the dock -- a file maximized that way still has the tree on its left and
   * the tutor on its right, which is the width somebody double-clicking a
   * tab was asking for. Hiding is dockview's, not ours: the grid remembers
   * what each panel was and gives it back, so this is not a size to restore
   * by hand and a narrow window cannot lose the tree by rounding.
   *
   * The dock's own maximize is still asked for, because a workspace split
   * into two groups has a second file beside the one whose tab was clicked,
   * and that one was not being asked for either.
   *
   * Starts un-maximized; returns what lets go of the layout again.
   */
  over(sides: { setVisible(visible: boolean): void }[], dock: Dock): () => void {
    this.on = false;
    this.apply = (to: boolean) => {
      for (const side of sides) side.setVisible(!to);
      if (!to) {
        if (dock.hasMaximizedGroup()) dock.exitMaximizedGroup();
        return;
      }
      const active = dock.activePanel;
      if (active && dock.groups.length > 1) active.api.maximize();
    };
    return () => {
      this.on = false;
      this.apply = () => {};
    };
  }
}
