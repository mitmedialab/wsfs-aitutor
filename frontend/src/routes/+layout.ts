import { OpenAPI } from "$lib/client";

export const ssr = false;
export const prerender = true;
export const trailingSlash = "always";

OpenAPI.BASE = API_BASE;
