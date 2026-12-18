/**
 * Keeps the keyboard where the person left it when somebody ELSE moves what
 * they are typing in.
 *
 * Moving a card, a track or a cell takes its element out of the page and
 * puts it back, and a browser drops focus on the way: the person typing a
 * track's name while somebody moves that track goes on typing into nothing
 * (agents found exactly this -- " Cytoplasm" stored as " Cy"). What they
 * typed into the moved item's old place is gone by design (removing beats
 * changing); what they type after it should not be.
 *
 * Fields that take part carry `data-focus-key` -- an id that survives the
 * move, such as the track's id and the field. When the page changes under a
 * focused field and focus has fallen to the body, the field with that key is
 * focused again, with the caret where it was. Not when the person moved
 * focus themselves: a press anywhere forgets the field.
 */
export const holdFocus = (root: HTMLElement) => {
  let focus: { key: string; start: number | null; end: number | null } | undefined;
  const isField = (target: EventTarget | null): target is HTMLInputElement | HTMLTextAreaElement =>
    (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) && target.dataset.focusKey !== undefined;
  const remember = (event: Event) => {
    const target = event.target;
    if (!isField(target)) return;
    focus = { key: target.dataset.focusKey!, start: target.selectionStart, end: target.selectionEnd };
  };
  const forgetField = (event: Event) => {
    // The person's own doing: wherever they pressed, that is where focus goes.
    if (!isField(event.target) || event.target.dataset.focusKey !== focus?.key) focus = undefined;
  };
  const restoreFocus = () => {
    if (!focus) return;
    // Focus is somewhere: nothing was lost.
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const again = [...root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("[data-focus-key]")].find(
      (one) => one.dataset.focusKey === focus!.key,
    );
    if (!again) return; // removed: nothing to go back to
    const { start, end } = focus;
    again.focus({ preventScroll: true });
    if (start !== null) {
      const most = again.value.length;
      again.setSelectionRange(Math.min(start, most), Math.min(end ?? start, most));
    }
  };
  const observer = new MutationObserver(restoreFocus);
  observer.observe(root, { childList: true, subtree: true });
  for (const kind of ["focusin", "input", "keyup", "select"]) root.addEventListener(kind, remember, true);
  document.addEventListener("pointerdown", forgetField, true);
  return () => {
    observer.disconnect();
    for (const kind of ["focusin", "input", "keyup", "select"]) root.removeEventListener(kind, remember, true);
    document.removeEventListener("pointerdown", forgetField, true);
  };
};
