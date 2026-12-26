/**
 * Monaco's services and the languages it colors, which every editor on the
 * page shares and the first one to open brings up: `Editor.svelte`, or
 * `TextView.svelte` when somebody looks at an old version before any code
 * has been opened.
 */
import "@codingame/monaco-vscode-python-default-extension";
import "@codingame/monaco-vscode-cpp-default-extension";
import "@codingame/monaco-vscode-go-default-extension";
import "@codingame/monaco-vscode-rust-default-extension";
import "@codingame/monaco-vscode-markdown-basics-default-extension";
import { MonacoEditorLanguageClientWrapper } from "monaco-editor-wrapper";
import { configureDefaultWorkerFactory } from "monaco-editor-wrapper/workers/workerLoaders";
import { getMonacoEnvironmentEnhanced } from "monaco-languageclient/vscode/services";

import { fixBackwardSelections } from "./backwards";

fixBackwardSelections();

/** Read from the page rather than remembered, so that a second copy of this
 *  module — a dev server's reload, say — cannot answer differently. */
export const servicesAreUp = () => getMonacoEnvironmentEnhanced()?.vscodeApiInitialised === true;

/**
 * The first attach brings the workspace's services up, and a second begun
 * before it finishes brings them up again — which throws, leaving that
 * editor unattached. Only the first has to be alone; making every attach
 * wait its turn would leave a long notebook opening one cell at a time.
 */
let first: Promise<unknown> | undefined;

export const afterTheFirst = <T>(attach: () => Promise<T>): Promise<T> => {
  if (first !== undefined) return first.then(attach);
  const attachment = attach();
  first = attachment.catch(() => {});
  return attachment;
};

/** Bring the services up with no editor, for a view that makes its own; at once when they are up. */
export const startServices = () =>
  afterTheFirst(async () => {
    if (servicesAreUp()) return;
    await new MonacoEditorLanguageClientWrapper().init({
      $type: "extended",
      vscodeApiConfig: {},
      editorAppConfig: { monacoWorkerFactory: configureDefaultWorkerFactory },
    });
  });
