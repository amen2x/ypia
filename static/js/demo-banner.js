// The demo banner: on a demo account, a slim bar at the top of the page says this is a private demo
// with made-up data, shows when it resets, and lets the visitor switch between Susan, Mike and Emma.
(function () {
  var session = window.ypiaSession;
  var demo = session && session.demo;
  if (!demo || !session.user) return;

  var PEOPLE = {
    susan: { name: "Susan", role: "the parent" },
    mike: { name: "Mike", role: "her son" },
    emma: { name: "Emma", role: "her granddaughter" },
  };
  var current = PEOPLE[demo.persona] || PEOPLE.susan;

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function timeLeft() {
    var minutes = Math.max(0, Math.round((new Date(demo.expiresAt).getTime() - Date.now()) / 60000));
    if (minutes >= 60) return Math.floor(minutes / 60) + " h" + (minutes % 60 ? " " + (minutes % 60) + " min" : "");
    return minutes + " min";
  }

  var bar = el("section", "demo-bar");
  bar.setAttribute("aria-label", "Demo");
  var inner = el("div", "demo-bar-inner");
  var badge = el("span", "demo-bar-badge", "Demo");
  var text = el("p", "demo-bar-text");
  text.append(
    el("span", "demo-long", "You’re seeing "),
    el("strong", "", current.name + "’s view"),
    el("span", "demo-long", " (" + current.role + "). Everything here is made up and private to you."),
    el("span", "demo-short", " · sample data.")
  );
  var reset = el("span", "demo-bar-reset");
  text.append(" ", reset);
  function tick() { reset.textContent = "Resets in " + timeLeft() + "."; }
  tick();
  setInterval(tick, 30000);

  var actions = el("div", "demo-bar-actions");
  actions.append(el("span", "demo-bar-label", "Switch to"));
  Object.keys(PEOPLE).forEach(function (key) {
    if (key === demo.persona) return;
    var button = el("button", "demo-bar-btn", PEOPLE[key].name);
    button.type = "button";
    button.setAttribute("aria-label", "Switch to " + PEOPLE[key].name + "’s view (" + PEOPLE[key].role + ")");
    button.addEventListener("click", function () {
      button.disabled = true;
      button.textContent = "Switching…";
      window.ypiaSwitchDemo(key).catch(function (error) {
        button.disabled = false;
        button.textContent = PEOPLE[key].name;
        window.alert(error.message);
      });
    });
    actions.append(button);
  });

  inner.append(badge, text, actions);
  bar.append(inner);

  function mount() {
    var skip = document.querySelector(".skip-link");
    if (skip && skip.parentNode === document.body) skip.after(bar);
    else document.body.prepend(bar);
  }
  if (document.body) mount();
  else document.addEventListener("DOMContentLoaded", mount);
})();
