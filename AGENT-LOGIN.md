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
- **Revoke:** the token stops signing in at once. An access token it already
  got lasts out its few minutes.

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
person, exactly as their own sign-in would. When it runs out (15 minutes),
sign in again.

- **Who.** Any account that already exists, matched by email as the other
  sign-ins match it (in any case). An admin's email gives admin. A sign-in
  never makes an account.
- **No refresh cookie.** The other sign-ins leave one that lasts a week. A
  refresh cookie would outlive the token that got it: revoking the token
  would not end it, and ending it would log the person out on every device.
  Without one, a revoked token's last access token is dead within 15 minutes.
- **Refusals.** A missing, unknown, expired or revoked token, and an email
  with no account, all get the same `401 Agent sign-in refused.`, so a caller
  can't tell a wrong email from a wrong token. With `AGENT_LOGIN` off the
  route answers `404`.
- **The log.** Every attempt is logged with the token's name, the email asked
  for, and the outcome. The token itself is never logged.

## Keeping the secrets away from the agent

A token names nobody: the email in the second header says whom the agent
signs in as. They are separate so that something other than the agent can
hold both.

The intended setup is an egress proxy that substitutes secrets. The agent's
environment holds placeholders. The proxy, between the agent and the network,
replaces a placeholder in an outgoing request to this server with the real
value:

- one placeholder for the token, in `Authorization`;
- one placeholder for each account the agent may become, in `X-Agent-Email`.

The agent never sees a value it could leak, and which accounts it can become
is the proxy's list, kept where the agent can't change it. **The proxy must
also refuse an `X-Agent-Email` that isn't one of its placeholders.** This
server checks only that the account exists, so a proxy that passes a typed
email through lets the agent sign in as anyone.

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
