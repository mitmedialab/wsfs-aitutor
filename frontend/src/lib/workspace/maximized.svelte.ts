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
 * before there is one should do nothing rather than throw.
 */
export class Maximized {
  on = $state(false);
  apply: (to: boolean) => void = () => {};

  /** An arrow, so it survives being handed to a tab that was mounted
   *  somewhere else entirely. */
  toggle = () => {
    this.on = !this.on;
    this.apply(this.on);
  };
}
