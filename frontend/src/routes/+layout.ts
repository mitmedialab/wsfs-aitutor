/**
 * Settings for every page of the app, and the one piece of start-up they all
 * share.
 */
import { OpenAPI } from "$lib/client";

/** Rendered in the browser only. The build is static files, with no server to render on. */
export const ssr = false;
/** Each page is built to an HTML shell (`adapter-static`), which renders in the browser. */
export const prerender = true;
/** `/app/`, not `/app`: each page is built as a directory with an `index.html`. */
export const trailingSlash = "always";

// The generated client's base URL: "" in production, where the backend is on
// the same origin, and "/backend" in development, which the dev server
// proxies (`vite.config.ts`).
OpenAPI.BASE = API_BASE;
