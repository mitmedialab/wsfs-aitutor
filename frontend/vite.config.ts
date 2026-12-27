/// <reference types="vitest/config" />
import { fileURLToPath } from "node:url";
import adapter from "@sveltejs/adapter-static";
import { sveltekit } from "@sveltejs/kit/vite";
import { defineConfig, type Plugin, type UserConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";
import { applyConfig as applyMonacoConfig } from "./config/editor/vite.js";
import { applyConfig as applyKernelConfig } from "./config/python-kernel/vite.js";
import { goKernel } from "./config/go-kernel/vite.js";
import { rustKernel } from "./config/rust-kernel/vite.js";
import sweaterVest from "./suede.sweater-vest/vite-plugin/plugin.ts";
import namespaceTests from "./suede.nests/vite-plugin/plugin.mts";

/**
 * `production` under `npm run build`, which sets `mode`; `development`
 * otherwise. Baked into the client as `MODE`, and decides `API_BASE`: ""
 * (the backend on the same origin) in production, `/backend` (the proxy
 * below) otherwise.
 */
const mode = process.env.mode ?? "development";

// Where the dev server finds the backend, for the proxy only -- `API_BASE` is
// baked into the client and cannot double as this. Set by `dev.sh` to the
// backend's container name when this runs in a sibling container.
const backend = process.env.BACKEND_URL ?? "http://localhost:8001";
// And the documents' host, through which people type together (`hocuspocus/`).
const hocuspocus = process.env.HOCUSPOCUS_URL ?? "http://localhost:1234";

/**
 * What test discovery never walks into: the two test libraries themselves
 * (each carries tests of its own, which vendoring must not add to this
 * suite) and what a build or a copy leaves lying around.
 *
 * NOT `suede.schemer`, on purpose: it is a library this app draws forms with
 * (`src/lib/editors/settings/`), changed a little here (its README.md), and
 * its own tests are what say those changes kept it working.
 */
const NOT_OURS = [
  "suede.sweater-vest/**",
  "suede.nests/**",
  "build/**",
  "static/**",
  "config/**",
];

/**
 * Components whose snippet tests run ON A PAGE ONLY -- `npm run report`, in
 * Chromium -- and are left out of the Vitest run.
 *
 * Not because their tests measure (those skip themselves under jsdom and say
 * so, see `src/lib/harness.ts`) but because the component cannot even be
 * IMPORTED there: `Editor` is a monaco editor and `FileView` mounts one, and
 * monaco reaches for `document.queryCommandSupported` and its own stylesheets
 * as it loads.
 */
const PAGE_ONLY = ["src/lib/workspace/FileView.svelte", "src/lib/editors/code/Editor.svelte"];

/**
 * Two programs read this config as a build without building anything, and
 * sweater-vest hides the `/vests` route for a build:
 *
 *   `svelte-kit sync`   (run by `npm run check` and `prepare`) would write no
 *                       types for that route, and svelte-check would fail on
 *                       it in any checkout where the dev server hasn't run.
 *   an editor's Svelte  would keep the route's files renamed for as long as
 *   language server     the editor is open, and a commit made meanwhile would
 *                       delete them.
 *
 * Neither needs sweater-vest or the toolchains, so they get none of them.
 */
const ONLY_READING =
  process.argv.includes("sync") || (process.argv[1] ?? "").includes("svelte-language-server");

/**
 * For `nests`, which gives each test its own copy of the modules it reaches,
 * by a query on their imports, and drops the query an import already had. A
 * file asked for as text, a URL or a worker (`?raw` on the kernel's Python) is
 * no module to copy, so it is found as it was asked for.
 */
const filesAsAsked: Plugin = {
  name: "files-as-asked",
  enforce: "pre",
  resolveId(id, importer) {
    const [file = "", query = ""] = id.split("?");
    const asked = query.split("&").filter((one) => !one.startsWith("namespace-test="));
    if (!asked.some((one) => ["raw", "url", "worker"].includes(one))) return null;
    return this.resolve(`${file}?${asked.join("&")}`, importer, { skipSelf: true });
  },
};

const config = defineConfig({
  plugins: [
    tailwindcss(),
    /**
     * Go's interpreter, `src/lib/kernels/go/yaegi.wasm`, built from
     * `config/go-kernel/` when its sources change (see that file).
     */
    ONLY_READING ? null : goKernel(),
    /**
     * The Rust toolchain, `src/lib/kernels/rust/toolchain/`, downloaded at a
     * pinned commit and checked (see that file).
     */
    ONLY_READING ? null : rustKernel(),
    /**
     * Component tests: `{#snippet}`s inside a component, taking `typeof Self`
     * first. Under Vitest each is a test (the `sweater-vest` project below);
     * on the dev server each is a page at `/vests/<component>/<snippet>`
     * (`src/routes/vests/`), which `npm run report` opens in Chromium. In a
     * build the snippets are removed before Svelte sees them, and the
     * `/vests` route is renamed out of SvelteKit's sight for the length of
     * the build -- see `suede.sweater-vest/README.md`.
     */
    ONLY_READING
      ? null
      : sweaterVest({
          exclude: process.env.VITEST ? [...NOT_OURS, ...PAGE_ONLY] : NOT_OURS,
        }),
    sveltekit({
      compilerOptions: {
        // Force runes mode for the project, except for libraries. Can be removed in svelte 6.
        runes: ({ filename }) =>
          filename.split(/[/\\]/).includes("node_modules") ? undefined : true,
      },
      // ONE BUILD AT THE SITE ROOT: the workspace at `/app/`, `/login` and
      // `/admin` beside it. `build-static-frontend.sh` ships `build/` as it is.
      adapter: adapter({ pages: "build" }),
      // A page left open across a deploy polls `_app/version.json` and, once
      // the served build differs from the one it loaded, `updated.current`
      // flips and the layout asks for a refresh. Sixty seconds is the window
      // in which a student can still be on the old design.
      version: { pollInterval: 60_000 },
    }),
  ],
  server: {
    host: true,
    port: 5173,
    strictPort: true,
    // Everything is served from here, so the HMR socket needs no directions:
    // it connects back to whatever host and port the page was opened on.
    headers: {
      "Cross-Origin-Embedder-Policy": "require-corp",
      "Cross-Origin-Opener-Policy": "same-origin",
    },
    /**
     * NOT THE TOOLCHAINS. The Rust and Go kernels' builds download and
     * unpack toolchains and crates under the project (`config/rust-kernel`,
     * `config/go-kernel`): thousands of files no page imports. Watched, each
     * unpack is a storm of change events the dev server has no use for. They
     * are build outputs, read by URL.
     */
    watch: {
      ignored: [
        "**/.rust-kernel/**",
        "**/.go-kernel/**",
        "**/src/lib/kernels/rust/toolchain/**",
        "**/static/rust-crates/**",
        "**/static/rust-crates.partial-*/**",
      ],
    },
    proxy: {
      "/backend": {
        target: backend,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/backend/, ""),
      },
      // A websocket, at the address it has in production (`backend/Caddyfile`).
      "/collaboration": { target: hocuspocus, ws: true },
    },
  },
  worker: { format: "es" },
  resolve: {
    alias: {
      // What `&copy;` stands for, looked up in a list. For a browser it offers
      // a smaller one that asks the page's `document`, and a worker, where the
      // Markdown preview is made (`src/lib/editors/markdown/`), has none.
      "decode-named-character-reference": fileURLToPath(
        new URL("./node_modules/decode-named-character-reference/index.js", import.meta.url),
      ),
    },
  },
  optimizeDeps: {
    // `@tldraw/assets/imports.vite` is a list of `?url` imports (the whiteboard's
    // self-hosted fonts and icons), which only Vite itself can resolve -- the
    // pre-bundler cannot.
    exclude: ["pyodide", "@yowasp/clang", "@tldraw/assets"],
    /**
     * EVERY MODULE OF THE APP, not only the routes SvelteKit names (its
     * entries are kept: Vite adds these to them). The scanner that decides
     * what to pre-bundle before the first page loads follows static imports
     * from the routes and misses two kinds: an `import()` inside a
     * component's `<script>` (the whiteboard, `FileView`'s JSON tree) and a
     * worker's imports (the C++ runner's `@bjorn3/browser_wasi_shim`). Each
     * was found only when a page first asked for it -- "new dependencies
     * optimized: tldraw, react…, reloading" -- and the page reloaded under
     * whoever was using it, a test's first run on a fresh server included.
     *
     * Test harnesses are left out: they import Vitest, which no page needs.
     */
    entries: [
      "src/lib/**/*.{ts,tsx,svelte}",
      "!src/lib/**/*.d.ts",
      "!src/lib/**/*.harness.*",
      "!src/lib/harness.ts",
      "!src/lib/testing/**",
    ],
  },
  define: {
    API_BASE: JSON.stringify(mode === "production" ? "" : "/backend"),
    MODE: JSON.stringify(mode),
  },
  build: {
    // Source maps make the build need about a third more memory (some 4.5 GB
    // at its peak, against 3), which a small production host may not have:
    // `SOURCEMAP=false` leaves them out (backend/cli/build-frontend.sh does).
    sourcemap: process.env.SOURCEMAP !== "false",
  },
  test: {
    projects: [
      /**
       * Snippet tests in components, under jsdom. What draws Markdown goes
       * through Vite rather than straight to Node, because it imports KaTeX's
       * stylesheet, which Node refuses: without that, no test could import a
       * component that shows an answer (`Assistant.svelte`).
       */
      sweaterVest.project({
        test: {
          setupFiles: ["./src/lib/testing/settle-timers.ts"],
          server: { deps: { inline: [/katex/, /streamdown-svelte/] } },
          /**
           * OFF, as for `nests` below, and for a like reason: a component
           * served from the disk skips the compiler, which is what remembers
           * its styles, and Tailwind is then given the component's source as
           * CSS ("CssSyntaxError", and none of the file's tests run).
           */
          fsModuleCache: false,
        },
      }),
      /**
       * Tests written as types (`declare namespace fn { export type X =
       * Expect<...> }`) beside the code, mostly `src/lib/wsfs/`. The plugin is
       * this project's alone: in the root's plugins it would also collect
       * these modules into the `sweater-vest` project and run them twice.
       * It is inert outside Vitest either way. jsdom, because the client
       * primitives under test reach for `localStorage`, `window` and
       * `document` as they do in the browser they ship to.
       */
      {
        extends: true,
        plugins: [filesAsAsked, namespaceTests({ exclude: NOT_OURS })],
        test: {
          name: "nests",
          environment: "jsdom",
          include: [],
          /**
           * OFF, or a second run fails. Vitest 5 keeps transformed modules on
           * disk between runs, and a module served from there skips the
           * plugin's `transform` -- which is where nests records the tests it
           * appended, so the collector's imports then name tests nobody
           * registered ("Cannot find module …namespace.test.ts").
           */
          fsModuleCache: false,
        },
      },
    ],
  },
});

/**
 * Cast because the helper is typed against the copy of vite ITS package
 * resolves, and this app resolves its own -- two installs, structurally the
 * same and nominally different.
 */
const configured = applyKernelConfig(
  applyMonacoConfig(config as Parameters<typeof applyMonacoConfig>[0], {
    // Where `pyright.worker.js` is served from: the root of the build, where
    // the helper copies it, whichever page asks for it.
    base: JSON.stringify("/"),
  }),
) as UserConfig;

export default configured;
