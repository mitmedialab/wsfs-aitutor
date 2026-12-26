/** `render` off the page's own thread, a file at a time. Asked by `draw.ts`. */
import { render } from "./render";

export type Answered = { blocks: ReturnType<typeof render> } | { failure: string };

self.onmessage = ({ data: source }: MessageEvent<string>) => {
  let answer: Answered;
  try {
    answer = { blocks: render(source) };
  } catch (reason) {
    answer = { failure: String(reason) };
  }
  self.postMessage(answer);
};

// It has loaded, and can be asked.
self.postMessage("ready");
