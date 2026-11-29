import json
from math import isfinite

from fastapi import HTTPException, Request
from fastapi.routing import APIRoute
from starlette.responses import Response

MAX_REVIEW_BYTES = 2 * 1024 * 1024
MAX_JSON_DEPTH = 64
MAX_JSON_INTEGER_DIGITS = 4300


def reject_nonfinite_number(_: str) -> None:
    raise HTTPException(422, "JSON numbers must be finite")


def parse_finite_float(token: str) -> float:
    value = float(token)
    if not isfinite(value):
        reject_nonfinite_number(token)
    return value


def parse_bounded_int(token: str) -> int:
    if len(token.removeprefix("-")) <= MAX_JSON_INTEGER_DIGITS:
        try:
            return int(token)
        except ValueError:
            # The interpreter may enforce a lower digit limit.
            pass
    raise HTTPException(422, "JSON integer has too many digits")


def validate_json_depth(value: object) -> None:
    pending = [(value, 1)]
    while pending:
        item, depth = pending.pop()
        if isinstance(item, (dict, list)):
            if depth > MAX_JSON_DEPTH:
                raise HTTPException(422, "JSON nesting is too deep")
            children = item.values() if isinstance(item, dict) else item
            pending.extend(
                (child, depth + 1) for child in children if isinstance(child, (dict, list))
            )


def reject_duplicate_keys(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result: dict[str, object] = {}
    for key, value in pairs:
        if key in result:
            raise HTTPException(422, "Duplicate JSON object key")
        result[key] = value
    return result


class ReviewRequest(Request):
    async def json(self):
        if not hasattr(self, "_json"):
            try:
                value = json.loads(
                    await self.body(),
                    object_pairs_hook=reject_duplicate_keys,
                    parse_constant=reject_nonfinite_number,
                    parse_float=parse_finite_float,
                    parse_int=parse_bounded_int,
                )
            except RecursionError:
                raise HTTPException(422, "JSON nesting is too deep") from None
            validate_json_depth(value)
            self._json = value
        return self._json


class BoundedReviewRoute(APIRoute):
    def get_route_handler(self):
        handle = super().get_route_handler()

        async def bounded(request: Request) -> Response:
            declared = request.headers.get("content-length")
            if declared is not None and (
                not declared.isascii()
                or not declared.isdecimal()
                or len(declared.lstrip("0")) > len(str(MAX_REVIEW_BYTES))
                or int(declared.lstrip("0") or "0") > MAX_REVIEW_BYTES
            ):
                raise HTTPException(413, "Review request body is too large")

            body = bytearray()
            async for chunk in request.stream():
                if len(body) + len(chunk) > MAX_REVIEW_BYTES:
                    raise HTTPException(413, "Review request body is too large")
                body.extend(chunk)

            async def receive():
                nonlocal body
                if body is None:
                    return await request.receive()
                message = {"type": "http.request", "body": bytes(body), "more_body": False}
                body = None
                return message

            return await handle(ReviewRequest(request.scope, receive))

        return bounded
