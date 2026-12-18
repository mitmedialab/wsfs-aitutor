/**
 * Who is signed in on this tab, and signing out.
 *
 * For the chrome around the app -- the site root, the workspace's header, the
 * admin page -- which says who is signed in and offers the way out. Nothing
 * here decides access: every route on the server checks for itself, and a
 * page that needs a session redirects to `/login` on its own.
 */
import { authorize, fresh, request } from "$lib/api";

/** The person signed in on this tab, as the chrome shows them. */
export type Account = {
  email: string;
  /**
   * Whether `/admin` has anything for them: they are a platform admin, or an
   * assistant or instructor in some course (`GET /admin/check` answers).
   */
  administers: boolean;
  /**
   * Signed in by opening a guest link, with no account of their own: their
   * email is made up, and they have no courses to go to.
   */
  guest?: boolean;
};

/** Who the chrome says is signed in: a guest's made-up email is no name. */
export const displayNameOf = (account: Account): string =>
  account.guest ? "Guest" : account.email;

/**
 * Who is signed in, or null when nobody is.
 *
 * Also null when the server can't be asked: the chrome then offers "Sign in",
 * which is the right thing to offer somebody whose session can't be checked.
 */
export const fetchAccount = async (): Promise<Account | null> => {
  // The token this tab already holds (or is getting), else a first one.
  if (!(await fresh()) && !(await authorize())) return null;
  try {
    const [info, administers] = await Promise.all([
      request("userInfo"),
      request("adminCheck").then(
        () => true,
        () => false,
      ),
    ]);
    return { email: info.email, administers, guest: info.guest ?? false };
  } catch {
    return null;
  }
};

/**
 * Sign out, then load `then` (the site root by default).
 *
 * EVERYWHERE, not just this tab: the server ends every session of this
 * person's at once (`POST /login/logout`). An AI agent's session is refused,
 * since it is signed in as somebody and would sign them out everywhere; that
 * and any other failure resolve to false, and the page stays where it is.
 */
export const signOut = async (then = "/"): Promise<boolean> => {
  try {
    await request("authLogout");
  } catch {
    return false;
  }
  window.location.assign(then);
  return true;
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build.
import type { Expect, Invoke } from "../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace displayNameOf {
  /** a person is shown by their email */
  export type Person = Expect<
    Invoke<typeof displayNameOf, [{ email: "ada@example.edu"; administers: false }]>,
    "=",
    "ada@example.edu"
  >;

  /** a guest is shown as a guest, never by their made-up email */
  export type AGuest = Expect<
    Invoke<typeof displayNameOf, [{ email: "made-up"; administers: false; guest: true }]>,
    "=",
    "Guest"
  >;
}
