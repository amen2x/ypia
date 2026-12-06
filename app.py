"""Y.P.I.A. website: serves the pages and forwards /api/* to the Express backend.

Every page that shows someone's care is guarded on the server: before rendering, Flask asks the
backend who the session cookie belongs to, and redirects instead of sending the page when nobody (or
the wrong kind of account) is signed in. The proxy keeps browser traffic on the same origin in both development and production.
"""

import json
import os
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

from flask import Flask, Response, redirect, render_template, request
from werkzeug.middleware.proxy_fix import ProxyFix

SESSION_COOKIE = "ypia_session"

# Hop-by-hop headers belong to one connection and must not be forwarded.
HOP_BY_HOP = {"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"}

# Pages load only their own scripts plus the ElevenLabs voice SDK. A voice session talks to
# ElevenLabs over WebSocket/WebRTC, and the SDK loads its audio worklet from a blob: URL.
CONTENT_SECURITY_POLICY = "; ".join([
    "default-src 'self'",
    "script-src 'self' https://cdn.jsdelivr.net blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "connect-src 'self' https://*.elevenlabs.io wss://*.elevenlabs.io https://*.livekit.cloud wss://*.livekit.cloud",
    "media-src 'self' blob: data:",
    "worker-src 'self' blob:",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
])


class PreserveRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


backend_opener = build_opener(PreserveRedirects())
app = Flask(__name__)
trusted_hops = int(os.environ.get("TRUSTED_PROXY_HOPS", "0"))
if trusted_hops:
    app.wsgi_app = ProxyFix(app.wsgi_app, x_for=trusted_hops)
app.config["MAX_CONTENT_LENGTH"] = 16 * 1024 * 1024
app.config["PORTFOLIO_ONLY"] = os.environ.get("PORTFOLIO_ONLY", "true" if os.environ.get("VERCEL") == "1" else "false") == "true"


@app.after_request
def security_headers(response):
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("Referrer-Policy", "same-origin")
    response.headers.setdefault("Permissions-Policy", "microphone=(self), camera=(), geolocation=()")
    if response.mimetype == "text/html":
        response.headers.setdefault("Content-Security-Policy", CONTENT_SECURITY_POLICY)
        response.headers.setdefault("X-Frame-Options", "DENY")
        response.headers.setdefault("Cache-Control", "no-store")
    return response


def backend_base_url():
    base = os.environ.get("YPIA_API_URL")
    if not base and os.environ.get("VERCEL") != "1":
        base = os.environ.get("BACKEND_URL", "http://127.0.0.1:3000")
    return base.rstrip("/") if base else None


def current_session():
    """Who is signed in, according to the backend: {"user": ..., "demo": ...}, or None if unknown."""
    if not request.cookies.get(SESSION_COOKIE):
        return {"user": None, "demo": None}
    base = backend_base_url()
    if not base:
        return None
    req = Request(f"{base}/api/session", headers={"Cookie": request.headers.get("Cookie", ""), "Accept": "application/json"})
    try:
        with backend_opener.open(req, timeout=5) as resp:
            return json.loads(resp.read() or b"null")
    except (HTTPError, URLError, OSError, ValueError):
        return None


def home_for(user):
    return "/parent" if user and user.get("role") == "parent" else "/"


def signed_in_page(template, role):
    session = current_session()
    if session is None:
        return render_template("unavailable.html"), 503, {"Retry-After": "5"}
    user = session.get("user")
    if not user:
        return redirect("/login")
    if (user.get("role") == "parent") != (role == "parent"):
        return redirect(home_for(user))
    return render_template(template, demo=(session or {}).get("demo"), session_json=json.dumps(session or {"user": None, "demo": None}))


def signed_out_page(template):
    session = current_session()
    if session and session.get("user"):
        return redirect(home_for(session["user"]))
    if app.config["PORTFOLIO_ONLY"] and request.path.startswith("/signup"):
        return redirect("/login")
    return render_template(template)


@app.route("/")
def home():
    return signed_in_page("index.html", "caregiver")


@app.route("/parent")
def parent_home():
    return signed_in_page("parent.html", "parent")


@app.route("/login")
def login():
    return signed_out_page("login.html")


@app.route("/signup")
def signup_choice():
    return signed_out_page("signup.html")


@app.route("/signup/parent")
def signup_parent():
    return signed_out_page("signup/parent.html")


@app.route("/signup/child")
def signup_child():
    return signed_out_page("signup/child.html")


@app.route("/healthz")
def healthz():
    return {"status": "ok"}


@app.route("/api/<path:subpath>", methods=["GET", "POST", "PUT", "DELETE", "PATCH"])
def proxy_api(subpath):
    base = backend_base_url()
    if not base:
        return {"error": "The API service is unavailable."}, 503
    backend_url = f"{base}/api/{subpath}"
    if request.query_string:
        backend_url = f"{backend_url}?{request.query_string.decode('utf-8')}"

    headers = {k: v for k, v in request.headers if k.lower() not in ("host", "content-length") and k.lower() not in HOP_BY_HOP}
    headers["X-Forwarded-For"] = request.remote_addr or ""
    headers["X-Forwarded-Host"] = request.host
    headers["X-Forwarded-Proto"] = request.scheme
    data = request.get_data() if request.method in ("POST", "PUT", "PATCH") else None

    req = Request(backend_url, data=data, headers=headers, method=request.method)
    try:
        with backend_opener.open(req, timeout=120) as resp:
            return _relay(resp.read(), resp.status, resp.headers)
    except HTTPError as e:
        return _relay(e.read(), e.code, e.headers)
    except Exception:
        return {"error": "Backend proxy error: the Y.P.I.A. server is not answering."}, 503


def _relay(body, status, upstream_headers):
    # A list keeps repeated headers (several Set-Cookie lines) intact.
    headers = [(k, v) for k, v in upstream_headers.items() if k.lower() not in HOP_BY_HOP and k.lower() != "content-length"]
    return Response(body, status=status, headers=headers)


if __name__ == "__main__":
    # Local development: pick up template edits without a restart.
    app.config["TEMPLATES_AUTO_RELOAD"] = True
    app.run(debug=os.environ.get("FLASK_DEBUG") == "1", port=int(os.environ.get("PORT", "5000")))
