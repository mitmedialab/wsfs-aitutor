import { authorize, loginHref, request } from "$lib/api";
import { error, redirect } from "@sveltejs/kit";
import type { PageLoad } from "./$types";

export const load: PageLoad = async ({ url }) => {
  if (!(await authorize())) redirect(307, loginHref(url.pathname + url.search));
  await request("adminCheck").catch(() => error(403, "Unauthorized"));
};
