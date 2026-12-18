"""Which id_tokens a launch believes: one good one, and every way to be refused.

Each refusal is checked by its reason, so a token refused for the wrong
reason (say, a bad signature caught only by accident) fails the test.
"""

from __future__ import annotations

import asyncio
import time
from typing import Any

import httpx
import pytest

import lti.keys as keys_module
from lti.keys import KEYSET_BYTES, KeysetUnavailable

from lti.launch import LaunchRefusal, validate
from lti.__tests__.mock_platform import (
    DROP,
    INSTRUCTOR,
    MockPlatform,
    Signer,
    claim,
)

NONCE = "nonce-for-this-login"


async def _validate(platform: MockPlatform, token: str, **overrides: Any):
    return await validate(
        token,
        issuer=overrides.get("issuer", platform.issuer),
        client_id=overrides.get("client_id", platform.client_id),
        jwks_url=platform.jwks_url,
        nonce=overrides.get("nonce", NONCE),
        deployments=overrides.get("deployments", {platform.deployment}),
        keys=overrides.get("keys") or platform.keys(),
    )


async def test_a_good_launch_says_who_where_and_what():
    platform = MockPlatform()
    launch = await _validate(platform, platform.token(NONCE, **{claim("roles"): [INSTRUCTOR]}))
    assert launch.sub == platform.sub
    assert launch.deployment_id == "deployment-1"
    assert launch.roles == [INSTRUCTOR]
    assert launch.resource_link_id == "link-7"
    assert launch.email == platform.email
    assert (launch.context_id, launch.context_title, launch.context_label) == (
        "course-101",
        "Intro to Programming",
        "CS101",
    )
    assert launch.custom == {"activity": "week-1-python"}


async def test_an_audience_list_holding_only_this_tool_is_fine():
    platform = MockPlatform()
    launch = await _validate(platform, platform.token(NONCE, aud=[platform.client_id], azp=platform.client_id))
    assert launch.sub == platform.sub


async def test_a_launch_outside_a_course_has_no_context():
    platform = MockPlatform()
    launch = await _validate(platform, platform.token(NONCE, **{claim("context"): DROP, claim("custom"): DROP}))
    assert launch.context_id is None
    assert launch.custom == {}


def _later(platform: MockPlatform, seconds: int) -> dict[str, Any]:
    issued_at = int(time.time()) + seconds
    return {"iat": issued_at, "exp": issued_at + 300}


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
    with pytest.raises(LaunchRefusal) as refusal:
        await _validate(platform, make(platform))
    assert reason in refusal.value.reason


async def test_an_unknown_deployment_is_forbidden_rather_than_bad():
    platform = MockPlatform()
    with pytest.raises(LaunchRefusal) as refusal:
        await _validate(platform, platform.token(NONCE), deployments={"deployment-2"})
    assert refusal.value.status == 403


async def test_a_tampered_token_is_refused():
    platform = MockPlatform()
    header, body, signature = platform.token(NONCE).split(".")
    other = platform.token(NONCE, sub="lms-admin-1").split(".")[1]
    with pytest.raises(LaunchRefusal) as refusal:
        await _validate(platform, f"{header}.{other}.{signature}")
    assert "not signed by the platform" in refusal.value.reason
    assert body != other


async def test_keys_are_kept_and_fetched_again_for_a_new_kid_but_not_too_often():
    platform = MockPlatform()
    keys = platform.keys()
    await _validate(platform, platform.token(NONCE), keys=keys)
    await _validate(platform, platform.token(NONCE), keys=keys)
    assert platform.fetches == 1

    # The platform rotates its key: the first token signed with it fetches again...
    rotated_signer = Signer("platform-key-2")
    platform.published_signers.append(rotated_signer)
    platform.clock += 31
    await _validate(platform, platform.token(NONCE, signer=rotated_signer), keys=keys)
    assert platform.fetches == 2

    # ...but a stream of unknown kids does not become a stream of fetches.
    for n in range(3):
        with pytest.raises(LaunchRefusal):
            await _validate(platform, platform.token(NONCE, signer=Signer(f"unknown-{n}")), keys=keys)
    assert platform.fetches == 2

    # And a kept keyset is fetched again once it is old.
    platform.clock += 601
    await _validate(platform, platform.token(NONCE), keys=keys)
    assert platform.fetches == 3


async def test_a_keyset_that_cannot_be_had_is_refused_and_not_asked_for_again_at_once():
    platform = MockPlatform()
    keys = platform.keys()
    platform.down = True
    for _ in range(3):
        with pytest.raises(LaunchRefusal) as refusal:
            await _validate(platform, platform.token(NONCE), keys=keys)
        assert refusal.value.status == 502 and "couldn't be fetched" in refusal.value.reason
    assert platform.fetches == 1

    platform.down = False
    platform.clock += 31
    await _validate(platform, platform.token(NONCE), keys=keys)
    assert platform.fetches == 2


async def test_launches_waiting_on_one_keyset_share_one_fetch():
    platform = MockPlatform()
    keys = platform.keys()
    platform.fetch_gate = asyncio.Event()
    validations = [
        asyncio.ensure_future(_validate(platform, platform.token(NONCE), keys=keys)) for _ in range(5)
    ]
    await asyncio.sleep(0.01)
    platform.fetch_gate.set()
    launches = await asyncio.gather(*validations)
    assert len(launches) == 5 and platform.fetches == 1


async def test_a_key_this_tool_cannot_read_is_refused():
    platform = MockPlatform()
    unreadable = Signer("unreadable")
    platform.extra = [{k: v for k, v in unreadable.jwk.items() if k != "n"}]  # no modulus
    with pytest.raises(LaunchRefusal) as refusal:
        await _validate(platform, platform.token(NONCE, signer=unreadable))
    assert refusal.value.status == 502 and "can't read" in refusal.value.reason


@pytest.mark.parametrize(
    "answer, said",
    [
        (lambda: httpx.Response(302, headers={"Location": "https://elsewhere.example.org/jwks"}), "answered 302"),
        (lambda: httpx.Response(500), "answered 500"),
        (lambda: httpx.Response(200, content=b"<html>"), "not JSON"),
        (lambda: httpx.Response(200, json=[{"kid": "k"}]), "not a keyset"),
        (lambda: httpx.Response(200, content=b"{" + b" " * (KEYSET_BYTES + 1)), "too large"),
    ],
)
async def test_what_is_not_a_keyset(monkeypatch: pytest.MonkeyPatch, answer, said: str):
    """Fetched from where the admin said, and only there: a redirect is not
    followed, and nothing but a JSON object of modest size is a keyset."""
    urls: list[str] = []

    def handle(request: httpx.Request) -> httpx.Response:
        urls.append(str(request.url))
        return answer()

    real = httpx.AsyncClient
    monkeypatch.setattr(
        keys_module.httpx, "AsyncClient", lambda **given: real(transport=httpx.MockTransport(handle), **given)
    )
    with pytest.raises(KeysetUnavailable) as failure:
        await keys_module._fetch("https://lms.example.edu/jwks")
    assert said in str(failure.value)
    assert urls == ["https://lms.example.edu/jwks"]


async def test_a_keyset_is_fetched(monkeypatch: pytest.MonkeyPatch):
    real = httpx.AsyncClient
    monkeypatch.setattr(
        keys_module.httpx,
        "AsyncClient",
        lambda **given: real(transport=httpx.MockTransport(lambda _: httpx.Response(200, json={"keys": []})), **given),
    )
    assert await keys_module._fetch("https://lms.example.edu/jwks") == {"keys": []}
