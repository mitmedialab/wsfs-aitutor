/**
 * The name this person gave to be known by in a shared workspace, remembered
 * in this browser.
 *
 * ASKED FOR, NEVER TAKEN FROM THE ACCOUNT. The call asks for it before
 * joining (`Call.svelte`), and everybody else in the call sees it. Others with
 * a file open see it beside this person's caret in that file too
 * (`editors/code/presence.ts`), the same people in the same workspace. Until
 * it is given there is no name, and a caret is shown by its color alone.
 *
 * The account's email is never used instead. It would reach anybody in the
 * room, a guest included, whom the workspace's owner's email is kept from
 * (`FILESYSTEMS.md`), and it would pass through the collaboration service,
 * which is told nothing about who anybody is.
 */
const NAME_KEY = "wsfs-call-name";

const readRememberedName = (): string => {
  try {
    return localStorage.getItem(NAME_KEY) ?? "";
  } catch {
    return "";
  }
};

let current = $state(readRememberedName());

/** The name, reactive. `value` is "" until somebody gives one. */
export const chosenName = {
  get value(): string {
    return current;
  },
  set value(name: string) {
    current = name.trim();
    try {
      localStorage.setItem(NAME_KEY, current);
    } catch {
      // A browser that will not remember it asks again next time.
    }
  },
};
