import type { PageLoad } from "./$types";

export type Data = {
  route: string | null;
};

export const load: PageLoad<Data> = async ({ url }) => {
  const route = url.searchParams.get("route");
  return { route };
};
