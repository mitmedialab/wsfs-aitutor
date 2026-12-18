"""Routes for development only: become anybody, and look at the tables.

These routes hand out sessions for arbitrary emails, so they must never exist
in a deployed process. `main.py` mounts them only under `ENVIRONMENT=development`,
but that is one `if` at one call site; importing this module anywhere else
raises, so a future accidental import is a loud crash at boot rather than a
silent backdoor.
"""

from mode import dev_mode

if not dev_mode:
    raise RuntimeError("routes.dev must never be imported outside development")

import database.models.all
from database.models.user import User
from database.sqlmodel_utils.associations import WithTableName
from routes.auth import (
    DevRefreshToken,
    get_refresh_token,
    set_refresh_token_cookie,
)
from routes.dependencies import DBSessionDependency

from fastapi import APIRouter, HTTPException, Response, Query
from fastapi.responses import HTMLResponse, RedirectResponse
from sqlmodel import select, col

from typing import Literal, List

router = APIRouter(prefix="/dev")


@router.get("/login", operation_id="dev.auth")
async def log_in_for_development(email: str, db_session: DBSessionDependency):
    """A refresh token for `email`, made a user if new, in the body. For
    scripts; a browser wants `/dev/session`. The email is lowercased, as every
    sign-in does."""
    email = email.strip().lower()
    user = await User.Get_Or_Create(
        db_session, User(email=email), lambda cls: cls.email == email
    )
    refresh_token = get_refresh_token(user.id, user.refresh_token_version)
    return DevRefreshToken.Response(refresh_token=refresh_token)


@router.get("/session", operation_id="dev.session")
async def start_development_session(
    email: str,
    db_session: DBSessionDependency,
    route: str = "/",
):
    """Become `email` and land on `route`, creating the user if it is new.

    `dev.auth` above hands back a refresh token in the body, which leaves the
    caller to install it; a browser cannot. This sets the same cookie the real
    login sets and redirects, so the app authorizes for the ordinary reason and
    no page needs a development branch of its own.

    Visit once and the session lasts as long as any other:

        /api/dev/session?email=you@example.edu&route=%2Fapp%2F%3Factivity%3D<slug>

    `route` carries its own query string, so it has to arrive encoded. Note also
    that the cookie is `Secure`: browsers accept it over `http://localhost` but
    drop it silently over a LAN address, which looks like a redirect loop.

    The login page's development form is a plain GET form to this route. The
    email is lowercased, as every sign-in does.
    """
    email = email.strip().lower()
    if not route.startswith("/") or route.startswith("//"):
        raise HTTPException(
            status_code=400,
            detail="route must be a local path, to keep this from redirecting offsite",
        )
    user = await User.Get_Or_Create(
        db_session, User(email=email), lambda cls: cls.email == email
    )
    response = RedirectResponse(route, status_code=303)
    set_refresh_token_cookie(response, user.id, user.refresh_token_version)
    return response


@router.get("/code", operation_id="dev.status")
async def respond_with_status(status_code: int, response: Response):
    """Answer with `status_code`: a message for 2xx and 3xx, an error for
    anything else. For trying how the client handles each."""
    if 200 <= status_code < 400:
        response.status_code = status_code
        return {"message": f"Successful response with status {status_code}"}
    else:
        raise HTTPException(
            status_code=status_code, detail=f"Error with status {status_code}"
        )


@router.get("/db", operation_id="dev.db", response_class=HTMLResponse)
async def show_rows(
    model: str,
    db_session: DBSessionDependency,
    column: str | None = Query(None, description="Column to filter by"),
    value: str | None = Query(None, description="Value to filter for"),
    full: bool = Query(False, description="Whether to show full entries"),
):
    """An HTML table of every row of `model` (a class name in
    `database.models.all`), optionally only those whose `column` contains
    `value`, case-insensitively. Cells are cut at 100 characters unless
    `full`. Values are not escaped."""
    try:
        Model = getattr(database.models.all, model)

        if not isinstance(Model, type):
            raise HTTPException(status_code=400, detail="Invalid model (not class)")

        if not issubclass(Model, WithTableName):
            raise HTTPException(
                status_code=400, detail="Invalid model (not WithTableName)"
            )

        table_name = Model.Get_Tablename()
        columns = list[str](Model.__fields__.keys())
        statement = select(Model)

        is_filtered = False
        if column and value and column in columns:
            statement = statement.where(col(getattr(Model, column)).ilike(f"%{value}%"))
            is_filtered = True

        result = await db_session.exec(statement)
        entries = result.all()

        rows: List[List[str]] = []
        for entry in entries:
            cells: List[str] = []
            for col_name in columns:
                cell = getattr(entry, col_name, "")
                cell = str(cell) if cell is not None else ""
                if not full and len(cell) > 100:
                    cell = cell[: 100 - len("...")] + "..."
                cells.append(cell)
            rows.append(cells)

        def tr(tag: Literal["td", "th"], *data: str) -> str:
            return (
                "<tr>" + "".join(f"<{tag}>{datum}</{tag}>" for datum in data) + "</tr>"
            )

        html_content = f"""
        <h1>Model: {model}</h1>
        <p>Table: {table_name}</p>
        <p>Total entries: {len(entries)}</p>
        {f"<p>Filtered by <em>{column}</em> containing '{value}' - {len(entries)} results</p>" if is_filtered else ''}
        <table border="1">
            {tr("th", *columns)}
            {"".join(tr("td", *row) for row in rows)}
        </table>
        """

        return HTMLResponse(content=html_content, status_code=200)
    except AttributeError:
        error_html = f"<h1>Error 404 - Model Not Found</h1><p>Model '{model}' not found in database models.</p>"
        return HTMLResponse(content=error_html, status_code=404)
    except Exception as e:
        error_html = (
            f"<h1>Database Error</h1><p>Error querying model '{model}': {str(e)}</p>"
        )
        return HTMLResponse(content=error_html, status_code=500)
