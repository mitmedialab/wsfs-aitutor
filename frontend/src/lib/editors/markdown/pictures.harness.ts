/** What `pictures.ts`'s tests call. Imported by `pictures.ts` as a type only. */
import { Pictures } from "./pictures";

type Step = "change" | "show" | "answer the first" | "answer the last" | "fail the last";

/**
 * One picture, `a.svg`, shown and then what `steps` say: the file changes, it
 * is shown again, a read of it answers (each with its own number) or fails.
 * What the picture is of at the end, and how often the file was read.
 */
export const shownAfter = async (steps: readonly Step[]) => {
  const reads: PromiseWithResolvers<unknown>[] = [];
  let change = () => {};
  const files = {
    read: () => reads[reads.push(Promise.withResolvers()) - 1]!.promise,
    index: () => ({ at: () => ({ id: "a" }) }),
    watch: (listener: (changes: { entry: string }[]) => void) => {
      change = () => listener([{ entry: "a" }]);
      return () => undefined;
    },
  };
  const page = document.createElement("div");
  page.innerHTML = '<img data-address="a.svg">';
  const pictures: Pictures = new Pictures(files as never, () => pictures.show(page, "notes.md"));
  const answer = (at: number) => reads[at]!.resolve({ kind: "text", text: String(at) });
  const does: Record<Step, () => void> = {
    change: () => change(),
    show: () => pictures.show(page, "notes.md"),
    "answer the first": () => answer(0),
    "answer the last": () => answer(reads.length - 1),
    "fail the last": () => reads.at(-1)!.reject(new Error("offline")),
  };
  does.show();
  for (const step of steps) {
    does[step]();
    await new Promise((resolve) => setTimeout(resolve));
  }
  return { picture: page.querySelector("img")!.getAttribute("src")?.replace("data:image/svg+xml,", "") ?? null, reads: reads.length };
};
