/**
 * A reading's text, as HTML: the few marks a reading needs and nothing else.
 *
 *   ## A heading         a line starting "## "
 *   - an item            lines starting "- " make a list
 *   ```                  a fenced block of code, shown as written
 *   `code`               inline code
 *   a blank line         ends a paragraph; other lines are paragraphs of their own
 *
 * EVERYTHING IS ESCAPED FIRST. A reading is a file anybody in the workspace
 * can write (and the tutor can edit), so its text never becomes markup of its
 * own: `<script>` shows as `<script>`. The only tags are the ones made here.
 */

export const escape = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** One line's text, escaped, with `code` marked. */
const inline = (s: string) => escape(s).replace(/`([^`]+)`/g, "<code>$1</code>");

export const rendered = (source: string) => {
  const out: string[] = [];
  let list: string[] = [];
  let fence: string[] | null = null;
  const endList = () => {
    if (list.length) out.push(`<ul>${list.map((item) => `<li>${inline(item)}</li>`).join("")}</ul>`);
    list = [];
  };
  const endFence = (lines: string[]) => out.push(`<pre><code>${escape(lines.join("\n"))}</code></pre>`);
  for (const line of source.split("\n")) {
    if (line.trim().startsWith("```")) {
      if (fence) {
        endFence(fence);
        fence = null;
      } else {
        endList();
        fence = [];
      }
    } else if (fence) fence.push(line);
    else if (line.startsWith("## ")) {
      endList();
      out.push(`<h3>${inline(line.slice(3))}</h3>`);
    } else if (line.startsWith("- ")) list.push(line.slice(2));
    else if (line.trim() === "") endList();
    else {
      endList();
      out.push(`<p>${inline(line)}</p>`);
    }
  }
  endList();
  // A fence never closed still shows what was in it.
  if (fence) endFence(fence);
  return out.join("");
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace rendered {
  /** the marks a reading has, and nothing in its text becoming markup */
  export type Marks = Table<
    typeof rendered,
    [
      [args: [source: "## Strings\n\nA string is text."], expected: "<h3>Strings</h3><p>A string is text.</p>"],
      [args: [source: "- one\n- two\n\nAfter"], expected: "<ul><li>one</li><li>two</li></ul><p>After</p>"],
      [args: [source: "Run `print(1)` now"], expected: "<p>Run <code>print(1)</code> now</p>"],
      [args: [source: "```\nx = 1\nprint(x)\n```"], expected: "<pre><code>x = 1\nprint(x)</code></pre>"],
      /** markup in the text is shown, not made */
      [
        args: [source: "<script>alert(1)</script> & 'q'"],
        expected: "<p>&lt;script&gt;alert(1)&lt;/script&gt; &amp; &#39;q&#39;</p>",
      ],
      /** ...in a heading, a list, inline code and a fence too */
      [
        args: [source: '## <b>\n- <i>\n`<img src=x onerror=1>`\n```\n</code><svg>\n```'],
        expected: '<h3>&lt;b&gt;</h3><ul><li>&lt;i&gt;</li></ul><p><code>&lt;img src=x onerror=1&gt;</code></p><pre><code>&lt;/code&gt;&lt;svg&gt;</code></pre>',
      ],
      /** a fence never closed shows what was in it */
      [args: [source: "```\nprint('hi')"], expected: "<pre><code>print(&#39;hi&#39;)</code></pre>"],
      [args: [source: ""], expected: ""],
    ]
  >;
}
