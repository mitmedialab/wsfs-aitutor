import type * as monaco from "monaco-editor";

/**
 * Whether the editor offers help while somebody types: completions as they
 * go, a tooltip on hover, parameter hints inside a call.
 *
 * Some students find the popups get in the way of learning to type the code
 * themselves, so this is a setting rather than a decision. One value for
 * every editor, remembered per browser. Diagnostics are left alone; a red
 * squiggle is not help offered, it is a mistake pointed out.
 */

const KEY = "wsfs:editor:language-features";

const readStoredSetting = (): boolean | undefined => {
  try {
    const storedValue = globalThis.localStorage?.getItem(KEY);
    if (storedValue === null || storedValue === undefined) return undefined;
    return storedValue === "true";
  } catch {
    return undefined;
  }
};

const keep = (enabled: boolean) => {
  try {
    globalThis.localStorage?.setItem(KEY, String(enabled));
  } catch {
    /** A browser refusing to store this is not a reason to refuse it. */
  }
};

class LanguageFeatures {
  #enabled = $state(readStoredSetting() ?? true);

  get enabled(): boolean {
    return this.#enabled;
  }

  set enabled(to: boolean) {
    if (to === this.#enabled) return;
    this.#enabled = to;
    keep(to);
  }
}

export const languageFeatures = new LanguageFeatures();

/**
 * The editor options that turn the help on or off. Explicit in both
 * directions, because `updateOptions` only changes what it is given: an
 * editor switched off and then on again has to be told each default back.
 */
export const languageFeatureOptions = (
  enabled: boolean,
): monaco.editor.IEditorOptions =>
  enabled
    ? {
        quickSuggestions: { other: true, comments: false, strings: false },
        suggestOnTriggerCharacters: true,
        snippetSuggestions: "inline",
        hover: { enabled: true },
        parameterHints: { enabled: true },
        inlayHints: { enabled: "onUnlessPressed" },
      }
    : {
        quickSuggestions: false,
        suggestOnTriggerCharacters: false,
        snippetSuggestions: "none",
        hover: { enabled: false },
        parameterHints: { enabled: false },
        inlayHints: { enabled: "off" },
      };
