/**
 * The text and its preview kept at the same place in the file, whichever of
 * them is scrolled: the line at the top of one is at the top of the other.
 * Both are scrolled while either is out of sight, so turning from one to the
 * other stays at the place.
 *
 * WHAT SOMEBODY IS READING STAYS WHERE IT IS while the file changes, by
 * anybody's typing: the block at the top of the preview is put back at the
 * top after each drawing, each picture that arrives and each change of width.
 * Chrome does this by itself (`overflow-anchor`) and Safari doesn't, so it is
 * switched off in the stylesheet and done here for both.
 */
import type { editor } from "monaco-editor";
import { across, type Mark } from "./blocks";

type TextEditor = editor.IStandaloneCodeEditor;

/** The preview, as this needs it. */
export type Preview = {
  /** What scrolls. */
  scroller: HTMLElement;
  /** What is in it, a child for each block. */
  page: HTMLElement;
  /** Where each of those is in the file. */
  lines: () => readonly { line: number; end: number }[];
  /** Whether the text has changed since it was drawn, so that `lines` are of the text as it was. */
  isBehind: () => boolean;
};

/** The line at the top of the editor, and how far through it: 12.5 is halfway through line 12. */
export const lineAtTop = (editor: TextEditor) => {
  const top = editor.getScrollTop();
  const line = editor.getVisibleRanges()[0]?.startLineNumber ?? 1;
  const [from, to] = [editor.getTopForLineNumber(line), editor.getBottomForLineNumber(line)];
  return line + Math.min(1, Math.max(0, (top - from) / (to - from || 1)));
};

/** The other way: `place` at the top. */
export const scrollToLine = (editor: TextEditor, place: number) => {
  const line = Math.floor(place);
  const [from, to] = [editor.getTopForLineNumber(line), editor.getBottomForLineNumber(line)];
  editor.setScrollTop(from + (place - line) * (to - from));
};

/** Keep `preview`, and the editor on the same file if there is one, together from now on. */
export const keepTogether = ({ scroller, page, lines, isBehind }: Preview, editor: TextEditor | undefined) => {
  /** Where the preview was last put from here: it hears of that later, and it is not somebody's scrolling. */
  let putPreview = 0;
  /** The editor hears of it at once. */
  let isPuttingText = false;
  /** The block at the top of the preview, and how far above the top it begins. */
  let held: { block: HTMLElement; above: number } | undefined;
  /** The text was scrolled before the preview had caught up with it. */
  let isOwed = true;
  /**
   * The dock takes a panel out of the page while another tab is in front.
   * Everything in it is then no size at all, and comes back scrolled to the
   * top. That is nobody's scrolling, and nothing can be measured until `stay`
   * has put back what was held. (The text's own place: `writing.ts`.)
   */
  let isAway = false;
  const isNowhere = () => (isAway ||= scroller.clientHeight === 0);

  const blocks = () => [...page.children] as HTMLElement[];
  /** Measured once for each drawing and size: a long file has thousands. */
  let measured: Mark[] | undefined;
  const marks = () => {
    if (measured) return measured;
    const at = lines();
    const edges = blocks().flatMap((block, index): Mark[] => {
      const one = at[index];
      return one ? [[one.line, block.offsetTop], [one.end + 1, block.offsetTop + block.offsetHeight]] : [];
    });
    return (measured = [[1, 0], ...edges]);
  };

  const hold = () => {
    const top = scroller.scrollTop;
    const block = top === 0 ? undefined : blocks().find((one) => one.offsetTop + one.offsetHeight > top);
    held = block && { block, above: top - block.offsetTop };
  };
  const put = (top: number) => {
    scroller.scrollTop = top;
    putPreview = scroller.scrollTop;
  };

  const followText = () => {
    if (!editor || isNowhere()) return;
    isOwed = isBehind();
    if (isOwed) return;
    put(across(marks(), 0, 1, lineAtTop(editor)));
    hold();
  };
  const followPreview = () => {
    if (isNowhere() || Math.abs(scroller.scrollTop - putPreview) < 1) return;
    putPreview = scroller.scrollTop;
    hold();
    if (!editor || isBehind()) return;
    isPuttingText = true;
    scrollToLine(editor, across(marks(), 1, 0, scroller.scrollTop));
    isPuttingText = false;
  };

  /** After the preview is drawn, or anything in it changes its size. */
  const stay = () => {
    measured = undefined;
    isAway = false;
    if (isNowhere()) return;
    if (isOwed) followText();
    else if (held?.block.isConnected) put(held.block.offsetTop + Math.min(held.above, held.block.offsetHeight));
  };

  const scrolled = editor?.onDidScrollChange(({ scrollTopChanged }) => {
    if (scrollTopChanged && !isPuttingText) followText();
  });
  const sized = new ResizeObserver(stay);
  sized.observe(page);
  sized.observe(scroller);
  scroller.addEventListener("scroll", followPreview, { passive: true });

  return {
    stay,
    dispose: () => {
      scrolled?.dispose();
      sized.disconnect();
      scroller.removeEventListener("scroll", followPreview);
    },
  };
};
