"""Which id_tokens a launch believes: one good one, and every way to be refused.

Each refusal is checked by its reason, so a token refused for the wrong
reason (say, a bad signature caught only by accident) fails the test.
"""

from __future__ import annotations

import time
from typing import Any

import pytest

from lti.launch import Refused, validate
from lti.__tests__.mock_platform import (
    DROP,
    INSTRUCTOR,
    MockPlatform,
    Signer,
    claim,
)

NONCE = "nonce-for-this-login"


async def _validate(platform: MockPlatform, token: str, **given: Any):
    return await validate(
        token,
        issuer=given.get("issuer", platform.issuer),
        client_id=given.get("client_id", platform.client_id),
        jwks_url=platform.jwks_url,
        nonce=given.get("nonce", NONCE),
        deployments=given.get("deployments", {platform.deployment}),
        keys=given.get("keys") or platform.keys(),
    )


async def test_a_good_launch_says_who_where_and_what():
    platform = MockPlatform()
    launch = await _validate(platform, platform.token(NONCE, **{claim("roles"): [INSTRUCTOR]}))
    assert launch.sub == "lms-user-42"
    assert launch.deployment_id == "deployment-1"
    assert launch.roles == [INSTRUCTOR]
    assert launch.resource_link_id == "link-7"
    assert launch.email == "ada@example.edu"
    assert (launch.context_id, launch.context_title, launch.context_label) == (
        "course-101",
        "Intro to Programming",
        "CS101",
    )
    assert launch.custom == {"activity": "week-1-python"}


async def test_an_audience_list_holding_only_this_tool_is_fine():
    platform = MockPlatform()
    launch = await _validate(platform, platform.token(NONCE, aud=[platform.client_id], azp=platform.client_id))
    assert launch.sub == "lms-user-42"


async def test_a_launch_outside_a_course_has_no_context():
    platform = MockPlatform()
    launch = await _validate(platform, platform.token(NONCE, **{claim("context"): DROP, claim("custom"): DROP}))
    assert launch.context_id is None
    assert launch.custom == {}


def _later(platform: MockPlatform, seconds: int) -> dict[str, Any]:
    issued = int(time.time()) + seconds
    return {"iat": issued, "exp": issued + 300}


REFUSALS: list[tuple[str, Any, str]] = [
    ("not a token", lambda p: "not-a-jwt", "can read"),
    ("alg none", lambda p: p.unsigned(NONCE), "RS256"),
    ("HS256 keyed with the public key", lambda p: p.hmac_with_public_key(NONCE), "RS256"),
    ("no kid", lambda p: p.token(NONCE, headers={"kid": None}), "which key"),
    ("a kid the platform does not publish", lambda p: p.token(NONCE, signer=Signer("someone-elses")), "does not publish"),
    (
        "the right kid, the wrong key",
        lambda p: p.token(NONCE, signer=_impostor(p)),
        "not signed by the platform",
    ),
    ("another issuer", lambda p: p.token(NONCE, iss="https://elsewhere.example.edu"), "not issued by this platform"),
    ("another tool's", lambda p: p.token(NONCE, aud="another-tool"), "not issued by this platform"),
    ("also another tool's", lambda p: p.token(NONCE, aud=[p.client_id, "another-tool"]), "also meant for another tool"),
    ("issued to another tool", lambda p: p.token(NONCE, azp="another-tool"), "issued to another tool"),
    ("no audience", lambda p: p.token(NONCE, aud=DROP), "not issued by this platform"),
    ("expired", lambda p: p.token(NONCE, **_later(p, -1000)), "expired"),
    ("issued in the future", lambda p: p.token(NONCE, **_later(p, 600)), "future"),
    ("another login's nonce", lambda p: p.token("someone-elses-nonce"), "not issued for this login"),
    ("no nonce", lambda p: p.token(NONCE, nonce=DROP), "not issued for this login"),
    ("an unknown deployment", lambda p: p.token(NONCE, **{claim("deployment_id"): "deployment-9"}), "deployment"),
    (
        "content selection",
        lambda p: p.token(NONCE, **{claim("message_type"): "LtiDeepLinkingRequest"}),
        "Only course links",
    ),
    ("another version", lambda p: p.token(NONCE, **{claim("version"): "1.1"}), "LTI 1.3"),
    ("no link", lambda p: p.token(NONCE, **{claim("resource_link"): {"title": "x"}}), "which link"),
    ("no target", lambda p: p.token(NONCE, **{claim("target_link_uri"): DROP}), "which page"),
    ("no roles", lambda p: p.token(NONCE, **{claim("roles"): DROP}), "what role"),
    ("anonymous", lambda p: p.token(NONCE, sub=DROP), "Anonymous"),
]


def _impostor(platform: MockPlatform) -> Signer:
    impostor = Signer(platform.signer.kid)
    return impostor


@pytest.mark.parametrize("make, reason", [(make, reason) for _, make, reason in REFUSALS], ids=[r[0] for r in REFUSALS])
async def test_refused(make, reason: str):
    platform = MockPlatform()
    with pytest.raises(Refused) as refused:
        await _validate(platform, make(platform))
    assert reason in refused.value.reason


async def test_an_unknown_deployment_is_forbidden_rather_than_bad():
    platform = MockPlatform()
    with pytest.raises(Refused) as refused:
        await _validate(platform, platform.token(NONCE), deployments={"deployment-2"})
    assert refused.value.status == 403


async def test_a_tampered_token_is_refused():
    platform = MockPlatform()
    header, body, signature = platform.token(NONCE).split(".")
    other = platform.token(NONCE, sub="lms-admin-1").split(".")[1]
    with pytest.raises(Refused) as refused:
        await _validate(platform, f"{header}.{other}.{signature}")
    assert "not signed by the platform" in refused.value.reason
    assert body != other


async def test_keys_are_kept_and_fetched_again_for_a_new_kid_but_not_too_often():
    platform = MockPlatform()
    keys = platform.keys()
    await _validate(platform, platform.token(NONCE), keys=keys)
    await _validate(platform, platform.token(NONCE), keys=keys)
    assert platform.fetches == 1

    # The platform rotates its key: the first token signed with it fetches again...
    rotated = Signer("platform-key-2")
    platform.published.append(rotated)
    platform.clock += 31
    await _validate(platform, platform.token(NONCE, signer=rotated), keys=keys)
    assert platform.fetches == 2

    # ...but a stream of unknown kids does not become a stream of fetches.
    for n in range(3):
        with pytest.raises(Refused):
            await _validate(platform, platform.token(NONCE, signer=Signer(f"unknown-{n}")), keys=keys)
    assert platform.fetches == 2

    # And a kept keyset is fetched again once it is old.
    platform.clock += 601
    await _validate(platform, platform.token(NONCE), keys=keys)
    assert platform.fetches == 3
