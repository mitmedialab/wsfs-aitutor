"""Which sign-in buttons the login page is told to show, and the signing key.

A provider is offered only when it has credentials, so a fresh clone shows none
of them (dev login is the way in), and one institution's single sign-on is a
matter of four environment variables, not of code.
"""

from conftest import TestClient
from routes.__tests__.fixture import get_url_to_route_method
import routes.auth as auth
from routes.auth import router, list_login_providers
import utils.environment_variable
from utils.jwt import JWT_Config, DEVELOPMENT_SIGNING_KEY

from fastapi import status
from pytest import MonkeyPatch, raises

providers_endpoint = get_url_to_route_method(router, list_login_providers)


async def test_nothing_is_offered_without_credentials(
    test_client: TestClient, monkeypatch: MonkeyPatch
):
    monkeypatch.setattr(auth, "oidc_issuer", "")
    monkeypatch.setattr(auth.github_config, "client_id", "")
    monkeypatch.setattr(auth.microsoft_config, "client_id", "")

    response = await test_client.get(providers_endpoint)

    assert response.status_code == status.HTTP_200_OK
    assert response.json() == {"providers": [], "development": None}
    assert (await test_client.get("/login/oidc?route=")).status_code == 404


async def test_each_configured_provider_is_offered_with_its_label(
    test_client: TestClient, monkeypatch: MonkeyPatch
):
    monkeypatch.setattr(auth, "oidc_issuer", "https://sso.example.edu")
    monkeypatch.setattr(auth, "oidc_button_label", "Sign in with Example SSO")
    monkeypatch.setattr(auth.oidc_config, "client_id", "example-client")
    monkeypatch.setattr(auth.github_config, "client_id", "example-github")
    monkeypatch.setattr(auth.microsoft_config, "client_id", "")

    response = await test_client.get(providers_endpoint)

    assert response.json() == {
        "providers": [
            {"path": "oidc", "label": "Sign in with Example SSO"},
            {"path": "github", "label": "Sign in with GitHub"},
        ],
        "development": None,
    }


def test_the_callbacks_registered_with_the_providers_do_not_move():
    """A provider sends the browser back only to a redirect URI registered with
    it, to the character, and registering a new one is the provider's admins'
    to do. So these stay where the first deployment registered them -- the
    OpenID Connect one at `/mit/callback`, though sign-in starts at `/oidc`."""
    assert auth.oidc_config.redirect_uri == auth.base_uri + "/login/mit/callback"
    assert auth.microsoft_config.redirect_uri == auth.base_uri + "/login/microsoft/callback"
    assert auth.github_config.redirect_uri == auth.base_uri + "/login/github/callback"


async def test_development_sign_in_is_offered_only_in_development(
    test_client: TestClient, monkeypatch: MonkeyPatch
):
    """Signing in as anybody, with no password, is a development convenience.
    Anywhere else the page must not even show the form: `/dev` isn't mounted
    there, and a form that can't work only confuses."""
    import mode
    from dev import USER_ROLES

    assert (await test_client.get(providers_endpoint)).json()["development"] is None

    monkeypatch.setattr(mode, "dev_mode", True)
    is_offered = (await test_client.get(providers_endpoint)).json()["development"]

    assert [person["email"] for person in is_offered["people"]] == list(USER_ROLES)
    assert is_offered["people"][0] == {
        "email": "admin@example.edu",
        "about": "Platform admin, and instructor in Intro to Programming",
    }
    assert is_offered["people"][1]["about"] == "Student in Intro to Programming"


def test_a_deployment_must_bring_its_own_signing_key(monkeypatch: MonkeyPatch):
    import utils.jwt as jwt_module

    monkeypatch.setattr(JWT_Config, "_secret_key", None)
    monkeypatch.delenv("JWT_SECRET_KEY", raising=False)
    monkeypatch.setattr(jwt_module, "dev_mode", False)
    monkeypatch.setattr(jwt_module, "test_mode", False)
    monkeypatch.setattr(utils.environment_variable, "test_override", False)

    with raises(RuntimeError, match="JWT_SECRET_KEY"):
        JWT_Config.secret_key()

    monkeypatch.setenv("JWT_SECRET_KEY", "a-key-of-this-deployment")
    assert JWT_Config.secret_key() == "a-key-of-this-deployment"


def test_development_falls_back_to_the_public_key(monkeypatch: MonkeyPatch):
    import utils.jwt as jwt_module

    monkeypatch.setattr(JWT_Config, "_secret_key", None)
    monkeypatch.delenv("JWT_SECRET_KEY", raising=False)
    monkeypatch.setattr(jwt_module, "dev_mode", True)

    assert JWT_Config.secret_key() == DEVELOPMENT_SIGNING_KEY
