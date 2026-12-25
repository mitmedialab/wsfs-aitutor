import { authorizeOnceAnswered, loginHref, request } from "$lib/api";
import { error, redirect } from "@sveltejs/kit";
import type { PageLoad } from "./$types";

/**
 * Who is at the admin page, and so which panels they are offered.
 *
 * - Not signed in: a 307 to `/login/`, which sends them back here after.
 * - Signed in, but `GET /admin/check` refuses them: a 403, which
 *   `(admin)/+error.svelte` explains. The page has something only for a
 *   platform admin, or for somebody who staffs a course.
 * - Otherwise `platformAdmin` says which of the two they are, and `offered.ts`
 *   turns that into the panels shown; `email` is who is signed in, for the
 *   page's header.
 *
 * The address may name a panel to open, `/admin/?panel=CreateCourse`.
 * `PanelViewer` reads that, not this.
 */
export const load: PageLoad = async ({ url }) => {
  if (!(await authorizeOnceAnswered())) redirect(307, loginHref(url.pathname + url.search));
  const { platform_admin } = await request("adminCheck").catch(() => error(403, "Unauthorized"));
  const { email } = await request("userInfo");
  return { platformAdmin: platform_admin, email };
};
