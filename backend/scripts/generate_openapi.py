import os
import argparse
import json
from fastapi.openapi.utils import get_openapi
from main import app

parser = argparse.ArgumentParser(
    description='Generate openapi.json from the FastAPI app.')


parser.add_argument('--output',
                    type=str,
                    required=False,
                    help='specify the output file path')

args = parser.parse_args()
output: str | None = args.output

if output is None:
    destination = os.path.join(os.getcwd(), "generated")
    if not os.path.exists(destination):
        os.makedirs(destination)
    output = os.path.join(destination, 'openapi.json')

if os.path.exists(output):
    os.remove(output)

os.makedirs(os.path.dirname(output), exist_ok=True)

with open(output, 'w') as f:
    json.dump(get_openapi(
        title=app.title,
        version=app.version,
        openapi_version=app.openapi_version,
        description=app.description,
        routes=app.routes,
    ), f)
