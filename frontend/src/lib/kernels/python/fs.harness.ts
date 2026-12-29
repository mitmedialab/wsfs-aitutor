/** What the tests of `fs.ts` call: a page's files, as the worker has them changed. Imported as a type only. */
import { contents, type Contents } from "./contents";
import { readWrite } from "./fs";

/** A program opens `data.txt`, which says "old\n", and writes it twice, and then makes `new.txt`. What the host was handed, in order. */
export const passOver = async () => {
  const handed: [path: string, value: Contents | null, madeFrom: Contents | null][] = [];
  const files = readWrite({ get: () => "old\n", listDirectory: () => [], put: (...given) => void handed.push(given) });
  const at = (name: string) => `${files.root}/${name}`;
  const read = await files.get({ path: at("data.txt") });
  if (!read.ok) throw read.error;
  const [one, two] = ["1\n", "2\n"].map(contents.toBytes);
  await files.put({ path: at("data.txt"), value: one, madeFrom: read.data });
  await files.put({ path: at("data.txt"), value: two, madeFrom: one });
  await files.put({ path: at("new.txt"), value: contents.toBytes("n"), madeFrom: null });
  return handed;
};
