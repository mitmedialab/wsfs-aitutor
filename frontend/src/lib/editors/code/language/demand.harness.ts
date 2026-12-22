/**
 * What `demand.ts`'s tests call: a workspace of two files in memory and a
 * language server stood in for by the documents it is sent. Imported by
 * `demand.ts` as a type only.
 */
import { DemandLoader, type FileIndex } from "./demand";
import { DID_OPEN, OpenDocuments } from "./documents";

/** What the hook is told, and what is delivered, when `main.py` holds `entry` beside `helpers.py`. */
export const bareImportsOf = async (entry: string) => {
  const files = new Map([
    ["main.py", entry],
    ["helpers.py", "VALUE = 1\n"],
  ]);
  const index: FileIndex = {
    has: (path) => files.has(path),
    read: (path) => files.get(path)!,
    onDidChange: () => {},
  };
  const delivered: string[] = [];
  const client = {
    sendNotification: async (method: string, params: unknown) => {
      if (method === DID_OPEN)
        delivered.push((params as { textDocument: { uri: string } }).textDocument.uri);
    },
  };
  const told: string[] = [];
  const loader = new DemandLoader(
    index,
    async () => client,
    new OpenDocuments(),
    (path) => `/workspace/${path}`,
    (module) => told.push(module),
  );
  await loader.reach("main.py");
  return { told, delivered };
};
