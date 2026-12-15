import { fetchTests } from "../../../../suede.sweater-vest/runtimes/common.svelte.ts";
import type { PageLoad } from "./$types";

// tests run in the browser only
export const ssr = false;
export const prerender = false;

/**
 * Every snippet test, from the dev server, and the one `params.path` names
 * (`<component>/<snippet>`, a trailing slash ignored). `entry` is `null` at
 * `/vests/` itself, or when no snippet has that key; the page then lists them.
 */
export const load = (async ({ params, fetch }) => {
  const tests = await fetchTests(fetch);
  const key = params.path.replace(/\/$/, "");
  return { entry: tests.find((t) => t.key === key) ?? null, tests, key };
}) satisfies PageLoad;
