"""LTI 1.3: an LMS launching this app from a course. See `LTI.md`.

Three addresses an LMS's administrator is given (all under `LTI_TOOL_URL`):

- `/lti/login`, where a launch begins (OIDC third-party-initiated login). It
  remembers a `state` and a `nonce` and sends the browser to the platform to
  vouch for its user.
- `/lti/launch`, where the platform posts back a signed `id_token`. If the
  token passes every check (`lti.launch`), the person is signed in exactly as
  the other sign-ins do it -- the same cookie -- and sent on (`lti.people`).
- `/lti/jwks.json`, this tool's public key.

THE STATE IS TIED TO THE BROWSER by a cookie holding it, so a launch cannot
be finished in a browser that did not start it. The platform's form post
back is a cross-site POST, which a `SameSite=Lax` cookie would not ride, so
this one is `SameSite=None; Secure` (browsers allow `Secure` cookies over
http://localhost, so this works in development too). One cookie holds the
few most recent states, not one cookie each: a page elsewhere can make a
browser begin logins here, and a cookie per login would let it pile them up
until the browser drops the session cookie or the site refuses the headers.
`__Host-` keeps a neighboring subdomain from setting it. It lasts ten
minutes, and the launch row a state names is deleted the moment a launch
uses it.

WHAT IS SAID GOES TO A PERSON in their browser, as a small page rather than
JSON: a refused launch is somebody who clicked a link in their course.
"""

from __future__ import annotations

import html
import logging
import os
import re
import secrets
from datetime import timedelta
from urllib.parse import urlencode

from fastapi import APIRouter, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse, Response
from sqlalchemy import delete
from sqlmodel import col, select

from lti.keys import platform_keys, tool_jwks
from lti.launch import LaunchRefusal, validate
from lti.models import LtiDeployment, LtiLaunch, LtiPlatform
from lti.people import context, enroll, choose_landing, person
from routes.auth import base_uri, set_refresh_token_cookie
from routes.dependencies import DBSessionDependency
from utils.time import now

router = APIRouter(prefix="/lti")
logger = logging.getLogger(__name__)

LOGIN_SECONDS = 600
"""How long a login may take to come back as a launch."""


def tool_url() -> str:
    """Where browsers reach this backend: `LTI_TOOL_URL`, else `URL_BASE`."""
    return (os.environ.get("LTI_TOOL_URL") or base_uri).rstrip("/")


def urls() -> dict[str, str]:
    """The three addresses an LMS's administrator enters: `login_url`,
    `launch_url` and `jwks_url`."""
    base = tool_url()
    return {
        "login_url": f"{base}/lti/login",
        "launch_url": f"{base}/lti/launch",
        "jwks_url": f"{base}/lti/jwks.json",
    }


STATE_COOKIE = "__Host-lti_states"
"""The cookie holding the states this browser began, oldest first, joined by
`.`. See the module's docstring."""
PENDING = 5
"""How many logins one browser may have under way at once (several tabs)."""
_STATE = re.compile(r"^[A-Za-z0-9_-]{20,100}$")
_ERROR = re.compile(r"^[a-z_]{1,64}$")


def _pending(request: Request) -> list[str]:
    """The states this browser began, oldest first."""
    cookie = request.cookies.get(STATE_COOKIE, "")
    return [state for state in cookie.split(".") if _STATE.match(state)][-PENDING:]


def _hold(response: Response, states: list[str]) -> None:
    """Set the state cookie to the newest `PENDING` of `states`, or clear it."""
    if states:
        response.set_cookie(
            STATE_COOKIE,
            ".".join(states[-PENDING:]),
            max_age=LOGIN_SECONDS,
            httponly=True,
            secure=True,
            samesite="none",
            path="/",
        )
    else:
        response.delete_cookie(STATE_COOKIE, path="/", secure=True, httponly=True, samesite="none")


def page(message: str, status: int = 400, home: bool = False) -> HTMLResponse:
    """A short page for a person who followed a link from their course."""
    more = '<p><a href="/">Continue</a></p>' if home else ""
    return HTMLResponse(
        "<!doctype html><meta charset=utf-8>"
        '<meta name=viewport content="width=device-width,initial-scale=1">'
        "<title>Opening from your course</title>"
        '<body style="font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:4rem auto;padding:0 1rem">'
        f"<h1 style=font-size:1.25rem>Opening from your course</h1><p>{html.escape(message)}</p>{more}",
        status_code=status,
    )


async def _params(request: Request) -> dict[str, str]:
    """The query's parameters, and a POST's form fields over them."""
    params = dict(request.query_params)
    if request.method == "POST":
        form = await request.form()
        params.update({k: v for k, v in form.items() if isinstance(v, str)})
    return params


@router.api_route("/login", methods=["GET", "POST"], include_in_schema=False)
async def start_login(request: Request, db_session: DBSessionDependency) -> Response:
    """Begin a launch: remember a state and a nonce, and send the browser to
    the platform to vouch for its user.

    GET or POST, as platforms do both. Needs `iss`, `login_hint` and
    `target_link_uri`; `client_id` and the deployment id, when sent, must
    match a registration. Refusals are small pages, 400 or 403.
    """
    params = await _params(request)
    issuer, hint, target = params.get("iss"), params.get("login_hint"), params.get("target_link_uri")
    if not (issuer and hint and target):
        return page("This address is for launching from a course, and the launch was incomplete.")
    client_id = params.get("client_id")
    query = select(LtiPlatform).where(col(LtiPlatform.issuer) == issuer)
    if client_id:
        query = query.where(col(LtiPlatform.client_id) == client_id)
    platforms = (await db_session.exec(query)).all()
    if len(platforms) != 1:
        logger.info("lti login refused: %s registrations for this issuer and client", len(platforms))
        return page(
            "The platform you came from isn't registered here. Ask an administrator to register it."
            if not platforms
            else "The platform you came from is registered here more than once, and didn't say which.",
            403,
        )
    platform = platforms[0]
    deployment = params.get("lti_deployment_id") or params.get("deployment_id")
    if deployment:
        deployment_row = (
            await db_session.exec(
                select(LtiDeployment.id)
                .where(col(LtiDeployment.platform_id) == platform.id)
                .where(col(LtiDeployment.deployment_id) == deployment)
            )
        ).first()
        if deployment_row is None:
            return page(
                "This deployment of the tool isn't registered here. Ask an administrator to add it.",
                403,
            )

    state, nonce = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
    # Logins never finished are cleared as new ones begin.
    await db_session.exec(delete(LtiLaunch).where(col(LtiLaunch.expires_at) < now()))
    db_session.add(
        LtiLaunch(
            state=state,
            nonce=nonce,
            platform_id=platform.id,
            expires_at=now() + timedelta(seconds=LOGIN_SECONDS),
        )
    )
    await db_session.commit()

    auth_params = {
        "scope": "openid",
        "response_type": "id_token",
        "response_mode": "form_post",
        "prompt": "none",
        "client_id": platform.client_id,
        "redirect_uri": urls()["launch_url"],
        "login_hint": hint,
        "state": state,
        "nonce": nonce,
    }
    if params.get("lti_message_hint"):
        auth_params["lti_message_hint"] = params["lti_message_hint"]
    joiner = "&" if "?" in platform.auth_url else "?"
    response = RedirectResponse(platform.auth_url + joiner + urlencode(auth_params), status_code=302)
    _hold(response, _pending(request) + [state])
    return response


@router.post("/launch", include_in_schema=False)
async def launch(request: Request, db_session: DBSessionDependency) -> Response:
    """Finish a launch: check the platform's `id_token` (`lti.launch.validate`),
    sign its person in (`lti.people`), enroll them if the course is
    connected, and send them on (303) or tell them why not (a page).

    A state is used once, and only in the browser whose cookie holds it.
    """
    params = await _params(request)
    if params.get("error"):
        # The platform would not vouch: most often, nobody is signed in to it.
        # Its own description is not repeated: anybody can post one here, and
        # this page speaks as this site.
        code = params["error"] if _ERROR.match(params["error"]) else "unknown"
        if code == "login_required":
            return page("Your course's platform says you aren't signed in to it. Sign in there, then launch again.")
        return page(f"Your course's platform did not complete the launch ({code}). Launch again from your course.")
    state, id_token = params.get("state"), params.get("id_token")
    if not state or not id_token:
        return page("This address is for launching from a course, and the launch was incomplete.")

    # Taken and deleted in one statement, so two posts of one launch cannot
    # both find it.
    launch_row = (
        await db_session.exec(
            delete(LtiLaunch).where(col(LtiLaunch.state) == state).returning(LtiLaunch)
        )
    ).scalars().first()
    await db_session.commit()
    if launch_row is None:
        return page("This launch was already used, or wasn't begun here. Launch again from your course.")
    if launch_row.expires_at < now():
        return page("This launch took too long. Launch again from your course.")
    pending = _pending(request)
    if state not in pending:
        return page(
            "This launch was begun in another browser, or this browser refused its cookie. "
            "Launch again from your course, in this browser.",
        )

    platform = await db_session.get(LtiPlatform, launch_row.platform_id)
    if platform is None:
        return page("The platform you came from is no longer registered here.", 403)
    deployments = set(
        (
            await db_session.exec(
                select(LtiDeployment.deployment_id).where(col(LtiDeployment.platform_id) == platform.id)
            )
        ).all()
    )
    # The platform's keys may have to be fetched: no transaction, and so no
    # connection, is held while they are.
    await db_session.commit()
    try:
        claims = await validate(
            id_token,
            issuer=platform.issuer,
            client_id=platform.client_id,
            jwks_url=platform.jwks_url,
            nonce=launch_row.nonce,
            deployments=deployments,
            keys=platform_keys,
        )
        user = await person(db_session, platform, claims)
    except LaunchRefusal as refusal:
        logger.info("lti launch refused: %s", refusal.reason)
        return page(refusal.reason, refusal.status)

    lti_context = await context(db_session, platform, claims)
    if lti_context is not None and lti_context.course_id is not None:
        await enroll(db_session, user, lti_context.course_id)
    where = await choose_landing(db_session, claims, lti_context, platform)
    response: Response = (
        RedirectResponse(where[1], status_code=303)
        if where[0] == "go"
        else page(where[1], 200, home=True)
    )
    set_refresh_token_cookie(response, user.id, user.refresh_token_version)
    _hold(response, [one for one in pending if one != state])
    return response


@router.get("/jwks.json", include_in_schema=False)
async def serve_jwks(db_session: DBSessionDependency) -> Response:
    """This tool's public key, as a JWK set (`lti.keys.tool_jwks`). Cached by
    browsers and proxies for an hour."""
    return JSONResponse(await tool_jwks(db_session), headers={"Cache-Control": "public, max-age=3600"})

