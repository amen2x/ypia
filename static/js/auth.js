// Sign in, sign up and the one-tap demo. Errors are shown in the form (no pop-ups), and a new
// account is signed in straight away (the server sets the session cookie on signup too).
// A demo button opens the visitor's own private copy of the demo family (POST /api/demo/start).
(function () {
  var $ = function (id) { return document.getElementById(id); };

  function homeFor(user) {
    return user && user.role === "parent" ? "/parent" : "/";
  }

  function remember(user) {
    try { localStorage.setItem("ypia_user", JSON.stringify(user)); } catch (e) {}
  }

  function showError(message, boxId) {
    var box = $(boxId || "formError");
    if (!box) { window.alert(message); return; }
    box.textContent = message;
    box.hidden = !message;
    if (message) box.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  function setBusy(button, busy, busyLabel) {
    if (!button) return;
    if (busy) {
      button.dataset.label = button.dataset.label || button.textContent;
      if (busyLabel) button.textContent = busyLabel;
    } else if (button.dataset.label) {
      button.textContent = button.dataset.label;
    }
    button.disabled = busy;
    button.setAttribute("aria-busy", String(busy));
  }

  function post(path, body) {
    return fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
      .then(function (response) {
        return response.json().catch(function () { return {}; }).then(function (data) {
          if (!response.ok) throw new Error(friendly(data.error, response.status));
          return data;
        });
      }, function () {
        throw new Error("We couldn't reach Y.P.I.A. Please check your internet connection and try again.");
      });
  }

  function friendly(message, status) {
    if (status === 429 || (status === 503 && message)) return message || "Too many attempts. Please wait a few minutes and try again.";
    if (status >= 500) return "Y.P.I.A. is having trouble right now. Please try again in a moment.";
    if (!message) return "Something went wrong. Please try again.";
    if (/invalid email/i.test(message) && /password/i.test(message)) return "That email and password don't match. Please check them and try again.";
    if (/^Invalid email$/i.test(message)) return "Please enter a full email address, like name@example.com.";
    if (/at least 8/i.test(message) || /too_small/i.test(message)) return "Your password needs at least 8 characters.";
    if (/already exists/i.test(message)) return "There's already an account with that email. Try signing in instead.";
    if (/No parent account/i.test(message)) return "We couldn't find a parent account with that email. Ask your parent which address they signed up with.";
    return message;
  }

  function validate(form) {
    var fields = form.querySelectorAll("input[required]");
    for (var i = 0; i < fields.length; i++) {
      var input = fields[i];
      var label = form.querySelector('label[for="' + input.id + '"]');
      var name = label ? label.textContent.replace(/…/g, "").trim().toLowerCase() : "this field";
      if (!input.value.trim()) { input.focus(); return "Please enter " + name + "."; }
      if (input.type === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.value.trim())) { input.focus(); return "Please enter a full email address, like name@example.com."; }
      if (input.minLength > 0 && input.value.length < input.minLength) { input.focus(); return "Your password needs at least " + input.minLength + " characters."; }
    }
    return "";
  }

  function signIn(email, password, button) {
    showError("");
    setBusy(button, true, "Signing in…");
    return post("/api/login", { email: email, password: password })
      .then(function (data) { remember(data.user); window.location.replace(homeFor(data.user)); })
      .catch(function (error) { setBusy(button, false); showError(error.message); });
  }

  // ---- show / hide password
  document.querySelectorAll("[data-reveal]").forEach(function (button) {
    button.addEventListener("click", function () {
      var input = $(button.dataset.reveal);
      var show = input.type === "password";
      input.type = show ? "text" : "password";
      button.textContent = show ? "Hide" : "Show";
      button.setAttribute("aria-pressed", String(show));
      button.setAttribute("aria-label", show ? "Hide password" : "Show password");
    });
  });

  // ---- sign in
  var login = $("loginForm");
  if (login) {
    if (/[?&]signedout=1/.test(location.search)) {
      var notice = $("authNotice");
      notice.textContent = "You've been signed out. Please sign in again.";
      notice.hidden = false;
    }
    login.addEventListener("submit", function (event) {
      event.preventDefault();
      var problem = validate(login);
      if (problem) { showError(problem); return; }
      signIn($("email").value.trim(), $("password").value, login.querySelector("[type=submit]"));
    });
    document.querySelectorAll("[data-demo]").forEach(function (button) {
      button.addEventListener("click", function () {
        showError("", "demoError");
        setBusy(button, true, button.classList.contains("link-btn") ? "Opening Emma’s view…" : null);
        post("/api/demo/start", { as: button.dataset.demo })
          .then(function (data) { remember(data.user); window.location.replace(homeFor(data.user)); })
          .catch(function (error) { setBusy(button, false); showError(error.message, "demoError"); });
      });
    });
  }

  // ---- sign up (parent or family member)
  [["signupParentForm", "parent"], ["signupChildForm", "child"]].forEach(function (pair) {
    var form = $(pair[0]);
    if (!form) return;
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      var problem = validate(form);
      if (problem) { showError(problem); return; }
      var body = {
        role: pair[1],
        fullName: $("fullName").value.trim(),
        email: $("email").value.trim(),
        password: $("password").value,
      };
      if (pair[1] === "child") {
        body.parentEmail = $("parentEmail").value.trim();
        body.relationship = $("relationship").value;
      }
      var button = form.querySelector("[type=submit]");
      showError("");
      setBusy(button, true, "Creating your account…");
      post("/api/signup", body)
        .then(function (data) {
          if (data.user) {
            remember(data.user);
            window.location.replace(homeFor(data.user));
          } else {
            window.location.replace("/login");
          }
        })
        .catch(function (error) { setBusy(button, false); showError(error.message); });
    });
  });
})();
