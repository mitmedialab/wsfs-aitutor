export type InlayHints = {
  variableTypes?: boolean;
  functionReturnTypes?: boolean;
  callArgumentNames?: boolean;
  genericTypes?: boolean;
};

export type PythonAnalysis = {
  typeCheckingMode?: "off" | "basic" | "standard" | "strict" | "recommended";
  inlayHints?: InlayHints;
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
 * a flat `python.analysis` section. Answer every spelling it might use; a `{}`
 * for the one it reads silently drops every setting, typeshed path included.
 */
export class LanguageSettings {
  private analysis: PythonAnalysis = { ...defaults };

  update(values: PythonAnalysis) {
    this.analysis = { ...this.analysis, ...values };
  }

  addSearchPath(path: string) {
    const extraPaths = [...(this.analysis.extraPaths ?? []), path];
    this.update({ extraPaths: [...new Set(extraPaths)] });
  }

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
