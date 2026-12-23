"""Signing in: the providers' redirects and callbacks, renewing an access
token, and logging out.

A SESSION IS TWO TOKENS. A sign-in sets a week-long refresh token in an
`HttpOnly` cookie (`refresh_token`). The page trades it at
`/login/access_token` for a 15-minute access token, which every other route
takes as `Authorization: Bearer`. Logging out bumps the user's
`refresh_token_version`, which ends every refresh token they hold.

EVERY PROVIDER SIGNS IN ONLY PEOPLE WHO HAVE AN ACCOUNT. An admin makes
accounts; a provider's email is lowercased and matched exactly.
"""

from database.models.auth import AfterAuthRedirect
from utils.jwt import agent_key, create_token, decode_token, version_key
from routes.dependencies import DBSessionDependency, UserIDDependency, refuse_agent_sessions
import mode
from database.root import db
from database.models.user import User
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.associations import ID, now

from fastapi import (
    Depends,
    APIRouter,
    BackgroundTasks,
    HTTPException,
    status,
    HTTPException,
    Request,
    Response,
)
from fastapi.responses import RedirectResponse
from sqlmodel import col, delete, select
from httpx import AsyncClient
from dotenv import load_dotenv

from pydantic import BaseModel
from sqlmodel.ext.asyncio.session import AsyncSession

import base64
import logging
from typing import Annotated, Optional, Dict
from urllib.parse import urlencode
import os
from datetime import timedelta
import secrets
from jose import ExpiredSignatureError, JWTError, jwt

load_dotenv()

base_uri = os.getenv("URL_BASE", "http://localhost:8001")
"""Where browsers reach the app (`URL_BASE`): callbacks are built on it, and
a sign-in lands back on it."""
login_page = base_uri + "/login"

refresh_token_cookie_key = "refresh_token"
user_id_in_token_key = "sub"
version_in_token_key = version_key
refresh_token_expiration = timedelta(days=7)
sign_in_expiration = timedelta(days=1)
"""How long a sign-in that was begun may take. After it, it still signs in,
and lands on the home page."""
access_token_expiration = timedelta(minutes=15)
state_length_bytes = 16
state_length_chars = state_length_bytes * 2

prefix = "/login"

router = APIRouter(prefix=prefix)

logger = logging.getLogger(__name__)


def get_refresh_token(
    user_id: ID,
    version: int,
):
    """A refresh token for this user, good for a week while `version` is
    still their `refresh_token_version`."""
    return create_token(
        {user_id_in_token_key: str(user_id), version_in_token_key: version},
        refresh_token_expiration,
    )


def set_refresh_token_cookie(response: Response, user_id: ID, version: int):
    """Sign the browser in: the refresh cookie every sign-in leaves.

    `Secure`, so browsers drop it over plain http anywhere but `localhost`.
    """
    response.set_cookie(
        key=refresh_token_cookie_key,
        value=get_refresh_token(user_id, version),
        secure=True,
        httponly=True,
        samesite="lax",
        max_age=int(refresh_token_expiration.total_seconds()),
    )


def b64url_decode_to_str(data: str) -> str | None:
    # pad to multiple of 4
    data += "=" * ((4 - (len(data) % 4)) % 4)
    try:
        return base64.urlsafe_b64decode(data.encode()).decode()
    except Exception:
        return None


def local_route(route: str | None) -> str | None:
    """`route` if it is a path on this site, else None.

    The landing is `base_uri + route`, so anything not starting with one `/`
    would change the HOST, not the path: `@evil.example` turns the base into
    userinfo, `.evil.example` extends its name (audit finding S2, an open
    redirect after sign-in). The same rule as `/dev/session` (`routes/dev.py`).
    """
    if route is None or not route.startswith("/") or route.startswith("//"):
        return None
    return route


async def create_state(db_session: AsyncSession, route: Optional[str]) -> str:
    """A fresh OAuth `state`, remembering `route` (base64url) as where the
    sign-in should land. A `route` that does not decode, or is not a local
    path (`local_route`), is dropped, and the sign-in lands on the home page."""
    route = local_route(b64url_decode_to_str(route)) if route else None
    if route is not None:
        # Those of sign-ins nobody finished: this is the one place that adds
        # any. Committed with the new one, below.
        await db_session.execute(
            delete(AfterAuthRedirect).where(col(AfterAuthRedirect.created_at) < now() - sign_in_expiration)
        )
        max_attempts = 10
        for _ in range(max_attempts):
            state = secrets.token_hex(state_length_bytes)
            redirect = await AfterAuthRedirect(state=state, route=route).try_create(
                db_session
            )
            if redirect is not None:
                return state
    return secrets.token_hex(state_length_bytes)


def set_state_cookie(response: Response, state: str) -> None:
    """Remember in this browser the sign-in it has begun (`check_state`)."""
    response.set_cookie(
        key="state",
        value=state,
        httponly=True,
        secure=base_uri.startswith("https://"),
        # Sent when the provider sends the browser back, which is a page load.
        samesite="lax",
    )


def check_state(request: Request):
    """400 unless the callback's `state` is the one this browser's cookie
    holds: a callback begun in another browser is refused, and one nobody
    began, which has neither."""
    state = request.cookies.get("state")
    if not state or request.query_params.get("state") != state:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="State mismatch"
        )


def refuse_unverified(claims: dict) -> None:
    """400 for an id token whose email the provider says it has not checked:
    anybody can have written it there, and here an email names an account.
    One that says nothing about it is taken, as many providers say nothing."""
    if str(claims.get("email_verified")).lower() == "false":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Your sign-in provider has not verified your email address.",
        )


async def delete_redirect(redirect_id: ID):
    async with db.session() as session:
        await session.execute(
            delete(AfterAuthRedirect).where(col(AfterAuthRedirect.id) == redirect_id)
        )
        await session.commit()


async def get_redirect_uri(
    request: Request, db_session: AsyncSession, background_tasks: BackgroundTasks
) -> str:
    """Where a finished sign-in lands: the route its state remembered, under
    `base_uri`, else `base_uri` itself. The remembered route is deleted once
    the response is sent."""
    redirect_uri = base_uri
    state = request.cookies.get("state")
    if state is None:
        return redirect_uri

    redirect_entry = (
        await db_session.exec(
            select(AfterAuthRedirect).where(AfterAuthRedirect.state == state)
        )
    ).one_or_none()

    if redirect_entry is not None:
        # Checked again here: a row stored before the check existed is dropped.
        redirect_uri += local_route(redirect_entry.route) or ""
        background_tasks.add_task(delete_redirect, redirect_entry.id)

    return redirect_uri


unauthorized_exception = HTTPException(
    status_code=status.HTTP_401_UNAUTHORIZED,
    detail="Not authenticated",
    headers={"Location": login_page},
)


class RefreshTokenData(BaseModel):
    """What a refresh cookie says."""

    user_id: ID
    version: int
    """The user's `refresh_token_version` when it was made."""


async def get_refresh_token_or_exception(request: Request, exception: HTTPException):
    """The refresh cookie, or the caller's answer for not having one.

    Every branch here says why in the log. A client whose refresh stops being
    answered stops being able to renew anything, and goes on presenting a dead
    access token to every loop that retries -- so which branch refused is the
    difference between a visitor who has never logged in, a session that has
    aged out after a week, and a cookie this server cannot read.
    """
    refresh_token_jwt = request.cookies.get(refresh_token_cookie_key)
    if refresh_token_jwt is None:
        logger.warning("refresh refused on %s: no refresh cookie", request.url.path)
        raise exception
    try:
        failure: JWTError | None = None

        def remember(error: JWTError):
            nonlocal failure
            failure = error

        token_data = decode_token(refresh_token_jwt, on_exception=remember)
        if token_data is None:
            logger.warning(
                "refresh refused on %s: %s",
                request.url.path,
                (
                    "refresh cookie expired"
                    if isinstance(failure, ExpiredSignatureError)
                    else f"refresh cookie rejected ({failure})"
                ),
            )
            raise exception
        return RefreshTokenData(
            user_id=ID(token_data[user_id_in_token_key]),
            version=int(token_data[version_in_token_key]),
        )
    except HTTPException:
        raise
    except Exception as e:
        logger.warning(
            "refresh refused on %s: malformed refresh cookie (%s)", request.url.path, e
        )
        raise exception


async def get_refresh_token_or_unauthorized(request: Request):
    return await get_refresh_token_or_exception(request, unauthorized_exception)


RefreshTokenOrUnauthorizedDependency = Annotated[
    RefreshTokenData, Depends(get_refresh_token_or_unauthorized)
]
"""The refresh cookie, or a 401."""


def create_access_token(user_id: ID, agent: ID | None = None):
    """A 15-minute access token for this user, which every route takes as
    `Authorization: Bearer`.

    `agent`: the agent token an agent signed in with, which the access
    token then names (see `routes.dependencies.refuse_agent_sessions`)."""
    claims = {user_id_in_token_key: str(user_id)}
    if agent is not None:
        claims[agent_key] = str(agent)
    return create_token(claims, access_token_expiration)


class AccessToken:
    class Response(BaseModel):
        access_token: str
        """Sent as `Authorization: Bearer <access_token>`."""
        expiration_milliseconds: float
        """How long it lasts from now; renew before then."""


@router.get("/access_token", operation_id="auth.token")
async def get_access_token(
    response: Response,
    refresh_token: RefreshTokenOrUnauthorizedDependency,
    db_session: DBSessionDependency,
) -> AccessToken.Response:
    """A new access token for the browser's refresh cookie, and the cookie
    renewed for another week.

    401 with no cookie, an expired or unreadable one, or one a logout has
    ended (the reason is logged: see `routes/__tests__/auth.py`).
    """
    user_id = refresh_token.user_id
    version = refresh_token.version

    user = (await User.Get(db_session, lambda cls: cls.id == user_id)).one_or_none()
    if user is None or user.refresh_token_version != version:
        # A version behind the user's own is a session that was ENDED rather
        # than one that expired: `log_out` bumps the version, and it bumps it
        # for every device at once. That is the case that leaves somebody
        # else's tab holding a token it can never renew -- worth being able
        # to count, because a client cannot tell you it is in that state.
        logger.warning(
            "refresh refused for %s: %s",
            user_id,
            (
                "no such user"
                if user is None
                else f"logged out elsewhere (token version {version}, now {user.refresh_token_version})"
            ),
        )
        raise unauthorized_exception
    set_refresh_token_cookie(response, user_id, version)
    return AccessToken.Response(
        access_token=create_access_token(user_id),
        expiration_milliseconds=access_token_expiration.total_seconds() * 1000,
    )


class OIDCConfig(BaseModel):
    """One sign-in provider: this app's credentials there, and its endpoints."""

    client_id: str
    """Empty when the provider is not configured."""
    client_secret: str
    redirect_uri: str
    """This app's callback for the provider, under `base_uri`."""
    auth_url: str
    token_url: str
    scope: str
    response_type: str
    signing_algorithm: str
    """The algorithm id tokens must be signed with; empty for those the
    provider's discovery document names. Read by the OpenID Connect callback."""

    def get_auth_url(self, state: str):
        """The provider's sign-in page, to send the browser to."""
        params = {
            "client_id": self.client_id,
            "response_type": "code",
            "scope": self.scope,
            "redirect_uri": self.redirect_uri,
            "state": state,
        }
        return f"{self.auth_url}?{urlencode(params)}"

    def get_token_request(
        self,
        client: AsyncClient,
        code: str,
        *,
        grant_type: Optional[str] = "authorization_code",
        headers: Optional[dict] = None,
    ):
        """Trade an authorization `code` for the provider's tokens (a POST,
        not yet awaited). `grant_type=None` leaves it out, as GitHub wants."""
        body = {
            "code": code,
            "redirect_uri": self.redirect_uri,
            "client_id": self.client_id,
            "client_secret": self.client_secret,
        }
        if grant_type is not None:
            body["grant_type"] = grant_type

        return client.post(self.token_url, data=body, headers=headers)


# -- your own OpenID Connect provider -------------------------------------------
# One single sign-on of your choosing (a university's, a company's), described by
# environment variables: OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET and
# OIDC_BUTTON_LABEL. Its endpoints and keys come from the issuer's discovery
# document. Like every provider here, it is offered only when it has credentials,
# and it signs in only people who already have an account (an admin adds them).

oidc_redirect_path = "/mit/callback"
"""Where the OpenID Connect provider sends the browser back, under `prefix`.

NOT `/oidc/callback`, though sign-in starts at `/oidc`: this is the path this
app's first deployment registered with its provider, and a provider accepts
only a redirect URI registered with it, to the character. Moving it means
registering the new one with the provider first. `routes/__tests__/oidc.py`
holds it here."""
oidc_issuer = os.getenv("OIDC_ISSUER", "").rstrip("/")
oidc_button_label = os.getenv("OIDC_BUTTON_LABEL", "") or "Sign in with single sign-on"
oidc_config = OIDCConfig(
    client_id=os.getenv("OIDC_CLIENT_ID", ""),
    client_secret=os.getenv("OIDC_CLIENT_SECRET", ""),
    signing_algorithm=os.getenv("OIDC_SIGNING_ALGORITHM", ""),
    redirect_uri=base_uri + prefix + oidc_redirect_path,
    auth_url="",
    token_url="",
    scope="openid email",
    response_type="code",
)

_oidc_discovery_document: dict | None = None


async def oidc_discovery(client: AsyncClient) -> dict:
    """The issuer's discovery document, fetched once."""
    global _oidc_discovery_document
    document = _oidc_discovery_document
    if document is None:
        response = await client.get(
            oidc_issuer + "/.well-known/openid-configuration"
        )
        if response.status_code != 200:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="The sign-on provider's discovery document is unavailable",
            )
        document = _oidc_discovery_document = response.json()
    return document


async def oidc_endpoints(client: AsyncClient) -> OIDCConfig:
    """`oidc_config`, with the endpoints its discovery document names."""
    discovery = await oidc_discovery(client)
    return oidc_config.model_copy(
        update={
            "auth_url": discovery["authorization_endpoint"],
            "token_url": discovery["token_endpoint"],
        }
    )


@router.get("/oidc")
async def start_oidc_login(route: Optional[str], db_session: DBSessionDependency):
    """Begin signing in with the deployment's own OpenID Connect provider.

    `route` (base64url) is where to land afterwards. 404 unless the provider
    is configured.
    """
    if not is_oidc_offered():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND)
    state = await create_state(db_session, route)
    async with AsyncClient() as client:
        config = await oidc_endpoints(client)
    response = RedirectResponse(
        config.get_auth_url(state), status_code=status.HTTP_302_FOUND
    )
    set_state_cookie(response, state)
    return response


@router.get(oidc_redirect_path)
async def finish_oidc_login(
    request: Request, db_session: DBSessionDependency, background_tasks: BackgroundTasks
):
    """Where the OpenID Connect provider sends the browser back: sets the
    refresh cookie and redirects on.

    The id token is checked against the provider's published keys, issuer
    and this client. 400 for a state that is not this browser's, or an email
    with no account here. See `routes/__tests__/oidc.py`.
    """
    if not is_oidc_offered():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND)
    async with AsyncClient() as client:
        check_state(request)
        code = request.query_params.get("code")
        if code is None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST, detail="Code not found"
            )

        config = await oidc_endpoints(client)
        response = await config.get_token_request(client, code)

        if response.status_code != 200:
            raise HTTPException(status_code=response.status_code, detail=response.text)

        json = response.json()
        id_token = json["id_token"]

        header = jwt.get_unverified_header(id_token)
        kid = header["kid"]

        discovery = await oidc_discovery(client)
        response = await client.get(discovery["jwks_uri"])
        jwks = response.json()

        key = None
        for jwk in jwks["keys"]:
            if jwk["kid"] == kid:
                key = jwk
                break

        if not key:
            raise HTTPException(status_code=400, detail="Public key not found in JWKS")

        # The algorithms this provider says it signs with (or the one
        # OIDC_SIGNING_ALGORITHM names), never just what the token's own
        # header claims.
        algorithms = (
            [config.signing_algorithm]
            if config.signing_algorithm
            else discovery.get("id_token_signing_alg_values_supported") or ["RS256"]
        )
        decoded_token = jwt.decode(
            id_token,
            key,
            algorithms=algorithms,
            audience=config.client_id,
            issuer=discovery["issuer"],
            access_token=json["access_token"],
        )

        refuse_unverified(decoded_token)
        email: str = decoded_token["email"]
        email = email.lower()

        user = (
            await User.Get(db_session, lambda cls: cls.email == email)
        ).one_or_none()

        if user is None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST, detail="User not found"
            )

        redirect = RedirectResponse(
            await get_redirect_uri(request, db_session, background_tasks)
        )

        set_refresh_token_cookie(redirect, user.id, user.refresh_token_version)

        return redirect


microsoft_redirect_path = "/microsoft/callback"
microsoft_tenant = os.getenv("MICROSOFT_TENANT_ID", "")
"""The one Entra tenant (directory id) whose people may sign in with Microsoft.

Required: a token from any other tenant is refused. An organization's own
admin decides what its tokens say as `email`, so without a tenant, anybody
able to make an organization could name somebody's email here."""
microsoft_authority = "https://login.microsoftonline.com"
microsoft_config = OIDCConfig(
    client_id=os.getenv("MICROSOFT_CLIENT_ID", ""),
    client_secret=os.getenv("MICROSOFT_CLIENT_SECRET", ""),
    signing_algorithm="RS256",
    redirect_uri=base_uri + prefix + microsoft_redirect_path,
    auth_url=f"{microsoft_authority}/{microsoft_tenant or 'organizations'}/oauth2/v2.0/authorize",
    token_url=f"{microsoft_authority}/{microsoft_tenant or 'organizations'}/oauth2/v2.0/token",
    scope="openid email profile",
    response_type="code",
)


def is_microsoft_offered() -> bool:
    """Whether the deployment names a Microsoft client and its tenant."""
    return bool(microsoft_config.client_id and microsoft_tenant)


@router.get("/microsoft")
async def start_microsoft_login(route: Optional[str], db_session: DBSessionDependency):
    """Begin signing in with Microsoft. `route` (base64url) is where to land
    afterwards. 404 unless `MICROSOFT_CLIENT_ID` and `MICROSOFT_TENANT_ID`
    are set."""
    if not is_microsoft_offered():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Microsoft sign-in is not set up.")
    state = await create_state(db_session, route)
    response = RedirectResponse(
        microsoft_config.get_auth_url(state), status_code=status.HTTP_302_FOUND
    )
    set_state_cookie(response, state)
    return response


@router.get(microsoft_redirect_path)
async def finish_microsoft_login(
    request: Request, db_session: DBSessionDependency, background_tasks: BackgroundTasks
):
    """Where Microsoft sends the browser back: sets the refresh cookie and
    redirects on. 400 for a state that is not this browser's, or an email
    with no account here.

    The ID token must be RS256, signed by one of Microsoft's keys, for this
    client, and issued by the configured tenant (`microsoft_tenant`); anything
    else is refused, whatever the token's own header says. See
    `routes/__tests__/microsoft.py`."""
    if not is_microsoft_offered():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Microsoft sign-in is not set up.")
    async with AsyncClient() as client:
        check_state(request)
        code = request.query_params.get("code")
        if code is None:
            raise HTTPException(status_code=400, detail="Code not found")

        response = await microsoft_config.get_token_request(client, code)
        if response.status_code != 200:
            raise HTTPException(status_code=response.status_code, detail=response.text)

        json = response.json()
        id_token = json["id_token"]

        header = jwt.get_unverified_header(id_token)
        jwks_resp = await client.get(f"{microsoft_authority}/{microsoft_tenant}/discovery/v2.0/keys")
        jwks = jwks_resp.json()

        key = next((k for k in jwks["keys"] if k["kid"] == header.get("kid")), None)
        if not key:
            raise HTTPException(status_code=400, detail="Public key not found in JWKS")

        decoded_token = jwt.decode(
            id_token,
            key,
            algorithms=[microsoft_config.signing_algorithm],
            audience=microsoft_config.client_id,
            issuer=f"{microsoft_authority}/{microsoft_tenant}/v2.0",
        )
        if decoded_token.get("tid") != microsoft_tenant:
            raise HTTPException(status_code=400, detail="Signed in to another organization.")

        refuse_unverified(decoded_token)
        email = decoded_token.get("email") or decoded_token.get("preferred_username")
        if not email:
            raise HTTPException(status_code=400, detail="No email in token")
        email = email.lower()

        user = (
            await User.Get(db_session, lambda cls: cls.email == email)
        ).one_or_none()

        if user is None:
            raise HTTPException(status_code=400, detail="User not found")

        redirect = RedirectResponse(
            await get_redirect_uri(request, db_session, background_tasks)
        )
        set_refresh_token_cookie(redirect, user.id, user.refresh_token_version)
        return redirect


github_redirect_path = "/github/callback"
github_config = OIDCConfig(
    client_id=os.getenv("GITHUB_CLIENT_ID", ""),
    client_secret=os.getenv("GITHUB_CLIENT_SECRET", ""),
    signing_algorithm=os.getenv("GITHUB_SIGNING_ALGORITHM", ""),
    redirect_uri=base_uri + prefix + github_redirect_path,
    auth_url=os.getenv("GITHUB_AUTH_URL", ""),
    token_url=os.getenv("GITHUB_TOKEN_URL", ""),
    scope="user:email",
    response_type="code",
)


@router.get("/github")
async def start_github_login(route: Optional[str], db_session: DBSessionDependency):
    """Begin signing in with GitHub. `route` (base64url) is where to land
    afterwards. 404 unless `GITHUB_CLIENT_ID` is set."""
    if not github_config.client_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="GitHub sign-in is not set up.")
    state = await create_state(db_session, route)
    response = RedirectResponse(
        github_config.get_auth_url(state), status_code=status.HTTP_302_FOUND
    )
    set_state_cookie(response, state)
    return response


@router.get(github_redirect_path)
async def finish_github_login(
    request: Request, db_session: DBSessionDependency, background_tasks: BackgroundTasks
):
    """Where GitHub sends the browser back: sets the refresh cookie and
    redirects on. The account is the one with the user's primary email on
    GitHub, and only once GitHub has verified it: an address anybody may add
    to their GitHub account unverified names nobody here. 400 for a state
    that is not this browser's, no verified primary email, or an email with
    no account here. See `routes/__tests__/github.py`."""
    if not github_config.client_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="GitHub sign-in is not set up.")
    async with AsyncClient() as client:
        check_state(request)
        code = request.query_params.get("code")
        if code is None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST, detail="Code not found"
            )

        response = await github_config.get_token_request(
            client, code, grant_type=None, headers={"Accept": "application/json"}
        )

        if response.status_code != 200:
            raise HTTPException(status_code=response.status_code, detail=response.text)

        json = response.json()

        github_headers = {
            "Authorization": f"Bearer {json['access_token']}",
            "Accept": "application/json",
        }
        email_response = await client.get("https://api.github.com/user/emails", headers=github_headers)
        if email_response.status_code != 200:
            raise HTTPException(status_code=email_response.status_code, detail=email_response.text)

        emails: list[Dict] = email_response.json()
        email = next(
            (e.get("email") for e in emails if e.get("primary") is True and e.get("verified") is True),
            None,
        )
        if not email:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Your GitHub account has no verified primary email.",
            )

        email = email.lower()
        user = (
            await User.Get(db_session, lambda cls: cls.email == email)
        ).one_or_none()

        user_id = user.id if user else None
        refresh_token_version = user.refresh_token_version if user else None

        if user_id is None or refresh_token_version is None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="User not found",
            )

        redirect = RedirectResponse(
            await get_redirect_uri(request, db_session, background_tasks)
        )

        set_refresh_token_cookie(redirect, user_id, refresh_token_version)

        return redirect


class DevRefreshToken:
    class Response(BaseModel):
        """What `/dev/login` answers, in development only."""

        refresh_token: str


@router.post("/logout", operation_id="auth.logout", dependencies=[Depends(refuse_agent_sessions)])
async def log_out(
    response: Response, db_session: DBSessionDependency, user_id: UserIDDependency
):
    """End every session of this user's, on every device.

    Their refresh tokens stop working at once; access tokens already handed
    out last until they expire. An agent's session is refused: it is signed
    in as somebody, and this would sign that person out everywhere.

    A GUEST also gives up the workspaces their guest links let them into:
    nothing can sign them back in, so the place each link gave them
    (`routes/workspace/guest_links.MOST_GUESTS`) is freed for somebody else."""
    response.delete_cookie(refresh_token_cookie_key)
    user = (await User.Get(db_session, lambda cls: cls.id == user_id)).one_or_none()

    if user is not None:
        # logs out all devices (once their access tokens expire)
        user.refresh_token_version += 1
        if user.guest:
            await db_session.execute(
                delete(WorkspaceSubscription)
                .where(col(WorkspaceSubscription.user_id) == user_id)
                .where(col(WorkspaceSubscription.by_guest_link))
            )
        await db_session.commit()


# -- which providers to offer ----------------------------------------------------


def is_oidc_offered() -> bool:
    """Whether the deployment names an OpenID Connect issuer and client."""
    return bool(oidc_issuer and oidc_config.client_id)


class LoginProvider(BaseModel):
    path: str
    """Under the API's `/login`: where the button sends people."""
    label: str
    """The button's text."""


class SeededPerson(BaseModel):
    email: str
    """Signs in as this person."""
    about: str
    """Who they are in the development seed, e.g. "Student"."""


class DevelopmentSignIn(BaseModel):
    """Signing in by email alone, with no password: development only.

    The page posts the email to `GET /dev/session`, which sets the same cookie
    a real sign-in sets. See `test_development_sign_in_is_offered_only_in_development`."""

    people: list[SeededPerson]
    """The people `dev.populate_for_development` makes, to sign in as with
    one click. Any other email works too: it is made a user."""


class LoginProviders(BaseModel):
    providers: list[LoginProvider]
    """One button each, in this order."""
    development: DevelopmentSignIn | None = None
    """Present only under `ENVIRONMENT=development`: then the page also offers
    signing in as anybody. `None` everywhere else, where `/dev` doesn't exist."""


def development_sign_in() -> DevelopmentSignIn | None:
    """What the page needs for the development sign-in, or `None` outside
    development."""
    if not mode.dev_mode:
        return None
    from dev import list_seeded_people

    return DevelopmentSignIn(
        people=[SeededPerson(email=email, about=about) for email, about in list_seeded_people()]
    )


@router.get("/providers", operation_id="auth.providers")
async def list_login_providers() -> LoginProviders:
    """The sign-in buttons to show: only the providers that have credentials,
    and in development the form that signs in as anybody."""
    providers: list[LoginProvider] = []
    if is_oidc_offered():
        providers.append(LoginProvider(path="oidc", label=oidc_button_label))
    if github_config.client_id:
        providers.append(LoginProvider(path="github", label="Sign in with GitHub"))
    if is_microsoft_offered():
        providers.append(
            LoginProvider(path="microsoft", label="Sign in with Microsoft")
        )
    return LoginProviders(providers=providers, development=development_sign_in())
