import {
  default as EditorComponent,
  type Props as EditorProps,
} from "./Editor.svelte";
import { EditableFile } from "./models.svelte";
import type { Chain, ChainedFile } from "./chained/registry";
import type { PythonAnalysis } from "./language/settings";
import type { Opener } from "./language/navigation";
import { FileProvider } from "./filesystem/provider";
import type { DiagnosticFilter as Filter } from "./language/diagnostics";
import {
  missingImports,
  missingStubs,
  trailingExpression,
  undefinedNames,
} from "./language/diagnostics";
import { asFilesystem, asProvider } from "./kernel/filesystem";
import { uri, workspace } from "./workspace";
import { SITE_PACKAGES } from "./language/packages";
import { languageFeatures } from "./features.svelte";

export type { FileProvider } from "./filesystem/provider";
export type { PythonAnalysis, InlayHints } from "./language/settings";
export type { Opener } from "./language/navigation";
export type { DiagnosticContext } from "./language/diagnostics";
export type { Chain, ChainedFile } from "./chained/registry";

/**
 * The filters worth having, by name. Declared alongside the type of the same
 * name so that one import carries both.
 */
export type DiagnosticFilter = Filter;
export const DiagnosticFilter = {
  trailingExpression,
  undefinedNames,
  missingImports,
  missingStubs,
};
export type { KernelFilesystem, SyncFileProvider } from "./kernel/filesystem";

type Registration = Pick<EditableFile, "path" | "source">;

type MountOptions = {
  /** Workspace-relative directory that bare module names may be found under. */
  searchRoot?: string;
};

const searchUnder = (root: string) => {
  workspace.settings.addSearchPath(uri(root).path);
  workspace.imports.addSearchRoot(root);
};

/**
 * The editor, its file model, and the workspace every editor on the page
 * shares: which files exist (for imports), the Python analysis settings, and
 * diagnostic filters. See this folder's README.
 */
export const Editor = {
  /** The component: `<Editor.Component {file} />`. */
  Component: EditorComponent,
  /** One file as an editor shows it. */
  Model: EditableFile,

  /** Copy a file's text into the editors' own filesystem, so imports of it resolve. */
  registerFile: ({ path, source }: Registration) =>
    workspace.files.memory.write(path, source),

  /** Take a file registered with `registerFile` back out. */
  unregisterFile: (path: string) => workspace.files.memory.remove(path),

  /** Move a registered file from `oldPath` to `file.path`. */
  renameFile: (file: Registration, oldPath: string) => {
    workspace.files.memory.write(file.path, file.source);
    workspace.files.memory.remove(oldPath);
  },

  /**
   * Hands the editor a filesystem it does not own. Paths are read up front so
   * that imports resolve; content is fetched only for files something opens or
   * imports, and never copied into the editor. Resolves to the unmount.
   */
  provideFiles: async (provider: FileProvider, options: MountOptions = {}) => {
    const unmount = await workspace.files.mount(provider);
    // `""` means the workspace root and is a valid answer, not an absent one.
    if (options.searchRoot !== undefined) searchUnder(options.searchRoot);
    return unmount;
  },

  /**
   * Gives imported packages their types: completion, hover and signatures
   * for `numpy` as for a file of the workspace's own. `indexURL` is a Pyodide
   * index -- the one the kernel installs from -- and a package is fetched
   * from it only when some file imports it. Call before the first editor
   * opens, as with `provideFiles`: the server reads its search paths once.
   */
  providePackages: (indexURL: string) => {
    workspace.settings.addSearchPath(SITE_PACKAGES);
    workspace.packages.provide(indexURL);
  },

  /** Change how Python is analyzed, for every editor at once. */
  configure: (analysis: PythonAnalysis) => workspace.settings.update(analysis),

  /** Completions, hover and parameter hints, for every editor at once. Remembered per browser. */
  languageFeatures,

  /**
   * Who opens a file that go-to-definition lands in. The cursor is placed once
   * the editor for it attaches. Returns the undo.
   */
  provideOpener: (opener: Opener) => workspace.navigation.provideOpener(opener),

  /**
   * Stops matching diagnostics from being reported. Returns the undo, so a
   * filter that belongs to one view can be dropped when that view goes away.
   */
  registerDiagnosticFilter: (filter: Filter) =>
    workspace.diagnostics.register(filter),

  /** Take a filter back out. Same as calling the undo `registerDiagnosticFilter` returned. */
  unregisterDiagnosticFilter: (filter: Filter) =>
    workspace.diagnostics.unregister(filter),

  /** Every filter registered now. */
  diagnosticFilters: () => workspace.diagnostics.listRegistered(),
};

export namespace Editor {
  /** One file as an editor shows it: see {@link EditableFile}. */
  export type Model = EditableFile;
  /** The editor itself, as a Svelte component. */
  export type Component = EditorComponent;
  /** What the editor component takes. */
  export type Props = EditorProps;
}

/**
 * Files analyzed as one shared namespace: each is its own document, but the
 * language server sees it prefixed with every earlier file in its chain — the
 * same trick VSCode uses to make a name bound in one notebook cell visible in
 * the next. Positions are translated back on the way out, so hover, completion
 * and go-to-definition land where the reader is looking.
 */
export const Chains = {
  /** Analyze these files as one chain from now on. Returns the undo. */
  register: (chain: Chain) => workspace.chains.add(chain),

  /**
   * A file's document contains every earlier file in its chain, so editing one
   * leaves every file after it analyzed against text the server no longer has.
   */
  resyncAfter: async (chain: Chain, file: ChainedFile) =>
    workspace.chains.resyncAfter(chain, file, await workspace.client),
};

/** One filesystem, read by both the editor and the kernel that runs the code. */
export const WebKernel = {
  provider: asProvider,
  filesystem: asFilesystem,
};
