/**
 * Calling the running app's API from Node, as a given person, with no browser.
 *
 * Signing in is the development backend's `/dev/session` (`backend/routes/dev.py`):
 * one GET makes the user if they are new and sets the refresh cookie the real
 * sign-in sets. The cookie is then traded for a 15-minute access token at
 * `/login/access_token` (`backend/routes/auth.py`), sent as `Authorization:
 * Bearer`, exactly as the app's own client does (`frontend/src/lib/api.ts`).
 *
 * Everything goes through the frontend's dev server (`APP`, default
 * http://localhost:5173), whose `/backend` proxy reaches whichever port the
 * backend has: the one address that is the whole app under `./dev.sh`.
 */

export const APP = process.env.APP ?? "http://localhost:5173";

/** A link that signs `email` in and lands on `route`: paste it into a browser. */
export const signInLink = (email, route = "/app/") =>
  `${APP}/backend/dev/session?email=${encodeURIComponent(email)}&route=${encodeURIComponent(route)}`;

/** Sign in as `email`; answers `call(method, path, body)` for that person. */
export const as = async (email) => {
  const landed = await fetch(signInLink(email, "/"), { redirect: "manual" });
  if (landed.status !== 303) {
    throw new Error(
      `signing in as ${email} answered ${landed.status}: is the stack up (./tour/demo.sh up), with ENVIRONMENT=development?`,
    );
  }
  const cookie = landed.headers
    .getSetCookie()
    .map((one) => one.split(";")[0])
    .join("; ");
  let token = null;
  let tokenAt = 0;
  const bearer = async () => {
    if (!token || Date.now() - tokenAt > 10 * 60_000) {
      const answer = await fetch(`${APP}/backend/login/access_token`, { headers: { cookie } });
      if (!answer.ok) throw new Error(`no access token for ${email}: ${answer.status}`);
      token = (await answer.json()).access_token;
      tokenAt = Date.now();
    }
    return token;
  };
  const call = async (method, path, body) => {
    const answer = await fetch(`${APP}/backend${path}`, {
      method,
      headers: {
        cookie,
        authorization: `Bearer ${await bearer()}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await answer.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    if (!answer.ok) throw new Error(`${method} ${path} answered ${answer.status}: ${text.slice(0, 400)}`);
    return json;
  };
  return { email, call };
};
