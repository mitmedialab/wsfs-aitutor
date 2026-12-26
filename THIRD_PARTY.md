# Third-party software

This repository's own code is under the MIT license (`LICENSE`). It depends on
other people's software, installed by `npm` and `poetry` rather than copied in.
Their licenses are their own. This page covers the ones a deployment should
know about; the lock files (`frontend/package-lock.json`, `backend/poetry.lock`)
list everything.

## Read before deploying

- **tldraw** (the whiteboard: `tldraw`, `@tldraw/assets`) is under the
  [tldraw license](https://github.com/tldraw/tldraw/blob/main/LICENSE.md), which
  is not an open-source license. This app passes no license key, so a production
  build shows tldraw's watermark. Whether a deployment needs a license from tldraw
  depends on that license's terms and on the deployment. Read them, or remove
  the whiteboard.
- **Desmos** (graphs on the whiteboard) is not a dependency. Its API is loaded
  at runtime from desmos.com, using a key the deployment brings
  (`DESMOS_API_KEY`), under Desmos's API terms. Without a key the whiteboard
  hides it.
- **Zoom's Video SDK** (`@zoom/videosdk`: calls beside a shared workspace) is
  under [Zoom's Video SDK terms](https://explore.zoom.us/en/video-sdk-terms/),
  not an open-source license. It is installed by `npm`, and nothing of it is
  copied into this repository. At runtime it loads its media workers from
  Zoom's CDN, and calls go through Zoom's service, using a Video SDK app the
  deployment brings (`ZOOM_VIDEO_SDK_KEY`, `ZOOM_VIDEO_SDK_SECRET`). Without
  one, the workspace offers no call and the SDK is never fetched.
- **Liveblocks** (`COLLABORATION=liveblocks`) is a hosted service with its own
  terms. Its client libraries (`@liveblocks/client`, `@liveblocks/yjs`) are
  Apache-2.0.
- **The tutor's model providers** (Anthropic, Google, OpenAI, OpenRouter) are
  services with their own terms, reached with the deployment's own keys. Their
  Python SDKs are MIT (`anthropic`) or Apache-2.0 (`openai`, `google-genai`).
  OpenRouter is also given a name for each conversation (`session_id`), which
  does not say whose it is, to keep it with one of its hosts.
- **A prefill decider** is another such service: OpenRouter's Decisions API
  by default whenever `OPENROUTER_API_KEY` is set (Cloudflare's Clef Flash,
  `deciders.DEFAULT`; `TUTOR_PREFILL_MODEL=off` turns it off), or TypeSafe
  (Jev), or one of the model providers above. Each request to OpenRouter asks
  for providers that neither keep nor train on it (`data_collection: deny`,
  `zdr`); OpenRouter accepts that, and its answer does not say whether it
  routed by it. It is sent each question's text, the last four lines of the
  conversation before it (up to 400 characters each, the tutor's too), and what
  the tutor is told of the files on screen: their paths and sizes, the lines in
  view, the last line a failed run printed, a board's items by kind and the
  first two lines of a document's description (its title, and what is under it,
  which can be words the student wrote). Also the paths and sizes of the files
  in tabs behind and of up to six that are not open. Never a file's text.
  It is reached over HTTP (`httpx`, BSD-3-Clause) with the deployment's own key.

## Running code in the browser

| What | Package | License |
|---|---|---|
| Python | `pyodide` | MPL-2.0; it fetches its packages from the jsDelivr CDN at runtime, each under its own license |
| C and C++ | `@yowasp/clang` (LLVM/Clang built for WebAssembly) | ISC for the package; LLVM is Apache-2.0 with LLVM exceptions |
| WASI shim for it | `@bjorn3/browser_wasi_shim` | MIT or Apache-2.0 |
| Go | `github.com/traefik/yaegi` (a Go interpreter), built with Go 1.22 into `yaegi.wasm` | Apache-2.0; Go's standard library, compiled in, is BSD-3-Clause |
| Go highlighting | `@codingame/monaco-vscode-go-default-extension` | MIT |
| Rust | rustc (with Cranelift), the Wild linker and the standard library built for WebAssembly by [rust-playground-inbrowser](https://github.com/ryancbuckley/rust-playground-inbrowser), downloaded at build time; its browser kernel, vendored in `frontend/src/lib/kernels/rust/vendor/` | Apache-2.0 for the playground and its kernel; Rust is MIT or Apache-2.0; `toolchain/licenses.html` lists everything compiled in |
| Rust crates | the 351 crates play.rust-lang.org offers (`rand`, `serde`, `regex`, …), prebuilt for that rustc by the same project, downloaded at build time into `frontend/static/rust-crates/`; `frontend/src/lib/kernels/rust/crates.ts` is adapted from its `kernel/crates.js` | each crate's own (MIT or Apache-2.0 for nearly all); `toolchain/licenses.html` lists them under "The crates" |
| Rust highlighting | `@codingame/monaco-vscode-rust-default-extension` | MIT |

## The editor and the page

| What | Package | License |
|---|---|---|
| Code editor | `monaco-editor`, `monaco-languageclient`, `@codingame/monaco-vscode-*` | MIT |
| Python language server | `browser-basedpyright` | MIT; its worker is patched as it is copied (`frontend/config/editor/pyright-patch.js`), and the editor fetches the Python of a package a file imports from the same jsDelivr address the kernel installs it from |
| App framework | `svelte`, `@sveltejs/kit` | MIT |
| Panels | `dockview` | MIT |
| Shared documents | `yjs`, `y-protocols`, `y-indexeddb`, `@y-sweet/client` | MIT |
| Notebooks | `@jupyterlab/nbformat`, `@lumino/*` | BSD-3-Clause |
| Math | `katex` | MIT |
| Markdown in the tutor's answers | `streamdown-svelte`, `@streamdown-svelte/math` | Apache-2.0 |
| The preview of a Markdown file | `unified`, `remark-*`, `rehype-*`, `hast-util-to-html`, `unist-util-visit-parents`, `vfile` | MIT |
| Its look, and the colors of its code | `github-markdown-css`; `highlight.js` (through `lowlight`) | MIT; BSD-3-Clause |
| Markdown highlighting | `@codingame/monaco-vscode-markdown-basics-default-extension` | MIT |
| File trees | `@pierre/trees`, `@pierre/theme` | Apache-2.0 |
| Interface | `bits-ui`, `shadcn-svelte`, `tailwindcss`, `daisyui` | MIT |
| Icons | `@lucide/svelte` | ISC |
| Font | `@fontsource-variable/inter` | OFL-1.1 |
| React (for tldraw) | `react`, `react-dom` | MIT |

## The backend

| What | Package | License |
|---|---|---|
| Web framework | `fastapi`, `pydantic`, `httpx` | MIT, MIT, BSD-3-Clause |
| Database | `sqlmodel`, `sqlalchemy`, `alembic`, `pgvector` | MIT |
| Postgres driver | `asyncpg` | Apache-2.0 |
| Shared documents | `pycrdt` | MIT |
| Sign-in tokens | `python-jose` | MIT |
| Files in S3 | `boto3` | Apache-2.0 |
| Images | `pillow` | HPND |
| Slugs | `python-slugify` (and its `text-unidecode`) | MIT (Artistic License) |
| Text diffs | `fast-diff-match-patch` | Apache-2.0 |

## Services run beside it

| What | Image | License |
|---|---|---|
| Database | `pgvector/pgvector:pg16` | PostgreSQL License, with pgvector under the PostgreSQL License |
| Collaboration (`COLLABORATION=y-sweet`) | `ghcr.io/jamsocket/y-sweet` | MIT |

## Vendored here

`frontend/suede.nests`, `frontend/suede.sweater-vest` and
`frontend/suede.schemer` are copies of small libraries by this project's author. Each folder's `.gitrepo` names its upstream
repository. They are included under the MIT license, as this repository is: the
two test libraries as they are, and `suede.schemer` (which draws a JSON Schema
as a form, for the settings editor in `frontend/src/lib/editors/settings/`)
with the small changes its `README.md` lists. `suede.nests.sweater-vest`,
`suede.nests.schemer` and `suede.sweater-vest.schemer` are links to the copies
beside them, where each library looks for what it uses.
