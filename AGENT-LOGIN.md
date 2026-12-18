# Signing in as an AI agent

An AI agent, such as a coding assistant checking its work or a script running
checks, can sign in to a running server as an existing account, with a token
a platform admin issued. It is off unless the server's `backend/.env` says
`AGENT_LOGIN=1`.

In development there is a simpler way: `/dev/session` signs anybody in, and
[e2e/DRIVING-THE-APP.md](e2e/DRIVING-THE-APP.md) shows how. A deployment has no
`/dev` routes, which is what this is for.

## Issuing a token

In `/admin`, the `AgentTokens` panel:

- **Issue:** a name (what the token is for, or who holds it; the log names it
  by this) and how many days it lasts, from 1 to 365. The token is shown once,
  then. Only its SHA-256 is kept, so nobody can show it again. If it's lost,
  revoke it and issue another.
- **The list:** each token's name, who issued it, when it runs out, when it
  was last used, and whether it is active, expired or revoked.
- **Revoke:** the token stops signing in, and the sessions it signed in to
  end, at once; all but the collaboration room tokens they already got
  ([below](#what-revoking-ends)).

A token starts with `wsfs_agent_`. The repository's scan refuses one in any
file or commit message, as it refuses other keys.

## Signing in

```
POST <backend>/login/agent
Authorization: Agent <token>
X-Agent-Email: <the email of an existing account>
```

answers

```json
{ "access_token": "...", "expiration_milliseconds": 900000 }
```

From then on, `Authorization: Bearer <access_token>` on any route acts as that
person, as their own sign-in would, with the exceptions below. When it runs
out (15 minutes), sign in again.

- **Who.** Any account that already exists, matched by email as the other
  sign-ins match it (in any case). An admin's email gives admin. A sign-in
  never makes an account.
- **Not the agent-token routes.** The access token also names the agent
  token it was made with, and `/admin/agent/*` refuses any session that
  carries one, with a `403`, even one signed in as an admin. There an agent
  would be handed a token of its own: one it had seen, and one that would
  outlive revoking the token it signed in with.
- **No logging out.** `POST /login/logout` ends the person's sessions on
  every device, so an agent's session gets a `403` there.
- **No making admins.** Signed in as an admin, an agent may make users with
  `POST /admin/user/create`, but a request that sets `platform_admin` (to
  either value) is refused: an admin it made would keep that reach after its
  token is revoked.
- **Sharing is allowed.** An agent working beside a student may share their
  workspace, as the student could, with the course.
- **No guest links.** `POST /workspace/guest-link` refuses an agent's
  session with a `403`: a link would go on letting people in after the
  token is revoked ([FILESYSTEMS.md](FILESYSTEMS.md#sharing-a-persons-work)).
- **No refresh cookie.** The other sign-ins leave one that lasts a week. A
  refresh cookie would outlive the token that got it: revoking the token
  would not end it, and ending it would log the person out on every device.
- **Each header once.** Either header given twice is refused: the server
  would read the first, and a proxy might have checked the last.
- **Refusals.** A missing, unknown, expired or revoked token, an email with
  no account, and a header given twice all get the same
  `401 Agent sign-in refused.`, so a caller can't tell a wrong email from a
  wrong token. With `AGENT_LOGIN` off the route answers `404`.
- **The log.** Every attempt is logged with the token's name, the email asked
  for, and the outcome. The token itself is never logged. The email is
  quoted and cut at 80 characters, and not shown at all if it holds
  something shaped like a token, as it would if a proxy swapped the wrong
  header.

## What revoking ends

Every request an agent's session makes asks whether the agent token it was
made with still stands. Revoking the token, or its running out, ends the
session on this server at once, not when its access token would have run
out. A person's own requests don't pay for that check: it is made only for
an access token that names an agent token.

What this server can't take back is a collaboration room token the session
already got from `GET /collaboration/token`. The collaboration service checks
those, not this server, and they last as long as the service says:

- **Y-Sweet:** an hour. That is Y-Sweet's default for a client token, and
  this server doesn't ask for less.
- **Liveblocks:** Liveblocks sets its access tokens' lifetime, and its
  documentation doesn't say what it is. Its client asks this server for a new
  one when one runs out, and an ended session can't get one.

A connection to a room that is already open may last as long as the service
keeps it open. Under `COLLABORATION=none` there are no room tokens: the rooms
are this server's own routes, and they end with the session.

## Keeping the secrets away from the agent

A token names nobody: the email in the second header says whom the agent
signs in as. They are separate so that something other than the agent can
hold both.

The intended setup is an egress proxy that substitutes secrets. The agent's
environment holds placeholders: one for the token, and one for each account
the agent may become. The proxy, between the agent and the network, puts the
real values in their place, and it has to do that narrowly:

- **The token's placeholder: only in the `Authorization` header of
  `POST /login/agent`.** Swapped anywhere else, it's a way to read the token.
  An agent that writes the placeholder into a file here, or anything else
  this server keeps and gives back, gets the real token kept in its place,
  and reads it back.
- **An email's placeholder: only in the `X-Agent-Email` header of that same
  request, and only when the header's whole value is exactly one
  placeholder.** A proxy that swaps a placeholder wherever it appears in the
  header passes on whatever the agent wrote around it.
- **Refuse the request otherwise:** when `X-Agent-Email` is missing, is given
  more than once, or isn't exactly one of the placeholders. **This server
  checks only that the account exists**, so a proxy that passes a typed email
  through lets the agent sign in as anyone. (This server refuses either
  header given twice, too.)

Then the agent never holds the token or a real email, and which accounts it
can become is the proxy's list, kept where the agent can't change it. What
the agent does hold is the access token each sign-in gives it, which lasts
15 minutes and ends when the token is revoked.

Without such a proxy, the agent holds the real token and can sign in as
anyone with an account here. Issue it for as few days as the work needs, and
revoke it when the work is done.

## Where it is

| Path                                                        | What                                 |
| ----------------------------------------------------------- | ------------------------------------ |
| `backend/routes/agent_login.py`                             | `POST /login/agent`                  |
| `backend/routes/admin/agent.py`                             | issuing, listing and revoking        |
| `backend/database/models/agent_token.py`                    | the table, and how a token is made   |
| `frontend/src/routes/(admin)/admin/panels/AgentTokens.svelte` | the admin panel                    |
| `e2e/browser/agent-login.mjs`                               | the whole of it, in a real browser   |
