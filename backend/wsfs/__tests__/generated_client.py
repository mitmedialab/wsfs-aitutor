"""The browser's view of the routes is the one these routes have now.

`generate_client.py` writes it, by hand after a route changes, and nothing else
notices when that is forgotten: the page goes on compiling against routes as
they were.
"""

import json

import pytest

from wsfs import generate_client


@pytest.mark.skipif(not generate_client.CLIENT.is_dir(), reason="the frontend is not here (the test image holds the backend alone)")
def test_the_generated_client_describes_the_routes_as_they_are():
    kept = json.loads(generate_client.DOCUMENT.read_text())
    assert kept == json.loads(json.dumps(generate_client.describe())), "run backend/wsfs/generate_client.py"
