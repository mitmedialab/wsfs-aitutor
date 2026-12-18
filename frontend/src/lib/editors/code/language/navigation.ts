import * as monaco from "monaco-editor";

/** Asked to put a workspace-relative path in front of the reader. */
export type Opener = (path: string) => void | Promise<void>;

type Target = monaco.IRange | monaco.IPosition;

const positionOf = (target: Target): monaco.IPosition =>
  "startLineNumber" in target
    ? { lineNumber: target.startLineNumber, column: target.startColumn }
    : target;

/** Resolves on the next layout, or with `false` when none came. */
const waitForLayout = (editor: monaco.editor.ICodeEditor) =>
  new Promise<boolean>((resolve) => {
    const finish = (hasChanged: boolean) => {
      subscription.dispose();
      clearTimeout(quiet);
      resolve(hasChanged);
    };
    const subscription = editor.onDidLayoutChange(() => finish(true));
    const quiet = setTimeout(() => finish(false), 150);
  });

const shows = (editor: monaco.editor.ICodeEditor, position: monaco.IPosition) =>
  editor.getVisibleRanges().some((range) => range.containsPosition(position));

/**
 * An editor behind a tab just brought forward still has the token size it was
 * given while hidden, and the layout that follows moves the scroll; so this
 * keeps revealing until a quiet stretch leaves the position in view.
 */
const reveal = async (editor: monaco.editor.ICodeEditor, target: Target) => {
  const position = positionOf(target);
  editor.setPosition(position);
  editor.focus();
  for (let attempt = 0; attempt < 5; attempt++) {
    editor.revealPositionInCenterIfOutsideViewport(position);
    if (!(await waitForLayout(editor)) && shows(editor, position)) return;
  }
};

/** Behind an inactive tab an editor still exists; it is not what to move. */
const visible = (uri: string) =>
  monaco.editor
    .getEditors()
    .find(
      (editor) =>
        editor.getModel()?.uri.toString() === uri &&
        editor.getContainerDomNode().getClientRects().length > 0,
    );

/**
 * Go-to-definition across files. An editor already showing the file is moved;
 * anything else is handed to whoever owns the tabs, with the position kept
 * until an editor for it is in view.
 */
export class Navigation implements monaco.editor.ICodeEditorOpener {
  private opener?: Opener;
  private pending = new Map<string, Target>();

  constructor(
    private readonly toPath: (uri: { path: string }) => string,
    servicesReady: Promise<void>,
  ) {
    void servicesReady.then(() => monaco.editor.registerEditorOpener(this));
  }

  provideOpener(opener: Opener) {
    this.opener = opener;
    return () => {
      if (this.opener === opener) this.opener = undefined;
    };
  }

  async openCodeEditor(
    _source: monaco.editor.ICodeEditor,
    resource: monaco.Uri,
    target?: Target,
  ) {
    const uri = resource.toString();
    const visibleEditor = visible(uri);
    if (visibleEditor) {
      if (target) void reveal(visibleEditor, target);
      return true;
    }

    if (!this.opener) return false;
    const path = this.toPath(resource);
    if (target) this.pending.set(path, target);
    await this.opener(path);
    // A tab that was merely inactive is now in view without any editor attaching.
    const editor = visible(uri);
    if (editor) this.revealPendingTarget(path, editor);
    return true;
  }

  /** An editor for `path` is in view; a go-to that asked for it lands here. */
  revealPendingTarget(path: string, editor: monaco.editor.ICodeEditor) {
    const target = this.pending.get(path);
    if (!target) return;
    this.pending.delete(path);
    void reveal(editor, target);
  }
}
