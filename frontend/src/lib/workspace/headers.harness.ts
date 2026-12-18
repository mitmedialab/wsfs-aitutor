/**
 * What `headers.ts`'s tests call. Each sets the table as an open would, so
 * no test sees another's. Imported by `headers.ts` as a type only.
 */
import { headerFor, setHeaders } from "./headers";

/** The text above `written`, asked for at `asked`. */
export const headerAt = (written: string, asked: string) => {
  setHeaders([{ path: written, metadata_text: "## Count to ten" }]);
  return headerFor(asked);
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
