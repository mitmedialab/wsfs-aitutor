/**
 * What `unsaved.ts`'s tests call. `beforeunload` cannot be observed any other
 * way, so the window's listener calls are counted. Imported as a type only.
 */
import { onTestFinished } from "vitest";
import { anythingUnsaved, countQueue, everythingSent, forgetAll, hold, release } from "./unsaved";

const countListeners = () => {
  let listeners = 0;
  const handlers: EventListener[] = [];
  const add = window.addEventListener.bind(window);
  const remove = window.removeEventListener.bind(window);
  window.addEventListener = ((type: string, handler: EventListener, ...rest: never[]) => {
    if (type === "beforeunload") (listeners += 1), handlers.push(handler);
    return add(type as never, handler, ...rest);
  }) as typeof window.addEventListener;
  window.removeEventListener = ((type: string, handler: EventListener, ...rest: never[]) => {
    if (type === "beforeunload") listeners -= 1;
    return remove(type as never, handler, ...rest);
  }) as typeof window.removeEventListener;
  onTestFinished(() => {
    window.addEventListener = add;
    window.removeEventListener = remove;
    forgetAll();
  });
  return { count: () => listeners, handlers };
};

export const holdAndRelease = () => {
  forgetAll();
  const { count } = countListeners();
  const at = (step: string) => ({ step, unsaved: anythingUnsaved(), listeners: count() });
  const steps = [at("nothing held")];
  hold("FILE-1");
  steps.push(at("one held"));
  hold("FILE-2");
  release("FILE-2");
  steps.push(at("two held, one released"));
  release("FILE-1");
  steps.push(at("all released"));
  hold("FILE-3");
  forgetAll();
  steps.push(at("held, then forgotten"));
  return steps;
};

export const firePrompt = () => {
  forgetAll();
  const { handlers } = countListeners();
  hold("FILE-1");
  // A stand-in for the event, recording both: jsdom's `Event` keeps only the
  // legacy boolean `returnValue`, where a browser's `BeforeUnloadEvent` keeps
  // what was written.
  const event = {
    defaultPrevented: false,
    returnValue: undefined as unknown,
    preventDefault() {
      this.defaultPrevented = true;
    },
  };
  handlers[0]!(event as unknown as Event);
  return { defaultPrevented: event.defaultPrevented, returnValue: event.returnValue as string };
};

/** What is asked about work of each kind, by somebody willing to wait 250 ms. */
export const waitUntilSent = async (
  held:
    | "nothing"
    | "typing, for a moment"
    | "a queue, for a moment"
    | "a queue"
    | "a queue whose workspace closed",
) => {
  forgetAll();
  onTestFinished(forgetAll);
  let isWaiting = held.startsWith("a queue");
  const stopCounting = countQueue(() => isWaiting);
  onTestFinished(stopCounting);
  if (held.startsWith("typing")) hold("FILE-1");
  if (held.endsWith("closed")) stopCounting();
  if (held.endsWith("moment")) setTimeout(() => (release("FILE-1"), (isWaiting = false)), 50);
  return everythingSent(250);
};
