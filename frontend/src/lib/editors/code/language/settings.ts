/** Which inline type annotations the editor draws. All off by default. */
export type InlayHints = {
  variableTypes?: boolean;
  functionReturnTypes?: boolean;
  callArgumentNames?: boolean;
  genericTypes?: boolean;
};

/**
 * basedpyright's `analysis` settings, as `Editor.configure` takes them. Each
 * is the setting of the same name in basedpyright's documentation; what is
 * left out keeps its current value.
 */
export type PythonAnalysis = {
  /** How strict type checking is. Default `"basic"`. */
  typeCheckingMode?: "off" | "basic" | "standard" | "strict" | "recommended";
  inlayHints?: InlayHints;
  /** Whether problems are reported for open files only (the default) or every file. */
  diagnosticMode?: "openFilesOnly" | "workspace";
  useLibraryCodeForTypes?: boolean;
  autoImportCompletions?: boolean;
  typeshedPaths?: string[];
  extraPaths?: string[];
  diagnosticSeverityOverrides?: Record<string, string>;
};

type ConfigurationItem = { section?: string };

/** The server bundles typeshed into its worker rather than reading it off disk. */
const BUNDLED_TYPESHED = "/typeshed";

/** basedpyright turns most of these on; they read as clutter to a beginner. */
const NO_INLAY_HINTS: InlayHints = {
  variableTypes: false,
  functionReturnTypes: false,
  callArgumentNames: false,
  genericTypes: false,
};

const defaults: PythonAnalysis = {
  typeCheckingMode: "basic",
  inlayHints: NO_INLAY_HINTS,
  diagnosticMode: "openFilesOnly",
  useLibraryCodeForTypes: true,
  autoImportCompletions: true,
  typeshedPaths: [BUNDLED_TYPESHED],
  extraPaths: [],
};

/**
 * The language server asks for these over `workspace/configuration`; answering
 * from here keeps the settings reachable without a configuration service.
 *
 * basedpyright reads its analysis settings off `basedpyright.analysis`, falling
 * back to `python.analysis` -- as nested objects on those two sections, not as
 * a flat `python.analysis` section. Every spelling it might use is answered:
 * see `LanguageSettings.EverySpelling`.
 */
export class LanguageSettings {
  private analysis: PythonAnalysis = { ...defaults };

  /** Change some settings, keeping the rest. */
  update(values: PythonAnalysis) {
    this.analysis = { ...this.analysis, ...values };
  }

  /** Let imports resolve under `path` too. Adding one twice adds it once. */
  addSearchPath(path: string) {
    const extraPaths = [...(this.analysis.extraPaths ?? []), path];
    this.update({ extraPaths: [...new Set(extraPaths)] });
  }

  /** The answer to a `workspace/configuration` request, one entry per item asked for. */
  answer = (items: ConfigurationItem[]) =>
    items.map(({ section }) => {
      switch (section) {
        case "python":
        case "basedpyright":
        case "pyright":
          return { analysis: this.analysis, ...this.analysis };
        case "python.analysis":
        case "basedpyright.analysis":
          return this.analysis;
        default:
          return {};
      }
    });
}

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `settings.harness.ts`.
import type { Table } from "../../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { answeredFor } from "./settings.harness";

declare namespace LanguageSettings {
  /**
   * Every section the server might read the analysis settings from gets them
   * all -- the bundled typeshed included, and a search path added twice only
   * once -- because an empty answer for the one it reads silently drops every
   * setting. Any other section is answered with nothing.
   */
  export type EverySpelling = Table<
    typeof answeredFor,
    [
      [args: [section: "python"], expected: { mode: "strict"; extraPaths: ["/workspace/lib"]; typeshed: ["/typeshed"] }],
      [args: [section: "basedpyright"], expected: { mode: "strict"; extraPaths: ["/workspace/lib"]; typeshed: ["/typeshed"] }],
      [args: [section: "pyright"], expected: { mode: "strict"; extraPaths: ["/workspace/lib"]; typeshed: ["/typeshed"] }],
      [args: [section: "python.analysis"], expected: { mode: "strict"; extraPaths: ["/workspace/lib"]; typeshed: ["/typeshed"] }],
      [args: [section: "basedpyright.analysis"], expected: { mode: "strict"; extraPaths: ["/workspace/lib"]; typeshed: ["/typeshed"] }],
      [args: [section: "editor"], expected: { mode: null; extraPaths: null; typeshed: null }],
    ]
  >;
}
