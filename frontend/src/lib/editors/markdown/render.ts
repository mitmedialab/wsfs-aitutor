/**
 * A Markdown file as HTML that is safe to put in the page: GitHub Flavored
 * Markdown, read by `remark` (whose GFM is GitHub's own specification) and
 * cleaned by `rehype-sanitize` with GitHub's own list of what may stay.
 *
 * ANYBODY IN A WORKSPACE CAN WRITE THE FILE, the tutor too, and it is drawn on
 * the screens of teachers and admins. So the order here matters. Everything
 * the file says, its HTML included, is one tree before `rehypeSanitize`; what
 * comes after it only reads that tree, and adds what the app itself made.
 * Never add a step after it that puts the file's own text in as HTML.
 *
 * It takes about a second for 200 KB, so the page asks `render.worker.ts`,
 * through `draw.ts`, and never this.
 */
import type { Root, RootContent } from "hast";
import type { Root as Source } from "mdast";
import { toHtml } from "hast-util-to-html";
import rehypeHighlight from "rehype-highlight";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import rehypeSlug from "rehype-slug";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { VFile } from "vfile";
import { ID_PREFIX, leadAddresses } from "./addresses";
import { remarkAlerts } from "./alerts";
import { dollars, setMathInPlace } from "./math";

/** One heading, paragraph, list, table and so on: what stands by itself in the file. */
export type Block = {
  html: string;
  /** Its first line in the file, from 1. */
  line: number;
  /** Its last. */
  end: number;
};

const { protocols } = defaultSchema;
const [attributes, tagNames, strip] = [defaultSchema.attributes ?? {}, defaultSchema.tagNames ?? [], defaultSchema.strip ?? []];

const ALERT = ["markdown-alert", /^markdown-alert-(note|tip|important|warning|caution|title)$/] as const;

/**
 * GitHub's list, less what reaches outside the file or loads from elsewhere
 * (`<source srcset>`; keys and the order of Tab), and with the names our own
 * steps before it give things. No other class may stay: the app's own would
 * let a file cover the page (`fixed inset-0`).
 */
const SCHEMA: typeof defaultSchema = {
  ...defaultSchema,
  clobberPrefix: ID_PREFIX,
  tagNames: [...tagNames.filter((name) => !["picture", "source"].includes(name)), "mark"],
  strip: [...strip, "style", "title"],
  protocols: { ...protocols, href: ["http", "https", "mailto"] },
  attributes: {
    ...attributes,
    "*": (attributes["*"] ?? []).filter((name) => !["accessKey", "tabIndex", "useMap", "action"].includes(String(name))),
    div: [...(attributes.div ?? []), ["className", ...ALERT]],
    p: [["className", ...ALERT]],
  },
};

/**
 * HOW MUCH IS SHOWN. A short file can be a drawing without end -- a table is
 * filled up to the width of its first row, and a title written once is on
 * every link that names it -- and it is put in the page on the page's own
 * thread. This much takes that less than half a second, and is more than 300 KB
 * of Markdown with a formula in every paragraph. What comes after is left out,
 * and said to be.
 */
const MOST = { elements: 100_000, characters: 6_000_000 };

type Sized = { type: string; tagName?: string; value?: unknown; children?: Sized[]; properties?: object; align?: unknown[] | null };

const lengthOf = (value: unknown) => (typeof value === "string" ? value.length : 0);

/** Take what `node` will be from what is `left`, until there is nothing left. HTML not yet read is counted by its tags. */
const take = (node: Sized, left: typeof MOST) => {
  const { type, value, children = [], properties = {} } = node;
  if (type === "table") left.elements -= children.length * (node.align?.length ?? 0);
  left.elements -= type === "raw" || type === "html" ? (String(value).split("<").length - 1) / 2 : type === "text" ? 0 : 1;
  left.characters -= lengthOf(value) + Object.values(properties).reduce((sum: number, one) => sum + lengthOf(one), 0);
  for (const child of children) if (left.elements >= 0 && left.characters >= 0) take(child, left);
};

/** Only the first things in a file, as many as may be shown. Of Markdown and of HTML alike, and before every step that could make much of little. */
const cutShort = (tree: Root | Source, file: VFile) => {
  const left = { ...MOST };
  const end = (tree.children as Sized[]).findIndex((node) => {
    take(node, left);
    return left.elements < 0 || left.characters < 0;
  });
  if (end === -1) return;
  tree.children.length = end;
  file.data.isCutShort = true;
};

const processor = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath)
  .use(dollars)
  .use(remarkAlerts)
  .use(() => cutShort)
  // The schema puts the prefix on every id; put here as well, notes would have it twice.
  .use(remarkRehype, { allowDangerousHtml: true, clobberPrefix: "" })
  .use(() => cutShort)
  .use(rehypeRaw)
  .use(rehypeSlug)
  .use(rehypeSanitize, SCHEMA)
  .use(leadAddresses)
  .use(setMathInPlace, { most: MOST.characters })
  .use(() => cutShort)
  .use(rehypeHighlight)
  .use(() => cutShort);

/** What stands on lines of its own. Anything else at the top of the file came from its HTML, and is one line with its neighbors. */
const STANDING = new Set([..."blockquote details div dl h1 h2 h3 h4 h5 h6 hr ol p pre section table ul".split(" ")]);
const stands = (node: RootContent) => (node.type === "element" ? STANDING.has(node.tagName) : node.type === "raw");

const LEFT_OUT = '<p class="left-out">The rest of this file is too much to show here. All of it is in its text.</p>';

/** What some files begin with, for programs: `title: ...` between two lines of `---`. */
const FRONT_MATTER = /^---[ \t]*(\r?\n)(?=[\w-]+[ \t]*:)([^]*?\n)---[ \t]*(?=\r?\n|$)/;

/** It is shown as the YAML it is; as Markdown it would be a heading. On the same lines, so that every line is still where it was. */
const asCode = (source: string) => {
  const fence = "`".repeat(20);
  return source.replace(FRONT_MATTER, (_, end: string, yaml: string) => `${fence}yaml${end}${yaml}${fence}`);
};

/** `source`, a Markdown file, as the blocks it is made of, in order. */
export const render = (source: string): Block[] => {
  const file = new VFile(asCode(source));
  const { children } = processor.runSync(processor.parse(file), file) as Root;
  const groups: RootContent[][] = [];
  for (const node of children) {
    const last = groups.at(-1);
    if (last && !stands(node) && !stands(last[0]!)) last.push(node);
    else groups.push([node]);
  }
  /** Something without a place of its own, such as the notes gathered at the end, is where the last thing was. */
  let line = 1;
  const blocks = groups.flatMap((nodes) => {
    const html = toHtml({ type: "root", children: nodes }, { allowDangerousHtml: true });
    if (html.trim() === "") return [];
    const start = nodes[0]!.position?.start.line ?? line;
    line = Math.max(line, nodes.at(-1)!.position?.end.line ?? line);
    return [{ html, line: start, end: line }];
  });
  return file.data.isCutShort ? [...blocks, { html: LEFT_OUT, line, end: line }] : blocks;
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests. See `render.harness.ts`.
import type { Expect, Invoke, Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { drawn, extentOf, formulasIn, linesOf, mistakesIn, reachOf, saidIn } from "./render.harness";

declare namespace render {
  /** What GitHub adds to Markdown, and the HTML it lets through, as GitHub draws them. */
  export type Flavor = Table<
    typeof drawn,
    [
      [args: [source: "| a | b |\n|:-:|--:|\n| `x\\|y` | 2 |"], expected: '<table><thead><tr><th align="center">a</th><th align="right">b</th></tr></thead><tbody><tr><td align="center"><code>x|y</code></td><td align="right">2</td></tr></tbody></table>'],
      [args: [source: "- [x] done\n- [ ] not yet\n  - deeper"], expected: '<ul class="contains-task-list"><li class="task-list-item"><input type="checkbox" checked disabled> done</li><li class="task-list-item"><input type="checkbox" disabled> not yet<ul><li>deeper</li></ul></li></ul>'],
      [args: [source: "~~gone~~, H<sub>2</sub>O, <kbd>Esc</kbd><br>next"], expected: "<p><del>gone</del>, H<sub>2</sub>O, <kbd>Esc</kbd><br>next</p>"],
      [args: [source: "www.example.com"], expected: '<p><a href="http://www.example.com/" target="_blank" rel="noopener noreferrer">www.example.com</a></p>'],
      [args: [source: "> [!TIP]\n> Do *this*."], expected: '<div class="markdown-alert markdown-alert-tip"><p class="markdown-alert-title">Tip</p><p>Do <em>this</em>.</p></div>'],
      [args: [source: "> [!note]  \n> **So**\n\n> [!NOTE]\n>\n> - it is"], expected: '<div class="markdown-alert markdown-alert-note"><p class="markdown-alert-title">Note</p><p><strong>So</strong></p></div><div class="markdown-alert markdown-alert-note"><p class="markdown-alert-title">Note</p><ul><li>it is</li></ul></div>'],
      /** in a list, or with nothing in it, a quote */
      [args: [source: "- > [!NOTE]\n  > x\n\n> [!TIP]"], expected: "<ul><li><blockquote><p>[!NOTE]\nx</p></blockquote></li></ul><blockquote><p>[!TIP]</p></blockquote>"],
      [args: [source: "<mark>so</mark>"], expected: "<p><mark>so</mark></p>"],
      /** a picture's height is the most it has, whatever its width comes to */
      [args: [source: '<img src="a.png" height="60"><img src="b.png" height="50%">'], expected: '<p><img height="60" style="max-height: 60px" data-address="a.png"><img height="50%" data-address="b.png"></p>'],
      /** with more on the line, a quote */
      [args: [source: "> [!NOTE] A title\n> Words.\n\n> [!TIP] **Bold**"], expected: "<blockquote><p>[!NOTE] A title\nWords.</p></blockquote><blockquote><p>[!TIP] <strong>Bold</strong></p></blockquote>"],
      [args: [source: "---\ntitle: A plan\n---\n# Plan"], expected: '<pre><code class="hljs language-yaml"><span class="hljs-attr">title:</span> <span class="hljs-string">A</span> <span class="hljs-string">plan</span></code></pre><h1 id="user-content-plan">Plan</h1>'],
      /** a line across and a heading are not that */
      [args: [source: "---\n\nWords\n---"], expected: '<hr><h2 id="user-content-words">Words</h2>'],
      [args: [source: "<details>\n<summary>More</summary>\n\nIn **here**.\n\n</details>"], expected: "<details><summary>More</summary><p>In <strong>here</strong>.</p></details>"],
      [args: [source: "## A *part*\n## A part"], expected: '<h2 id="user-content-a-part">A <em>part</em></h2><h2 id="user-content-a-part-1">A part</h2>'],
      [args: [source: "```py\nreturn 1\n```"], expected: '<pre><code class="hljs language-py"><span class="hljs-keyword">return</span> <span class="hljs-number">1</span></code></pre>'],
      [args: [source: "It cost $5 and then $6, or $5-$6."], expected: "<p>It cost $5 and then $6, or $5-$6.</p>"],
      [args: [source: "[there](notes/b.md#x) and [here](#a-part)"], expected: '<p><a href="#notes/b.md#x" data-address="notes/b.md#x">there</a> and <a href="#a-part" data-address="#a-part">here</a></p>'],
      [args: [source: "![A chart](plots/c.png)"], expected: '<p><img alt="A chart" data-address="plots/c.png"></p>'],
      /** a picture elsewhere is named and linked to, never asked for */
      [args: [source: "![A cat](https://example.com/cat.png)"], expected: '<p><a class="remote-picture" title="A picture at example.com, not loaded here" href="https://example.com/cat.png" target="_blank" rel="noopener noreferrer">A cat</a></p>'],
      [args: [source: "[![](//example.com/cat.png)](b.md)"], expected: '<p><a href="#b.md" data-address="b.md"><span class="remote-picture" title="A picture at example.com, not loaded here">cat.png</span></a></p>'],
    ]
  >;

  /** Two formulas in one `<pre>` are both there, and so is what is around them. */
  export type MathInHtml = Expect<
    Invoke<typeof saidIn, [source: '<pre>a<code class="language-math">x</code>b<code class="language-math">y</code>c</pre>\n\nAfter.']>,
    "=",
    ["axbyc", "After."]
  >;

  /**
   * What is a formula, and where it ends: `block` on lines of its own, `line`
   * within one. What comes after it is there.
   */
  export type Formulas = Table<
    typeof formulasIn,
    [
      [args: [source: "$$\nx\n$$\nAfter."], expected: [["block", "x"], "After."]],
      [args: [source: "$$E = mc^2$$\nAfter."], expected: [["block", "E = mc^2"], "After."]],
      [args: [source: "Before.\n$$x = 1\n+ 2$$\n\nAfter."], expected: ["Before.", ["block", "x = 1\n+ 2"], "After."]],
      [args: [source: "$$\\begin{aligned}\n  x &= 1 \\\\\n- y &= 2\n\\end{aligned}$$\n# After"], expected: [["block", "\\begin{aligned}\nx &= 1 \\\\\n- y &= 2\n\\end{aligned}"], "After"]],
      [args: [source: "> $$x\n> + 1$$\n\n- $$y\n  = 2$$\n\nAfter."], expected: [["block", "x\n+ 1"], ["block", "y\n= 2"], "After."]],
      [args: [source: "So $`a_b`$ and $c$."], expected: [["line", "a_b"], ["line", "c"], "So  and ."]],
      /** closed by nothing, it is what was written */
      [args: [source: "$$x = 1\n\nAfter."], expected: ["$$x = 1", "After."]],
      [args: [source: "$$x\n  \n+ 1$$"], expected: ["$$x", "1$$"]],
      [args: [source: "$$\nx\n\nAfter."], expected: ["$$\nx", "After."]],
      [args: [source: "$$$ is a lot\n\nAfter."], expected: ["$$$ is a lot", "After."]],
      /** dollars in prose about programs and money */
      [args: [source: "$PATH and `$HOME`"], expected: ["$PATH and $HOME"]],
      [args: [source: 'print "$a$b", US$5/A$ x and n$x$'], expected: ['print "$a$b", US$5/A$ x and n$x$']],
      [args: [source: "$x$, ($y$) and **$z$**-th"], expected: [["line", "x"], ["line", "y"], ["line", "z"], ", () and -th"]],
      [args: [source: "| a |\n|---|\n| $\\|v\\|$ |"], expected: [["line", "|v|"], "a"]],
      [args: [source: "$$x$$ in words"], expected: [["line", "x"], "in words"]],
      [args: [source: "> $$x\nout of it$$"], expected: [["line", "x\nout of it"]]],
    ]
  >;

  /**
   * A short file that would be a drawing without end is drawn as far as a
   * page can take it, and says so. A formula past what KaTeX reads is a
   * mistake in a file that is otherwise drawn.
   */
  export type Extents = Table<
    typeof extentOf,
    [
      [args: [name: "a table filled up"], expected: { start: true; end: false; isCut: true; isHuge: false }],
      [args: [name: "a title on every link"], expected: { start: true; end: false; isCut: true; isHuge: false }],
      [args: [name: "a formula of its own commands"], expected: { start: true; end: true; isCut: false; isHuge: false }],
      [args: [name: "formulas without end"], expected: { start: true; end: false; isCut: true; isHuge: false }],
      [args: [name: "tags"], expected: { start: true; end: false; isCut: true; isHuge: false }],
      [args: [name: "code of numbers"], expected: { start: true; end: false; isCut: true; isHuge: false }],
      [args: [name: "brackets in brackets"], expected: { start: true; end: true; isCut: false; isHuge: false }],
      [args: [name: "200 KB of words"], expected: { start: true; end: true; isCut: false; isHuge: false }],
    ]
  >;

  /** How many formulas of a file are mistakes: those whose commands come to a page or more, and not those that use a command often. */
  export type Mistakes = Table<
    typeof mistakesIn,
    [
      [args: [name: "a formula of its own commands"], expected: 1],
      [args: [name: "an accent, and its own commands"], expected: 1],
      [args: [name: "an argument over and over"], expected: 1],
      [args: [name: "a formula too long"], expected: 1],
      [args: [name: "60 uses of two commands"], expected: 0],
    ]
  >;

  /** A note and what it leads to name each other, and so does the way back. */
  export type Notes = Expect<
    Invoke<typeof drawn, [source: "A claim[^1].\n\n[^1]: Its source."]>,
    "=",
    '<p>A claim<sup><a id="user-content-fnref-1" data-footnote-ref="" aria-describedby="user-content-footnote-label" href="#fn-1" data-address="#fn-1">1</a></sup>.</p><section data-footnotes="" class="footnotes"><h2 class="sr-only" id="user-content-footnote-label">Footnotes</h2><ol><li id="user-content-fn-1"><p>Its source. <a data-footnote-backref="" aria-label="Back to reference 1" class="data-footnote-backref" href="#fnref-1" data-address="#fnref-1">↩</a></p></li></ol></section>'
  >;

  /** Where each block is in the file, which is how the two sides scroll together. HTML in a line is one block with its line. */
  export type Lines = Expect<
    Invoke<typeof linesOf, [source: "---\na: b\n---\n# A\n\nTwo\nlines\n\n<b>a</b> and <i>b</i>\n\n<!-- unseen -->\n\n- x\n- y"]>,
    "=",
    [[1, 3], [4, 4], [6, 7], [9, 9], [13, 14]]
  >;

  /**
   * What a hostile file leaves in the page that could run, load, send, cover
   * or take a name of the page's: nothing. See `reachOf`.
   */
  export type Hostile = Table<
    typeof reachOf,
    [
      [args: [source: "<script>window.pwned = 1</script>\n\na <script src=//evil.example></script> b"], expected: []],
      [args: [source: "<img src=x onerror='window.pwned = 1'>\n\n<details open ontoggle=alert(1)>x</details>"], expected: []],
      [args: [source: "[a](javascript:alert(1)) [b](JaVaScRiPt:alert(1)) <a href='&#106;avascript:alert(1)'>c</a> <a href=' java\tscript:alert(1)'>d</a>"], expected: []],
      [args: [source: "[a](<data:text/html,<script>1</script>>) ![b](data:image/svg+xml,x) <a href=vbscript:x>c</a> <a href=blob:x>d</a>"], expected: []],
      [args: [source: "<style>body { display: none }</style>\n\n<link rel=stylesheet href=//evil.example/x.css>"], expected: []],
      [args: [source: "<div style='position: fixed; inset: 0' class='fixed inset-0 z-50 bg-black'>cover</div>"], expected: []],
      [args: [source: "<svg onload=alert(1)><a xlink:href=javascript:1><text>x</text></a><style>*{color:red}</style></svg>"], expected: []],
      [args: [source: "<math><mtext><table><mglyph><style><!--</style><img title='--&gt;&lt;img src=1 onerror=alert(1)&gt;'>"], expected: []],
      [args: [source: "<iframe src=//evil.example></iframe><object data=x></object><embed src=x><portal src=x>"], expected: []],
      [args: [source: "<base href=//evil.example/><meta http-equiv=refresh content='0;url=//evil.example'>"], expected: []],
      [args: [source: "<form action=//evil.example><input name=password type=password><input type=image src=x><button formaction=javascript:1>go</button><textarea>x</textarea></form>"], expected: []],
      [args: [source: "<picture><source srcset=//evil.example/seen.png><img src=a.png srcset=//evil.example/seen.png></picture><video src=//evil.example/v autoplay></video><table background=//evil.example/b.png><tr><td>x</table>"], expected: []],
      [args: [source: "<h1 id=login>x</h1><a name=body id=location>n</a><img name=cookie src=a.png>\n\n# getElementById"], expected: []],
      [args: [source: "<a href='//evil.example' target='_top' ping='//evil.example/p' rel='opener' tabindex='1' accesskey='s'>x</a><dialog open>y</dialog>"], expected: []],
      [args: [source: "$\\href{javascript:alert(1)}{x}$ $\\url{javascript:1}$ $\\includegraphics{https://evil.example/x.png}$ $\\htmlStyle{position:fixed}{x}$ $\\htmlId{login}{x}$"], expected: []],
      [args: [source: "$$\n\\rule{1000em}{1000em}\\text{</annotation><script>1</script>}\n$$"], expected: []],
    ]
  >;
}
