/**
 * What `unsaved.ts`'s tests call. `beforeunload` cannot be observed any other
 * way, so the window's listener calls are counted. Imported as a type only.
 */
import { onTestFinished } from "vitest";
import { anythingUnsaved, forgetAll, hold, release } from "./unsaved";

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
