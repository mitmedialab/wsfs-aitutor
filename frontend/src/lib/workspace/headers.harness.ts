/**
 * What `headers.ts`'s tests call. Each sets the table as an open would, so
 * no test sees another's. Imported by `headers.ts` as a type only.
 */
import { headerFor, setHeaders } from "./headers";

/** The text above `headerPath`, asked for at `requestPath`. */
export const headerAt = (headerPath: string, requestPath: string) => {
  setHeaders([{ path: headerPath, metadata_text: "## Count to ten" }]);
  return headerFor(requestPath);
};

/** The header of a starter file whose metadata read as `text`. */
export const headerWith = (text: string | null) => {
  setHeaders([{ path: "main.py", metadata_text: text }]);
  return headerFor("main.py");
};

/** A path's header after one open named `main.py`'s and the next only `notes.md`'s. */
export const headerAfterAnotherOpen = (path: string) => {
  setHeaders([{ path: "main.py", metadata_text: "# Count to ten" }]);
  setHeaders([{ path: "notes.md", metadata_text: "# Notes" }]);
  return headerFor(path);
};
