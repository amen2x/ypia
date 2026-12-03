// Shared by every signed-in page (a plain <script> in <head>, before the page's own code).
//
// The real session is an HttpOnly cookie checked by the server. Pages rendered by the server carry the
// verified session in <meta name="ypia-session">; this file copies it to localStorage (which the apps
// read for the name and role) before they start, and exposes it as window.ypiaSession.
//  - if any API call says the session has ended, go back to the sign-in page;
//  - window.ypiaLogout() ends the session on the server too;
//  - window.ypiaSwitchDemo("mike") switches person inside a demo.
(function () {
  var KEY = "ypia_user";
  var nativeFetch = window.fetch.bind(window);
  var leaving = false;

  function toLogin(reason) {
    if (leaving) return;
    leaving = true;
    try { localStorage.removeItem(KEY); } catch (e) {}
    window.location.replace("/login" + (reason ? "?" + reason : ""));
  }

  function remember(user) {
    try {
      if (user) localStorage.setItem(KEY, JSON.stringify(user));
      else localStorage.removeItem(KEY);
    } catch (e) {}
  }

  window.fetch = function (input, init) {
    return nativeFetch(input, init).then(function (response) {
      var url = typeof input === "string" ? input : (input && input.url) || "";
      if (response.status === 401 && url.indexOf("/api/") !== -1 && !/\/api\/(login|signup|session)\b/.test(url)) {
        response.clone().json().then(function (body) {
          if (body && body.code === "signed_out") toLogin("signedout=1");
        }).catch(function () {});
      }
      return response;
    });
  };

  window.ypiaLogout = function () {
    return nativeFetch("/api/logout", { method: "POST" })
      .catch(function () {})
      .then(function () { toLogin(""); });
  };

  window.ypiaSwitchDemo = function (persona) {
    return nativeFetch("/api/demo/switch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ as: persona }),
    })
      .then(function (response) { return response.json().then(function (data) { return { ok: response.ok, data: data }; }); })
      .then(function (result) {
        if (!result.ok) throw new Error((result.data && result.data.error) || "Could not switch.");
        remember(result.data.user);
        window.location.assign(result.data.user.role === "parent" ? "/parent" : "/");
      });
  };

  // 1. Server-rendered pages: the session was verified just now.
  var meta = document.querySelector('meta[name="ypia-session"]');
  if (meta) {
    var session = null;
    try { session = JSON.parse(meta.getAttribute("content") || "null"); } catch (e) {}
    if (session && session.user) {
      remember(session.user);
      window.ypiaSession = session;
      return;
    }
    // The server could not be asked (it was unreachable): fall through to the stored copy.
  }

  // 2. Static pages (the games): check with the server and keep the stored copy in step.
  var stored = null;
  try { stored = JSON.parse(localStorage.getItem(KEY) || "null"); } catch (e) {}
  window.ypiaSession = { user: stored, demo: null };
  nativeFetch("/api/session", { cache: "no-store" })
    .then(function (response) { return response.ok ? response.json() : null; })
    .then(function (data) {
      if (!data) return; // server unreachable: leave the page to show its own error
      if (!data.user) { toLogin("signedout=1"); return; }
      var changed = !stored || data.user.id !== stored.id || data.user.role !== stored.role ||
        data.user.parentId !== stored.parentId || data.user.linkStatus !== stored.linkStatus;
      remember(data.user);
      window.ypiaSession = data;
      if (changed) window.location.reload();
    })
    .catch(function () {});
})();
