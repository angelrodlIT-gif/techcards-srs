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


def test_ui_bidirectional_linkback_assets_and_api_contract(client):
    api_js = client.get("/ui/api.js").text
    for fn_name in ("getDeck", "getCard", "getError"):
        assert fn_name in api_js

    app_js = client.get("/ui/app.js").text
    for symbol in (
        "focusError",
        "inspectLinkedCard",
        "highlightedErrorId",
        "linkNavSeq",
        "errorsRequestSeq",
    ):
        assert symbol in app_js

    views_js = client.get("/ui/views.js").text
    for marker in (
        "Remediación · ERR-${card.error_id}",
        "ERR-${card.error_id}",
        "Tarjeta #${err.card_id}",
        "kind-chip-link",
        "is-highlighted",
    ):
        assert marker in views_js

    css = client.get("/ui/styles.css").text
    assert ".kind-chip-link" in css
    assert ".error-card.is-highlighted" in css
    assert ".card-preview-item.is-highlighted" in css
    assert "transition: all" not in css

    study_doc = (REPO_ROOT / "docs" / "STUDY_LOOP.md").read_text(encoding="utf-8")
    assert "Remediación · ERR-<id>" in study_doc
    assert "Tarjeta #<id>" in study_doc

    # Verify real single-resource API routes backing link-back & 404 handling
    deck = client.post("/decks", json={"name": "Linkback Deck", "description": ""}).json()
    deck_id = deck["id"]
    err = client.post(
        "/errors",
        json={
            "attempted": "Traffic go through NAT.",
            "corrected": "Traffic goes through the NAT gateway.",
            "rationale": "Subject-verb agreement.",
        },
    ).json()
    err_id = err["id"]
    approved = client.post(f"/errors/{err_id}/approve", json={"deck_id": deck_id}).json()
    card_id = approved["card"]["id"]

    fetched_err = client.get(f"/errors/{err_id}")
    assert fetched_err.status_code == 200
    assert fetched_err.json()["card_id"] == card_id

    fetched_card = client.get(f"/cards/{card_id}")
    assert fetched_card.status_code == 200
    assert fetched_card.json()["error_id"] == err_id
    assert fetched_card.json()["deck_id"] == deck_id

    fetched_deck = client.get(f"/decks/{deck_id}")
    assert fetched_deck.status_code == 200
    assert fetched_deck.json()["name"] == "Linkback Deck"

    assert client.delete(f"/errors/{err_id}", params={"delete_card": "true"}).status_code == 204
    assert client.get(f"/errors/{err_id}").status_code == 404
    assert client.get(f"/cards/{card_id}").status_code == 404
    assert client.delete(f"/decks/{deck_id}").status_code == 204


def test_ui_bidirectional_linkback_js_behavior_and_races():
    node = shutil.which("node")
    assert node is not None, "node is required to execute UI JS behavior tests"

    ui_app_url = (UI_DIR / "app.js").as_uri()
    script = f"""
import assert from "node:assert/strict";

// Minimal DOM harness for executing the real app.js / views.js / components.js / api.js modules.
class FakeClassList {{
  constructor(el) {{
    this.el = el;
    this.set = new Set();
  }}
  _syncFromString(str) {{
    this.set = new Set(String(str || "").split(/\\s+/).filter(Boolean));
  }}
  toString() {{
    return Array.from(this.set).join(" ");
  }}
  add(...names) {{
    names.forEach((n) => this.set.add(n));
  }}
  remove(...names) {{
    names.forEach((n) => this.set.delete(n));
  }}
  contains(name) {{
    return this.set.has(name);
  }}
  toggle(name, force) {{
    if (force === undefined) {{
      if (this.set.has(name)) {{
        this.set.delete(name);
        return false;
      }}
      this.set.add(name);
      return true;
    }}
    if (force) this.set.add(name);
    else this.set.delete(name);
    return Boolean(force);
  }}
}}

function attrToDatasetKey(attr) {{
  return attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}}
function datasetKeyToAttr(key) {{
  return "data-" + key.replace(/[A-Z]/g, (ch) => "-" + ch.toLowerCase());
}}

class FakeNode {{
  constructor(nodeType, text = "") {{
    this.nodeType = nodeType;
    this.textContent = text;
    this.parentNode = null;
    this.children = [];
  }}
  remove() {{
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }}
}}

class FakeElement extends FakeNode {{
  constructor(tagName) {{
    super(1, "");
    this.tagName = String(tagName).toUpperCase();
    this.attrs = new Map();
    this.listeners = new Map();
    this.classList = new FakeClassList(this);
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.selected = false;
    this.value = "";
    this.focused = false;
    this.scrolled = false;
    this.offsetParent = {{}};
    const self = this;
    this.dataset = new Proxy({{}}, {{
      get(_, prop) {{
        if (typeof prop !== "string") return undefined;
        return self.attrs.get(datasetKeyToAttr(prop));
      }},
      set(_, prop, val) {{
        self.attrs.set(datasetKeyToAttr(String(prop)), String(val));
        return true;
      }},
    }});
  }}
  get className() {{
    return this.classList.toString();
  }}
  set className(val) {{
    this.classList._syncFromString(val);
  }}
  get id() {{
    return this.attrs.get("id") || "";
  }}
  set id(val) {{
    this.attrs.set("id", String(val));
  }}
  get textContent() {{
    if (this.children.length === 0) return this._text || "";
    return this.children.map((c) => c.textContent).join("");
  }}
  set textContent(val) {{
    this._text = String(val ?? "");
    this.children = [];
  }}
  setAttribute(k, v) {{
    this.attrs.set(k, String(v));
    if (k === "class") this.className = v;
  }}
  getAttribute(k) {{
    if (k === "class") return this.className;
    return this.attrs.has(k) ? this.attrs.get(k) : null;
  }}
  removeAttribute(k) {{
    this.attrs.delete(k);
  }}
  addEventListener(type, fn) {{
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }}
  dispatchEvent(event) {{
    const ev = {{
      preventDefault() {{}},
      stopPropagation() {{}},
      target: this,
      currentTarget: this,
      ...event,
    }};
    for (const fn of this.listeners.get(ev.type) || []) fn(ev);
  }}
  click() {{
    this.dispatchEvent({{ type: "click" }});
  }}
  focus() {{
    this.focused = true;
    globalThis.document.activeElement = this;
  }}
  scrollIntoView() {{
    this.scrolled = true;
  }}
  append(...nodes) {{
    for (const n of nodes) {{
      if (n === null || n === undefined) continue;
      const node = n instanceof FakeNode ? n : new FakeNode(3, String(n));
      node.parentNode = this;
      this.children.push(node);
    }}
  }}
  replaceChildren(...nodes) {{
    this.children = [];
    this._text = "";
    this.append(...nodes);
  }}
  contains(target) {{
    if (target === this) return true;
    return this.children.some((c) => c instanceof FakeElement && c.contains(target));
  }}
  _matches(selector) {{
    const s = selector.trim();
    if (s.startsWith("#")) return this.id === s.slice(1);
    if (s.startsWith(".")) return this.classList.contains(s.slice(1));
    if (s.startsWith("[") && s.endsWith("]")) {{
      const inner = s.slice(1, -1);
      const eq = inner.indexOf("=");
      if (eq === -1) return this.attrs.has(inner);
      const k = inner.slice(0, eq);
      const v = inner.slice(eq + 1).replace(/^["']|["']$/g, "");
      return this.getAttribute(k) === v;
    }}
    const base = s.split(":")[0].toUpperCase();
    return this.tagName === base;
  }}
  querySelectorAll(selector) {{
    const parts = selector.split(",").map((p) => p.trim()).filter(Boolean);
    const out = [];
    const walk = (el) => {{
      for (const child of el.children) {{
        if (child instanceof FakeElement) {{
          if (parts.some((p) => child._matches(p))) out.push(child);
          walk(child);
        }}
      }}
    }};
    walk(this);
    return out;
  }}
  querySelector(selector) {{
    return this.querySelectorAll(selector)[0] || null;
  }}
}}

globalThis.Node = FakeNode;
const elementsById = new Map();
function makeIdEl(id, tag = "div", hidden = false) {{
  const el = new FakeElement(tag);
  el.id = id;
  el.hidden = hidden;
  elementsById.set(id, el);
  return el;
}}

const requiredIds = [
  ["app-shell", "div", false],
  ["main-content", "main", false],
  ["mobile-view-title", "span", false],
  ["api-status-label", "span", false],
  ["api-status-dot", "span", false],
  ["mobile-status-dot", "span", false],
  ["nav-badge-due", "span", true],
  ["nav-badge-errors", "span", true],
  ["mobile-badge-due", "span", true],
  ["demo-mode-toggle", "input", false],
  ["demo-variant-bar", "div", true],
  ["demo-banner", "div", true],
  ["demo-banner-title", "span", false],
  ["demo-banner-desc", "span", false],
  ["theme-toggle-btn", "button", false],
  ["theme-toggle-label", "span", false],
  ["theme-toggle-icon", "span", false],
  ["mobile-theme-icon", "span", false],
  ["theme-color-meta", "meta", false],
  ["cmd-shortcut-hint", "kbd", false],
  ["toast-region", "div", false],
  ["modal-backdrop", "div", true],
  ["modal-panel", "div", false],
  ["modal-title", "h2", false],
  ["modal-body", "div", false],
  ["modal-close-btn", "button", false],
  ["command-palette-backdrop", "div", true],
  ["cmd-input", "input", false],
  ["cmd-results", "div", false],
];
for (const [id, tag, hidden] of requiredIds) makeIdEl(id, tag, hidden);

globalThis.document = {{
  documentElement: new FakeElement("html"),
  body: new FakeElement("body"),
  activeElement: null,
  hidden: false,
  getElementById: (id) => elementsById.get(id) || null,
  createElement: (tag) => new FakeElement(tag),
  createElementNS: (_, tag) => new FakeElement(tag),
  createTextNode: (text) => new FakeNode(3, String(text)),
  querySelectorAll: () => [],
  addEventListener: () => {{}},
}};

globalThis.window = {{
  location: {{ href: "http://127.0.0.1:8000/ui/", search: "" }},
  history: {{ replaceState: () => {{}} }},
  matchMedia: () => ({{ matches: true }}),
  setTimeout: () => 1,
  clearTimeout: () => {{}},
}};
Object.defineProperty(globalThis, "navigator", {{
  value: {{ platform: "Linux", userAgent: "node-test" }},
  configurable: true,
}});
globalThis.localStorage = {{ getItem: () => null, setItem: () => {{}} }};
globalThis.__TECHCARDS_SKIP_AUTO_INIT__ = true;

let fetchHandler = async () => ({{
  ok: false,
  status: 500,
  text: async () => '{{"detail":"unmocked"}}',
}});
globalThis.fetch = async (url, opts) => fetchHandler(url, opts);

function jsonResponse(status, rawJson) {{
  return {{
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof rawJson === "string" ? rawJson : JSON.stringify(rawJson)),
  }};
}}

const {{ actions, modal, state }} = await import({ui_app_url!r});
const mainEl = document.getElementById("main-content");
const toastRegion = document.getElementById("toast-region");
const modalTitle = document.getElementById("modal-title");
const modalBody = document.getElementById("modal-body");

// ---------------------------------------------------------------------------
// 1. Issue #90 Finding #3: focusError clears stale errorsError after GET /errors/{{id}} succeeds
// ---------------------------------------------------------------------------
{{
  state.demoMode = false;
  state.errors = [];
  state.errorsError = "";
  const bigErrId = "9007199254740999001";
  const bigCardId = "9007199254740999002";
  fetchHandler = async (url) => {{
    if (url.startsWith("/errors?")) {{
      return jsonResponse(500, '{{"detail":"list failed"}}');
    }}
    if (url === `/errors/${{bigErrId}}`) {{
      return jsonResponse(
        200,
        `{{"id":${{bigErrId}},"attempted":"did not responded",` +
          `"corrected":"did not respond","rationale":"base verb",` +
          `"status":"approved","card_id":${{bigCardId}}}}`
      );
    }}
    return jsonResponse(404, '{{"detail":"not found"}}');
  }};

  await actions.focusError(bigErrId);
  assert.equal(state.view, "errors");
  assert.equal(
    state.errorsError,
    "",
    "stale errorsError must be cleared when GET /errors/{{id}} succeeds"
  );
  assert.equal(state.errorsMobileCol, "approved");
  assert.equal(state.highlightedErrorId, bigErrId);
  assert.equal(mainEl.querySelectorAll(".inline-error-box").length, 0);

  const errorCards = mainEl.querySelectorAll("[data-error-id]");
  assert.equal(errorCards.length, 1);
  assert.equal(errorCards[0].dataset.errorId, bigErrId);
  assert.equal(errorCards[0].classList.contains("is-highlighted"), true);
  assert.equal(errorCards[0].scrolled, true);
  assert.equal(errorCards[0].focused, true);

  const cardBtn = errorCards[0]
    .querySelectorAll("button")
    .find((b) => b.textContent.includes(`Tarjeta #${{bigCardId}}`));
  assert.ok(cardBtn, "approved error must render accessible Tarjeta #<id> button");

  // Clearing highlightedErrorId on mobile column switch & navigation away
  actions.setErrorsMobileCol("draft");
  assert.equal(state.highlightedErrorId, "");
  state.highlightedErrorId = bigErrId;
  actions.navigate("dashboard");
  assert.equal(state.highlightedErrorId, "");
}}

// ---------------------------------------------------------------------------
// 2. focusError 404 shows polite neutral toast
// ---------------------------------------------------------------------------
{{
  toastRegion.replaceChildren();
  state.errors = [
    {{ id: "1", attempted: "a", corrected: "b", rationale: "c", status: "draft", card_id: null }},
  ];
  fetchHandler = async () => jsonResponse(404, '{{"detail":"Error not found"}}');
  await actions.focusError("40404");
  assert.equal(state.highlightedErrorId, "");
  const toasts = toastRegion.querySelectorAll(".toast-neutral");
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].textContent, /ERR-40404/);
}}

// ---------------------------------------------------------------------------
// 3. Issue #90 Finding #1: Slow inspectLinkedCard never replaces a newer open modal
// ---------------------------------------------------------------------------
{{
  state.demoMode = false;
  state.view = "errors";
  modal.close({{ immediate: true }});
  let resolveCard;
  fetchHandler = async (url) => {{
    if (url === "/cards/555") {{
      return await new Promise((resolve) => {{ resolveCard = resolve; }});
    }}
    return jsonResponse(200, '{{"id":10,"name":"Deck 10","description":""}}');
  }};

  const pending = actions.inspectLinkedCard("555");
  actions.openEditErrorModal({{ id: "10", attempted: "old", corrected: "new", rationale: "why" }});
  assert.equal(modal.isOpen(), true);
  assert.equal(modalTitle.textContent, "Editar ERR-10");

  resolveCard(
    jsonResponse(
      200,
      '{{"id":555,"deck_id":10,"front":"Q","back":"A",' +
        '"kind":"interview_phrase","due_date":"2026-12-04","repetitions":0,"error_id":10}}'
    )
  );
  await pending;

  assert.equal(modal.isOpen(), true);
  assert.equal(
    modalTitle.textContent,
    "Editar ERR-10",
    "slow inspectLinkedCard must not overwrite newer modal"
  );
  modal.close({{ immediate: true }});
}}

// ---------------------------------------------------------------------------
// 4. Slow live inspectLinkedCard aborted cleanly when switching to demo mode
// ---------------------------------------------------------------------------
{{
  state.demoMode = false;
  state.view = "errors";
  modal.close({{ immediate: true }});
  let resolveCard;
  fetchHandler = async (url) => {{
    if (url === "/cards/777") {{
      return await new Promise((resolve) => {{ resolveCard = resolve; }});
    }}
    return jsonResponse(200, '{{"id":77,"name":"Live Only Deck","description":""}}');
  }};

  const pending = actions.inspectLinkedCard("777");
  actions.setDemoMode(true, "demo");
  resolveCard(
    jsonResponse(
      200,
      '{{"id":777,"deck_id":77,"front":"Live Q","back":"Live A",' +
        '"kind":"interview_phrase","due_date":"2026-12-04","repetitions":0,"error_id":null}}'
    )
  );
  await pending;

  assert.equal(state.demoMode, true);
  assert.equal(
    state.decks.some((d) => d.id === "77"),
    false,
    "live fetch must not pollute demo decks"
  );
  assert.equal(modal.isOpen(), false);
}}

// ---------------------------------------------------------------------------
// 5. Issue #90 Finding #2: Deck beyond 1,000-deck cap & card beyond 1,000-card cap
// ---------------------------------------------------------------------------
{{
  state.demoMode = false;
  state.view = "errors";
  state.decks = [];
  state.deckStats = {{}};
  toastRegion.replaceChildren();
  modal.close({{ immediate: true }});

  const bigDeckId = "9007199254740999099";
  const bigCardId = "9007199254740999010";
  const bigErrId = "9007199254740999001";
  const requestedUrls = [];

  fetchHandler = async (url) => {{
    requestedUrls.push(url);
    if (url === `/cards/${{bigCardId}}`) {{
      return jsonResponse(
        200,
        `{{"id":${{bigCardId}},"deck_id":${{bigDeckId}},"front":"Explain NAT",` +
          `"back":"Translates private IPs","kind":"interview_phrase",` +
          `"due_date":"2026-12-04","repetitions":1,"error_id":${{bigErrId}}}}`
      );
    }}
    if (url === `/decks/${{bigDeckId}}`) {{
      return jsonResponse(
        200,
        `{{"id":${{bigDeckId}},"name":"Beyond Cap Deck","description":"Deck #1001"}}`
      );
    }}
    if (url.startsWith(`/decks/${{bigDeckId}}/due`)) {{
      return jsonResponse(200, "[]");
    }}
    if (url.startsWith(`/cards?deck_id=${{bigDeckId}}`)) {{
      // Simulate card being beyond the 1,000-card list cap
      return jsonResponse(200, "[]");
    }}
    if (url === `/errors/${{bigErrId}}`) {{
      return jsonResponse(
        200,
        `{{"id":${{bigErrId}},"attempted":"wrong","corrected":"right",` +
          `"rationale":"why","status":"approved","card_id":${{bigCardId}}}}`
      );
    }}
    return jsonResponse(404, '{{"detail":"not found"}}');
  }};

  await actions.inspectLinkedCard(bigCardId);
  assert.ok(
    requestedUrls.includes(`/decks/${{bigDeckId}}`),
    "must fetch GET /decks/{{deck_id}} when deck is outside capped list"
  );
  assert.equal(
    state.decks.some((d) => d.id === bigDeckId),
    true,
    "deck must be upserted into state.decks"
  );
  assert.equal(
    state.deckStats[bigDeckId].cards.some((c) => c.id === bigCardId),
    true,
    "linked card must be upserted into deckStats"
  );
  assert.equal(modal.isOpen(), true);
  assert.equal(modalTitle.textContent, "Beyond Cap Deck");
  assert.equal(
    toastRegion.querySelectorAll(".toast").length,
    0,
    "must not show false missing-card toast"
  );

  const cardItems = modalBody.querySelectorAll("[data-card-id]");
  assert.equal(cardItems.length, 1);
  assert.equal(cardItems[0].dataset.cardId, bigCardId);
  assert.equal(cardItems[0].classList.contains("is-highlighted"), true);

  // Clicking ERR-<id> inside Deck Inspector closes modal and focuses the error
  const errBtn = cardItems[0]
    .querySelectorAll("button")
    .find((b) => b.textContent === `ERR-${{bigErrId}}`);
  assert.ok(errBtn, "Deck Inspector must render ERR-<id> button");
  errBtn.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(modal.isOpen(), false);
  assert.equal(state.view, "errors");
  assert.equal(state.highlightedErrorId, bigErrId);
}}

// ---------------------------------------------------------------------------
// 6. inspectLinkedCard 404 shows polite neutral toast
// ---------------------------------------------------------------------------
{{
  toastRegion.replaceChildren();
  modal.close({{ immediate: true }});
  fetchHandler = async () => jsonResponse(404, '{{"detail":"Card not found"}}');
  await actions.inspectLinkedCard("99999");
  assert.equal(modal.isOpen(), false);
  const toasts = toastRegion.querySelectorAll(".toast-neutral");
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].textContent, /#99999/);
}}

// ---------------------------------------------------------------------------
// 7. Focus Mode remediation button navigates to Errores and highlights ERR-<id>
// ---------------------------------------------------------------------------
{{
  actions.setDemoMode(true, "demo");
  const remCard = state.demoData.cards.find((c) => c.error_id);
  assert.ok(remCard, "demo dataset must contain a remediation card");
  await actions.startStudy(remCard.deck_id);
  await actions.setStudyFilter({{ remediationOnly: true }});

  const remBtn = mainEl
    .querySelectorAll("button")
    .find((b) => b.textContent === `Remediación · ERR-${{remCard.error_id}}`);
  assert.ok(remBtn, "Focus Mode must render Remediación · ERR-<id> button");
  remBtn.click();
  assert.equal(state.view, "errors");
  assert.equal(state.highlightedErrorId, remCard.error_id);

  // Discarding highlighted error clears highlightedErrorId
  await actions.discardError(remCard.error_id);
  assert.equal(state.highlightedErrorId, "");
}}

// ---------------------------------------------------------------------------
// 8. Overlapping GET /errors race: older list completion (500 or 200 without target)
//    must never undo a successful card-to-error link-back via GET /errors/{{id}}
// ---------------------------------------------------------------------------
{{
  // 8a. Older pending GET /errors (from Errores view) fails with 500 after focusError succeeds
  state.demoMode = false;
  state.view = "dashboard";
  state.errors = [];
  state.errorsError = "";
  state.highlightedErrorId = "";

  let resolveOlderList500;
  let listCallCount = 0;
  fetchHandler = async (url) => {{
    if (url.startsWith("/errors?")) {{
      listCallCount += 1;
      if (listCallCount === 1) {{
        return await new Promise((resolve) => {{ resolveOlderList500 = resolve; }});
      }}
      return jsonResponse(200, "[]");
    }}
    if (url === "/errors/10") {{
      return jsonResponse(
        200,
        '{{"id":10,"attempted":"wrong tense","corrected":"right tense",' +
          '"rationale":"past simple","status":"approved","card_id":101}}'
      );
    }}
    return jsonResponse(404, '{{"detail":"not found"}}');
  }};

  // Open Errores (leaves older GET /errors #1 pending)
  actions.navigate("errors");
  assert.equal(typeof resolveOlderList500, "function");

  // Click ERR-10 from Deck Inspector / Focus Mode -> focusError resolves via GET /errors/10
  await actions.focusError("10");
  assert.equal(state.view, "errors");
  assert.equal(state.highlightedErrorId, "10");
  assert.equal(state.errorsError, "");
  assert.equal(mainEl.querySelectorAll(".inline-error-box").length, 0);

  // Older GET /errors #1 now finishes with 500
  resolveOlderList500(jsonResponse(500, '{{"detail":"stale list failure"}}'));
  await new Promise((r) => setImmediate(r));

  assert.equal(state.errorsError, "", "stale 500 GET /errors must not restore errorsError");
  assert.equal(state.errorsLoading, false);
  assert.equal(state.highlightedErrorId, "10");
  assert.equal(mainEl.querySelectorAll(".inline-error-box").length, 0);
  const highlightedAfter500 = mainEl
    .querySelectorAll("[data-error-id]")
    .find((el) => el.dataset.errorId === "10");
  assert.ok(highlightedAfter500, "ERR-10 must remain rendered after stale 500 GET /errors");
  assert.equal(highlightedAfter500.classList.contains("is-highlighted"), true);

  // 8b. Older pending GET /errors succeeds with 200 without target after focusError succeeds
  state.errors = [
    {{ id: "1", attempted: "a", corrected: "b", rationale: "c", status: "draft", card_id: null }},
  ];
  state.errorsError = "";
  state.highlightedErrorId = "";

  let resolveOlderList200;
  fetchHandler = async (url) => {{
    if (url.startsWith("/errors?")) {{
      return await new Promise((resolve) => {{ resolveOlderList200 = resolve; }});
    }}
    if (url === "/errors/10") {{
      return jsonResponse(
        200,
        '{{"id":10,"attempted":"wrong tense","corrected":"right tense",' +
          '"rationale":"past simple","status":"approved","card_id":101}}'
      );
    }}
    return jsonResponse(404, '{{"detail":"not found"}}');
  }};

  const pendingOlderLoad = actions.loadErrors();
  assert.equal(typeof resolveOlderList200, "function");

  await actions.focusError("10");
  assert.equal(state.highlightedErrorId, "10");
  assert.equal(state.errors.some((e) => e.id === "10"), true);

  // Older GET /errors now resolves with 200 containing only ERR-99 (without ERR-10)
  resolveOlderList200(
    jsonResponse(
      200,
      '[{{"id":99,"attempted":"other","corrected":"other ok",' +
        '"rationale":"r","status":"draft","card_id":null}}]'
    )
  );
  await pendingOlderLoad;

  assert.equal(
    state.errors.some((e) => e.id === "10"),
    true,
    "stale 200 GET /errors without target must not overwrite state.errors"
  );
  assert.equal(state.errorsError, "");
  assert.equal(state.highlightedErrorId, "10");
  const highlightedAfter200 = mainEl
    .querySelectorAll("[data-error-id]")
    .find((el) => el.dataset.errorId === "10");
  assert.ok(highlightedAfter200, "ERR-10 must remain rendered after stale 200 GET /errors");
  assert.equal(highlightedAfter200.classList.contains("is-highlighted"), true);
}}

console.log("ALL_LINKBACK_JS_TESTS_PASSED");
"""
    result = subprocess.run(
        [node, "--input-type=module", "-e", script],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, (
        f"Node JS tests failed:\nSTDOUT:\n{result.stdout}\nSTDERR:\n{result.stderr}"
    )
    assert "ALL_LINKBACK_JS_TESTS_PASSED" in result.stdout
