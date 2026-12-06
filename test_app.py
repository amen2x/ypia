import io
import json
import unittest
from email.message import Message
from unittest.mock import patch
from urllib.error import HTTPError, URLError

import app as frontend

BACKEND = frontend.backend_base_url()


def backend_response(body=b'{"status":"ok"}', status=200, headers=None):
    response = io.BytesIO(body)
    response.status = status
    response.headers = headers or {"Content-Type": "application/json"}
    return response


def session_response(user, demo=None):
    return backend_response(json.dumps({"user": user, "demo": demo}).encode())


SUSAN = {"id": "u-susan", "fullName": "Susan Carter", "role": "parent", "parentId": "p-1", "linkStatus": None}
MIKE = {"id": "u-mike", "fullName": "Mike Carter", "role": "caregiver", "parentId": "p-1", "linkStatus": "approved"}


class ApiProxyTests(unittest.TestCase):
    def setUp(self):
        self.client = frontend.app.test_client()

    def test_get_preserves_path_and_query(self):
        with patch.object(frontend.backend_opener, "open", return_value=backend_response()) as opened:
            response = self.client.get("/api/parent/background?userId=synthetic-parent&range=week")
        request = opened.call_args.args[0]
        self.assertEqual(request.full_url, f"{BACKEND}/api/parent/background?userId=synthetic-parent&range=week")
        self.assertEqual(request.get_method(), "GET")
        self.assertEqual(response.json, {"status": "ok"})

    def test_multipart_document_is_forwarded_intact(self):
        with patch.object(frontend.backend_opener, "open", return_value=backend_response()) as opened:
            response = self.client.post("/api/documents", data={"document": (io.BytesIO(b"synthetic content"), "test.png")})
        request = opened.call_args.args[0]
        self.assertEqual(request.get_method(), "POST")
        self.assertIn("multipart/form-data; boundary=", request.get_header("Content-type"))
        self.assertIn(b'name="document"; filename="test.png"', request.data)
        self.assertIn(b"synthetic content", request.data)
        self.assertEqual(response.status_code, 200)

    def test_patch_json_is_forwarded_intact(self):
        payload = {"userId": "synthetic-caregiver", "status": "done"}
        with patch.object(frontend.backend_opener, "open", return_value=backend_response()) as opened:
            response = self.client.patch("/api/caregiver/actions/synthetic-action", json=payload)
        request = opened.call_args.args[0]
        self.assertEqual(request.get_method(), "PATCH")
        self.assertEqual(request.get_header("Content-type"), "application/json")
        self.assertEqual(json.loads(request.data), payload)
        self.assertEqual(response.status_code, 200)

    def test_calendar_redirect_reaches_browser_without_following_google(self):
        destination = "https://calendar.google.com/calendar/render?action=TEMPLATE&dates=20261005/20261006"
        self.assertIsNone(frontend.PreserveRedirects().redirect_request(None, None, 302, "Found", {}, destination))
        redirect = HTTPError(f"{BACKEND}/api/calendar/template", 302, "Found", {"Location": destination}, io.BytesIO(b"Found"))
        with patch.object(frontend.backend_opener, "open", side_effect=redirect) as opened:
            response = self.client.get("/api/calendar/template?title=Synthetic&date=2026-10-05")
        opened.assert_called_once()
        self.assertEqual(response.status_code, 302)
        self.assertEqual(response.headers["Location"], destination)

    def test_every_set_cookie_header_is_relayed(self):
        headers = Message()
        headers["Content-Type"] = "application/json"
        headers["Set-Cookie"] = "a=1; Path=/"
        headers["Set-Cookie"] = "b=2; Path=/"
        with patch.object(frontend.backend_opener, "open", return_value=backend_response(headers=headers)):
            response = self.client.post("/api/login", json={})
        self.assertEqual(response.headers.getlist("Set-Cookie"), ["a=1; Path=/", "b=2; Path=/"])

    def test_client_cannot_spoof_forwarded_for(self):
        with patch.object(frontend.backend_opener, "open", return_value=backend_response()) as opened:
            self.client.get("/api/health", headers={"X-Forwarded-For": "1.2.3.4"}, environ_base={"REMOTE_ADDR": "10.0.0.9"})
        self.assertEqual(opened.call_args.args[0].get_header("X-forwarded-for"), "10.0.0.9")

    def test_unreachable_backend_is_a_503_without_details(self):
        with patch.object(frontend.backend_opener, "open", side_effect=URLError("connection refused to 10.1.2.3")):
            response = self.client.get("/api/health")
        self.assertEqual(response.status_code, 503)
        self.assertNotIn("10.1.2.3", response.get_data(as_text=True))


class PageGuardTests(unittest.TestCase):
    def setUp(self):
        self.client = frontend.app.test_client()

    def test_session_uses_bound_service_at_request_time(self):
        self.client.set_cookie("ypia_session", "demo")
        with patch.dict("os.environ", {"VERCEL": "1", "YPIA_API_URL": "https://bound.example/internal/"}):
            with patch.object(frontend.backend_opener, "open", return_value=session_response(SUSAN)) as opened:
                self.assertEqual(self.client.get("/parent").status_code, 200)
        req = opened.call_args.args[0]
        self.assertEqual(req.full_url, "https://bound.example/internal/api/session")
        self.assertIn("ypia_session=demo", req.get_header("Cookie"))

    def test_missing_vercel_binding_returns_unavailable(self):
        self.client.set_cookie("ypia_session", "demo")
        with patch.dict("os.environ", {"VERCEL": "1", "YPIA_API_URL": ""}):
            with patch.object(frontend.backend_opener, "open") as opened:
                self.assertEqual(self.client.get("/parent").status_code, 503)
                opened.assert_not_called()

    def test_signed_out_visitor_is_sent_to_login_without_asking_backend(self):
        with patch.object(frontend.backend_opener, "open") as opened:
            for path in ("/", "/parent"):
                response = self.client.get(path)
                self.assertEqual(response.status_code, 302)
                self.assertEqual(response.headers["Location"], "/login")
        opened.assert_not_called()

    def test_expired_session_is_sent_to_login(self):
        self.client.set_cookie("ypia_session", "stale-token")
        with patch.object(frontend.backend_opener, "open", return_value=session_response(None)):
            response = self.client.get("/parent")
        self.assertEqual(response.headers["Location"], "/login")

    def test_each_role_lands_on_its_own_page(self):
        self.client.set_cookie("ypia_session", "token")
        with patch.object(frontend.backend_opener, "open", return_value=session_response(MIKE)):
            self.assertEqual(self.client.get("/parent").headers["Location"], "/")
        with patch.object(frontend.backend_opener, "open", return_value=session_response(SUSAN)):
            self.assertEqual(self.client.get("/").headers["Location"], "/parent")
        with patch.object(frontend.backend_opener, "open", return_value=session_response(SUSAN)):
            self.assertEqual(self.client.get("/login").headers["Location"], "/parent")

    def test_page_carries_verified_session_and_strict_headers(self):
        self.client.set_cookie("ypia_session", "token")
        demo = {"expiresAt": "2026-12-03T20:00:00Z", "persona": "susan"}
        with patch.object(frontend.backend_opener, "open", return_value=session_response(SUSAN, demo)):
            response = self.client.get("/parent")
        self.assertEqual(response.status_code, 200)
        html = response.get_data(as_text=True)
        self.assertIn('name="ypia-session"', html)
        self.assertIn("Susan Carter", html)
        self.assertNotIn("<script>", html)  # no inline scripts: the CSP forbids them
        csp = response.headers["Content-Security-Policy"]
        self.assertIn("default-src 'self'", csp)
        self.assertNotIn("'unsafe-inline'", csp.split("script-src")[1].split(";")[0])
        self.assertEqual(response.headers["X-Frame-Options"], "DENY")
        self.assertEqual(response.headers["Cache-Control"], "no-store")

    def test_session_json_is_escaped_in_the_page(self):
        self.client.set_cookie("ypia_session", "token")
        hostile = dict(SUSAN, fullName='"><script>alert(1)</script>')
        with patch.object(frontend.backend_opener, "open", return_value=session_response(hostile)):
            html = self.client.get("/parent").get_data(as_text=True)
        self.assertNotIn("<script>alert(1)</script>", html)

    def test_unreachable_backend_offers_retry_without_rendering_private_page(self):
        self.client.set_cookie("ypia_session", "token")
        with patch.object(frontend.backend_opener, "open", side_effect=URLError("down")):
            response = self.client.get("/parent")
        self.assertEqual(response.status_code, 503)
        self.assertIn(b"Try again", response.data)


if __name__ == "__main__":
    unittest.main()
