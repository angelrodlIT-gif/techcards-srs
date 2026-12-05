"""Tests for the main Cabina UI routes, static assets, security, and API study flow."""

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
    for client_fn in ("updateDeck", "updateCard", "updateSource", "updateError", "studyAudio"):
        assert client_fn in api_js

    app_js = client.get("/ui/app.js").text
    for handler in (
        "openEditDeckModal",
        "openEditCardModal",
        "openEditSourceModal",
        "openEditErrorModal",
        "dataModeEpoch",
        "studyRequestSeq",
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


def test_ui_issue_16_acceptance_criteria_end_to_end(client):
    """Verify Issue #16's 4 acceptance criteria and bidirectional link-back contracts."""
    # 1. Templates: truthful STAR templates + VPC/subnetting/DNS/TCP handshake with follow-ups
    templates_res = client.get("/templates")
    assert templates_res.status_code == 200
    templates = templates_res.json()
    by_id = {tpl["id"]: tpl for tpl in templates}

    star_templates = [tpl for tpl in templates if tpl["category"] == "star"]
    assert len(star_templates) >= 1
    assert any("real" in tpl["front"].lower() for tpl in star_templates)

    for net_id in ("net-vpc", "net-subnetting", "net-dns", "net-tcp-handshake"):
        assert net_id in by_id
        assert len(by_id[net_id]["follow_up_questions"]) >= 1

    # 2. Deck + template cards + recall/reveal/grade/next loop
    deck = client.post(
        "/decks", json={"name": "Interview Prep", "description": "STAR & Net"}
    ).json()
    deck_id = deck["id"]

    star_card = client.post(
        f"/templates/{star_templates[0]['id']}/cards", json={"deck_id": deck_id}
    )
    assert star_card.status_code == 201
    net_card = client.post("/templates/net-tcp-handshake/cards", json={"deck_id": deck_id})
    assert net_card.status_code == 201

    first_due = client.get("/study/next", params={"deck_id": deck_id})
    assert first_due.status_code == 200
    first_id = first_due.json()["card_id"]
    assert client.post(f"/study/{first_id}/reveal").status_code == 200
    assert client.post(f"/study/{first_id}/grade", json={"quality": 4}).status_code == 201

    second_due = client.get("/study/next", params={"deck_id": deck_id})
    assert second_due.status_code == 200
    assert second_due.json()["card_id"] != first_id

    # 3. Error capture -> conversion into remediation card -> bidirectional ERR-<id> <-> Card #<id>
    err_res = client.post(
        "/errors",
        json={
            "attempted": "The server did not responded in Monday.",
            "corrected": "The server did not respond on Monday.",
            "rationale": "Use base verb after 'did not' and 'on' before days.",
        },
    )
    assert err_res.status_code == 201
    err_id = err_res.json()["id"]

    approved = client.post(f"/errors/{err_id}/approve", json={"deck_id": deck_id})
    assert approved.status_code == 201
    card_id = approved.json()["card"]["id"]
    assert approved.json()["error"]["card_id"] == card_id
    assert approved.json()["card"]["error_id"] == err_id

    # Confirm single-resource GET contracts used by focusError & inspectLinkedCard
    card_get = client.get(f"/cards/{card_id}")
    assert card_get.status_code == 200
    assert card_get.json()["error_id"] == err_id

    err_get = client.get(f"/errors/{err_id}")
    assert err_get.status_code == 200
    assert err_get.json()["card_id"] == card_id

    deck_get = client.get(f"/decks/{deck_id}")
    assert deck_get.status_code == 200
    assert deck_get.json()["id"] == deck_id

    # 4. Verify UI assets wire bidirectional links and concurrency guards
    api_js = client.get("/ui/api.js").text
    for fn in ("getDeck", "getCard", "getError"):
        assert fn in api_js

    views_js = client.get("/ui/views.js").text
    assert "actions.focusError(" in views_js
    assert "actions.inspectLinkedCard(" in views_js

    app_js = client.get("/ui/app.js").text
    for symbol in (
        "focusError",
        "inspectLinkedCard",
        "applyErrorsList",
        "revalidatePinnedError",
        "errorsListApplySeq",
        "pinnedRevalidateSeq",
        "beyondCapCardIds",
    ):
        assert symbol in app_js


NODE_DOM_HARNESS = r"""
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

class FakeClassList {
  constructor(el) {
    this.el = el;
    this.set = new Set();
  }
  _syncFromAttr(str) {
    this.set = new Set(String(str || "").split(/\s+/).filter(Boolean));
  }
  _syncToAttr() {
    this.el._attrs.set("class", Array.from(this.set).join(" "));
  }
  add(...names) {
    names.forEach((n) => this.set.add(n));
    this._syncToAttr();
  }
  remove(...names) {
    names.forEach((n) => this.set.delete(n));
    this._syncToAttr();
  }
  toggle(name, force) {
    const next = force !== undefined ? Boolean(force) : !this.set.has(name);
    if (next) this.set.add(name);
    else this.set.delete(name);
    this._syncToAttr();
    return next;
  }
  contains(name) {
    return this.set.has(name);
  }
}

class FakeNode {
  constructor(nodeType, text = "") {
    this.nodeType = nodeType;
    this._text = text;
    this.parentNode = null;
    this.childNodes = [];
  }
  get textContent() {
    if (this.nodeType === 3) return this._text;
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(val) {
    const s = val === null || val === undefined ? "" : String(val);
    if (this.nodeType === 3) {
      this._text = s;
    } else {
      this.childNodes = s ? [new FakeNode(3, s)] : [];
      if (this.childNodes[0]) this.childNodes[0].parentNode = this;
    }
  }
}

function camelToKebab(str) {
  return str.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function kebabToCamel(str) {
  return str.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

class FakeElement extends FakeNode {
  constructor(tagName) {
    super(1);
    this.tagName = String(tagName).toUpperCase();
    this._attrs = new Map();
    this._listeners = new Map();
    this.classList = new FakeClassList(this);
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.selected = false;
    this.value = "";
    this.style = "";
    this.offsetParent = {};
    this.scrolledIntoView = false;
    this.dataset = new Proxy(
      {},
      {
        get: (_, prop) => this._attrs.get(`data-${camelToKebab(String(prop))}`),
        set: (_, prop, val) => {
          this._attrs.set(`data-${camelToKebab(String(prop))}`, String(val));
          return true;
        },
        deleteProperty: (_, prop) => {
          this._attrs.delete(`data-${camelToKebab(String(prop))}`);
          return true;
        },
      }
    );
  }
  get id() {
    return this._attrs.get("id") || "";
  }
  set id(val) {
    this._attrs.set("id", String(val));
  }
  get className() {
    return this._attrs.get("class") || "";
  }
  set className(val) {
    this._attrs.set("class", String(val));
    this.classList._syncFromAttr(val);
  }
  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }
  setAttribute(name, val) {
    const key = String(name);
    const str = String(val);
    this._attrs.set(key, str);
    if (key === "class") this.classList._syncFromAttr(str);
    if (key === "hidden") this.hidden = true;
  }
  getAttribute(name) {
    const key = String(name);
    if (key === "class") return this.className;
    return this._attrs.has(key) ? this._attrs.get(key) : null;
  }
  removeAttribute(name) {
    this._attrs.delete(String(name));
    if (name === "hidden") this.hidden = false;
  }
  append(...nodes) {
    for (const item of nodes) {
      if (item === null || item === undefined) continue;
      const node = item instanceof FakeNode ? item : new FakeNode(3, String(item));
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }
  replaceChildren(...nodes) {
    this.childNodes = [];
    this.append(...nodes);
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
  contains(target) {
    if (target === this) return true;
    for (const c of this.childNodes) {
      if (c === target) return true;
      if (c instanceof FakeElement && c.contains(target)) return true;
    }
    return false;
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  dispatchEvent(evt) {
    evt.target = evt.target || this;
    evt.currentTarget = this;
    evt.preventDefault = evt.preventDefault || (() => {});
    evt.stopPropagation = evt.stopPropagation || (() => {});
    const list = this._listeners.get(evt.type) || [];
    for (const fn of list) fn(evt);
  }
  click() {
    this.dispatchEvent({ type: "click" });
  }
  focus() {
    document.activeElement = this;
  }
  scrollIntoView() {
    this.scrolledIntoView = true;
  }
  _matchesSingle(sel) {
    const s = sel.trim();
    if (!s) return false;
    if (s.startsWith("#")) return this.id === s.slice(1);
    if (s.startsWith(".")) return this.classList.contains(s.slice(1));
    const attrEq = /^\[([^=\]]+)="([^"]*)"\]$/.exec(s);
    if (attrEq) return this.getAttribute(attrEq[1]) === attrEq[2];
    const attrHas = /^\[([^=\]]+)\]$/.exec(s);
    if (attrHas) return this.getAttribute(attrHas[1]) !== null;
    return this.tagName === s.toUpperCase();
  }
  _matches(selector) {
    for (const group of selector.split(",")) {
      const parts = group.trim().match(/(?:#[^.[\s]+|\.[^.[\s]+|\[[^\]]+\]|^[a-zA-Z0-9_-]+)/g);
      if (parts && parts.length > 0 && parts.every((p) => this._matchesSingle(p))) {
        return true;
      }
    }
    return false;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const c of node.childNodes) {
        if (c instanceof FakeElement) {
          if (c._matches(selector)) out.push(c);
          walk(c);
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

const rootDoc = new FakeElement("html");
rootDoc.dataset.theme = "dark";
const bodyEl = new FakeElement("body");
rootDoc.append(bodyEl);

const idMap = new Map();
function makeEl(tag, id, attrs = {}) {
  const el = new FakeElement(tag);
  if (id) {
    el.id = id;
    idMap.set(id, el);
  }
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "hidden") el.hidden = Boolean(v);
    else if (k === "dataset") {
      for (const [dk, dv] of Object.entries(v)) el.dataset[dk] = dv;
    } else {
      el.setAttribute(k, v);
    }
  }
  bodyEl.append(el);
  return el;
}

makeEl("div", "app-shell");
makeEl("main", "main-content");
makeEl("span", "mobile-view-title");
makeEl("span", "api-status-label");
makeEl("span", "api-status-dot");
makeEl("span", "mobile-status-dot");
makeEl("span", "nav-badge-due", { hidden: true });
makeEl("span", "nav-badge-errors", { hidden: true });
makeEl("span", "mobile-badge-due", { hidden: true });
makeEl("input", "demo-mode-toggle");
makeEl("div", "demo-variant-bar", { hidden: true });
makeEl("div", "demo-banner", { hidden: true });
makeEl("strong", "demo-banner-title");
makeEl("span", "demo-banner-desc");
makeEl("button", "theme-toggle-btn");
makeEl("span", "theme-toggle-label");
makeEl("span", "theme-toggle-icon");
makeEl("span", "mobile-theme-icon");
makeEl("meta", "theme-color-meta");
makeEl("kbd", "cmd-shortcut-hint");
makeEl("div", "toast-region");
const modalBackdrop = makeEl("div", "modal-backdrop", { hidden: true });
const modalPanel = makeEl("div", "modal-panel");
makeEl("h2", "modal-title");
makeEl("div", "modal-body");
makeEl("button", "modal-close-btn");
modalBackdrop.append(modalPanel);
const cmdBackdrop = makeEl("div", "command-palette-backdrop", { hidden: true });
makeEl("input", "cmd-input");
makeEl("div", "cmd-results");
for (const view of ["dashboard", "study", "create", "errors", "analytics"]) {
  makeEl("button", `nav-${view}`, { dataset: { view } });
}

const docListeners = new Map();
globalThis.Node = FakeNode;
globalThis.document = {
  documentElement: rootDoc,
  body: bodyEl,
  hidden: false,
  activeElement: null,
  getElementById: (id) => idMap.get(id) || null,
  createElement: (tag) => new FakeElement(tag),
  createElementNS: (_, tag) => new FakeElement(tag),
  createTextNode: (text) => new FakeNode(3, text),
  querySelector: (sel) => rootDoc.querySelector(sel),
  querySelectorAll: (sel) => rootDoc.querySelectorAll(sel),
  addEventListener: (type, fn) => {
    if (!docListeners.has(type)) docListeners.set(type, []);
    docListeners.get(type).push(fn);
  },
};
globalThis.window = {
  location: { href: "http://127.0.0.1:8000/ui/", search: "" },
  history: { replaceState() {} },
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  matchMedia: () => ({ matches: true }),
};
Object.defineProperty(globalThis, "navigator", {
  value: { platform: "Linux", userAgent: "NodeTest" },
  configurable: true,
});
const storage = new Map();
globalThis.localStorage = {
  getItem: (k) => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => storage.set(k, String(v)),
};
globalThis.URL.createObjectURL = () => "blob:test";
globalThis.URL.revokeObjectURL = () => {};

function jsonRes(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return status === 204 ? "" : JSON.stringify(data);
    },
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(ticks = 12) {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
}

function findButtonByText(root, text) {
  return root.querySelectorAll("button").find((b) => b.textContent.trim().includes(text)) || null;
}

const APP_URL = pathToFileURL("__APP_JS_PATH__").href;
"""


def _run_ui_node_script(scenario_js: str) -> None:
    node_bin = shutil.which("node")
    assert node_bin is not None, "Node.js must be installed to run UI controller tests"
    script = (
        NODE_DOM_HARNESS.replace("__APP_JS_PATH__", str(UI_DIR / "app.js")) + "\n" + scenario_js
    )
    proc = subprocess.run(
        [node_bin, "--input-type=module", "-e", script],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert proc.returncode == 0, (
        f"Node UI test failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
    )


def test_ui_node_bidirectional_linkback_and_90_deck_cap():
    """#16 + #90.2: ERR-<id> <-> Tarjeta #<id> links work, including beyond-cap deck fetch."""
    _run_ui_node_script(
        r"""
const deck1 = { id: 1, name: "Deck 1", description: "" };
const deckBeyondCap = { id: 1500, name: "Deck 1500 (beyond cap)", description: "" };
const card50 = {
  id: 50,
  deck_id: 1500,
  front: "Correct: depends of DNS",
  back: "depends on DNS",
  kind: "interview_phrase",
  source_label: "error:7",
  accepted_answers: [],
  explanation: "Use depends on",
  error_id: 7,
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
  due_date: "2026-01-01",
};
const err7 = {
  id: 7,
  attempted: "depends of DNS",
  corrected: "depends on DNS",
  rationale: "Preposition",
  status: "approved",
  card_id: 50,
};

let fetchedDeck1500 = 0;
globalThis.fetch = async (path, opts = {}) => {
  if (path === "/health") return jsonRes({ status: "ok" });
  if (path.startsWith("/decks?offset=0")) return jsonRes([deck1]);
  if (path.startsWith("/decks/1/due")) return jsonRes([]);
  if (path.startsWith("/cards?deck_id=1")) return jsonRes([]);
  if (path.startsWith("/errors?offset=0")) return jsonRes([err7]);
  if (path === "/templates") return jsonRes([]);
  if (path.startsWith("/sources?")) return jsonRes([]);
  if (path.startsWith("/analytics/learning")) {
    return jsonRes({ reviews: { recall: { numerator: 0, denominator: 0 } } });
  }
  if (path === "/cards/50") return jsonRes(card50);
  if (path === "/decks/1500") {
    fetchedDeck1500 += 1;
    return jsonRes(deckBeyondCap);
  }
  return jsonRes({ detail: `Unexpected ${path}` }, 404);
};

await import(APP_URL);
await flush();

// Navigate to Errors view and click Tarjeta #50 (card in beyond-cap deck 1500)
document.getElementById("nav-errors").click();
await flush();

const main = document.getElementById("main-content");
const cardBtn = findButtonByText(main, "Tarjeta #50");
assert.ok(cardBtn, "Expected clickable Tarjeta #50 button on error card");
cardBtn.click();
await flush();

assert.equal(fetchedDeck1500, 1, "Should fetch GET /decks/1500 for beyond-cap deck");
assert.equal(
  document.getElementById("modal-backdrop").hidden,
  false,
  "Edit card modal should open"
);
assert.equal(document.getElementById("modal-title").textContent, "Editar tarjeta #50");

// Click ERR-7 inside edit card modal to jump back to Errors board and highlight ERR-7
const modalBody = document.getElementById("modal-body");
const errBackBtn = findButtonByText(modalBody, "ERR-7");
assert.ok(errBackBtn, "Expected ERR-7 link button inside edit card modal");
errBackBtn.click();
await flush();

assert.equal(
  document.getElementById("modal-backdrop").hidden,
  true,
  "Modal should close on focusError"
);
const focusedCard = main.querySelector('[data-error-id="7"]');
assert.ok(focusedCard, "ERR-7 card should be rendered");
assert.equal(focusedCard.getAttribute("data-focused"), "true", "ERR-7 should be highlighted");
"""
    )


def test_ui_node_90_modal_replacement_and_view_change_race():
    """#90.1: Slow inspectLinkedCard never replaces a newer modal or overrides a view change."""
    _run_ui_node_script(
        r"""
const deck1 = { id: 1, name: "Deck 1", description: "" };
const errDraft = {
  id: 10,
  attempted: "did not responded",
  corrected: "did not respond",
  rationale: "Base verb",
  status: "draft",
  card_id: null,
};
const errApproved = {
  id: 11,
  attempted: "depends of",
  corrected: "depends on",
  rationale: "Preposition",
  status: "approved",
  card_id: 99,
};
const card99 = {
  id: 99,
  deck_id: 1,
  front: "Correct: depends of",
  back: "depends on",
  kind: "interview_phrase",
  error_id: 11,
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
  due_date: "2026-01-01",
};

let cardDeferred = deferred();
globalThis.fetch = async (path, opts = {}) => {
  if (path === "/health") return jsonRes({ status: "ok" });
  if (path.startsWith("/decks?offset=0")) return jsonRes([deck1]);
  if (path.startsWith("/decks/1/due")) return jsonRes([]);
  if (path.startsWith("/cards?deck_id=1")) return jsonRes([]);
  if (path.startsWith("/errors?offset=0")) return jsonRes([errDraft, errApproved]);
  if (path === "/templates") return jsonRes([]);
  if (path.startsWith("/sources?")) return jsonRes([]);
  if (path.startsWith("/analytics/learning")) {
    return jsonRes({ reviews: { recall: { numerator: 0, denominator: 0 } } });
  }
  if (path === "/cards/99") return cardDeferred.promise;
  return jsonRes({ detail: `Unexpected ${path}` }, 404);
};

await import(APP_URL);
await flush();

document.getElementById("nav-errors").click();
await flush();
const main = document.getElementById("main-content");

// Part A: Start inspectLinkedCard(99), then open Edit Error modal before GET /cards/99 resolves
findButtonByText(main, "Tarjeta #99").click();
await flush(3);
findButtonByText(main, "Editar").click();
await flush(3);
assert.equal(document.getElementById("modal-title").textContent, "Editar ERR-10");

cardDeferred.resolve(jsonRes(card99));
await flush();
assert.equal(
  document.getElementById("modal-title").textContent,
  "Editar ERR-10",
  "Slow inspectLinkedCard must not replace newer open modal"
);

// Close edit error modal
document.getElementById("modal-close-btn").click();
await flush();
assert.equal(document.getElementById("modal-backdrop").hidden, true);

// Part B: Start inspectLinkedCard(99), navigate away to dashboard before GET /cards/99 resolves
cardDeferred = deferred();
findButtonByText(main, "Tarjeta #99").click();
await flush(3);
document.getElementById("nav-dashboard").click();
await flush(3);

cardDeferred.resolve(jsonRes(card99));
await flush();
assert.equal(
  document.getElementById("modal-backdrop").hidden,
  true,
  "Slow inspectLinkedCard must not open modal after view changed"
);
"""
    )


def test_ui_node_90_stale_errors_error_cleared_after_get_error_fallback():
    """#90.3: Stale errorsError is cleared when GET /errors/{id} succeeds in focusError."""
    _run_ui_node_script(
        r"""
const deck1 = { id: 1, name: "Deck 1", description: "" };
const studyCard = {
  card_id: 201,
  deck_id: 1,
  front: "Correct: I am agree",
  kind: "interview_phrase",
  source_label: "error:42",
  error_id: 42,
  due_date: "2026-01-01",
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
};
const err42 = {
  id: 42,
  attempted: "I am agree",
  corrected: "I agree",
  rationale: "No auxiliary am",
  status: "approved",
  card_id: 201,
};

globalThis.fetch = async (path, opts = {}) => {
  if (path === "/health") return jsonRes({ status: "ok" });
  if (path.startsWith("/decks?offset=0")) return jsonRes([deck1]);
  if (path.startsWith("/decks/1/due")) return jsonRes([]);
  if (path.startsWith("/cards?deck_id=1")) return jsonRes([]);
  if (path.startsWith("/errors?")) return jsonRes({ detail: "Temporary DB error" }, 500);
  if (path === "/errors/42") return jsonRes(err42);
  if (path.startsWith("/study/next")) return jsonRes(studyCard);
  if (path === "/templates") return jsonRes([]);
  if (path.startsWith("/sources?")) return jsonRes([]);
  if (path.startsWith("/analytics/learning")) {
    return jsonRes({ reviews: { recall: { numerator: 0, denominator: 0 } } });
  }
  return jsonRes({ detail: `Unexpected ${path}` }, 404);
};

await import(APP_URL);
await flush();

// Open study view and click ERR-42 chip
document.getElementById("nav-study").click();
await flush();
const main = document.getElementById("main-content");
const errBtn = findButtonByText(main, "ERR-42");
assert.ok(errBtn, "Expected ERR-42 button in study view");
errBtn.click();
await flush();

assert.equal(
  main.querySelector(".inline-error-box"),
  null,
  "Stale errorsError banner must be cleared"
);
const focused = main.querySelector('[data-error-id="42"]');
assert.ok(focused, "ERR-42 should be rendered after GET /errors/42 fallback");
assert.equal(focused.getAttribute("data-focused"), "true");
const approvedTab = findButtonByText(main, "Aprobado");
assert.equal(
  approvedTab.getAttribute("aria-selected"),
  "true",
  "Mobile column should switch to approved"
);
"""
    )


def test_ui_node_92_cached_focus_preserves_inflight_post_mutation_reload():
    """#92: Synchronous cached focusError never drops an in-flight post-mutation loadErrors()."""
    _run_ui_node_script(
        r"""
const deck1 = { id: 1, name: "Deck 1", description: "" };
const err1 = {
  id: 1,
  attempted: "Error one",
  corrected: "Fixed one",
  rationale: "Rule 1",
  status: "draft",
  card_id: null,
};
const err2 = {
  id: 2,
  attempted: "Error two",
  corrected: "Fixed two",
  rationale: "Rule 2",
  status: "approved",
  card_id: 20,
};
const card20 = {
  id: 20,
  deck_id: 1,
  front: "Correct: Error two",
  back: "Fixed two",
  kind: "interview_phrase",
  error_id: 2,
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
  due_date: "2026-01-01",
};

let errorsCallCount = 0;
const postDiscardReload = deferred();

globalThis.fetch = async (path, opts = {}) => {
  if (path === "/health") return jsonRes({ status: "ok" });
  if (path.startsWith("/decks?offset=0")) return jsonRes([deck1]);
  if (path.startsWith("/decks/1/due")) return jsonRes([card20]);
  if (path.startsWith("/cards?deck_id=1")) return jsonRes([card20]);
  if (path.startsWith("/errors?offset=0")) {
    errorsCallCount += 1;
    if (errorsCallCount === 1) return jsonRes([err1, err2]);
    return postDiscardReload.promise;
  }
  if (path === "/errors/1/discard" && opts.method === "POST") {
    return jsonRes({ ...err1, status: "discarded" });
  }
  if (path === "/templates") return jsonRes([]);
  if (path.startsWith("/sources?")) return jsonRes([]);
  if (path.startsWith("/analytics/learning")) {
    return jsonRes({ reviews: { recall: { numerator: 0, denominator: 0 } } });
  }
  return jsonRes({ detail: `Unexpected ${path}` }, 404);
};

await import(APP_URL);
await flush();

document.getElementById("nav-errors").click();
await flush();
const main = document.getElementById("main-content");

// Discard err1 -> triggers post-mutation loadErrors() (pending)
findButtonByText(main, "Descartar").click();
await flush(5);
assert.equal(errorsCallCount, 2, "Post-mutation loadErrors() should be in-flight");

// Open Tarjeta #20 modal and click ERR-2 (synchronous cached focusError hit!)
findButtonByText(main, "Tarjeta #20").click();
await flush(3);
findButtonByText(document.getElementById("modal-body"), "ERR-2").click();
await flush(3);

// Now resolve the post-mutation loadErrors() with fresh server state (including a new err3)
const err3 = {
  id: 3,
  attempted: "Fresh from post-mutation reload",
  corrected: "Fresh corrected",
  rationale: "Rule 3",
  status: "draft",
  card_id: null,
};
postDiscardReload.resolve(jsonRes([{ ...err1, status: "discarded" }, err2, err3]));
await flush();

assert.ok(
  main.querySelector('[data-error-id="3"]'),
  "In-flight post-mutation loadErrors() must apply even after synchronous cached focusError"
);
assert.equal(
  main.querySelector('[data-error-id="2"]').getAttribute("data-focused"),
  "true",
  "Focused error should remain highlighted"
);
"""
    )


def test_ui_node_94_capped_reload_preserves_pinned_and_never_resurrects_deleted():
    """#94: Capped loadErrors preserves beyond-cap focused error and drops deleted ones."""
    _run_ui_node_script(
        r"""
const deck1 = { id: 1, name: "Deck 1", description: "" };
const studyCard = {
  card_id: 1500,
  deck_id: 1,
  front: "Beyond cap card",
  kind: "interview_phrase",
  error_id: 1500,
  due_date: "2026-01-01",
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
};
const err1500 = {
  id: 1500,
  attempted: "Beyond cap error",
  corrected: "Beyond cap corrected",
  rationale: "Beyond cap rationale",
  status: "approved",
  card_id: 1500,
};

function makePage(offset) {
  return Array.from({ length: 100 }, (_, i) => ({
    id: offset + i + 1,
    attempted: `Err ${offset + i + 1}`,
    corrected: `Fix ${offset + i + 1}`,
    rationale: "R",
    status: "draft",
    card_id: null,
  }));
}

let deleted1500 = false;
globalThis.fetch = async (path, opts = {}) => {
  if (path === "/health") return jsonRes({ status: "ok" });
  if (path.startsWith("/decks?offset=0")) return jsonRes([deck1]);
  if (path.startsWith("/decks/1/due")) return jsonRes([]);
  if (path.startsWith("/cards?deck_id=1")) return jsonRes([]);
  if (path.startsWith("/errors?offset=")) {
    const m = /offset=(\d+)/.exec(path);
    return jsonRes(makePage(Number(m[1])));
  }
  if (path === "/errors/1500" && (!opts.method || opts.method === "GET")) {
    return deleted1500 ? jsonRes({ detail: "Not found" }, 404) : jsonRes(err1500);
  }
  if (path.startsWith("/errors/1500") && opts.method === "DELETE") {
    deleted1500 = true;
    return jsonRes(null, 204);
  }
  if (path.startsWith("/study/next")) return jsonRes(studyCard);
  if (path === "/templates") return jsonRes([]);
  if (path.startsWith("/sources?")) return jsonRes([]);
  if (path.startsWith("/analytics/learning")) {
    return jsonRes({ reviews: { recall: { numerator: 0, denominator: 0 } } });
  }
  return jsonRes({ detail: `Unexpected ${path}` }, 404);
};

await import(APP_URL);
await flush();

// Focus ERR-1500 from study view (beyond 1,000-row cap)
document.getElementById("nav-study").click();
await flush();
const main = document.getElementById("main-content");
findButtonByText(main, "ERR-1500").click();
await flush();

assert.ok(main.querySelector('[data-error-id="1500"]'), "ERR-1500 should be rendered");
assert.equal(main.querySelector('[data-error-id="1500"]').getAttribute("data-focused"), "true");

// Trigger a capped reload via Discard on ERR-1 (which triggers loadErrors with hasMore=true)
const err1Card = main.querySelector('[data-error-id="1"]');
assert.ok(err1Card);
// Trigger refreshAll via dashboard Actualizar or delete ERR-1500
// First test capped reload via refreshAll (still keeps ERR-1500 alive & highlighted!)
const origFetch = globalThis.fetch;
globalThis.fetch = async (path, opts = {}) => {
  if (path === "/errors/1/discard" && opts.method === "POST") {
    return jsonRes({
      id: 1, attempted: "Err 1", corrected: "Fix 1", rationale: "R",
      status: "discarded", card_id: null,
    });
  }
  return origFetch(path, opts);
};
findButtonByText(err1Card, "Descartar").click();
await flush(30);

const preserved = main.querySelector('[data-error-id="1500"]');
assert.ok(preserved, "Capped loadErrors() must preserve beyond-cap pinned ERR-1500");
assert.equal(preserved.getAttribute("data-focused"), "true", "ERR-1500 must remain highlighted");

// Now delete ERR-1500 -> subsequent capped reload must NEVER resurrect it
findButtonByText(preserved, "Eliminar").click();
await flush(3);
const confirmDeleteBtn = findButtonByText(document.getElementById("modal-body"), "Eliminar");
confirmDeleteBtn.click();
await flush(30);

assert.equal(
  main.querySelector('[data-error-id="1500"]'),
  null,
  "Deleted error must never be resurrected on a capped reload"
);
"""
    )


def test_ui_node_96_inflight_list_apply_blocks_stale_focus_error_overwrite():
    """#96: Any list application completing while api.getError is pending blocks stale overwrite."""
    _run_ui_node_script(
        r"""
const deck1 = { id: 1, name: "Deck 1", description: "" };
const studyCard = {
  card_id: 77,
  deck_id: 1,
  front: "Prompt 77",
  kind: "interview_phrase",
  error_id: 77,
  due_date: "2026-01-01",
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
};

const inflightErrorsList = deferred();
const slowSingleError = deferred();
let errorsListCalls = 0;

globalThis.fetch = async (path, opts = {}) => {
  if (path === "/health") return jsonRes({ status: "ok" });
  if (path.startsWith("/decks?offset=0")) return jsonRes([deck1]);
  if (path.startsWith("/decks/1/due")) return jsonRes([]);
  if (path.startsWith("/cards?deck_id=1")) return jsonRes([]);
  if (path.startsWith("/errors?offset=0")) {
    errorsListCalls += 1;
    if (errorsListCalls === 1) {
      return jsonRes([
        {
          id: 1,
          attempted: "Old 1",
          corrected: "Fix 1",
          rationale: "R",
          status: "draft",
          card_id: null,
        },
      ]);
    }
    return inflightErrorsList.promise;
  }
  if (path === "/errors/1/discard" && opts.method === "POST") {
    return jsonRes({
      id: 1,
      attempted: "Old 1",
      corrected: "Fix 1",
      rationale: "R",
      status: "discarded",
      card_id: null,
    });
  }
  if (path === "/errors/77") return slowSingleError.promise;
  if (path.startsWith("/study/next")) return jsonRes(studyCard);
  if (path === "/templates") return jsonRes([]);
  if (path.startsWith("/sources?")) return jsonRes([]);
  if (path.startsWith("/analytics/learning")) {
    return jsonRes({ reviews: { recall: { numerator: 0, denominator: 0 } } });
  }
  return jsonRes({ detail: `Unexpected ${path}` }, 404);
};

await import(APP_URL);
await flush();

// Start an in-flight board reload by discarding ERR-1
document.getElementById("nav-errors").click();
await flush(5);
const main = document.getElementById("main-content");
findButtonByText(main.querySelector('[data-error-id="1"]'), "Descartar").click();
await flush(5);

// While inflightErrorsList is still in-flight, go to study and click ERR-77
document.getElementById("nav-study").click();
await flush(5);
findButtonByText(main, "ERR-77").click();
await flush(5);

// Now the already-in-flight list resolves FIRST with newer text for ERR-77
inflightErrorsList.resolve(
  jsonRes([
    {
      id: 77,
      attempted: "Fresh from board list",
      corrected: "Fresh corrected",
      rationale: "Fresh rationale",
      status: "approved",
      card_id: 77,
    },
  ])
);
await flush();

// Now the slow GET /errors/77 resolves with stale text
slowSingleError.resolve(
  jsonRes({
    id: 77,
    attempted: "Stale single fetch",
    corrected: "Stale corrected",
    rationale: "Stale rationale",
    status: "draft",
    card_id: null,
  })
);
await flush();

const card77 = main.querySelector('[data-error-id="77"]');
assert.ok(card77, "ERR-77 should be rendered");
assert.ok(
  card77.textContent.includes("Fresh from board list"),
  `Expected newer board text to win, got: ${card77.textContent}`
);
assert.ok(
  !card77.textContent.includes("Stale single fetch"),
  "Slow GET /errors/77 must not overwrite newer row from applied list"
);
assert.equal(card77.getAttribute("data-focused"), "true");
"""
    )


def test_ui_node_112_delayed_revalidate_pinned_error_race():
    """#112.1: Delayed revalidatePinnedError never overwrites a newer applyErrorsList row."""
    _run_ui_node_script(
        r"""
const deck1 = { id: 1, name: "Deck 1", description: "" };
const studyCard = {
  card_id: 1500,
  deck_id: 1,
  front: "Beyond cap",
  kind: "interview_phrase",
  error_id: 1500,
  due_date: "2026-01-01",
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
};
const err1500Initial = {
  id: 1500,
  attempted: "Initial beyond cap",
  corrected: "Initial corrected",
  rationale: "R",
  status: "approved",
  card_id: 1500,
};

function makePage(offset) {
  return Array.from({ length: 100 }, (_, i) => ({
    id: offset + i + 1,
    attempted: `Err ${offset + i + 1}`,
    corrected: `Fix ${offset + i + 1}`,
    rationale: "R",
    status: "draft",
    card_id: null,
  }));
}

let listBatch = 0;
let getError1500Calls = 0;
const delayedRevalidate = deferred();

globalThis.fetch = async (path, opts = {}) => {
  if (path === "/health") return jsonRes({ status: "ok" });
  if (path.startsWith("/decks?offset=0")) return jsonRes([deck1]);
  if (path.startsWith("/decks/1/due")) return jsonRes([]);
  if (path.startsWith("/cards?deck_id=1")) return jsonRes([]);
  if (path.startsWith("/errors?offset=")) {
    const m = /offset=(\d+)/.exec(path);
    const offset = Number(m[1]);
    if (offset === 0) listBatch += 1;
    // Batch 1 & 2 are capped (1000 items without 1500); batch 3 has updated ERR-1500.
    if (listBatch <= 2) return jsonRes(makePage(offset));
    return jsonRes([
      {
        id: 1500,
        attempted: "Updated by list #3",
        corrected: "Fresh list corrected",
        rationale: "Fresh list rationale",
        status: "approved",
        card_id: 1500,
      },
    ]);
  }
  if (path === "/errors/1500") {
    getError1500Calls += 1;
    if (getError1500Calls === 1) return jsonRes(err1500Initial);
    return delayedRevalidate.promise;
  }
  if (path === "/errors/1/discard" && opts.method === "POST") {
    return jsonRes({
      id: 1, attempted: "Err 1", corrected: "Fix 1", rationale: "R",
      status: "discarded", card_id: null,
    });
  }
  if (path === "/errors/2/discard" && opts.method === "POST") {
    return jsonRes({
      id: 2, attempted: "Err 2", corrected: "Fix 2", rationale: "R",
      status: "discarded", card_id: null,
    });
  }
  if (path.startsWith("/study/next")) return jsonRes(studyCard);
  if (path === "/templates") return jsonRes([]);
  if (path.startsWith("/sources?")) return jsonRes([]);
  if (path.startsWith("/analytics/learning")) {
    return jsonRes({ reviews: { recall: { numerator: 0, denominator: 0 } } });
  }
  return jsonRes({ detail: `Unexpected ${path}` }, 404);
};

await import(APP_URL);
await flush(25);

// Pin ERR-1500 beyond cap
document.getElementById("nav-study").click();
await flush();
const main = document.getElementById("main-content");
findButtonByText(main, "ERR-1500").click();
await flush();
assert.equal(getError1500Calls, 1);

// Discard ERR-1 -> triggers capped reload (batch 2) -> starts delayed revalidatePinnedError(1500)
findButtonByText(main.querySelector('[data-error-id="1"]'), "Descartar").click();
await flush(30);
assert.equal(getError1500Calls, 2, "Capped reload should start revalidatePinnedError(1500)");

// While revalidatePinnedError(1500) is pending, discard ERR-2 to trigger batch 3
findButtonByText(main.querySelector('[data-error-id="2"]'), "Descartar").click();
await flush(20);
assert.ok(
  main.querySelector('[data-error-id="1500"]').textContent.includes("Updated by list #3"),
  "Batch 3 should update ERR-1500"
);

// Now resolve the delayed revalidatePinnedError(1500) with stale text
delayedRevalidate.resolve(
  jsonRes({
    id: 1500,
    attempted: "Stale revalidation",
    corrected: "Stale corrected",
    rationale: "Stale",
    status: "approved",
    card_id: 1500,
  })
);
await flush();

const finalCard = main.querySelector('[data-error-id="1500"]');
assert.ok(finalCard.textContent.includes("Updated by list #3"));
assert.ok(
  !finalCard.textContent.includes("Stale revalidation"),
  "Delayed revalidatePinnedError must not overwrite row updated by newer applyErrorsList"
);
"""
    )


def test_ui_node_112_beyond_cap_card_revalidates_and_drops_on_404():
    """#112.2: Reopening a beyond-cap card revalidates via GET /cards/{id} and drops on 404."""
    _run_ui_node_script(
        r"""
const deck1 = { id: 1, name: "Deck 1", description: "" };
const deckBeyond = { id: 999, name: "Deck 999", description: "" };
const card9999 = {
  id: 9999,
  deck_id: 999,
  front: "Beyond cap card 9999",
  back: "Answer 9999",
  kind: "interview_phrase",
  error_id: 88,
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
  due_date: "2026-01-01",
};
const err88 = {
  id: 88,
  attempted: "Bad phrase",
  corrected: "Good phrase",
  rationale: "Rule",
  status: "approved",
  card_id: 9999,
};

let cardDeleted = false;
let getCardCalls = 0;

globalThis.fetch = async (path, opts = {}) => {
  if (path === "/health") return jsonRes({ status: "ok" });
  if (path.startsWith("/decks?offset=0")) return jsonRes([deck1]);
  if (path.startsWith("/decks/1/due")) return jsonRes([]);
  if (path.startsWith("/cards?deck_id=1")) return jsonRes([]);
  if (path.startsWith("/errors?offset=0")) return jsonRes([err88]);
  if (path === "/cards/9999") {
    getCardCalls += 1;
    return cardDeleted ? jsonRes({ detail: "Card not found" }, 404) : jsonRes(card9999);
  }
  if (path === "/decks/999") return jsonRes(deckBeyond);
  if (path === "/templates") return jsonRes([]);
  if (path.startsWith("/sources?")) return jsonRes([]);
  if (path.startsWith("/analytics/learning")) {
    return jsonRes({ reviews: { recall: { numerator: 0, denominator: 0 } } });
  }
  return jsonRes({ detail: `Unexpected ${path}` }, 404);
};

await import(APP_URL);
await flush();

document.getElementById("nav-errors").click();
await flush();
const main = document.getElementById("main-content");

// First open: fetches beyond-cap card 9999 + deck 999, opens modal
findButtonByText(main, "Tarjeta #9999").click();
await flush();
assert.equal(getCardCalls, 1);
assert.equal(document.getElementById("modal-backdrop").hidden, false);
assert.equal(document.getElementById("modal-title").textContent, "Editar tarjeta #9999");

// Close modal, then delete card 9999 on the server
document.getElementById("modal-close-btn").click();
await flush();
assert.equal(document.getElementById("modal-backdrop").hidden, true);
cardDeleted = true;

// Second open: revalidate via GET /cards/9999 -> 404 -> drop & toast, no modal
findButtonByText(main, "Tarjeta #9999").click();
await flush();
assert.equal(getCardCalls, 2, "Reopening beyond-cap card must revalidate via GET /cards/9999");
assert.equal(
  document.getElementById("modal-backdrop").hidden,
  true,
  "Deleted card modal must not open"
);
const toastText = document.getElementById("toast-region").textContent;
assert.ok(toastText.includes("404"), `Expected 404 error toast, got: ${toastText}`);

// Verify card 9999 was dropped from deckStats by opening Deck 999 inspector on dashboard
document.getElementById("nav-dashboard").click();
await flush();
const tiles = main.querySelectorAll(".deck-tile");
const deck999Tile = tiles.find((t) => t.textContent.includes("Deck 999"));
assert.ok(deck999Tile, "Deck 999 tile should be present");
findButtonByText(deck999Tile, "Tarjetas").click();
await flush();
assert.ok(
  !document.getElementById("modal-body").textContent.includes("Beyond cap card 9999"),
  "Deleted beyond-cap card must be dropped from deckStats"
);
"""
    )


def test_ui_node_113_capped_reload_does_not_swallow_valid_linkback():
    """#113.1: A capped post-mutation reload omitting ERR-1500 must not swallow GET /errors/1500."""
    _run_ui_node_script(
        r"""
const deck1 = { id: 1, name: "Deck 1", description: "" };
const studyCard = {
  card_id: 1500,
  deck_id: 1,
  front: "Beyond cap card",
  kind: "interview_phrase",
  error_id: 1500,
  due_date: "2026-01-01",
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
};

function makePage(offset) {
  return Array.from({ length: 100 }, (_, i) => ({
    id: offset + i + 1,
    attempted: `Err ${offset + i + 1}`,
    corrected: `Fix ${offset + i + 1}`,
    rationale: "R",
    status: "draft",
    card_id: null,
  }));
}

let listBatch = 0;
const cappedReloadFirstPage = deferred();
const slowGetError1500 = deferred();

globalThis.fetch = async (path, opts = {}) => {
  if (path === "/health") return jsonRes({ status: "ok" });
  if (path.startsWith("/decks?offset=0")) return jsonRes([deck1]);
  if (path.startsWith("/decks/1/due")) return jsonRes([]);
  if (path.startsWith("/cards?deck_id=1")) return jsonRes([]);
  if (path.startsWith("/errors?offset=")) {
    const m = /offset=(\d+)/.exec(path);
    const offset = Number(m[1]);
    if (offset === 0) {
      listBatch += 1;
      if (listBatch === 2) return cappedReloadFirstPage.promise;
    }
    return jsonRes(makePage(offset));
  }
  if (path === "/errors/1/discard" && opts.method === "POST") {
    return jsonRes({
      id: 1,
      attempted: "Err 1",
      corrected: "Fix 1",
      rationale: "R",
      status: "discarded",
      card_id: null,
    });
  }
  if (path === "/errors/1500") return slowGetError1500.promise;
  if (path.startsWith("/study/next")) return jsonRes(studyCard);
  if (path === "/templates") return jsonRes([]);
  if (path.startsWith("/sources?")) return jsonRes([]);
  if (path.startsWith("/analytics/learning")) {
    return jsonRes({ reviews: { recall: { numerator: 0, denominator: 0 } } });
  }
  return jsonRes({ detail: `Unexpected ${path}` }, 404);
};

await import(APP_URL);
await flush(25);

// Trigger a post-mutation reload (batch 2) that stays pending
document.getElementById("nav-errors").click();
await flush(5);
const main = document.getElementById("main-content");
findButtonByText(main.querySelector('[data-error-id="1"]'), "Descartar").click();
await flush(5);

// Navigate to study and click ERR-1500 while batch 2 reload is still pending
document.getElementById("nav-study").click();
await flush(5);
findButtonByText(main, "ERR-1500").click();
await flush(5);

// Capped reload finishes BEFORE GET /errors/1500 returns (hasMore=true, omits 1500)
cappedReloadFirstPage.resolve(jsonRes(makePage(0)));
await flush(25);

// Now GET /errors/1500 resolves
slowGetError1500.resolve(
  jsonRes({
    id: 1500,
    attempted: "Beyond cap attempted",
    corrected: "Beyond cap corrected",
    rationale: "R",
    status: "approved",
    card_id: 1500,
  })
);
await flush();

const card1500 = main.querySelector('[data-error-id="1500"]');
assert.ok(card1500, "ERR-1500 must be rendered after capped reload omitted it");
assert.equal(card1500.getAttribute("data-focused"), "true");
assert.ok(card1500.textContent.includes("Beyond cap attempted"));
"""
    )


def test_ui_node_113_cached_focus_supersedes_inflight_get_error():
    """#113.2: Focusing a cached error must supersede an older in-flight GET /errors/{id}."""
    _run_ui_node_script(
        r"""
const deck1 = { id: 1, name: "Deck 1", description: "" };
const card10 = {
  id: 10,
  deck_id: 1,
  front: "Cached card 10",
  back: "Answer 10",
  kind: "interview_phrase",
  error_id: 1,
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
  due_date: "2099-01-01",
};
const err1 = {
  id: 1,
  attempted: "Cached ERR-1",
  corrected: "Fix 1",
  rationale: "R",
  status: "approved",
  card_id: 10,
};
const studyCard = {
  card_id: 1500,
  deck_id: 1,
  front: "Uncached card 1500",
  kind: "interview_phrase",
  error_id: 1500,
  due_date: "2026-01-01",
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
};

const slowGetError1500 = deferred();

globalThis.fetch = async (path, opts = {}) => {
  if (path === "/health") return jsonRes({ status: "ok" });
  if (path.startsWith("/decks?offset=0")) return jsonRes([deck1]);
  if (path.startsWith("/decks/1/due")) return jsonRes([]);
  if (path.startsWith("/cards?deck_id=1")) return jsonRes([card10]);
  if (path.startsWith("/errors?offset=0")) return jsonRes([err1]);
  if (path === "/errors/1500") return slowGetError1500.promise;
  if (path.startsWith("/study/next")) return jsonRes(studyCard);
  if (path === "/templates") return jsonRes([]);
  if (path.startsWith("/sources?")) return jsonRes([]);
  if (path.startsWith("/analytics/learning")) {
    return jsonRes({ reviews: { recall: { numerator: 0, denominator: 0 } } });
  }
  return jsonRes({ detail: `Unexpected ${path}` }, 404);
};

await import(APP_URL);
await flush();

// Start async focusError(1500) from Study view
document.getElementById("nav-study").click();
await flush();
const main = document.getElementById("main-content");
findButtonByText(main, "ERR-1500").click();
await flush(5);

// While GET /errors/1500 is in-flight, open cached Tarjeta #10 from ERR-1 and focus cached ERR-1
findButtonByText(main.querySelector('[data-error-id="1"]'), "Tarjeta #10").click();
await flush(5);
const modalBody = document.getElementById("modal-body");
findButtonByText(modalBody, "ERR-1").click();
await flush(5);

assert.equal(
  main.querySelector('[data-error-id="1"]').getAttribute("data-focused"),
  "true",
  "Cached ERR-1 should be focused"
);

// Now the older GET /errors/1500 resolves
slowGetError1500.resolve(
  jsonRes({
    id: 1500,
    attempted: "Late ERR-1500",
    corrected: "Fix 1500",
    rationale: "R",
    status: "approved",
    card_id: 1500,
  })
);
await flush();

assert.equal(
  main.querySelector('[data-error-id="1"]').getAttribute("data-focused"),
  "true",
  "Older GET /errors/1500 must not steal focus from cached ERR-1"
);
assert.equal(
  main.querySelector('[data-error-id="1500"]'),
  null,
  "Superseded GET /errors/1500 must not inject ERR-1500"
);
"""
    )


def test_ui_node_113_delayed_revalidate_cannot_undo_discard():
    """#113.3: Delayed revalidatePinnedError must not revert a discarded pinned draft."""
    _run_ui_node_script(
        r"""
const deck1 = { id: 1, name: "Deck 1", description: "" };
const studyCard = {
  card_id: 1500,
  deck_id: 1,
  front: "Beyond cap",
  kind: "interview_phrase",
  error_id: 1500,
  due_date: "2026-01-01",
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
};
const err1500Draft = {
  id: 1500,
  attempted: "Draft beyond cap",
  corrected: "Corrected",
  rationale: "R",
  status: "draft",
  card_id: null,
};

function makePage(offset) {
  return Array.from({ length: 100 }, (_, i) => ({
    id: offset + i + 1,
    attempted: `Err ${offset + i + 1}`,
    corrected: `Fix ${offset + i + 1}`,
    rationale: "R",
    status: "draft",
    card_id: null,
  }));
}

let listBatch = 0;
let getError1500Calls = 0;
const delayedRevalidate = deferred();
const postDiscardList = deferred();

globalThis.fetch = async (path, opts = {}) => {
  if (path === "/health") return jsonRes({ status: "ok" });
  if (path.startsWith("/decks?offset=0")) return jsonRes([deck1]);
  if (path.startsWith("/decks/1/due")) return jsonRes([]);
  if (path.startsWith("/cards?deck_id=1")) return jsonRes([]);
  if (path.startsWith("/errors?offset=")) {
    const m = /offset=(\d+)/.exec(path);
    const offset = Number(m[1]);
    if (offset === 0) {
      listBatch += 1;
      if (listBatch === 3) return postDiscardList.promise;
    }
    return jsonRes(makePage(offset));
  }
  if (path === "/errors/1500") {
    getError1500Calls += 1;
    if (getError1500Calls === 1) return jsonRes(err1500Draft);
    return delayedRevalidate.promise;
  }
  if (path === "/errors/1/discard" && opts.method === "POST") {
    return jsonRes({
      id: 1,
      attempted: "Err 1",
      corrected: "Fix 1",
      rationale: "R",
      status: "discarded",
      card_id: null,
    });
  }
  if (path === "/errors/1500/discard" && opts.method === "POST") {
    return jsonRes({
      ...err1500Draft,
      status: "discarded",
    });
  }
  if (path.startsWith("/study/next")) return jsonRes(studyCard);
  if (path === "/templates") return jsonRes([]);
  if (path.startsWith("/sources?")) return jsonRes([]);
  if (path.startsWith("/analytics/learning")) {
    return jsonRes({ reviews: { recall: { numerator: 0, denominator: 0 } } });
  }
  return jsonRes({ detail: `Unexpected ${path}` }, 404);
};

await import(APP_URL);
await flush(25);

// Pin ERR-1500 (draft) beyond cap
document.getElementById("nav-study").click();
await flush();
const main = document.getElementById("main-content");
findButtonByText(main, "ERR-1500").click();
await flush();
assert.equal(getError1500Calls, 1);

// Discard ERR-1 -> triggers capped reload (batch 2) -> starts delayed revalidatePinnedError(1500)
findButtonByText(main.querySelector('[data-error-id="1"]'), "Descartar").click();
await flush(30);
assert.equal(getError1500Calls, 2, "Capped reload should start revalidatePinnedError(1500)");

// While revalidation is pending, discard ERR-1500; post-discard reload (batch 3) stays pending
findButtonByText(main.querySelector('[data-error-id="1500"]'), "Descartar").click();
await flush(5);

// Now resolve the delayed revalidatePinnedError(1500) with stale draft status
delayedRevalidate.resolve(jsonRes(err1500Draft));
await flush();

const card1500 = main.querySelector('[data-error-id="1500"]');
assert.ok(card1500, "ERR-1500 should still be rendered");
assert.equal(
  findButtonByText(card1500, "Descartar"),
  null,
  "Delayed revalidatePinnedError must not restore draft Descartar button after discard"
);
assert.equal(
  findButtonByText(card1500, "Aprobar"),
  null,
  "Delayed revalidatePinnedError must not restore draft Aprobar button after discard"
);
"""
    )


def test_ui_node_113_inspecting_card_preserves_capped_deck_due_count():
    """#113.4: Inspecting a linked non-due card must not erase a capped deck's due count."""
    _run_ui_node_script(
        r"""
const deck1 = { id: 1, name: "Deck 1", description: "" };
const err88 = {
  id: 88,
  attempted: "Bad phrase",
  corrected: "Good phrase",
  rationale: "Rule",
  status: "approved",
  card_id: 1502,
};
const nonDueBeyondCapCard = {
  id: 1502,
  deck_id: 1,
  front: "Beyond cap non-due card",
  back: "Answer",
  kind: "interview_phrase",
  error_id: 88,
  repetitions: 1,
  interval_days: 6,
  ease_factor: 2.5,
  due_date: "2099-01-01",
};
const hiddenDueCard = {
  id: 1501,
  deck_id: 1,
  front: "Beyond cap due card",
  back: "Answer",
  kind: "interview_phrase",
  error_id: null,
  repetitions: 0,
  interval_days: 0,
  ease_factor: 2.5,
  due_date: "2020-01-01",
};

function makeNonDueCardsPage(offset) {
  return Array.from({ length: 100 }, (_, i) => ({
    id: offset + i + 1,
    deck_id: 1,
    front: `Card ${offset + i + 1}`,
    back: `Back ${offset + i + 1}`,
    kind: "interview_phrase",
    error_id: null,
    repetitions: 1,
    interval_days: 10,
    ease_factor: 2.5,
    due_date: "2099-01-01",
  }));
}

globalThis.fetch = async (path) => {
  if (path === "/health") return jsonRes({ status: "ok" });
  if (path.startsWith("/decks?offset=0")) return jsonRes([deck1]);
  if (path.startsWith("/decks/1/due")) return jsonRes([hiddenDueCard]);
  if (path.startsWith("/cards?deck_id=1")) {
    const m = /offset=(\d+)/.exec(path);
    const offset = m ? Number(m[1]) : 0;
    return jsonRes(makeNonDueCardsPage(offset));
  }
  if (path === "/cards/1502") return jsonRes(nonDueBeyondCapCard);
  if (path.startsWith("/errors?offset=0")) return jsonRes([err88]);
  if (path === "/templates") return jsonRes([]);
  if (path.startsWith("/sources?")) return jsonRes([]);
  if (path.startsWith("/analytics/learning")) {
    return jsonRes({ reviews: { recall: { numerator: 0, denominator: 0 } } });
  }
  return jsonRes({ detail: `Unexpected ${path}` }, 404);
};

await import(APP_URL);
await flush(30);

const main = document.getElementById("main-content");
assert.equal(
  main.querySelector(".hero-due-number").textContent.trim(),
  "1",
  "Dashboard should initially show 1 due card from /decks/1/due"
);

// Inspect non-due beyond-cap linked card #1502 from Errors view
document.getElementById("nav-errors").click();
await flush();
findButtonByText(main, "Tarjeta #1502").click();
await flush();
assert.equal(document.getElementById("modal-backdrop").hidden, false);

// Close modal and return to Dashboard
document.getElementById("modal-close-btn").click();
await flush();
document.getElementById("nav-dashboard").click();
await flush();

assert.equal(
  main.querySelector(".hero-due-number").textContent.trim(),
  "1",
  "Inspecting a non-due card in a capped deck must preserve due count from /decks/1/due"
);
"""
    )
