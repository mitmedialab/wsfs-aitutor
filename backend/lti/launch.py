"""Whether a platform's `id_token` is a launch to believe, and what it says.

Every check the LTI 1.3 Core and 1EdTech Security Framework ask of a tool
receiving a resource-link launch:

- signed with RS256, by a key the platform publishes (`kid`);
- from the platform's `iss`, for this tool (`aud` is our `client_id` and
  nothing else; `azp`, if present, is our `client_id`);
- in date (`exp`, and an `iat` not in the future), with `LEEWAY_SECONDS`
  either way for clocks that disagree;
- carrying the `nonce` this login sent, from a deployment registered here;
- a resource-link launch (`message_type`), of LTI 1.3.0 (`version`), naming
  its link (`resource_link.id`), the page asked for (`target_link_uri`) and
  the person's roles (`roles`, which may be empty);
- of somebody (`sub`): anonymous launches are not taken, since there would be
  nobody to keep the work for.

`python-jose` checks the signature, `iss`, `aud` membership and `exp`; the
rest is checked here, because it does not (a future `iat`, extra audiences,
`azp`).
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any

from jose import JWTError, jwk, jws, jwt
from jose.exceptions import ExpiredSignatureError, JWKError, JWSError

from lti.keys import KeysetUnavailable, PlatformKeys

LTI = "https://purl.imsglobal.org/spec/lti/claim/"
"""The prefix of every LTI claim's name."""
LEEWAY_SECONDS = 60
"""How far the platform's clock may be from ours, either way."""
RESOURCE_LINK = "LtiResourceLinkRequest"
"""The one `message_type` taken: somebody following a link in their course."""


class LaunchRefusal(Exception):
    """A launch not taken. `reason` is said to the person, so it is plain and
    names nothing secret; `status` is the HTTP status it is said with."""

    def __init__(self, reason: str, status: int = 400):
        super().__init__(reason)
        self.reason = reason
        self.status = status


@dataclass(frozen=True)
class Launch:
    """What a believed launch says. Strings are non-empty or None."""

    sub: str
    """The platform's id for the person: stable, opaque, never an email."""
    deployment_id: str
    roles: list[str]
    """The LMS's role URIs, as sent. Read by nothing here: see `lti.people`."""
    resource_link_id: str
    target_link_uri: str
    """The page the link asks for."""
    email: str | None = None
    name: str | None = None
    context_id: str | None = None
    """The course in the platform; None for a launch outside a course."""
    context_title: str | None = None
    context_label: str | None = None
    custom: dict[str, str] = field(default_factory=dict)
    """The link's custom parameters, string values only."""


def _text(value: Any) -> str | None:
    return value if isinstance(value, str) and value else None


async def validate(
    id_token: str,
    *,
    issuer: str,
    client_id: str,
    jwks_url: str,
    nonce: str,
    deployments: set[str],
    keys: PlatformKeys,
    now: float | None = None,
) -> Launch:
    """The launch `id_token` carries, or `LaunchRefusal` saying why not.

    `nonce` is the one the login sent, `deployments` the platform's
    registered deployment ids, and `keys` the cache its keys come from (one
    fetch when the token names a key not yet seen). `now` (epoch seconds)
    is for tests; by default, the clock.
    """
    try:
        header = jwt.get_unverified_header(id_token)
    except JWTError:
        raise LaunchRefusal("The launch did not carry a token this tool can read.")
    if header.get("alg") != "RS256":
        raise LaunchRefusal("The launch's token was not signed the way LTI 1.3 requires (RS256).")
    kid = _text(header.get("kid"))
    if kid is None:
        raise LaunchRefusal("The launch's token does not say which key signed it.")
    try:
        key = await keys.key(jwks_url, kid)
    except KeysetUnavailable:
        raise LaunchRefusal(
            "The platform's keys couldn't be fetched just now, so this launch can't be "
            "checked. Launch again in a minute.",
            502,
        )
    if key is None:
        raise LaunchRefusal("The launch's token was signed with a key the platform does not publish.")
    try:
        jwk.construct(key, "RS256")
    except Exception:  # noqa: BLE001 -- the platform's own data, in any shape
        raise LaunchRefusal("The platform publishes this key in a form this tool can't read.", 502)

    # The signature on its own first, so that a token the platform did not
    # sign is never told apart by which of its claims are wrong.
    try:
        jws.verify(id_token, key, algorithms=["RS256"])
    except (JWSError, JWKError):
        raise LaunchRefusal("The launch's token is not signed by the platform.")
    try:
        claims: dict[str, Any] = jwt.decode(
            id_token,
            key,
            algorithms=["RS256"],
            audience=client_id,
            issuer=issuer,
            options={
                "require_aud": True,
                "require_exp": True,
                "require_iat": True,
                "require_iss": True,
                "leeway": LEEWAY_SECONDS,
            },
        )
    except ExpiredSignatureError:
        raise LaunchRefusal("This launch has expired. Launch again from your course.")
    except JWTError:
        raise LaunchRefusal("The launch's token was not issued by this platform for this tool.")

    audiences = claims["aud"] if isinstance(claims["aud"], list) else [claims["aud"]]
    if any(audience != client_id for audience in audiences):
        raise LaunchRefusal("The launch's token is also meant for another tool.")
    if "azp" in claims and claims["azp"] != client_id:
        raise LaunchRefusal("The launch's token was issued to another tool.")
    current = time.time() if now is None else now
    if not isinstance(claims.get("iat"), (int, float)) or claims["iat"] > current + LEEWAY_SECONDS:
        raise LaunchRefusal("The launch's token was issued in the future. Check the platform's clock.")
    if claims.get("nonce") != nonce:
        raise LaunchRefusal("The launch's token was not issued for this login.")

    deployment = _text(claims.get(LTI + "deployment_id"))
    if deployment is None or deployment not in deployments:
        raise LaunchRefusal(
            "This deployment of the tool is not registered here. Ask an administrator to add it.",
            403,
        )
    if claims.get(LTI + "message_type") != RESOURCE_LINK:
        raise LaunchRefusal("Only course links can be launched here (not, for example, content selection).")
    if claims.get(LTI + "version") != "1.3.0":
        raise LaunchRefusal("Only LTI 1.3 launches are supported.")
    link = claims.get(LTI + "resource_link")
    link_id = _text(link.get("id")) if isinstance(link, dict) else None
    if link_id is None:
        raise LaunchRefusal("The launch does not say which link was followed.")
    target = _text(claims.get(LTI + "target_link_uri"))
    if target is None:
        raise LaunchRefusal("The launch does not say which page it is for.")
    roles = claims.get(LTI + "roles")
    if not isinstance(roles, list) or not all(isinstance(role, str) for role in roles):
        raise LaunchRefusal("The launch does not say what role you have.")
    sub = _text(claims.get("sub"))
    if sub is None:
        raise LaunchRefusal("Anonymous launches are not supported: the platform must say who you are.")

    context = claims.get(LTI + "context")
    context = context if isinstance(context, dict) else {}
    custom = claims.get(LTI + "custom")
    custom = (
        {k: v for k, v in custom.items() if isinstance(k, str) and isinstance(v, str)}
        if isinstance(custom, dict)
        else {}
    )
    return Launch(
        sub=sub,
        deployment_id=deployment,
        roles=list(roles),
        resource_link_id=link_id,
        target_link_uri=target,
        email=_text(claims.get("email")),
        name=_text(claims.get("name")),
        context_id=_text(context.get("id")),
        context_title=_text(context.get("title")),
        context_label=_text(context.get("label")),
        custom=custom,
    )
