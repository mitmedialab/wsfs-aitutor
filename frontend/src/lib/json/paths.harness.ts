/** What `paths.ts`'s tests call. Imported by `paths.ts` as a type only. */
import { parsePath } from "./paths";

export const paths = () => [
  parsePath("cards[2].back"),
  parsePath("tracks.0.steps.4"),
  parsePath('meta["a.b"].c'),
  parsePath(["cells", 1, "source"]),
];
