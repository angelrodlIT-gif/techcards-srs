"""Tests for the main Cabina UI routes, static assets, security, and API study flow."""

import json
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
        "dataModeEpoch",
        "studyRequestSeq",
        "errorsRequestSeq",
        "study.reveal.card_id !== study.card.card_id",
    ):
        assert handler in app_js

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

class FakeNode {
  constructor() {
    this.parentNode = null;
    this.childNodes = [];
  }
  get children() {
    return this.childNodes.filter((c) => c instanceof FakeElement);
  }
  remove() {
    if (this.parentNode) {
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      this.parentNode = null;
    }
  }
}

class FakeTextNode extends FakeNode {
  constructor(text) {
    super();
    this.nodeType = 3;
    this._text = String(text);
  }
  get textContent() {
    return this._text;
  }
  set textContent(v) {
    this._text = String(v);
  }
}

class FakeClassList {
  constructor(el) {
    this._el = el;
  }
  _tokens() {
    return this._el._className ? this._el._className.trim().split(/\s+/).filter(Boolean) : [];
  }
  add(...names) {
    const set = new Set(this._tokens());
    names.forEach((n) => set.add(n));
    this._el._className = Array.from(set).join(" ");
  }
  remove(...names) {
    const set = new Set(this._tokens());
    names.forEach((n) => set.delete(n));
    this._el._className = Array.from(set).join(" ");
  }
  toggle(name, force) {
    const has = this.contains(name);
    const shouldAdd = force === undefined ? !has : Boolean(force);
    if (shouldAdd) this.add(name);
    else this.remove(name);
    return shouldAdd;
  }
  contains(name) {
    return this._tokens().includes(name);
  }
}

function camelToKebab(str) {
  return str.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

class FakeElement extends FakeNode {
  constructor(tagName) {
    super();
    this.nodeType = 1;
    this.tagName = String(tagName).toUpperCase();
    this._className = "";
    this.classList = new FakeClassList(this);
    this.attributes = new Map();
    this.listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.selected = false;
    this.readOnly = false;
    this.required = false;
    this.value = "";
    this.style = "";
    this.offsetParent = {};
    this.dataset = new Proxy(
      {},
      {
        get: (_, prop) => this.attributes.get(`data-${camelToKebab(String(prop))}`),
        set: (_, prop, val) => {
          this.attributes.set(`data-${camelToKebab(String(prop))}`, String(val));
          return true;
        },
        deleteProperty: (_, prop) => {
          this.attributes.delete(`data-${camelToKebab(String(prop))}`);
          return true;
        },
      }
    );
  }
  get id() {
    return this.attributes.get("id") || "";
  }
  set id(val) {
    this.attributes.set("id", String(val));
  }
  get className() {
    return this._className;
  }
  set className(val) {
    this._className = String(val || "");
  }
  get textContent() {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(val) {
    this.childNodes = [];
    if (val !== null && val !== undefined && String(val) !== "") {
      const t = new FakeTextNode(val);
      t.parentNode = this;
      this.childNodes.push(t);
    }
  }
  setAttribute(name, value) {
    const key = String(name);
    const val = String(value);
    if (key === "class") this._className = val;
    else this.attributes.set(key, val);
  }
  getAttribute(name) {
    const key = String(name);
    if (key === "class") return this._className;
    return this.attributes.has(key) ? this.attributes.get(key) : null;
  }
  removeAttribute(name) {
    this.attributes.delete(String(name));
  }
  append(...nodes) {
    for (const item of nodes) {
      if (item === null || item === undefined) continue;
      const node = item instanceof FakeNode ? item : new FakeTextNode(item);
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
    const key = String(type).toLowerCase();
    if (!this.listeners.has(key)) this.listeners.set(key, []);
    this.listeners.get(key).push(fn);
  }
  dispatchEvent(event) {
    const key = String(event.type).toLowerCase();
    event.target = event.target || this;
    event.currentTarget = this;
    for (const fn of this.listeners.get(key) || []) {
      fn(event);
    }
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent({
      type: "click",
      preventDefault() {},
      stopPropagation() {},
    });
  }
  focus() {
    globalThis.document.activeElement = this;
  }
  scrollIntoView() {}
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  matches(selector) {
    return selector
      .split(",")
      .map((s) => s.trim())
      .some((part) => matchSimpleSelector(this, part));
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child instanceof FakeElement) {
          if (child.matches(selector)) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function splitDescendantParts(sel) {
  const parts = [];
  let cur = "";
  let bracketDepth = 0;
  let quote = "";
  for (let i = 0; i < sel.length; i += 1) {
    const ch = sel[i];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "[") bracketDepth += 1;
    else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
    if (/\s/.test(ch) && bracketDepth === 0) {
      if (cur) {
        parts.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur) parts.push(cur);
  return parts;
}

function matchSimpleSelector(el, sel) {
  if (!sel) return false;
  const parts = splitDescendantParts(sel);
  if (parts.length > 1) {
    const last = parts[parts.length - 1];
    if (!matchSimpleSelector(el, last)) return false;
    let cur = el.parentNode;
    for (let i = parts.length - 2; i >= 0; i -= 1) {
      while (cur && (!(cur instanceof FakeElement) || !matchSimpleSelector(cur, parts[i]))) {
        cur = cur.parentNode;
      }
      if (!cur) return false;
      cur = cur.parentNode;
    }
    return true;
  }
  let rest = sel;
  const tagMatch = rest.match(/^[a-zA-Z0-9_-]+/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[0].toUpperCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  while (rest.length > 0) {
    if (rest.startsWith(".")) {
      const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
      if (!m || !el.classList.contains(m[1])) return false;
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith("#")) {
      const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
      if (!m || el.id !== m[1]) return false;
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith("[")) {
      const m = rest.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/);
      if (!m) return false;
      const attrVal = el.getAttribute(m[1]);
      if (m[2] === undefined) {
        if (attrVal === null) return false;
      } else if (attrVal !== m[2]) {
        return false;
      }
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith(":not(")) {
      const end = rest.indexOf(")");
      if (end < 0) return false;
      const inner = rest.slice(5, end);
      if (inner === "[disabled]" && el.disabled) return false;
      if (inner === '[tabindex="-1"]' && el.getAttribute("tabindex") === "-1") return false;
      rest = rest.slice(end + 1);
    } else {
      return false;
    }
  }
  return true;
}

export function createDomEnv() {
  const byId = new Map();
  const root = new FakeElement("html");
  const body = new FakeElement("body");
  root.append(body);

  function addEl(tag, id, attrs = {}, parent = body) {
    const el = new FakeElement(tag);
    if (id) {
      el.id = id;
      byId.set(id, el);
    }
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "hidden") el.hidden = Boolean(v);
      else el.setAttribute(k, v);
    }
    parent.append(el);
    return el;
  }

  const shell = addEl("div", "app-shell");
  for (const view of ["dashboard", "study", "create", "errors", "analytics"]) {
    addEl("button", "", { "data-view": view }, shell);
  }
  addEl("main", "main-content", {}, shell);
  addEl("span", "mobile-view-title", {}, shell);
  addEl("span", "api-status-label", {}, shell);
  addEl("span", "api-status-dot", {}, shell);
  addEl("span", "mobile-status-dot", {}, shell);
  addEl("span", "nav-badge-due", { hidden: true }, shell);
  addEl("span", "nav-badge-errors", { hidden: true }, shell);
  addEl("span", "mobile-badge-due", { hidden: true }, shell);
  addEl("input", "demo-mode-toggle", {}, shell);
  addEl("div", "demo-variant-bar", { hidden: true }, shell);
  addEl("div", "demo-banner", { hidden: true }, shell);
  addEl("strong", "demo-banner-title", {}, shell);
  addEl("span", "demo-banner-desc", {}, shell);
  addEl("button", "theme-toggle-btn", {}, shell);
  addEl("span", "theme-toggle-label", {}, shell);
  addEl("span", "theme-toggle-icon", {}, shell);
  addEl("span", "mobile-theme-icon", {}, shell);
  addEl("meta", "theme-color-meta", {}, root);
  addEl("kbd", "cmd-shortcut-hint", {}, shell);
  addEl("div", "toast-region", {}, body);
  const modalBackdrop = addEl("div", "modal-backdrop", { hidden: true }, body);
  const modalPanel = addEl("div", "modal-panel", {}, modalBackdrop);
  addEl("h2", "modal-title", {}, modalPanel);
  addEl("div", "modal-body", {}, modalPanel);
  addEl("button", "modal-close-btn", {}, modalPanel);
  const cmdBackdrop = addEl("div", "command-palette-backdrop", { hidden: true }, body);
  addEl("input", "cmd-input", {}, cmdBackdrop);
  addEl("div", "cmd-results", {}, cmdBackdrop);

  const docListeners = new Map();
  const doc = {
    documentElement: root,
    body,
    activeElement: null,
    hidden: false,
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_, tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeTextNode(text),
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    querySelector: (sel) => root.querySelector(sel),
    addEventListener: (type, fn) => {
      const key = String(type).toLowerCase();
      if (!docListeners.has(key)) docListeners.set(key, []);
      docListeners.get(key).push(fn);
    },
  };

  globalThis.Node = FakeNode;
  globalThis.document = doc;
  globalThis.window = {
    location: { href: "http://127.0.0.1:8000/ui/", search: "" },
    history: { replaceState() {} },
    matchMedia: () => ({ matches: true }),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { platform: "Linux", userAgent: "NodeTest" },
  });
  globalThis.localStorage = {
    _map: new Map(),
    getItem(k) { return this._map.has(k) ? this._map.get(k) : null; },
    setItem(k, v) { this._map.set(k, String(v)); },
  };
  return { doc, byId };
}

export function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return body === null || body === undefined ? "" : JSON.stringify(body);
    },
  };
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function flush(turns = 12) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
    await new Promise((r) => setImmediate(r));
  }
}

export function findButton(root, predicate) {
  return root.querySelectorAll("button").find(predicate) || null;
}

export async function bootApp(appPath) {
  await import(pathToFileURL(appPath).href);
  await flush();
}
"""


def _run_ui_node_test(scenario_js: str) -> dict:
    node_bin = shutil.which("node")
    assert node_bin is not None, "node is required to execute UI Cabina behavioral tests"
    app_js_path = (UI_DIR / "app.js").resolve()
    full_script = (
        _NODE_DOM_HARNESS + f"\nconst APP_JS_PATH = {json.dumps(str(app_js_path))};\n" + scenario_js
    )
    proc = subprocess.run(
        [node_bin, "--input-type=module", "-e", full_script],
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    assert proc.returncode == 0, (
        f"Node UI test failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
    )
    lines = [line for line in proc.stdout.strip().splitlines() if line.strip()]
    return json.loads(lines[-1]) if lines else {}


def test_ui_bidirectional_card_error_navigation():
    result = _run_ui_node_test(
        r"""
const { doc, byId } = createDomEnv();
const deck = { id: 1, name: "Cloud Interviews", description: "AWS & Networking" };
const card = {
  id: 101,
  deck_id: 1,
  front: "Correct: The server did not responded.",
  back: "The server did not respond.",
  kind: "interview_phrase",
  source_label: "error:10",
  accepted_answers: [],
  explanation: "Use base verb after did not.",
  error_id: 10,
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
  due_date: "2026-01-01",
};
const err = {
  id: 10,
  attempted: "The server did not responded.",
  corrected: "The server did not respond.",
  rationale: "Use base verb after did not.",
  status: "approved",
  card_id: 101,
};

globalThis.fetch = async (url) => {
  const path = String(url);
  if (path === "/health") return jsonResponse(200, { status: "ok" });
  if (path.startsWith("/decks?")) return jsonResponse(200, [deck]);
  if (path.startsWith("/decks/1/due")) return jsonResponse(200, [card]);
  if (path.startsWith("/cards?deck_id=1")) return jsonResponse(200, [card]);
  if (path.startsWith("/errors?")) return jsonResponse(200, [err]);
  if (path === "/templates") return jsonResponse(200, []);
  if (path.startsWith("/sources?")) return jsonResponse(200, []);
  if (path.startsWith("/analytics/learning")) {
    return jsonResponse(200, { reviews: { recall: { denominator: 0 } }, practice: {} });
  }
  if (path.startsWith("/study/next")) {
    return jsonResponse(200, {
      card_id: 101,
      deck_id: 1,
      front: card.front,
      kind: card.kind,
      source_label: card.source_label,
      error_id: 10,
      due_date: card.due_date,
      repetitions: 0,
      interval_days: 0,
      ease_factor: 2.5,
    });
  }
  throw new Error(`Unexpected fetch: ${path}`);
};

await bootApp(APP_JS_PATH);

// 1. Errors board -> Tarjeta #101 -> Deck Inspector with card 101 highlighted and ERR-10 link
doc.querySelector('[data-view="errors"]').click();
await flush();
const main = byId.get("main-content");
const modalBody = byId.get("modal-body");
const cardLinkBtn = findButton(main, (b) => b.textContent.includes("Tarjeta #101"));
if (!cardLinkBtn) throw new Error("Missing Tarjeta #101 link button on Errors board");
cardLinkBtn.click();
await flush();

const modalOpenAfterCardClick = !byId.get("modal-backdrop").hidden;
const modalTitle = byId.get("modal-title").textContent;
const highlightedCard = modalBody.querySelector(
  '.card-preview-item-highlighted[data-card-id="101"]'
);
const errLinkInInspector = findButton(modalBody, (b) => b.textContent.includes("ERR-10"));
if (!highlightedCard || !errLinkInInspector) {
  throw new Error("Expected highlighted card 101 and ERR-10 button inside deck inspector");
}

// 2. Deck Inspector -> click ERR-10 -> closes modal and highlights ERR-10 on Errors board
errLinkInInspector.click();
await flush();
const modalClosedAfterErrClick = byId.get("modal-backdrop").hidden;
const highlightedErrFromInspector = Boolean(
  byId.get("main-content").querySelector('.error-card-highlighted[data-error-id="10"]')
);

// 3. Focus Mode -> click Remediación · ERR-10 -> returns to Errors board with ERR-10 highlighted
doc.querySelector('[data-view="study"]').click();
await flush();
const studyErrLink = findButton(byId.get("main-content"), (b) => b.textContent.includes("ERR-10"));
if (!studyErrLink) throw new Error("Missing ERR-10 link in Focus Mode");
studyErrLink.click();
await flush();
const highlightedErrFromStudy = Boolean(
  byId.get("main-content").querySelector('.error-card-highlighted[data-error-id="10"]')
);

console.log(JSON.stringify({
  modalOpenAfterCardClick,
  modalTitle,
  modalClosedAfterErrClick,
  highlightedErrFromInspector,
  highlightedErrFromStudy,
}));
process.exit(0);
"""
    )
    assert result == {
        "modalOpenAfterCardClick": True,
        "modalTitle": "Cloud Interviews",
        "modalClosedAfterErrClick": True,
        "highlightedErrFromInspector": True,
        "highlightedErrFromStudy": True,
    }


def test_ui_inspect_linked_card_modal_replacement_race():
    result = _run_ui_node_test(
        r"""
const { doc, byId } = createDomEnv();
const deck = { id: 1, name: "Main Deck", description: "" };
const errApproved = {
  id: 10,
  attempted: "wrong 10",
  corrected: "right 10",
  rationale: "rule 10",
  status: "approved",
  card_id: 999,
};
const errDraft = {
  id: 20,
  attempted: "wrong 20",
  corrected: "right 20",
  rationale: "rule 20",
  status: "draft",
  card_id: null,
};
const card999Deferred = deferred();

globalThis.fetch = async (url) => {
  const path = String(url);
  if (path === "/health") return jsonResponse(200, { status: "ok" });
  if (path.startsWith("/decks?")) return jsonResponse(200, [deck]);
  if (path.startsWith("/decks/1/due")) return jsonResponse(200, []);
  if (path.startsWith("/cards?deck_id=1")) return jsonResponse(200, []);
  if (path.startsWith("/errors?")) return jsonResponse(200, [errApproved, errDraft]);
  if (path === "/templates") return jsonResponse(200, []);
  if (path.startsWith("/sources?")) return jsonResponse(200, []);
  if (path.startsWith("/analytics/learning")) {
    return jsonResponse(200, { reviews: { recall: { denominator: 0 } }, practice: {} });
  }
  if (path === "/cards/999") return card999Deferred.promise;
  throw new Error(`Unexpected fetch: ${path}`);
};

await bootApp(APP_JS_PATH);
doc.querySelector('[data-view="errors"]').click();
await flush();

// Start slow inspectLinkedCard(999)
findButton(byId.get("main-content"), (b) => b.textContent.includes("Tarjeta #999")).click();
await flush(3);

// User opens Edit modal for ERR-20 while GET /cards/999 is still pending
findButton(byId.get("main-content"), (b) => b.textContent.includes("Editar")).click();
await flush(3);
const titleBeforeResolve = byId.get("modal-title").textContent;

// Slow GET /cards/999 resolves — must NOT overwrite Editar ERR-20 modal
card999Deferred.resolve(jsonResponse(200, {
  id: 999,
  deck_id: 1,
  front: "Q",
  back: "A",
  kind: "interview_phrase",
  error_id: 10,
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
  due_date: "2026-01-01",
}));
await flush();

console.log(JSON.stringify({
  titleBeforeResolve,
  titleAfterResolve: byId.get("modal-title").textContent,
  modalOpen: !byId.get("modal-backdrop").hidden,
}));
process.exit(0);
"""
    )
    assert result == {
        "titleBeforeResolve": "Editar ERR-20",
        "titleAfterResolve": "Editar ERR-20",
        "modalOpen": True,
    }


def test_ui_inspect_linked_card_beyond_deck_pagination_cap():
    result = _run_ui_node_test(
        r"""
const { doc, byId } = createDomEnv();
const deck1 = { id: 1, name: "First Deck", description: "" };
const overflowDeck = { id: 1050, name: "Overflow Deck 1050", description: "Beyond 1000 cap" };
const overflowCard = {
  id: 999,
  deck_id: 1050,
  front: "Explain BGP",
  back: "Border Gateway Protocol",
  kind: "interview_phrase",
  error_id: 99,
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
  due_date: "2026-01-01",
};
const err99 = {
  id: 99,
  attempted: "BGP is internal",
  corrected: "BGP is external",
  rationale: "AS routing",
  status: "approved",
  card_id: 999,
};
let fetchedDeck1050 = false;

globalThis.fetch = async (url) => {
  const path = String(url);
  if (path === "/health") return jsonResponse(200, { status: "ok" });
  if (path.startsWith("/decks?")) return jsonResponse(200, [deck1]);
  if (path.startsWith("/decks/1/due")) return jsonResponse(200, []);
  if (path.startsWith("/cards?deck_id=1&")) return jsonResponse(200, []);
  if (path.startsWith("/errors?")) return jsonResponse(200, [err99]);
  if (path === "/templates") return jsonResponse(200, []);
  if (path.startsWith("/sources?")) return jsonResponse(200, []);
  if (path.startsWith("/analytics/learning")) {
    return jsonResponse(200, { reviews: { recall: { denominator: 0 } }, practice: {} });
  }
  if (path === "/cards/999") return jsonResponse(200, overflowCard);
  if (path === "/decks/1050") {
    fetchedDeck1050 = true;
    return jsonResponse(200, overflowDeck);
  }
  if (path.startsWith("/decks/1050/due")) return jsonResponse(200, [overflowCard]);
  if (path.startsWith("/cards?deck_id=1050")) return jsonResponse(200, [overflowCard]);
  throw new Error(`Unexpected fetch: ${path}`);
};

await bootApp(APP_JS_PATH);
doc.querySelector('[data-view="errors"]').click();
await flush();

findButton(byId.get("main-content"), (b) => b.textContent.includes("Tarjeta #999")).click();
await flush();

const errorToasts = byId.get("toast-region").querySelectorAll(".toast-error").length;
console.log(JSON.stringify({
  fetchedDeck1050,
  modalOpen: !byId.get("modal-backdrop").hidden,
  modalTitle: byId.get("modal-title").textContent,
  highlightedCardPresent: Boolean(
    byId.get("modal-body").querySelector('.card-preview-item-highlighted[data-card-id="999"]')
  ),
  errorToasts,
}));
process.exit(0);
"""
    )
    assert result == {
        "fetchedDeck1050": True,
        "modalOpen": True,
        "modalTitle": "Overflow Deck 1050",
        "highlightedCardPresent": True,
        "errorToasts": 0,
    }


def test_ui_focus_error_clears_stale_errors_error_after_fallback():
    result = _run_ui_node_test(
        r"""
const { doc, byId } = createDomEnv();
const deck = { id: 1, name: "Cloud Deck", description: "" };
const err42 = {
  id: 42,
  attempted: "depends of DNS",
  corrected: "depends on DNS",
  rationale: "Use 'depends on'.",
  status: "approved",
  card_id: 420,
};

globalThis.fetch = async (url) => {
  const path = String(url);
  if (path === "/health") return jsonResponse(200, { status: "ok" });
  if (path.startsWith("/decks?")) return jsonResponse(200, [deck]);
  if (path.startsWith("/decks/1/due")) return jsonResponse(200, []);
  if (path.startsWith("/cards?deck_id=1")) return jsonResponse(200, []);
  if (path.startsWith("/errors?")) return jsonResponse(500, { detail: "db timeout" });
  if (path === "/errors/42") return jsonResponse(200, err42);
  if (path === "/templates") return jsonResponse(200, []);
  if (path.startsWith("/sources?")) return jsonResponse(200, []);
  if (path.startsWith("/analytics/learning")) {
    return jsonResponse(200, { reviews: { recall: { denominator: 0 } }, practice: {} });
  }
  if (path.startsWith("/study/next")) {
    return jsonResponse(200, {
      card_id: 420,
      deck_id: 1,
      front: "Correct: depends of DNS",
      kind: "interview_phrase",
      source_label: "error:42",
      error_id: 42,
      due_date: "2026-01-01",
      repetitions: 0,
      interval_days: 0,
      ease_factor: 2.5,
    });
  }
  throw new Error(`Unexpected fetch: ${path}`);
};

await bootApp(APP_JS_PATH);

// Visit Errors view first so loadErrors() fails and sets state.errorsError
doc.querySelector('[data-view="errors"]').click();
await flush();
const hadErrorBoxBefore = Boolean(byId.get("main-content").querySelector(".inline-error-box"));

// Now jump from Focus Mode via ERR-42 -> GET /errors/42 succeeds and must clear errorsError
doc.querySelector('[data-view="study"]').click();
await flush();
findButton(byId.get("main-content"), (b) => b.textContent.includes("ERR-42")).click();
await flush();

const hasErrorBoxAfter = Boolean(byId.get("main-content").querySelector(".inline-error-box"));
const highlightedErr42 = Boolean(
  byId.get("main-content").querySelector('.error-card-highlighted[data-error-id="42"]')
);
const approvedCol = byId
  .get("main-content")
  .querySelector('section[aria-label="Columna Aprobado"]');

console.log(JSON.stringify({
  hadErrorBoxBefore,
  hasErrorBoxAfter,
  highlightedErr42,
  approvedColVisibleOnMobile: approvedCol?.getAttribute("data-mobile-hidden") === "false",
}));
process.exit(0);
"""
    )
    assert result == {
        "hadErrorBoxBefore": True,
        "hasErrorBoxAfter": False,
        "highlightedErr42": True,
        "approvedColVisibleOnMobile": True,
    }


def test_ui_cached_focus_error_preserves_pending_board_reload():
    result = _run_ui_node_test(
        r"""
const { doc, byId } = createDomEnv();
const deck = { id: 1, name: "Cloud Deck", description: "" };
const card101 = {
  id: 101,
  deck_id: 1,
  front: "Correct: wrong 10",
  back: "right 10",
  kind: "interview_phrase",
  error_id: 10,
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
  due_date: "2026-01-01",
};
const err10 = {
  id: 10,
  attempted: "wrong 10",
  corrected: "right 10",
  rationale: "rule 10",
  status: "approved",
  card_id: 101,
};
const err20Draft = {
  id: 20,
  attempted: "wrong 20",
  corrected: "right 20",
  rationale: "rule 20",
  status: "draft",
  card_id: null,
};
const err20Discarded = { ...err20Draft, status: "discarded" };

let errorsListCalls = 0;
const postDiscardReloadDeferred = deferred();

globalThis.fetch = async (url, opts = {}) => {
  const path = String(url);
  if (path === "/health") return jsonResponse(200, { status: "ok" });
  if (path.startsWith("/decks?")) return jsonResponse(200, [deck]);
  if (path.startsWith("/decks/1/due")) return jsonResponse(200, [card101]);
  if (path.startsWith("/cards?deck_id=1")) return jsonResponse(200, [card101]);
  if (path === "/templates") return jsonResponse(200, []);
  if (path.startsWith("/sources?")) return jsonResponse(200, []);
  if (path.startsWith("/analytics/learning")) {
    return jsonResponse(200, { reviews: { recall: { denominator: 0 } }, practice: {} });
  }
  if (path === "/errors/20/discard" && opts.method === "POST") {
    return jsonResponse(200, err20Discarded);
  }
  if (path.startsWith("/errors?")) {
    errorsListCalls += 1;
    if (errorsListCalls === 1) return jsonResponse(200, [err10, err20Draft]);
    return postDiscardReloadDeferred.promise;
  }
  throw new Error(`Unexpected fetch: ${path}`);
};

await bootApp(APP_JS_PATH);
doc.querySelector('[data-view="errors"]').click();
await flush();

// 1. Discard ERR-20 -> triggers pending board reload (errorsListCalls === 2)
findButton(byId.get("main-content"), (b) => b.textContent.trim() === "Descartar").click();
await flush(4);

// 2. While reload is pending, open Deck Inspector via Tarjeta #101, then follow cached link ERR-10
findButton(byId.get("main-content"), (b) => b.textContent.includes("Tarjeta #101")).click();
await flush(3);
findButton(byId.get("modal-body"), (b) => b.textContent.includes("ERR-10")).click();
await flush(3);

// 3. Pending post-discard reload completes with ERR-20 marked discarded
postDiscardReloadDeferred.resolve(jsonResponse(200, [err10, err20Discarded]));
await flush();

const mainEl = byId.get("main-content");
const draftCol = mainEl.querySelector('section[aria-label="Columna Pendiente"]');
const discardedCol = mainEl.querySelector('section[aria-label="Columna Descartado"]');
const err20InDraft = Boolean(draftCol?.querySelector('[data-error-id="20"]'));
const err20InDiscarded = Boolean(discardedCol?.querySelector('[data-error-id="20"]'));
const err10Highlighted = Boolean(
  byId.get("main-content").querySelector('.error-card-highlighted[data-error-id="10"]')
);

console.log(JSON.stringify({
  err20InDraft,
  err20InDiscarded,
  err10Highlighted,
}));
process.exit(0);
"""
    )
    assert result == {
        "err20InDraft": False,
        "err20InDiscarded": True,
        "err10Highlighted": True,
    }


def test_ui_capped_reload_preserves_beyond_cap_focused_error_without_resurrecting_deleted():
    result = _run_ui_node_test(
        r"""
const { doc, byId } = createDomEnv();
const deck = { id: 1, name: "Cloud Deck", description: "" };
const err20Draft = {
  id: 20,
  attempted: "wrong 20",
  corrected: "right 20",
  rationale: "rule 20",
  status: "draft",
  card_id: null,
};
const err20Discarded = { ...err20Draft, status: "discarded" };
const err1050 = {
  id: 1050,
  attempted: "wrong 1050 beyond cap",
  corrected: "right 1050 beyond cap",
  rationale: "rule 1050",
  status: "approved",
  card_id: 5050,
};

function makeCappedPage(offset, err20Item) {
  const items = [];
  for (let i = 0; i < 100; i += 1) {
    const id = offset + i + 1;
    if (id === 20) {
      items.push(err20Item);
    } else {
      items.push({
        id,
        attempted: `a-${id}`,
        corrected: `c-${id}`,
        rationale: `r-${id}`,
        status: "draft",
        card_id: null,
      });
    }
  }
  return items;
}

let listReloadRound = 0;
const postDiscardCappedReloadDeferred = deferred();
let postDeleteReloadCount = 0;

globalThis.fetch = async (url, opts = {}) => {
  const path = String(url);
  if (path === "/health") return jsonResponse(200, { status: "ok" });
  if (path.startsWith("/decks?")) return jsonResponse(200, [deck]);
  if (path.startsWith("/decks/1/due")) return jsonResponse(200, []);
  if (path.startsWith("/cards?deck_id=1")) return jsonResponse(200, []);
  if (path === "/templates") return jsonResponse(200, []);
  if (path.startsWith("/sources?")) return jsonResponse(200, []);
  if (path.startsWith("/analytics/learning")) {
    return jsonResponse(200, { reviews: { recall: { denominator: 0 } }, practice: {} });
  }
  if (path.startsWith("/study/next")) {
    return jsonResponse(200, {
      card_id: 5050,
      deck_id: 1,
      front: "Correct: wrong 1050 beyond cap",
      kind: "interview_phrase",
      source_label: "error:1050",
      error_id: 1050,
      due_date: "2026-01-01",
      repetitions: 0,
      interval_days: 0,
      ease_factor: 2.5,
    });
  }
  if (path === "/errors/20/discard" && opts.method === "POST") {
    return jsonResponse(200, err20Discarded);
  }
  if (path === "/errors/1050" && (!opts.method || opts.method === "GET")) {
    return jsonResponse(200, err1050);
  }
  if (path === "/errors/1050" && opts.method === "DELETE") {
    return jsonResponse(204, null);
  }
  if (path.startsWith("/errors?")) {
    const u = new URL(path, "http://127.0.0.1");
    const offset = Number(u.searchParams.get("offset") || "0");
    if (offset === 0) listReloadRound += 1;
    if (listReloadRound === 1) {
      return jsonResponse(200, makeCappedPage(offset, err20Draft));
    }
    if (listReloadRound === 2) {
      if (offset === 0) return postDiscardCappedReloadDeferred.promise;
      return jsonResponse(200, makeCappedPage(offset, err20Discarded));
    }
    if (offset === 0) postDeleteReloadCount += 1;
    return jsonResponse(200, makeCappedPage(offset, err20Discarded));
  }
  throw new Error(`Unexpected fetch: ${path}`);
};

await bootApp(APP_JS_PATH);
doc.querySelector('[data-view="errors"]').click();
await flush();

// 1. Discard ERR-20 -> triggers pending capped 1,000-row reload (listReloadRound === 2)
const err20Card = byId.get("main-content").querySelector('[data-error-id="20"]');
findButton(err20Card, (b) => b.textContent.trim() === "Descartar").click();
await flush(4);

// 2. While capped reload is pending, jump to Focus Mode and follow link to ERR-1050 (>1,000 cap)
doc.querySelector('[data-view="study"]').click();
await flush();
findButton(byId.get("main-content"), (b) => b.textContent.includes("ERR-1050")).click();
await flush();

const presentBeforeReloadCompletes = Boolean(
  byId.get("main-content").querySelector('.error-card-highlighted[data-error-id="1050"]')
);

// 3. Pending capped reload completes: updates ERR-20 and preserves/highlights ERR-1050
postDiscardCappedReloadDeferred.resolve(jsonResponse(200, makeCappedPage(0, err20Discarded)));
await flush(25);

const mainEl = byId.get("main-content");
const discardedCol = mainEl.querySelector('section[aria-label="Columna Descartado"]');
const err20UpdatedToDiscarded = Boolean(discardedCol?.querySelector('[data-error-id="20"]'));
const err1050PreservedAndHighlighted = Boolean(
  byId.get("main-content").querySelector('.error-card-highlighted[data-error-id="1050"]')
);

// 4. Delete ERR-1050 -> subsequent capped reload must NOT resurrect ERR-1050
const err1050Card = byId.get("main-content").querySelector('[data-error-id="1050"]');
findButton(err1050Card, (b) => b.textContent.includes("Eliminar")).click();
await flush(3);
findButton(byId.get("modal-body"), (b) => b.textContent.trim() === "Eliminar").click();
await flush(25);

const err1050AfterDeleteReload = Boolean(
  byId.get("main-content").querySelector('[data-error-id="1050"]')
);

console.log(JSON.stringify({
  presentBeforeReloadCompletes,
  err20UpdatedToDiscarded,
  err1050PreservedAndHighlighted,
  postDeleteReloadCount,
  err1050AfterDeleteReload,
}));
process.exit(0);
"""
    )
    assert result == {
        "presentBeforeReloadCompletes": True,
        "err20UpdatedToDiscarded": True,
        "err1050PreservedAndHighlighted": True,
        "postDeleteReloadCount": 1,
        "err1050AfterDeleteReload": False,
    }


def test_ui_slow_get_error_does_not_overwrite_newer_board_row():
    result = _run_ui_node_test(
        r"""
const { doc, byId } = createDomEnv();
const deck = { id: 1, name: "Cloud Deck", description: "" };
const err20Draft = {
  id: 20,
  attempted: "wrong 20",
  corrected: "right 20",
  rationale: "rule 20",
  status: "draft",
  card_id: null,
};
const err20Discarded = { ...err20Draft, status: "discarded" };
const err10Old = {
  id: 10,
  attempted: "depends of DNS",
  corrected: "old corrected text",
  rationale: "old rule",
  status: "approved",
  card_id: 101,
};
const err10New = {
  id: 10,
  attempted: "depends of DNS",
  corrected: "newer edited text",
  rationale: "newer rule",
  status: "approved",
  card_id: 101,
};

let errorsListCalls = 0;
const discardDeferred = deferred();
const getError10Deferred = deferred();

globalThis.fetch = async (url, opts = {}) => {
  const path = String(url);
  if (path === "/health") return jsonResponse(200, { status: "ok" });
  if (path.startsWith("/decks?")) return jsonResponse(200, [deck]);
  if (path.startsWith("/decks/1/due")) return jsonResponse(200, []);
  if (path.startsWith("/cards?deck_id=1")) return jsonResponse(200, []);
  if (path === "/templates") return jsonResponse(200, []);
  if (path.startsWith("/sources?")) return jsonResponse(200, []);
  if (path.startsWith("/analytics/learning")) {
    return jsonResponse(200, { reviews: { recall: { denominator: 0 } }, practice: {} });
  }
  if (path.startsWith("/study/next")) {
    return jsonResponse(200, {
      card_id: 101,
      deck_id: 1,
      front: "Correct: depends of DNS",
      kind: "interview_phrase",
      source_label: "error:10",
      error_id: 10,
      due_date: "2026-01-01",
      repetitions: 0,
      interval_days: 0,
      ease_factor: 2.5,
    });
  }
  if (path === "/errors/20/discard" && opts.method === "POST") {
    return discardDeferred.promise;
  }
  if (path === "/errors/10") {
    return getError10Deferred.promise;
  }
  if (path.startsWith("/errors?")) {
    errorsListCalls += 1;
    if (errorsListCalls === 1) return jsonResponse(200, [err20Draft]);
    return jsonResponse(200, [err20Discarded, err10New]);
  }
  throw new Error(`Unexpected fetch: ${path}`);
};

await bootApp(APP_JS_PATH);
doc.querySelector('[data-view="errors"]').click();
await flush();

// 1. Start discarding ERR-20 (POST /errors/20/discard stays in flight)
findButton(byId.get("main-content"), (b) => b.textContent.trim() === "Descartar").click();
await flush(3);

// 2. Jump to Study and click ERR-10 -> starts slow GET /errors/10 (not in cached board yet)
doc.querySelector('[data-view="study"]').click();
await flush();
findButton(byId.get("main-content"), (b) => b.textContent.includes("ERR-10")).click();
await flush(3);

// 3. Discard finishes; newer loadErrors() returns err10New while GET /errors/10 is in flight
discardDeferred.resolve(jsonResponse(200, err20Discarded));
await flush();

// 4. Slow GET /errors/10 resolves with stale err10Old -> must NOT overwrite err10New
getError10Deferred.resolve(jsonResponse(200, err10Old));
await flush();

const err10Card = byId
  .get("main-content")
  .querySelector('.error-card-highlighted[data-error-id="10"]');
const cardText = err10Card?.textContent || "";

console.log(JSON.stringify({
  highlighted: Boolean(err10Card),
  hasNewText: cardText.includes("newer edited text"),
  hasOldText: cardText.includes("old corrected text"),
}));
process.exit(0);
"""
    )
    assert result == {
        "highlighted": True,
        "hasNewText": True,
        "hasOldText": False,
    }


def test_ui_failed_background_reload_preserves_freshly_focused_cached_error():
    result = _run_ui_node_test(
        r"""
const { doc, byId } = createDomEnv();
const deck = { id: 1, name: "Cloud Deck", description: "" };
const card101 = {
  id: 101,
  deck_id: 1,
  front: "Correct: wrong 10",
  back: "right 10",
  kind: "interview_phrase",
  error_id: 10,
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
  due_date: "2026-01-01",
};
const err10 = {
  id: 10,
  attempted: "wrong 10",
  corrected: "right 10",
  rationale: "rule 10",
  status: "approved",
  card_id: 101,
};
const err20Draft = {
  id: 20,
  attempted: "wrong 20",
  corrected: "right 20",
  rationale: "rule 20",
  status: "draft",
  card_id: null,
};
const err20Discarded = { ...err20Draft, status: "discarded" };

let errorsListCalls = 0;
const postDiscardReloadDeferred = deferred();

globalThis.fetch = async (url, opts = {}) => {
  const path = String(url);
  if (path === "/health") return jsonResponse(200, { status: "ok" });
  if (path.startsWith("/decks?")) return jsonResponse(200, [deck]);
  if (path.startsWith("/decks/1/due")) return jsonResponse(200, [card101]);
  if (path.startsWith("/cards?deck_id=1")) return jsonResponse(200, [card101]);
  if (path === "/templates") return jsonResponse(200, []);
  if (path.startsWith("/sources?")) return jsonResponse(200, []);
  if (path.startsWith("/analytics/learning")) {
    return jsonResponse(200, { reviews: { recall: { denominator: 0 } }, practice: {} });
  }
  if (path === "/errors/20/discard" && opts.method === "POST") {
    return jsonResponse(200, err20Discarded);
  }
  if (path.startsWith("/errors?")) {
    errorsListCalls += 1;
    if (errorsListCalls === 1) return jsonResponse(200, [err10, err20Draft]);
    return postDiscardReloadDeferred.promise;
  }
  throw new Error(`Unexpected fetch: ${path}`);
};

await bootApp(APP_JS_PATH);
doc.querySelector('[data-view="errors"]').click();
await flush();

// 1. Discard ERR-20 -> triggers pending background loadErrors()
findButton(byId.get("main-content"), (b) => b.textContent.trim() === "Descartar").click();
await flush(4);

// 2. While reload is pending, open Deck Inspector and follow cached link to ERR-10
findButton(byId.get("main-content"), (b) => b.textContent.includes("Tarjeta #101")).click();
await flush(3);
findButton(byId.get("modal-body"), (b) => b.textContent.includes("ERR-10")).click();
await flush(3);

// 3. Pending background loadErrors() fails -> must NOT hide board or focused ERR-10
postDiscardReloadDeferred.resolve(jsonResponse(500, { detail: "db timeout" }));
await flush();

const hasErrorBox = Boolean(byId.get("main-content").querySelector(".inline-error-box"));
const err10Highlighted = Boolean(
  byId.get("main-content").querySelector('.error-card-highlighted[data-error-id="10"]')
);
const errorToasts = byId.get("toast-region").querySelectorAll(".toast-error").length;

console.log(JSON.stringify({
  hasErrorBox,
  err10Highlighted,
  errorToasts,
}));
process.exit(0);
"""
    )
    assert result == {
        "hasErrorBox": False,
        "err10Highlighted": True,
        "errorToasts": 1,
    }


def test_ui_inspect_linked_card_does_not_resurrect_deleted_card():
    result = _run_ui_node_test(
        r"""
const { doc, byId } = createDomEnv();
const deck = { id: 1, name: "Cloud Deck", description: "" };
const err10 = {
  id: 10,
  attempted: "wrong 10",
  corrected: "right 10",
  rationale: "rule 10",
  status: "approved",
  card_id: 999,
};
const deletedCard999 = {
  id: 999,
  deck_id: 1,
  front: "Deleted card front",
  back: "Deleted card back",
  kind: "interview_phrase",
  error_id: 10,
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
  due_date: "2026-01-01",
};

globalThis.fetch = async (url) => {
  const path = String(url);
  if (path === "/health") return jsonResponse(200, { status: "ok" });
  if (path.startsWith("/decks?")) return jsonResponse(200, [deck]);
  if (path.startsWith("/decks/1/due")) return jsonResponse(200, []);
  if (path.startsWith("/cards?deck_id=1")) return jsonResponse(200, []);
  if (path.startsWith("/errors?")) return jsonResponse(200, [err10]);
  if (path === "/templates") return jsonResponse(200, []);
  if (path.startsWith("/sources?")) return jsonResponse(200, []);
  if (path.startsWith("/analytics/learning")) {
    return jsonResponse(200, { reviews: { recall: { denominator: 0 } }, practice: {} });
  }
  if (path === "/cards/999") return jsonResponse(200, deletedCard999);
  throw new Error(`Unexpected fetch: ${path}`);
};

await bootApp(APP_JS_PATH);
doc.querySelector('[data-view="errors"]').click();
await flush();

// Click Tarjeta #999: GET /cards/999 succeeds, then complete GET /cards?deck_id=1 returns []
findButton(byId.get("main-content"), (b) => b.textContent.includes("Tarjeta #999")).click();
await flush();

const modalHidden = byId.get("modal-backdrop").hidden;
const errorToastText = Array.from(byId.get("toast-region").querySelectorAll(".toast-error"))
  .map((el) => el.textContent)
  .join(" | ");

// Open Cloud Deck from Dashboard to confirm card 999 was NOT resurrected into state.deckStats
doc.querySelector('[data-view="dashboard"]').click();
await flush();
const inspectBtn = findButton(byId.get("main-content"), (b) =>
  b.textContent.trim() === "Tarjetas"
);
if (!inspectBtn) throw new Error("Missing Tarjetas button on Dashboard");
inspectBtn.click();
await flush();
const card999Resurrected = Boolean(byId.get("modal-body").querySelector('[data-card-id="999"]'));

console.log(JSON.stringify({
  modalHidden,
  hasMissingToast: errorToastText.includes("La tarjeta #999 ya no existe."),
  card999Resurrected,
}));
process.exit(0);
"""
    )
    assert result == {
        "modalHidden": True,
        "hasMissingToast": True,
        "card999Resurrected": False,
    }
