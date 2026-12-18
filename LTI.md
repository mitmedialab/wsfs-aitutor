# Launching from a course (LTI 1.3)

A course in an LMS (Canvas, Moodle, Brightspace, Blackboard, Sakai, ...) can
link to an activity here. Someone who follows the link arrives signed in, in
the activity's workspace, and enrolled in the course, with no account to make
and no password. This is LTI 1.3's resource link launch, and it is on in every
deployment: nothing happens until an admin registers an LMS.

What it does not do: deep linking (choosing an activity from inside the LMS),
grades sent back to the LMS (AGS), rosters read from it (NRPS), or running
inside the LMS's page in a frame. Links open in a new window or tab.

## Setting it up

You need an admin account here and an LMS administrator's help there.

1. **Here:** open `/admin`, choose the `LtiSetup` panel. It shows the three
   URLs the LMS needs:

   | The LMS may call it                                     | Here                     |
   | ------------------------------------------------------- | ------------------------ |
   | Login URL, OpenID Connect initiation URL                | `<tool>/lti/login`       |
   | Redirect URI, launch URL, target link URI, tool URL     | `<tool>/lti/launch`      |
   | Public keyset URL, JWKS URL                             | `<tool>/lti/jwks.json`   |

   `<tool>` is `URL_BASE`, or `LTI_TOOL_URL` if set (see [Settings](#settings)).

2. **There:** add an LTI 1.3 tool with those URLs. Set it to open in a new
   window. Turn on sending the person's email (in Canvas, the "Public" privacy
   level; in Moodle, "Share launcher's email with tool") if accounts should be
   named by it. The LMS then gives you the values for the next step.

3. **Here:** register the LMS in the same panel, with what it gave you:

   | Field                      | Canvas                               | Moodle                     |
   | -------------------------- | ------------------------------------ | -------------------------- |
   | Issuer                     | in Canvas's LTI documentation        | Platform ID                |
   | Client ID                  | the developer key's ID               | Client ID                  |
   | Authentication request URL | in Canvas's LTI documentation        | Authentication request URL |
   | Public keyset (JWKS) URL   | in Canvas's LTI documentation        | Public keyset URL          |
   | Deployment IDs             | the installed app's Deployment ID    | Deployment ID              |

   Names differ between LMSs and between their versions; the values are what
   the LMS's own page about the tool shows. One LMS may have several
   deployments of the tool (one per sub-account, say): list each, one to a
   line.

4. **There:** add a link to the tool in a course, naming the activity it
   opens. Either give the link a custom parameter, `activity=<slug>`, or, where
   the LMS lets a link have its own URL, use `<tool>/lti/launch?activity=<slug>`.
   An activity's slug is the one in its `/app/?activity=<slug>` address. A link
   that names no activity opens the app's home page.

5. **Follow the link once.** The course appears under "Courses launched from"
   in the panel, not yet connected: the launch signs the person in and says
   so. Connect it to a course here. From then on, everyone who launches from
   that course is enrolled in the course here, and lands in the activity.

An activity a link names must belong to the course it is connected to;
otherwise the launch says so rather than open it.

A course is listed per deployment: LTI promises a course's id is unique only
within one, so the same id from two deployments is two courses, connected
separately.

Once anybody has launched from an LMS, its issuer and client ID can't be
changed: the people and courses linked to it are ids in that LMS. To use
another, register it as a new platform.

## Who is signed in

- **A person is who the LMS says**, by the LMS's own id for them (`sub`), never
  by their name. Their first launch links that id to an account here; every
  later launch signs in to that account.
- **An LMS's emails count only if you trust it with them.** An LMS can say
  any email it likes, and the other sign-ins, and the admin pages, find an
  account by its email. So by default the email names nothing: a new
  account gets a made-up address (`lti-<hash>@lti.invalid`) that only that
  LMS can sign in to, and a launch whose email already has an account here
  is refused, rather than given a second account. Turn on "Sign people in to
  the account here that has their email" for an LMS only if it checks its
  people's emails (an institution's own LMS, with its own sign-on, usually
  does). Then a new account is named by the email, and a first launch whose
  email has an account links to it. A person's first launch decides; turning
  it on later doesn't rename accounts already made.
- **An admin's account is never signed in to from a course**, whatever the
  setting, and whenever it became an admin's. Admins sign in directly.
- **A launch enrolls a student,** whatever roles it names. The LMS's roles
  are not read. Course staff here (an enrollment's `assistant` or
  `instructor` role) open activities before they are released and join
  students' shared workspaces, so an admin says who they are: the
  `EnrollUser` panel, with the account and the course. A launch never changes
  an enrollment's role, and never makes anybody a platform admin.
- **Enrollment** only ever adds: a course connected here enrolls whoever
  launches from it. Leaving the LMS course does not unenroll anybody here.
  An enrollment is what lets a classmate join a shared workspace, so people
  who launched from the course can share with each other as anybody in the
  course can ([FILESYSTEMS.md](FILESYSTEMS.md#sharing-a-persons-work)).

Removing an LMS in the panel stops its launches. The accounts its launches
made stay, with their work; register it again and the people it links to
next time are matched only as the rules above allow.

## What is checked

The launch is OpenID Connect's implicit flow, as LTI 1.3 specifies:

1. The LMS sends the browser to the login URL. The LMS must be registered
   here (by issuer, and client ID if it gives one), and so must the
   deployment. The tool answers with a one-use `state`, a `nonce`, and a
   cookie that ties them to this browser (one cookie, holding the browser's
   five most recent), and sends the browser to the LMS.
2. The LMS posts back a signed token to the launch URL. The `state` is used
   up at once, whatever happens next; it must be at most ten minutes old,
   and the cookie must be there, so a launch begun in one browser cannot be
   finished in another.
3. The token must be RS256, signed by a key in the LMS's keyset, issued by
   that LMS for this tool's client ID and nobody else (an `azp`, if there is
   one, must be that client ID too), current, carrying the `nonce`, for a registered
   deployment, a resource link launch of LTI 1.3.0 with its link's id, target
   and roles, and about a person (an anonymous launch is refused).

The LMS's keys are fetched from its keyset URL, exactly there (a redirect
is not followed), and kept ten minutes; a key the tool has not seen makes it
fetch again, at most every thirty seconds. Launches waiting on one keyset
share one fetch, of at most five seconds. One that fails refuses the launch,
and is not tried again for thirty seconds. Outside development the LMS's
URLs must be `https://`: its keyset is what every launch is checked against.

The cookie is `SameSite=None; Secure`, because the LMS's post back comes
from another site. So a deployment must be served over HTTPS; browsers allow
it over `http://localhost` only. Inside a frame of the LMS's page, browsers
that block third-party cookies drop it, and the launch says the browser
refused its cookie: open links in a new window.

## Settings

In `backend/.env` (see `backend/.env.example`):

- `LTI_TOOL_URL`: the address LMSs send browsers to, if not `URL_BASE`. Under
  `./dev.sh` it is `http://localhost:5173/backend`, so a launch reaches the
  backend through the dev server and lands on the app.
- `LTI_PRIVATE_KEY`: the tool's own RSA key, in PEM, with newlines written
  `\n` if it is on one line. Empty, one is made on first use and kept in the
  database. Its public half is the keyset LMSs are given. Nothing in this
  version signs with it (it is for the services above, which are not here),
  but LMSs ask for a keyset when a tool is registered. To bring your own:

  ```bash
  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048
  ```

## Trying it

`e2e/browser/lti.mjs` runs a made-up LMS of its own and launches from it in
real browsers, through the admin panel and all; see `e2e/README.md`. The
tests of the checks are `backend/lti/__tests__/` and
`backend/routes/__tests__/lti.py`, against an LMS in memory
(`backend/lti/__tests__/mock_platform.py`).

To try a real LMS against `./dev.sh`, nothing has to be reachable from the
internet: every step of a launch goes through the browser, except the
backend fetching the LMS's keyset, which it does from the LMS. A public LTI
test platform works the same way.

## Where it is

| Path                                                 | What                                                    |
| ---------------------------------------------------- | ------------------------------------------------------- |
| `backend/lti/launch.py`                              | the token's checks                                      |
| `backend/lti/keys.py`                                | the tool's key, and LMSs' keys fetched and kept         |
| `backend/lti/people.py`                              | who is signed in, their role, enrollment, where they land |
| `backend/lti/models.py`                              | the tables, all named `lti_*`                           |
| `backend/routes/lti.py`                              | the login, launch and keyset routes                     |
| `backend/routes/admin/lti.py`                        | the admin routes                                        |
| `frontend/src/routes/(admin)/admin/panels/LtiSetup.svelte` | the admin panel                                   |
