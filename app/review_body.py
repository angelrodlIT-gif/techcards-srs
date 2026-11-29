import json

from fastapi import HTTPException, Request
from fastapi.routing import APIRoute
from starlette.responses import Response

MAX_REVIEW_BYTES = 2 * 1024 * 1024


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
            self._json = json.loads(await self.body(), object_pairs_hook=reject_duplicate_keys)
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
