import json
import re
from getpass import getpass
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from uuid import uuid4


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, new_url):
        return None


class CameraApiError(RuntimeError):
    def __init__(self, message, *, code=None, retryable=False):
        super().__init__(message)
        self.code = code
        self.retryable = retryable


class CameraSession:
    def __init__(self, origin, *, require_device=True, device_token=None):
        if not re.fullmatch(r"http://127\.0\.0\.1:[0-9]{1,5}", origin):
            raise RuntimeError("Use a local staging PocketBase origin such as http://127.0.0.1:8090.")
        self.origin = origin
        self.token = None
        if require_device:
            self.token = device_token if device_token is not None else getpass("Staging camera device token: ")
        if require_device and not re.fullmatch(r"dev_[A-Za-z0-9]{64}", self.token):
            raise RuntimeError("Enter the token of a provisioned staging camera device.")
        self.opener = build_opener(ProxyHandler({}), NoRedirect())

    def request(self, path, body=None):
        headers = {"Authorization": f"Bearer {self.token}"} if self.token else {}
        data = None
        if body is not None:
            headers.update({"Content-Type": "application/json", "Idempotency-Key": uuid4().hex})
            data = json.dumps(body).encode()
        request = Request(f"{self.origin}/api/device/v1/{path}", data=data, headers=headers)
        for attempt in range(2):
            try:
                with self.opener.open(request, timeout=4) as response:
                    return json.load(response)
            except HTTPError as error:
                with error:
                    try:
                        payload = json.load(error)
                    except ValueError:
                        payload = {}
                if not isinstance(payload, dict):
                    payload = {}
                retryable = error.code in (408, 502, 503, 504)
                if retryable and attempt == 0:
                    continue
                raise CameraApiError(payload.get("message") or f"PocketBase returned HTTP {error.code}.",
                                     code=payload.get("code"), retryable=retryable) from None
            except (URLError, TimeoutError):
                if attempt == 1:
                    raise CameraApiError(f"Could not reach PocketBase at {self.origin}.", retryable=True) from None

    def roster(self):
        return self.request("face-roster")
