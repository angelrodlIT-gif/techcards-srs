"""Tests for the main Cabina UI routes, static assets, security, and API study flow."""

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
UI_DIR = REPO_ROOT / "app" / "static" / "ui"


@pytest.mark.parametrize("path", ["/ui", "/propuesta3", "/propuesta3/"])
def test_ui_and_legacy_alias_redirect_to_ui_slash(client, path):
    res = client.get(path, follow_redirects=False)
    assert res.status_code == 307
    assert res.headers["location"] == "/ui/"


@pytest.mark.parametrize(
    "asset",
    [
        "index.html",
        "styles.css",
        "app.js",
        "api.js",
        "format.js",
        "fixtures.js",
        "components.js",
        "views.js",
    ],
)
def test_ui_serves_all_static_modules(client, asset):
    res = client.get(f"/ui/{asset}")
    assert res.status_code == 200
    assert len(res.content) > 0


def test_ui_index_uses_relative_assets_and_techcards_branding(client):
    res = client.get("/ui/")
    assert res.status_code == 200
    assert res.headers["content-type"].startswith("text/html")

    html = res.text
    assert 'href="styles.css"' in html
    assert 'src="app.js"' in html
    assert "TechCards" in html
    assert "Propuesta 3" not in html
    assert "/propuestas" not in html


def test_ui_routes_are_excluded_from_openapi_schema(client):
    paths = client.get("/openapi.json").json()["paths"]
    for hidden_path in ("/ui", "/ui/{asset_path}", "/propuesta3", "/propuesta3/"):
        assert hidden_path not in paths


def test_design_doc_moved_to_docs_and_not_served(client):
    assert not (UI_DIR / "DESIGN.md").exists()
    assert (REPO_ROOT / "docs" / "UI_CABINA.md").is_file()
    assert client.get("/ui/DESIGN.md").status_code == 404


@pytest.mark.parametrize(
    "path",
    [
        "/ui/missing.js",
        "/ui/DESIGN.md",
        "/ui/../ui.py",
        "/ui/%2e%2e/ui.py",
        "/ui/%2e%2e/%2e%2e/pyproject.toml",
        "/ui/..%2f..%2fpyproject.toml",
        "/ui/index.html%00.js",
        "/ui//etc/passwd",
        "/propuestas",
        "/propuesta1",
        "/propuesta2",
        "/propuesta3/styles.css",
    ],
)
def test_ui_rejects_traversal_and_unknown_paths(client, path):
    assert client.get(path, follow_redirects=False).status_code == 404


def test_ui_has_no_external_cdns_and_preserves_mobile_and_id_safeguards(client):
    html = client.get("/ui/").text
    assert "viewport-fit=cover" in html
    assert "theme-color" in html
    assert "http://" not in html
    assert "https://" not in html

    css = client.get("/ui/styles.css").text
    assert "100dvh" in css
    assert "prefers-reduced-motion" in css
    assert "@media (hover: hover) and (pointer: fine)" in css
    assert "transition: all" not in css

    api_js = client.get("/ui/api.js").text
    assert "quoteLargeIdFields" in api_js
    assert "parseJsonPreservingIds" in api_js
    for client_fn in (
        "getDeck",
        "getCard",
        "getError",
        "updateDeck",
        "updateCard",
        "updateSource",
        "updateError",
        "studyAudio",
    ):
        assert client_fn in api_js

    app_js = client.get("/ui/app.js").text
    for handler in (
        "openEditDeckModal",
        "openEditCardModal",
        "openEditSourceModal",
        "openEditErrorModal",
        "focusError",
        "inspectLinkedCard",
        "highlightedErrorId",
        "dataModeEpoch",
        "studyRequestSeq",
        "errorsRequestSeq",
        "study.reveal.card_id !== study.card.card_id",
    ):
        assert handler in app_js

    views_js = client.get("/ui/views.js").text
    for snippet in (
        "Remediación · ERR-",
        "Tarjeta #${err.card_id}",
        "kind-chip-link",
        "is-highlighted",
        "errorId: err.id",
        "actions.focusError(card.error_id)",
        "actions.inspectLinkedCard(err.card_id)",
    ):
        assert snippet in views_js

    assert ".kind-chip-link" in css
    assert ".error-card.is-highlighted" in css

    fixtures_js = client.get("/ui/fixtures.js").text
    assert "9007199254740993123" in fixtures_js


def test_ui_real_api_study_workflow(client):
    # Verify real API lifecycle used by the cockpit UI without adding new API endpoints.
    deck = client.post(
        "/decks", json={"name": "Cloud interviews", "description": "AWS & Linux"}
    ).json()
    deck_id = deck["id"]

    updated_deck = client.put(
        f"/decks/{deck_id}",
        json={"name": "Cloud interviews (updated)", "description": "AWS, Linux & SQL"},
    )
    assert updated_deck.status_code == 200
    assert updated_deck.json()["name"] == "Cloud interviews (updated)"

    cards = []
    for front, back in [
        ("What routes subnet traffic?", "Route tables."),
        ("What packages an application?", "A Docker container."),
        ("What groups database operations?", "A transaction."),
    ]:
        created = client.post("/cards", json={"deck_id": deck_id, "front": front, "back": back})
        assert created.status_code == 201
        cards.append(created.json())

    # Edit card while preserving SRS schedule
    edited_card = client.put(
        f"/cards/{cards[0]['id']}",
        json={
            "deck_id": deck_id,
            "front": f"{cards[0]['front']} (edited)",
            "back": cards[0]["back"],
            "kind": cards[0]["kind"],
            "accepted_answers": ["variant answer"],
            "explanation": "clarification",
        },
    )
    assert edited_card.status_code == 200
    assert edited_card.json()["front"].endswith("(edited)")

    # Listening card returns honest 503 when Polly is disabled by default
    listening_card = client.post(
        "/cards",
        json={
            "deck_id": deck_id,
            "front": "Listen to the incident summary.",
            "back": "The load balancer returned 503 after the target group failed health checks.",
            "kind": "listening",
        },
    )
    assert listening_card.status_code == 201
    listening_id = listening_card.json()["id"]
    audio_res = client.post(
        f"/study/{listening_id}/audio",
        headers={"Polly-Opt-In": "true", "Host": "127.0.0.1"},
    )
    assert audio_res.status_code == 503

    # Delete a card
    assert client.delete(f"/cards/{listening_id}").status_code == 204

    tpl_card = client.post("/templates/net-vpc/cards", json={"deck_id": deck_id})
    assert tpl_card.status_code == 201

    due = client.get(f"/decks/{deck_id}/due")
    assert due.status_code == 200
    assert len(due.json()) == 4

    next_card = client.get("/study/next", params={"deck_id": deck_id})
    assert next_card.status_code == 200
    card_id = next_card.json()["card_id"]

    reveal = client.post(f"/study/{card_id}/reveal")
    assert reveal.status_code == 200
    assert "back" in reveal.json()

    grade = client.post(f"/study/{card_id}/grade", json={"quality": 4})
    assert grade.status_code == 201

    # Sources: create, edit draft, approve, discard, delete
    source = client.post(
        "/sources",
        json={
            "label": "AWS VPC guide",
            "url": "https://example.org/aws-vpc",
            "excerpt": "Route tables control subnet traffic.",
        },
    )
    assert source.status_code == 201
    src_id = source.json()["id"]
    edited_source = client.put(
        f"/sources/{src_id}",
        json={
            "label": "AWS VPC guide (v2)",
            "url": "https://example.org/aws-vpc",
            "excerpt": "Updated route table excerpt.",
        },
    )
    assert edited_source.status_code == 200
    assert edited_source.json()["label"] == "AWS VPC guide (v2)"
    approved_source = client.post(
        f"/sources/{src_id}/approve",
        json={
            "deck_id": deck_id,
            "front": "What controls subnet traffic in AWS VPC?",
            "back": "Route tables control where network traffic is directed.",
            "kind": "interview_phrase",
        },
    )
    assert approved_source.status_code == 201
    assert approved_source.json()["source"]["status"] == "approved"

    # Errors: create manually, edit draft, approve, export
    error = client.post(
        "/errors",
        json={
            "attempted": "The service did not responded in Monday.",
            "corrected": "The service did not respond on Monday.",
            "rationale": "Use base verb after did not.",
        },
    )
    assert error.status_code == 201
    err_id = error.json()["id"]

    edited_err = client.put(
        f"/errors/{err_id}",
        json={
            "attempted": "The service did not responded in Monday.",
            "corrected": "The service did not respond on Monday.",
            "rationale": "Use base verb after 'did not' and 'on' with days of the week.",
        },
    )
    assert edited_err.status_code == 200
    assert edited_err.json()["corrected"] == "The service did not respond on Monday."

    approved = client.post(f"/errors/{err_id}/approve", json={"deck_id": deck_id})
    assert approved.status_code == 201
    assert approved.json()["error"]["status"] == "approved"

    exported = client.get("/errors/export")
    assert exported.status_code == 200
    assert exported.json()["count"] == 1

    analytics = client.get("/analytics/learning")
    assert analytics.status_code == 200
    summary = analytics.json()
    assert summary["reviews"]["recall"]["denominator"] == 1
    assert summary["error_correction"]["current_approved"] == 1

    # Delete deck cleans up cleanly
    assert client.delete(f"/decks/{deck_id}").status_code == 204


_NODE_DOM_HARNESS = r"""
import { pathToFileURL } from "node:url";

class Node {
  constructor() {
    this.childNodes = [];
    this.parentNode = null;
  }
  get children() {
    return this.childNodes.filter((n) => n instanceof Element);
  }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
}

class TextNode extends Node {
  constructor(text) {
    super();
    this._text = String(text);
  }
  get textContent() {
    return this._text;
  }
  set textContent(v) {
    this._text = String(v);
  }
}

class Element extends Node {
  constructor(tagName) {
    super();
    this.tagName = String(tagName).toUpperCase();
    this.attributes = new Map();
    this.listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.selected = false;
    this.value = "";
    this.offsetParent = {};
    this.scrolled = 0;
    this.focused = 0;
    const self = this;
    this.classList = {
      add(...cls) {
        const set = new Set(self.className.split(/\s+/).filter(Boolean));
        cls.forEach((c) => set.add(c));
        self.className = Array.from(set).join(" ");
      },
      remove(...cls) {
        const set = new Set(self.className.split(/\s+/).filter(Boolean));
        cls.forEach((c) => set.delete(c));
        self.className = Array.from(set).join(" ");
      },
      toggle(c, force) {
        const has = this.contains(c);
        const next = force === undefined ? !has : Boolean(force);
        if (next) this.add(c);
        else this.remove(c);
        return next;
      },
      contains(c) {
        return self.className.split(/\s+/).filter(Boolean).includes(c);
      },
    };
    this.dataset = new Proxy(
      {},
      {
        get(_, prop) {
          const attr = "data-" + String(prop).replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
          return self.attributes.get(attr);
        },
        set(_, prop, val) {
          const attr = "data-" + String(prop).replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
          self.attributes.set(attr, String(val));
          return true;
        },
      }
    );
  }
  get className() {
    return this.attributes.get("class") || "";
  }
  set className(v) {
    this.attributes.set("class", String(v));
  }
  get id() {
    return this.attributes.get("id") || "";
  }
  set id(v) {
    this.attributes.set("id", String(v));
  }
  get textContent() {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    this.childNodes.forEach((c) => {
      c.parentNode = null;
    });
    this.childNodes = [];
    if (v !== null && v !== undefined && String(v) !== "") {
      const t = new TextNode(String(v));
      t.parentNode = this;
      this.childNodes.push(t);
    }
  }
  setAttribute(k, v) {
    this.attributes.set(k, String(v));
  }
  getAttribute(k) {
    return this.attributes.has(k) ? this.attributes.get(k) : null;
  }
  removeAttribute(k) {
    this.attributes.delete(k);
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n === null || n === undefined) continue;
      const node = n instanceof Node ? n : new TextNode(String(n));
      if (node.parentNode) node.remove();
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }
  replaceChildren(...nodes) {
    this.childNodes.forEach((c) => {
      c.parentNode = null;
    });
    this.childNodes = [];
    this.append(...nodes);
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatchEvent(ev) {
    const fns = this.listeners.get(ev.type) || [];
    for (const fn of fns) fn(ev);
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent({
      type: "click",
      target: this,
      preventDefault() {},
      stopPropagation() {},
    });
  }
  focus() {
    this.focused += 1;
    globalThis.document.activeElement = this;
  }
  scrollIntoView() {
    this.scrolled += 1;
  }
  matches(selector) {
    return selector
      .split(",")
      .map((s) => s.trim())
      .some((sel) => matchSimpleSelector(this, sel));
  }
  querySelectorAll(selector) {
    const out = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function matchSimpleSelector(el, sel) {
  let rest = sel;
  const tagMatch = /^[a-zA-Z0-9-]+/.exec(rest);
  if (tagMatch) {
    if (el.tagName !== tagMatch[0].toUpperCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  while (rest.length > 0) {
    if (rest.startsWith(".")) {
      const m = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
      if (!m || !el.classList.contains(m[1])) return false;
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith("[")) {
      const m = /^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/.exec(rest);
      if (!m) return false;
      const val = el.getAttribute(m[1]);
      if (m[2] !== undefined ? val !== m[2] : val === null) return false;
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith(":not([disabled])")) {
      if (el.disabled) return false;
      rest = rest.slice(":not([disabled])".length);
    } else {
      return false;
    }
  }
  return true;
}

const byId = new Map();
function makeIdEl(tag, id, attrs = {}) {
  const el = new Element(tag);
  el.id = id;
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "hidden") el.hidden = v;
    else el.setAttribute(k, v);
  }
  byId.set(id, el);
  return el;
}

const docRoot = new Element("html");
const docBody = new Element("body");
docRoot.append(docBody);

const shell = makeIdEl("div", "app-shell");
const main = makeIdEl("main", "main-content");
const modalBackdrop = makeIdEl("div", "modal-backdrop", { hidden: true });
const modalPanel = makeIdEl("div", "modal-panel");
const modalTitle = makeIdEl("h2", "modal-title");
const modalBody = makeIdEl("div", "modal-body");
const modalClose = makeIdEl("button", "modal-close-btn");
modalPanel.append(modalTitle, modalBody, modalClose);
modalBackdrop.append(modalPanel);

const cmdBackdrop = makeIdEl("div", "command-palette-backdrop", { hidden: true });
const cmdInput = makeIdEl("input", "cmd-input");
const cmdResults = makeIdEl("div", "cmd-results");
cmdBackdrop.append(cmdInput, cmdResults);

const toastRegion = makeIdEl("div", "toast-region");
const navIds = [
  "mobile-view-title",
  "api-status-label",
  "api-status-dot",
  "mobile-status-dot",
  "nav-badge-due",
  "nav-badge-errors",
  "mobile-badge-due",
  "demo-mode-toggle",
  "demo-variant-bar",
  "demo-banner",
  "demo-banner-title",
  "demo-banner-desc",
  "theme-toggle-btn",
  "theme-toggle-label",
  "theme-toggle-icon",
  "mobile-theme-icon",
  "theme-color-meta",
  "cmd-shortcut-hint",
];
navIds.forEach((id) => docBody.append(makeIdEl("div", id)));

const navViews = ["dashboard", "study", "create", "errors", "analytics"];
const navButtons = {};
for (const v of navViews) {
  const btn = new Element("button");
  btn.setAttribute("data-view", v);
  docBody.append(btn);
  navButtons[v] = btn;
}

docBody.append(shell, main, modalBackdrop, cmdBackdrop, toastRegion);

const docListeners = new Map();
globalThis.Node = Node;
globalThis.document = {
  documentElement: docRoot,
  body: docBody,
  activeElement: null,
  hidden: false,
  getElementById: (id) => byId.get(id) || null,
  querySelectorAll: (sel) => docBody.querySelectorAll(sel),
  querySelector: (sel) => docBody.querySelector(sel),
  createElement: (tag) => new Element(tag),
  createElementNS: (_, tag) => new Element(tag),
  createTextNode: (t) => new TextNode(t),
  addEventListener: (type, fn) => {
    if (!docListeners.has(type)) docListeners.set(type, []);
    docListeners.get(type).push(fn);
  },
};
globalThis.window = {
  location: { href: "http://127.0.0.1:8000/ui/", search: "" },
  history: { replaceState() {} },
  matchMedia: () => ({ matches: true }),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    if (t && typeof t.unref === "function") t.unref();
    return t;
  },
  clearTimeout: (id) => clearTimeout(id),
};
if (!globalThis.navigator) {
  globalThis.navigator = { platform: "Linux", userAgent: "Node" };
}
globalThis.localStorage = {
  _map: new Map(),
  getItem(k) { return this._map.get(k) || null; },
  setItem(k, v) { this._map.set(k, String(v)); },
};

function jsonResponse(status, body) {
  const raw = body === null ? "" : (typeof body === "string" ? body : JSON.stringify(body));
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() { return raw; },
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flush(ticks = 12) {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
}

function findButton(root, predicate) {
  return root.querySelectorAll("button").find(predicate) || null;
}

const APP_URL = pathToFileURL(process.env.APP_JS_PATH).href;
"""


def _run_ui_node_scenario(scenario_js: str) -> dict:
    script = _NODE_DOM_HARNESS + "\n" + scenario_js
    node_bin = shutil.which("node") or "node"
    proc = subprocess.run(
        [node_bin, "--input-type=module", "-e", script],
        capture_output=True,
        text=True,
        env={**os.environ, "APP_JS_PATH": str(UI_DIR / "app.js")},
        timeout=20,
        check=False,
    )
    assert proc.returncode == 0, (
        f"Node scenario failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
    )
    lines = [line for line in proc.stdout.strip().splitlines() if line.strip()]
    return json.loads(lines[-1])


def test_ui_bidirectional_error_linkback_flow():
    """#16 AC4: bidirectional ERR-<id> <-> Tarjeta #<id> with big-int IDs and deleted toasts."""
    result = _run_ui_node_scenario(
        r"""
const BIG_ERR = "9007199254740999101";
const BIG_CARD = "9007199254740999202";
const BIG_DECK = "9007199254740999303";

const deck = { id: BIG_DECK, name: "Cloud Interviews", description: "AWS" };
const card = {
  id: BIG_CARD,
  deck_id: BIG_DECK,
  front: "Explain VPC routing.",
  back: "Route tables direct subnet traffic.",
  kind: "interview_phrase",
  source_label: `error:${BIG_ERR}`,
  accepted_answers: [],
  explanation: "Use exact VPC terminology.",
  error_id: BIG_ERR,
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
  due_date: "2026-01-01",
};
const err = {
  id: BIG_ERR,
  attempted: "The packets goes through security group table.",
  corrected: "Traffic is directed by subnet route tables.",
  rationale: "Route tables control routing, not security groups.",
  status: "approved",
  card_id: BIG_CARD,
};

let cardDeleted = false;
let errDeleted = false;
const emptyAnalytics = { reviews: { recall: { denominator: 0 } }, practice: {} };

globalThis.fetch = async (url) => {
  if (url === "/health") return jsonResponse(200, { status: "ok" });
  if (url.startsWith("/decks?")) {
    const rawDeck = JSON.stringify(deck).replace(`"${BIG_DECK}"`, BIG_DECK);
    return jsonResponse(200, `[${rawDeck}]`);
  }
  if (url.startsWith(`/decks/${BIG_DECK}/due`)) return jsonResponse(200, [card]);
  if (url.startsWith(`/cards?deck_id=${BIG_DECK}`)) return jsonResponse(200, [card]);
  if (url.startsWith("/errors?")) return jsonResponse(200, errDeleted ? [] : [err]);
  if (url === "/templates") return jsonResponse(200, []);
  if (url.startsWith("/sources?")) return jsonResponse(200, []);
  if (url.startsWith("/analytics/learning")) return jsonResponse(200, emptyAnalytics);
  if (url.startsWith("/study/next")) {
    return jsonResponse(200, {
      card_id: BIG_CARD,
      deck_id: BIG_DECK,
      front: card.front,
      kind: card.kind,
      source_label: card.source_label,
      error_id: BIG_ERR,
      due_date: card.due_date,
      repetitions: 0,
      interval_days: 0,
      ease_factor: 2.5,
    });
  }
  if (url === `/cards/${BIG_CARD}`) {
    return cardDeleted
      ? jsonResponse(404, { detail: "Card not found" })
      : jsonResponse(200, card);
  }
  if (url === `/errors/${BIG_ERR}`) {
    return errDeleted
      ? jsonResponse(404, { detail: "Error not found" })
      : jsonResponse(200, err);
  }
  return jsonResponse(404, { detail: `Unhandled ${url}` });
};

await import(APP_URL);
await flush();

// 1. Focus Mode -> click Remediación · ERR-<bigInt>
navButtons.study.click();
await flush();
const focusErrBtn = findButton(
  main,
  (b) => b.textContent.includes(`Remediación · ERR-${BIG_ERR}`)
);
if (!focusErrBtn) throw new Error("Missing Focus Mode remediation button");
focusErrBtn.click();
await flush();

const highlightedCard = main.querySelector(`.error-card[data-error-id="${BIG_ERR}"]`);
const focusModeNavigated = Boolean(
  highlightedCard && highlightedCard.classList.contains("is-highlighted")
);
const approvedTabSelected = Boolean(
  findButton(
    main,
    (b) =>
      b.getAttribute("role") === "tab" &&
      b.textContent.startsWith("Aprobado") &&
      b.getAttribute("aria-selected") === "true"
  )
);

// 2. Errors Board -> click Tarjeta #<bigInt> -> opens Deck Inspector with ERR-<bigInt> button
const cardLinkBtn = findButton(
  highlightedCard,
  (b) => b.textContent.includes(`Tarjeta #${BIG_CARD}`)
);
if (!cardLinkBtn) throw new Error("Missing Tarjeta #<id> button on error card");
cardLinkBtn.click();
await flush();

const inspectorOpen = !modalBackdrop.hidden && modalTitle.textContent === "Cloud Interviews";
const inspectorErrBtn = findButton(modalBody, (b) => b.textContent.trim() === `ERR-${BIG_ERR}`);
if (!inspectorErrBtn) throw new Error("Missing ERR-<id> button in Deck Inspector");

// 3. Deck Inspector -> click ERR-<bigInt> -> closes modal and focuses error in Errores
inspectorErrBtn.click();
await flush();
const modalClosedAfterErrClick = modalBackdrop.hidden;
const stillHighlighted = Boolean(
  main.querySelector(`.error-card.is-highlighted[data-error-id="${BIG_ERR}"]`)
);

// 4. Mobile column switch clears highlight
const draftTab = findButton(
  main,
  (b) => b.getAttribute("role") === "tab" && b.textContent.startsWith("Pendiente")
);
draftTab.click();
await flush();
const highlightClearedOnColSwitch = !main.querySelector(".error-card.is-highlighted");

// 5. Deleted card shows polite neutral toast
cardDeleted = true;
const cardLinkBtn2 = findButton(main, (b) => b.textContent.includes(`Tarjeta #${BIG_CARD}`));
cardLinkBtn2.click();
await flush();
const deletedCardToast = toastRegion
  .querySelectorAll(".toast-neutral")
  .map((t) => t.textContent)
  .join(" | ");

console.log(JSON.stringify({
  focusModeNavigated,
  approvedTabSelected,
  inspectorOpen,
  modalClosedAfterErrClick,
  stillHighlighted,
  highlightClearedOnColSwitch,
  deletedCardToast,
}));
"""
    )
    assert result["focusModeNavigated"] is True
    assert result["approvedTabSelected"] is True
    assert result["inspectorOpen"] is True
    assert result["modalClosedAfterErrClick"] is True
    assert result["stillHighlighted"] is True
    assert result["highlightClearedOnColSwitch"] is True
    assert "9007199254740999202" in result["deletedCardToast"]


def test_ui_inspect_linked_card_modal_replacement_race():
    """#90.1: slow inspectLinkedCard must never replace a newer open modal."""
    result = _run_ui_node_scenario(
        r"""
const deck = { id: "1", name: "Networking", description: "" };
const card = {
  id: "100",
  deck_id: "1",
  front: "DNS",
  back: "Resolves names.",
  kind: "interview_phrase",
  error_id: "10",
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
  due_date: "2026-01-01",
};
const errors = [
  {
    id: "10",
    attempted: "a",
    corrected: "b",
    rationale: "r",
    status: "approved",
    card_id: "100",
  },
  {
    id: "20",
    attempted: "draft attempted",
    corrected: "draft corrected",
    rationale: "draft r",
    status: "draft",
    card_id: null,
  },
];
const slowCardLookup = deferred();
const emptyAnalytics = { reviews: { recall: { denominator: 0 } }, practice: {} };

globalThis.fetch = async (url) => {
  if (url === "/health") return jsonResponse(200, { status: "ok" });
  if (url.startsWith("/decks?")) return jsonResponse(200, [deck]);
  if (url.startsWith("/decks/1/due")) return jsonResponse(200, [card]);
  if (url.startsWith("/cards?deck_id=1")) return jsonResponse(200, [card]);
  if (url.startsWith("/errors?")) return jsonResponse(200, errors);
  if (url === "/templates") return jsonResponse(200, []);
  if (url.startsWith("/sources?")) return jsonResponse(200, []);
  if (url.startsWith("/analytics/learning")) return jsonResponse(200, emptyAnalytics);
  if (url === "/cards/100") return slowCardLookup.promise;
  return jsonResponse(404, { detail: `Unhandled ${url}` });
};

await import(APP_URL);
await flush();

navButtons.errors.click();
await flush();

// Start slow inspectLinkedCard("100")
const cardLinkBtn = findButton(main, (b) => b.textContent.includes("Tarjeta #100"));
cardLinkBtn.click();
await flush(3);

// While GET /cards/100 is still pending, user opens Edit modal for ERR-20
const err20Card = main.querySelector('.error-card[data-error-id="20"]');
const editBtn = findButton(err20Card, (b) => b.textContent.includes("Editar"));
editBtn.click();
await flush(3);
const titleBeforeResolve = modalTitle.textContent;

// Slow GET /cards/100 now resolves
slowCardLookup.resolve(jsonResponse(200, card));
await flush();

console.log(JSON.stringify({
  titleBeforeResolve,
  titleAfterResolve: modalTitle.textContent,
  modalStillOpen: !modalBackdrop.hidden,
}));
"""
    )
    assert result["titleBeforeResolve"] == "Editar ERR-20"
    assert result["titleAfterResolve"] == "Editar ERR-20"
    assert result["modalStillOpen"] is True


def test_ui_inspect_linked_card_beyond_deck_pagination_cap():
    """#90.2: inspectLinkedCard fetches GET /decks/{deck_id} when deck is outside capped list."""
    result = _run_ui_node_scenario(
        r"""
const initialDeck = { id: "1", name: "Deck 1", description: "" };
const extraDeck = {
  id: "1001",
  name: "Deck Beyond 1000 Cap",
  description: "Loaded via GET /decks/1001",
};
const card = {
  id: "50001",
  deck_id: "1001",
  front: "Explain TCP handshake",
  back: "SYN, SYN-ACK, ACK",
  kind: "interview_phrase",
  error_id: "10",
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
  due_date: "2026-01-01",
};
const errors = [
  {
    id: "10",
    attempted: "a",
    corrected: "b",
    rationale: "r",
    status: "approved",
    card_id: "50001",
  },
];
let listDecksCalls = 0;
let getDeck1001Calls = 0;
const emptyAnalytics = { reviews: { recall: { denominator: 0 } }, practice: {} };

globalThis.fetch = async (url) => {
  if (url === "/health") return jsonResponse(200, { status: "ok" });
  if (url.startsWith("/decks?")) {
    listDecksCalls += 1;
    return jsonResponse(200, [initialDeck]);
  }
  if (url === "/decks/1001") {
    getDeck1001Calls += 1;
    return jsonResponse(200, extraDeck);
  }
  if (url.startsWith("/decks/1/due")) return jsonResponse(200, []);
  if (url.startsWith("/cards?deck_id=1")) return jsonResponse(200, []);
  if (url.startsWith("/decks/1001/due")) return jsonResponse(200, [card]);
  if (url.startsWith("/cards?deck_id=1001")) return jsonResponse(200, [card]);
  if (url === "/cards/50001") return jsonResponse(200, card);
  if (url.startsWith("/errors?")) return jsonResponse(200, errors);
  if (url === "/templates") return jsonResponse(200, []);
  if (url.startsWith("/sources?")) return jsonResponse(200, []);
  if (url.startsWith("/analytics/learning")) return jsonResponse(200, emptyAnalytics);
  return jsonResponse(404, { detail: `Unhandled ${url}` });
};

await import(APP_URL);
await flush();
const listDecksAfterInit = listDecksCalls;

navButtons.errors.click();
await flush();

const cardLinkBtn = findButton(main, (b) => b.textContent.includes("Tarjeta #50001"));
cardLinkBtn.click();
await flush();

console.log(JSON.stringify({
  listDecksAfterInit,
  listDecksAfterInspect: listDecksCalls,
  getDeck1001Calls,
  modalOpen: !modalBackdrop.hidden,
  modalTitle: modalTitle.textContent,
  hasLinkedCard: Boolean(modalBody.querySelector('.card-preview-item[data-card-id="50001"]')),
  toastCount: toastRegion.querySelectorAll(".toast").length,
}));
"""
    )
    assert result["listDecksAfterInspect"] == result["listDecksAfterInit"]
    assert result["getDeck1001Calls"] == 1
    assert result["modalOpen"] is True
    assert result["modalTitle"] == "Deck Beyond 1000 Cap"
    assert result["hasLinkedCard"] is True
    assert result["toastCount"] == 0


def test_ui_focus_error_clears_stale_errors_error_after_get_error_fallback():
    """#90.3: focusError clears state.errorsError when GET /errors/{id} succeeds."""
    result = _run_ui_node_scenario(
        r"""
const deck = { id: "1", name: "Cloud", description: "" };
const targetErr = {
  id: "77",
  attempted: "I did configured the subnet.",
  corrected: "I configured the subnet.",
  rationale: "Do not combine did with past tense.",
  status: "approved",
  card_id: "700",
};
const emptyAnalytics = { reviews: { recall: { denominator: 0 } }, practice: {} };

globalThis.fetch = async (url) => {
  if (url === "/health") return jsonResponse(200, { status: "ok" });
  if (url.startsWith("/decks?")) return jsonResponse(200, [deck]);
  if (url.startsWith("/decks/1/due")) return jsonResponse(200, []);
  if (url.startsWith("/cards?deck_id=1")) return jsonResponse(200, []);
  if (url.startsWith("/errors?")) {
    return jsonResponse(500, { detail: "Temporary errors list failure" });
  }
  if (url === "/errors/77") return jsonResponse(200, targetErr);
  if (url === "/templates") return jsonResponse(200, []);
  if (url.startsWith("/sources?")) return jsonResponse(200, []);
  if (url.startsWith("/analytics/learning")) return jsonResponse(200, emptyAnalytics);
  if (url.startsWith("/study/next")) {
    return jsonResponse(200, {
      card_id: "700",
      deck_id: "1",
      front: "Correct the phrase",
      kind: "interview_phrase",
      source_label: "error:77",
      error_id: "77",
      due_date: "2026-01-01",
      repetitions: 0,
      interval_days: 0,
      ease_factor: 2.5,
    });
  }
  return jsonResponse(404, { detail: `Unhandled ${url}` });
};

await import(APP_URL);
await flush();

navButtons.study.click();
await flush();

const remBtn = findButton(main, (b) => b.textContent.includes("Remediación · ERR-77"));
remBtn.click();
await flush();

console.log(JSON.stringify({
  hasErrorBox: Boolean(main.querySelector(".inline-error-box")),
  hasTargetCard: Boolean(main.querySelector('.error-card[data-error-id="77"]')),
  isHighlighted: Boolean(main.querySelector('.error-card.is-highlighted[data-error-id="77"]')),
}));
"""
    )
    assert result["hasErrorBox"] is False
    assert result["hasTargetCard"] is True
    assert result["isHighlighted"] is True


def test_ui_cached_focus_error_preserves_pending_board_reload():
    """#92: discard ERR-20 -> pending reload -> cached focusError(ERR-10) preserves reload."""
    result = _run_ui_node_scenario(
        r"""
const deck = { id: "1", name: "Cloud", description: "" };
const card100 = {
  id: "100",
  deck_id: "1",
  front: "Explain VPC",
  back: "Isolated virtual network.",
  kind: "interview_phrase",
  error_id: "10",
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
  due_date: "2026-01-01",
};
const err10 = {
  id: "10",
  attempted: "a10",
  corrected: "c10",
  rationale: "r10",
  status: "approved",
  card_id: "100",
};
const err20Draft = {
  id: "20",
  attempted: "a20",
  corrected: "c20",
  rationale: "r20",
  status: "draft",
  card_id: null,
};
const err20Discarded = { ...err20Draft, status: "discarded" };

let listErrorsCalls = 0;
const pendingReload = deferred();
const emptyAnalytics = { reviews: { recall: { denominator: 0 } }, practice: {} };

globalThis.fetch = async (url, opts = {}) => {
  if (url === "/health") return jsonResponse(200, { status: "ok" });
  if (url.startsWith("/decks?")) return jsonResponse(200, [deck]);
  if (url.startsWith("/decks/1/due")) return jsonResponse(200, [card100]);
  if (url.startsWith("/cards?deck_id=1")) return jsonResponse(200, [card100]);
  if (url === "/cards/100") return jsonResponse(200, card100);
  if (url === "/errors/20/discard" && opts.method === "POST") {
    return jsonResponse(200, err20Discarded);
  }
  if (url.startsWith("/errors?")) {
    listErrorsCalls += 1;
    if (listErrorsCalls === 1) return jsonResponse(200, [err10, err20Draft]);
    return pendingReload.promise;
  }
  if (url === "/templates") return jsonResponse(200, []);
  if (url.startsWith("/sources?")) return jsonResponse(200, []);
  if (url.startsWith("/analytics/learning")) return jsonResponse(200, emptyAnalytics);
  return jsonResponse(404, { detail: `Unhandled ${url}` });
};

await import(APP_URL);
await flush();

navButtons.errors.click();
await flush();

// 1. Discard ERR-20 -> triggers pending GET /errors reload
const err20CardBefore = main.querySelector('.error-card[data-error-id="20"]');
const discardBtn = findButton(err20CardBefore, (b) => b.textContent.trim() === "Descartar");
discardBtn.click();
await flush(4);

// 2. While reload is pending, open Deck Inspector via Tarjeta #100 and click cached ERR-10
const cardLinkBtn = findButton(main, (b) => b.textContent.includes("Tarjeta #100"));
cardLinkBtn.click();
await flush(4);
const inspectorErrBtn = findButton(modalBody, (b) => b.textContent.trim() === "ERR-10");
inspectorErrBtn.click();
await flush(4);

const err10HighlightedBeforeReload = Boolean(
  main.querySelector('.error-card.is-highlighted[data-error-id="10"]')
);

// 3. Pending post-discard reload now resolves with ERR-20 marked discarded
pendingReload.resolve(jsonResponse(200, [err10, err20Discarded]));
await flush();

const cols = main.querySelectorAll(".kanban-col");
const draftCol = cols.find((c) => c.getAttribute("aria-label") === "Columna Pendiente");
const discardedCol = cols.find((c) => c.getAttribute("aria-label") === "Columna Descartado");
const err20InDraft = Boolean(draftCol?.querySelector('.error-card[data-error-id="20"]'));
const err20InDiscarded = Boolean(discardedCol?.querySelector('.error-card[data-error-id="20"]'));
const err20After = main.querySelector('.error-card[data-error-id="20"]');
const err20HasDraftActions = Boolean(
  err20After &&
    findButton(
      err20After,
      (b) => b.textContent.includes("Aprobar") || b.textContent.includes("Descartar")
    )
);
const err10StillHighlighted = Boolean(
  main.querySelector('.error-card.is-highlighted[data-error-id="10"]')
);

console.log(JSON.stringify({
  err10HighlightedBeforeReload,
  err20InDraft,
  err20InDiscarded,
  err20HasDraftActions,
  err10StillHighlighted,
}));
"""
    )
    assert result["err10HighlightedBeforeReload"] is True
    assert result["err20InDraft"] is False
    assert result["err20InDiscarded"] is True
    assert result["err20HasDraftActions"] is False
    assert result["err10StillHighlighted"] is True


def test_ui_capped_errors_reload_never_reinserts_deleted_highlighted_error():
    """Capped loadErrors reload (hasMore=true) must not resurrect a deleted highlighted error."""
    result = _run_ui_node_scenario(
        r"""
const deck = { id: "1", name: "Cloud", description: "" };
const card10 = {
  id: "100",
  deck_id: "1",
  front: "Explain VPC",
  back: "Isolated virtual network.",
  kind: "interview_phrase",
  error_id: "10",
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
  due_date: "2026-01-01",
};
const makeErr = (id, status = "draft", cardId = null) => ({
  id: String(id),
  attempted: `a-${id}`,
  corrected: `c-${id}`,
  rationale: `r-${id}`,
  status,
  card_id: cardId,
});

// 1,001 errors initially: deleting ERR-10 leaves 1,000 rows (10 full pages -> hasMore=true).
let err10Deleted = false;
const err10 = makeErr(10, "approved", "100");
const err20 = makeErr(20, "draft", null);
const filler = Array.from({ length: 999 }, (_, i) => makeErr(1000 + i, "draft", null));
const emptyAnalytics = { reviews: { recall: { denominator: 0 } }, practice: {} };

function currentErrorsPage(offset, limit) {
  const all = err10Deleted
    ? [{ ...err20, status: "discarded" }, ...filler]
    : [err10, err20, ...filler];
  return all.slice(offset, offset + limit);
}

globalThis.fetch = async (url, opts = {}) => {
  if (url === "/health") return jsonResponse(200, { status: "ok" });
  if (url.startsWith("/decks?")) return jsonResponse(200, [deck]);
  if (url.startsWith("/decks/1/due")) return jsonResponse(200, [card10]);
  if (url.startsWith("/cards?deck_id=1")) return jsonResponse(200, [card10]);
  if (url === "/cards/100") return jsonResponse(200, card10);
  if (url === "/errors/20/discard" && opts.method === "POST") {
    err10Deleted = true;
    return jsonResponse(200, { ...err20, status: "discarded" });
  }
  if (url.startsWith("/errors?")) {
    const qs = new URLSearchParams(url.split("?")[1] || "");
    const offset = Number(qs.get("offset") || "0");
    const limit = Number(qs.get("limit") || "100");
    return jsonResponse(200, currentErrorsPage(offset, limit));
  }
  if (url === "/templates") return jsonResponse(200, []);
  if (url.startsWith("/sources?")) return jsonResponse(200, []);
  if (url.startsWith("/analytics/learning")) return jsonResponse(200, emptyAnalytics);
  if (url.startsWith("/study/next")) {
    return jsonResponse(200, {
      card_id: "100",
      deck_id: "1",
      front: card10.front,
      kind: card10.kind,
      source_label: "error:10",
      error_id: "10",
      due_date: card10.due_date,
      repetitions: 0,
      interval_days: 0,
      ease_factor: 2.5,
    });
  }
  return jsonResponse(404, { detail: `Unhandled ${url}` });
};

await import(APP_URL);
await flush();

// Highlight ERR-10 via Focus Mode remediation button
navButtons.study.click();
await flush();
const focusErrBtn = findButton(main, (b) => b.textContent.includes("Remediación · ERR-10"));
focusErrBtn.click();
await flush();
const highlightedBefore = Boolean(
  main.querySelector('.error-card.is-highlighted[data-error-id="10"]')
);

// Trigger capped reload (10 full pages = 1,000 rows, hasMore=true) while ERR-10 is absent
const err20Card = main.querySelector('.error-card[data-error-id="20"]');
const discardBtn = findButton(err20Card, (b) => b.textContent.trim() === "Descartar");
discardBtn.click();
await flush(25);

console.log(JSON.stringify({
  highlightedBefore,
  err10PresentAfterCappedReload: Boolean(main.querySelector('.error-card[data-error-id="10"]')),
  anyHighlightedAfter: Boolean(main.querySelector(".error-card.is-highlighted")),
}));
"""
    )
    assert result["highlightedBefore"] is True
    assert result["err10PresentAfterCappedReload"] is False
    assert result["anyHighlightedAfter"] is False


def test_ui_inspect_linked_card_survives_concurrent_refresh_all_eviction():
    """Concurrent refreshAll returning capped decks must not prevent opening beyond-cap deck."""
    result = _run_ui_node_scenario(
        r"""
const initialDeck = { id: "1", name: "Deck 1", description: "" };
const extraDeck = {
  id: "1001",
  name: "Deck Beyond 1000 Cap",
  description: "Loaded via GET /decks/1001",
};
const card = {
  id: "50001",
  deck_id: "1001",
  front: "Explain TCP handshake",
  back: "SYN, SYN-ACK, ACK",
  kind: "interview_phrase",
  error_id: "10",
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
  due_date: "2026-01-01",
};
const errors = [
  {
    id: "10",
    attempted: "a",
    corrected: "b",
    rationale: "r",
    status: "approved",
    card_id: "50001",
  },
];
const pendingInitDecks = deferred();
const pendingExtraCards = deferred();
let deckListCalls = 0;
const emptyAnalytics = { reviews: { recall: { denominator: 0 } }, practice: {} };

globalThis.fetch = async (url) => {
  if (url === "/health") return jsonResponse(200, { status: "ok" });
  if (url.startsWith("/decks?")) {
    deckListCalls += 1;
    // Initial refreshAll stays pending until inspectLinkedCard is mid-flight
    return pendingInitDecks.promise;
  }
  if (url === "/decks/1001") return jsonResponse(200, extraDeck);
  if (url.startsWith("/decks/1/due")) return jsonResponse(200, []);
  if (url.startsWith("/cards?deck_id=1")) return jsonResponse(200, []);
  if (url.startsWith("/decks/1001/due")) return jsonResponse(200, [card]);
  if (url.startsWith("/cards?deck_id=1001")) return pendingExtraCards.promise;
  if (url === "/cards/50001") return jsonResponse(200, card);
  if (url.startsWith("/errors?")) return jsonResponse(200, errors);
  if (url === "/templates") return jsonResponse(200, []);
  if (url.startsWith("/sources?")) return jsonResponse(200, []);
  if (url.startsWith("/analytics/learning")) return jsonResponse(200, emptyAnalytics);
  return jsonResponse(404, { detail: `Unhandled ${url}` });
};

await import(APP_URL);
await flush(4);

// Navigate to Errors while initial refreshAll is still pending
navButtons.errors.click();
await flush(6);

// Click Tarjeta #50001 -> fetches GET /cards/50001 + GET /decks/1001, pauses on deck cards
const cardLinkBtn = findButton(main, (b) => b.textContent.includes("Tarjeta #50001"));
cardLinkBtn.click();
await flush(6);

// Concurrent refreshAll now completes with capped [initialDeck] (evicting deck 1001 if added early)
pendingInitDecks.resolve(jsonResponse(200, [initialDeck]));
await flush(8);

// Now deck 1001 cards finish loading -> Deck Inspector must still open for deck 1001
pendingExtraCards.resolve(jsonResponse(200, [card]));
await flush(8);

console.log(JSON.stringify({
  deckListCalls,
  modalOpen: !modalBackdrop.hidden,
  modalTitle: modalTitle.textContent,
  hasLinkedCard: Boolean(modalBody.querySelector('.card-preview-item[data-card-id="50001"]')),
}));
"""
    )
    assert result["deckListCalls"] == 1
    assert result["modalOpen"] is True
    assert result["modalTitle"] == "Deck Beyond 1000 Cap"
    assert result["hasLinkedCard"] is True
