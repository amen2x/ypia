// The parent's family circle: she decides who can see her care.
//
// Home shows any new request as a card with two large buttons ("Yes, allow" / "Not now").
// The profile dialog lists everyone who can see her care, with a way to remove someone.

import { el, icon, firstNameOf } from "./dom.js";

const RELATION = {
  son: "your son", daughter: "your daughter", child: "your child", grandchild: "your grandchild",
  grandson: "your grandson", granddaughter: "your granddaughter", spouse: "your spouse",
  sibling: "your sibling", sister: "your sister", brother: "your brother", friend: "a friend",
  caregiver: "a caregiver", other: "",
};

// "Emma Carter, your grandchild," / "Alex Doe" (the sentence continues with "asked to see...").
const describe = (member) => {
  const relation = RELATION[(member.relationship || "").toLowerCase()] ?? "";
  return relation ? `${member.fullName}, ${relation},` : member.fullName;
};

async function call(path, options) {
  const response = await fetch(path, options);
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error((data && data.error) || "Something went wrong. Please try again.");
  return data;
}

export function initFamily({ askEl, listEl }) {
  let family = [];

  async function decide(member, decision, button) {
    button.disabled = true;
    try {
      await call(`/api/parent/family/${encodeURIComponent(member.userId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision }),
      });
      await load();
    } catch (error) {
      button.disabled = false;
      window.alert(error.message);
    }
  }

  function renderAsk() {
    const pending = family.filter((member) => member.status === "pending");
    askEl.replaceChildren();
    askEl.hidden = pending.length === 0;
    if (pending.length === 0) return;
    askEl.append(el("p", "kicker", "Your family"));
    for (const member of pending) {
      const card = el("div", "family-ask-card");
      const badge = el("span", "family-ask-icon");
      badge.append(icon("users"));
      const text = el("div", "family-ask-text");
      text.append(
        el("h2", "family-ask-title", `${firstNameOf(member.fullName)} would like to help with your care`),
        el("p", "", `${describe(member)} asked to see your appointments, medicines, documents you have checked, and the things you ask your family for.`),
        el("p", "family-ask-email", `They signed up as ${member.email}. Only say yes if you know this person.`)
      );
      const actions = el("div", "family-ask-actions");
      const yes = el("button", "btn btn-primary btn-lg", "Yes, allow");
      yes.type = "button";
      yes.addEventListener("click", () => decide(member, "approve", yes));
      const no = el("button", "btn btn-secondary btn-lg", "Not now");
      no.type = "button";
      no.addEventListener("click", () => decide(member, "decline", no));
      actions.append(yes, no);
      text.append(actions);
      card.append(badge, text);
      askEl.append(card);
    }
  }

  function renderList() {
    if (!listEl) return;
    const approved = family.filter((member) => member.status === "approved");
    listEl.replaceChildren(el("h3", "family-list-title", "Who can see your care"));
    if (approved.length === 0) {
      listEl.append(el("p", "family-list-empty", "Nobody yet. When a family member signs up with your email address, you'll be asked here first."));
      return;
    }
    const list = el("ul", "family-list");
    for (const member of approved) {
      const row = el("li", "family-row");
      const who = el("div", "family-who");
      who.append(el("strong", "", member.fullName), el("span", "", member.email));
      const remove = el("button", "btn btn-danger btn-sm", "Remove");
      remove.type = "button";
      remove.setAttribute("aria-label", `Remove ${member.fullName}`);
      remove.addEventListener("click", () => {
        if (window.confirm(`Stop sharing your care with ${member.fullName}?`)) decide(member, "decline", remove);
      });
      row.append(who, remove);
      list.append(row);
    }
    listEl.append(list);
  }

  async function load() {
    try {
      family = (await call("/api/parent/family")).family || [];
    } catch {
      family = [];
    }
    renderAsk();
    renderList();
  }

  return { load };
}
