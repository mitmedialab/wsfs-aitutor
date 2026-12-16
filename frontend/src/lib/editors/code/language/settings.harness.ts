/**
 * What `settings.ts`'s tests call. Imported by `settings.ts` as a type only.
 */
import { LanguageSettings } from "./settings";

/**
 * What the language server is told when it asks for `section`, after the
 * analysis is made strict and one search path is added twice: the type
 * checking mode and the extra paths it would read, or nothing.
 */
export const answeredFor = (section: string) => {
  const settings = new LanguageSettings();
  settings.update({ typeCheckingMode: "strict" });
  settings.addSearchPath("/workspace/lib");
  settings.addSearchPath("/workspace/lib");
  const [answer] = settings.answer([{ section }]) as Record<string, unknown>[];
  const analysis = (answer.analysis ?? answer) as {
    typeCheckingMode?: string;
    extraPaths?: string[];
    typeshedPaths?: string[];
  };
  return {
    mode: analysis.typeCheckingMode ?? null,
    extraPaths: analysis.extraPaths ?? null,
    typeshed: analysis.typeshedPaths ?? null,
  };
};
