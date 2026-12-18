import type { PageLoad } from "./$types";

/** What the sign-in page is loaded with. */
export type Data = {
  /**
   * Where to go once signed in: a path and query, base64-encoded, exactly as
   * `loginHref` in `$lib/api` wrote it into `?route=`. `null` when the
   * address has none; the page then goes to `/app/`, the person's courses.
   */
  route: string | null;
};

/** Reads `?route=` off the address. Nothing is fetched. */
export const load: PageLoad<Data> = async ({ url }) => {
  const route = url.searchParams.get("route");
  return { route };
};
