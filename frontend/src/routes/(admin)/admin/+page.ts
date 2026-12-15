import { authorize, loginHref, request } from "$lib/api";
import { error, redirect } from "@sveltejs/kit";
import type { PageLoad } from "./$types";

/**
 * 403 unless the admin page has something for this person: a platform admin,
 * or somebody who staffs a course. Which of the two decides the panels offered.
 */
export const load: PageLoad = async ({ url }) => {
  if (!(await authorize())) redirect(307, loginHref(url.pathname + url.search));
  const { platform_admin } = await request("adminCheck").catch(() => error(403, "Unauthorized"));
  return { platformAdmin: platform_admin };
};
