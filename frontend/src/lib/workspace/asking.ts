/**
 * Who answers when a running program asks a question.
 *
 * WHY A REGISTRY AND NOT JUST A HANDLER. A kernel is given its `input`
 * function once, when it is built, but the thing that should answer is the
 * TERMINAL the run is showing in -- and a pool hands the same kernel to a
 * different panel every time. Worse, two files can run at once, on two
 * kernels, and a single shared handler would put one file's question in the
 * other file's output.
 *
 * So the kernel's own handler is a forwarder, and whoever holds the kernel
 * says where to forward to. `WarmPool.use` leases a kernel exclusively for the
 * length of a run, which is exactly the window in which one panel owns the
 * answering -- see `Runner.svelte`.
 *
 * WEAKLY HELD, so a kernel that is disposed takes its entry with it. Nothing
 * here keeps a kernel alive.
 */

/** What a terminal does with a question: show it, and answer eventually. */
export type Asker = (prompt: string) => Promise<string>;

const askers = new WeakMap<object, Asker>();

export const questions = {
  /**
   * Answer this kernel's questions with `ask`, or stop answering them.
   *
   * Set for the length of a run and cleared after, so a kernel sitting idle
   * in the pool has nobody speaking for it.
   */
  by: (kernel: object | undefined, ask: Asker | undefined) => {
    if (kernel === undefined) return;
    if (ask === undefined) askers.delete(kernel);
    else askers.set(kernel, ask);
  },

  /**
   * Put a question, and wait.
   *
   * AN EMPTY LINE WHEN NOBODY IS LISTENING -- a run whose panel has gone, or a
   * kernel warmed but not yet leased. Empty rather than hanging: a program
   * blocked forever on a question nobody can see is a workspace that has to be
   * reloaded, and `input()` returning "" is a thing programs already cope with.
   */
  ask: (kernel: object | undefined, prompt: string): Promise<string> => {
    const asker = kernel === undefined ? undefined : askers.get(kernel);
    return asker?.(prompt) ?? Promise.resolve("");
  },
};
