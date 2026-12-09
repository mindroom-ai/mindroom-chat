"""Export the live route contract for backend refs without the shared exporter."""

import argparse
import json
from pathlib import Path

from fastapi import FastAPI
from starlette.routing import Mount, Route

from mindroom.api.main import app, client_api_app


def http_operations(api: FastAPI) -> set[tuple[str, str]]:
    return {
        (route.path, method)
        for route in api.routes
        if isinstance(route, Route) and route.methods
        for method in route.methods
    }


def route_entries(operations: set[tuple[str, str]]) -> list[dict[str, str | list[str]]]:
    methods_by_path: dict[str, list[str]] = {}
    for path, method in sorted(operations):
        methods_by_path.setdefault(path, []).append(method)
    return [{"path": path, "methods": methods} for path, methods in methods_by_path.items()]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()

    client_operations = http_operations(client_api_app)
    contract = {
        "version": 1,
        "client_api_routes": route_entries(client_operations),
        "direct_only_routes": route_entries(http_operations(app) - client_operations),
        "client_api_mounts": sorted(route.path for route in client_api_app.routes if isinstance(route, Mount)),
    }
    args.output.write_text(json.dumps(contract, indent=2) + "\n", encoding="utf-8")
