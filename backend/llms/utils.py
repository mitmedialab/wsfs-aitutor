"""Helpers for structured answers: models from JSON schemas, and what changed
between two of them."""

from datamodel_code_generator import InputFileType, generate
from datamodel_code_generator.enums import DataModelType
from pydantic import BaseModel

import json


_SCHEMA_MODEL_CACHE: dict[str, type[BaseModel]] = {}


def build_from_json_schema(json_schema: str) -> type[BaseModel]:
    """A pydantic model generated from a JSON schema (given as text).

    The model the schema's `title` names, else the first one generated.
    Cached by the schema's text, so asking again costs nothing. Raises
    `ValueError` when no model comes out of it.

    It runs the generated code (`exec`), so the schema should be one this
    app wrote rather than one a user sent.
    """
    cached_model = _SCHEMA_MODEL_CACHE.get(json_schema)
    if cached_model is not None:
        return cached_model

    obj = json.loads(json_schema)
    title = obj.get("title")

    model_code = generate(
        json_schema,
        input_file_type=InputFileType.JsonSchema,
        input_filename="example.json",
        output_model_type=DataModelType.PydanticV2BaseModel,
    )
    if not isinstance(model_code, str) or not model_code.strip():
        raise ValueError("Failed to generate pydantic model code from schema")

    namespace: dict[str, object] = {}
    exec(model_code, namespace)

    generated_models = [
        value
        for value in namespace.values()
        if isinstance(value, type)
        and issubclass(value, BaseModel)
        and value is not BaseModel
    ]

    for generated_model in generated_models:
        generated_model.model_rebuild(_types_namespace=namespace)

    if isinstance(title, str):
        model = namespace.get(title)
        if isinstance(model, type) and issubclass(model, BaseModel):
            _SCHEMA_MODEL_CACHE[json_schema] = model
            return model

    if generated_models:
        _SCHEMA_MODEL_CACHE[json_schema] = generated_models[0]
        return generated_models[0]

    raise ValueError("No pydantic model class found in generated code")


def compute_delta(current: object, previous: object) -> object | None:
    """What `current` has that `previous` lacks, or None when nothing changed.

    Dicts are compared key by key, recursively, and keep only what changed.
    Anything else, lists included, is given whole when it differs. Keys only
    in `previous` are not reported.
    """
    if isinstance(current, dict) and isinstance(previous, dict):
        delta: dict[str, object] = {}
        for key, current_value in current.items():
            if key not in previous:
                delta[key] = current_value
                continue
            nested_delta = compute_delta(current_value, previous[key])
            if nested_delta is not None:
                delta[key] = nested_delta
        return delta or None

    if isinstance(current, list) and isinstance(previous, list):
        return None if current == previous else current

    return None if current == previous else current
