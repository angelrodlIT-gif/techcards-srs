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
        "uiInteractionSeq",
        "errorsRequestSeq",
        "errorsListApplySeq",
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


_NODE_DOM_HARNESS = r"""
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

class FakeNode {
  constructor() {
    this.childNodes = [];
    this.parentNode = null;
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
  contains(other) {
    if (this === other) return true;
    for (const child of this.childNodes) {
      if (child.contains && child.contains(other)) return true;
    }
    return false;
  }
}

class FakeTextNode extends FakeNode {
  constructor(text) {
    super();
    this._text = String(text);
  }
  get textContent() {
    return this._text;
  }
  set textContent(val) {
    this._text = String(val);
  }
}

function camelToKebab(name) {
  return name.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function kebabToCamel(name) {
  return name.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function matchesSimpleSelector(el, sel) {
  if (!(el instanceof FakeElement)) return false;
  let remaining = sel.trim();
  if (!remaining) return false;

  const tagMatch = remaining.match(/^[a-zA-Z0-9_-]+/);
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
    remaining = remaining.slice(tagMatch[0].length);
  }

  while (remaining.length > 0) {
    if (remaining.startsWith("#")) {
      const m = remaining.match(/^#([a-zA-Z0-9_-]+)/);
      if (!m || el.id !== m[1]) return false;
      remaining = remaining.slice(m[0].length);
    } else if (remaining.startsWith(".")) {
      const m = remaining.match(/^\.([a-zA-Z0-9_-]+)/);
      if (!m || !el.classList.contains(m[1])) return false;
      remaining = remaining.slice(m[0].length);
    } else if (remaining.startsWith("[")) {
      const m = remaining.match(/^\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/);
      if (!m) return false;
      const attrName = m[1];
      const expected = m[2] ?? m[3] ?? m[4];
      const actual = el.getAttribute(attrName);
      if (actual === null) return false;
      if (expected !== undefined && actual !== expected) return false;
      remaining = remaining.slice(m[0].length);
    } else if (remaining.startsWith(":not(")) {
      const end = remaining.indexOf(")");
      if (end < 0) return false;
      const inner = remaining.slice(5, end);
      if (matchesSimpleSelector(el, inner)) return false;
      remaining = remaining.slice(end + 1);
    } else {
      return false;
    }
  }
  return true;
}

function splitSelectorTokens(selectorPart) {
  const tokens = [];
  let cur = "";
  let bracketDepth = 0;
  let quote = "";
  for (const ch of selectorPart.trim()) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === "[") {
      bracketDepth += 1;
      cur += ch;
    } else if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      cur += ch;
    } else if (/\s/.test(ch) && bracketDepth === 0) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function matchesSelectorList(el, selector) {
  return selector.split(",").some((part) => {
    const tokens = splitSelectorTokens(part);
    if (tokens.length === 0) return false;
    if (!matchesSimpleSelector(el, tokens[tokens.length - 1])) return false;
    let cur = el.parentNode;
    for (let i = tokens.length - 2; i >= 0; i -= 1) {
      let matched = false;
      while (cur) {
        if (matchesSimpleSelector(cur, tokens[i])) {
          matched = true;
          cur = cur.parentNode;
          break;
        }
        cur = cur.parentNode;
      }
      if (!matched) return false;
    }
    return true;
  });
}

class FakeElement extends FakeNode {
  constructor(tag) {
    super();
    this.tagName = String(tag).toUpperCase();
    this.attrs = new Map();
    this.listeners = new Map();
    this._classes = new Set();
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.selected = false;
    this.required = false;
    this.readOnly = false;
    this.value = "";
    this.offsetParent = {};
    this.scrollIntoViewCalls = 0;

    this.classList = {
      add: (...cls) => {
        for (const c of cls) if (c) this._classes.add(c);
      },
      remove: (...cls) => {
        for (const c of cls) this._classes.delete(c);
      },
      toggle: (c, force) => {
        if (force === undefined) {
          if (this._classes.has(c)) this._classes.delete(c);
          else this._classes.add(c);
        } else if (force) {
          this._classes.add(c);
        } else {
          this._classes.delete(c);
        }
      },
      contains: (c) => this._classes.has(c),
    };

    const el = this;
    this.dataset = new Proxy(
      {},
      {
        get(_, prop) {
          if (typeof prop !== "string") return undefined;
          const v = el.attrs.get(`data-${camelToKebab(prop)}`);
          return v === undefined ? undefined : v;
        },
        set(_, prop, val) {
          if (typeof prop !== "string") return false;
          el.attrs.set(`data-${camelToKebab(prop)}`, String(val));
          return true;
        },
      }
    );
  }

  get id() {
    return this.attrs.get("id") || "";
  }
  set id(val) {
    this.attrs.set("id", String(val));
  }

  get className() {
    return Array.from(this._classes).join(" ");
  }
  set className(val) {
    this._classes = new Set(String(val || "").split(/\s+/).filter(Boolean));
  }

  get textContent() {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(val) {
    const empty = val === "" || val === null || val === undefined;
    this.replaceChildren(empty ? [] : [new FakeTextNode(val)]);
  }

  setAttribute(name, value) {
    const str = String(value);
    if (name === "class") {
      this.className = str;
    } else if (name === "disabled") {
      this.disabled = true;
    } else if (name === "hidden") {
      this.hidden = true;
    } else {
      this.attrs.set(name, str);
    }
  }

  getAttribute(name) {
    if (name === "class") return this.className;
    if (name === "disabled") return this.disabled ? "" : null;
    if (name === "hidden") return this.hidden ? "" : null;
    return this.attrs.has(name) ? this.attrs.get(name) : null;
  }

  removeAttribute(name) {
    if (name === "disabled") this.disabled = false;
    else if (name === "hidden") this.hidden = false;
    this.attrs.delete(name);
  }

  append(...nodes) {
    for (const n of nodes) {
      if (n === null || n === undefined) continue;
      const child = n instanceof FakeNode ? n : new FakeTextNode(n);
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.childNodes.push(child);
    }
  }

  replaceChildren(...nodes) {
    for (const old of this.childNodes) old.parentNode = null;
    this.childNodes = [];
    for (const n of nodes.flat()) {
      this.append(n);
    }
  }

  addEventListener(type, fn) {
    const key = String(type).toLowerCase();
    if (!this.listeners.has(key)) this.listeners.set(key, []);
    this.listeners.get(key).push(fn);
  }

  dispatchEvent(event) {
    const key = String(event.type).toLowerCase();
    const list = this.listeners.get(key) || [];
    event.target = event.target || this;
    event.currentTarget = this;
    for (const fn of [...list]) {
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

  scrollIntoView() {
    this.scrollIntoViewCalls += 1;
  }

  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child instanceof FakeElement) {
          if (matchesSelectorList(child, selector)) out.push(child);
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

function createEnv() {
  const root = new FakeElement("html");
  const body = new FakeElement("body");
  root.append(body);

  const byId = new Map();
  const makeEl = (tag, id, attrs = {}) => {
    const el = new FakeElement(tag);
    if (id) {
      el.id = id;
      byId.set(id, el);
    }
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "hidden") el.hidden = Boolean(v);
      else el.setAttribute(k, v);
    }
    body.append(el);
    return el;
  };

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
  makeEl("span", "cmd-shortcut-hint");
  makeEl("div", "toast-region");

  const modalBackdrop = makeEl("div", "modal-backdrop", { hidden: true });
  const modalPanel = new FakeElement("div");
  modalPanel.id = "modal-panel";
  byId.set("modal-panel", modalPanel);
  const modalTitle = new FakeElement("h2");
  modalTitle.id = "modal-title";
  byId.set("modal-title", modalTitle);
  const modalBody = new FakeElement("div");
  modalBody.id = "modal-body";
  byId.set("modal-body", modalBody);
  const modalCloseBtn = new FakeElement("button");
  modalCloseBtn.id = "modal-close-btn";
  byId.set("modal-close-btn", modalCloseBtn);
  modalPanel.append(modalTitle, modalCloseBtn, modalBody);
  modalBackdrop.append(modalPanel);

  const cmdBackdrop = makeEl("div", "command-palette-backdrop", { hidden: true });
  const cmdInput = new FakeElement("input");
  cmdInput.id = "cmd-input";
  byId.set("cmd-input", cmdInput);
  const cmdResults = new FakeElement("div");
  cmdResults.id = "cmd-results";
  byId.set("cmd-results", cmdResults);
  cmdBackdrop.append(cmdInput, cmdResults);

  for (const viewName of ["dashboard", "study", "create", "errors", "analytics"]) {
    const navBtn = makeEl("button", `nav-${viewName}`);
    navBtn.dataset.view = viewName;
  }

  const docListeners = new Map();
  const doc = {
    documentElement: root,
    body,
    hidden: false,
    activeElement: null,
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeTextNode(text),
    getElementById: (id) => byId.get(id) || null,
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    querySelector: (sel) => root.querySelector(sel),
    addEventListener: (type, fn) => {
      const k = String(type).toLowerCase();
      if (!docListeners.has(k)) docListeners.set(k, []);
      docListeners.get(k).push(fn);
    },
    dispatchEvent: (ev) => {
      const list = docListeners.get(String(ev.type).toLowerCase()) || [];
      for (const fn of [...list]) fn(ev);
    },
  };

  const storage = new Map();
  globalThis.Node = FakeNode;
  globalThis.document = doc;
  globalThis.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };
  globalThis.window = {
    location: { href: "http://127.0.0.1:8000/ui/", search: "" },
    history: { replaceState() {} },
    matchMedia: () => ({ matches: true }),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
  };
  globalThis.URL.createObjectURL = () => "blob:mock";
  globalThis.URL.revokeObjectURL = () => {};

  return { doc, byId };
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      if (status === 204 || body === null || body === undefined) return "";
      return typeof body === "string" ? body : JSON.stringify(body);
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(ticks = 8) {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

function findButtonByText(root, textSubstr) {
  return root.querySelectorAll("button").find((b) => b.textContent.includes(textSubstr)) || null;
}

function emptyAnalytics() {
  return jsonResponse({ reviews: { recall: { numerator: 0, denominator: 0 } }, practice: {} });
}

const { doc, byId } = createEnv();
const appUrl = pathToFileURL(process.env.TECHCARDS_APP_JS).href;
"""


def _run_ui_node_test(scenario_js: str) -> None:
    node_bin = shutil.which("node")
    assert node_bin is not None, "node is required to run UI behavioral regression tests"
    full_script = _NODE_DOM_HARNESS + "\n" + scenario_js + "\nprocess.exit(0);\n"
    proc = subprocess.run(
        [node_bin, "--input-type=module", "-e", full_script],
        env={"PATH": "", **dict(subprocess.os.environ), "TECHCARDS_APP_JS": str(UI_DIR / "app.js")},
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    assert proc.returncode == 0, (
        f"Node UI test failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
    )


def test_ui_bidirectional_card_error_navigation_and_slice_expansion():
    """#16: Bidirectional ERR-<id> <-> Tarjeta #<id> across Errors, Inspector, and Focus Mode."""
    _run_ui_node_test(
        r"""
const cards = [];
for (let i = 1; i <= 46; i += 1) {
  cards.push({
    id: i,
    deck_id: 1,
    front: `Question ${i}`,
    back: `Answer ${i}`,
    kind: "interview_phrase",
    source_label: i === 46 ? "error:10" : null,
    accepted_answers: [],
    explanation: null,
    error_id: i === 46 ? 10 : null,
    repetitions: 0,
    interval_days: 0,
    ease_factor: 2.5,
    due_date: "2026-01-01",
  });
}

globalThis.fetch = async (url) => {
  const path = String(url);
  if (path === "/health") return jsonResponse({ status: "ok" });
  if (path.startsWith("/decks?")) {
    return jsonResponse([{ id: 1, name: "Cloud", description: "AWS" }]);
  }
  if (path.startsWith("/decks/1/due")) return jsonResponse(cards);
  if (path.startsWith("/cards?deck_id=1")) return jsonResponse(cards);
  if (path.startsWith("/errors?")) {
    return jsonResponse([
      {
        id: 10,
        attempted: "did not responded",
        corrected: "did not respond",
        rationale: "base verb",
        status: "approved",
        card_id: 46,
      },
    ]);
  }
  if (path === "/templates") return jsonResponse([]);
  if (path.startsWith("/sources")) return jsonResponse([]);
  if (path.startsWith("/analytics/learning")) return emptyAnalytics();
  if (path.startsWith("/study/next")) {
    return jsonResponse({
      card_id: 46, deck_id: 1, front: "Question 46", kind: "interview_phrase",
      source_label: "error:10", error_id: 10, due_date: "2026-01-01",
      repetitions: 0, interval_days: 0, ease_factor: 2.5,
    });
  }
  return jsonResponse({ detail: `unhandled ${path}` }, 404);
};

await import(appUrl);
await flush();

// 1. Errors -> Tarjeta #46 opens Deck Inspector, expands slice past 40, highlights #46
byId.get("nav-errors").click();
await flush();
const cardLinkBtn = findButtonByText(byId.get("main-content"), "Tarjeta #46");
assert.ok(cardLinkBtn, "Expected clickable Tarjeta #46 button on Errors board");
cardLinkBtn.click();
await flush();

assert.equal(byId.get("modal-backdrop").hidden, false, "Deck inspector should be open");
assert.equal(byId.get("modal-title").textContent, "Cloud");
const modalBody = byId.get("modal-body");
const highlightedCard = modalBody.querySelector('.card-preview-item[data-card-id="46"]');
assert.ok(highlightedCard, "Card #46 beyond PAGE_SIZE=40 should render via slice expansion");
assert.ok(highlightedCard.classList.contains("card-preview-item-highlight"));

// 2. Deck Inspector -> ERR-10 closes modal, opens Errors, switches mobile col, highlights
const errLinkInInspector = findButtonByText(highlightedCard, "ERR-10");
assert.ok(errLinkInInspector, "Expected clickable ERR-10 button inside Deck Inspector");
errLinkInInspector.click();
await flush();

const main = byId.get("main-content");
assert.equal(byId.get("modal-backdrop").hidden, true, "Modal should close on error jump");
const highlightedErr = main.querySelector('.error-card[data-error-id="10"]');
assert.ok(highlightedErr, "ERR-10 should be rendered");
assert.ok(highlightedErr.classList.contains("error-card-highlight"));
const approvedCol = main.querySelector('section[aria-label="Columna Aprobado"]');
assert.equal(approvedCol.dataset.mobileHidden, "false", "Mobile col should switch");

// 3. Focus Mode -> Remediacion · ERR-10 jumps to Errors and highlights ERR-10
byId.get("nav-study").click();
await flush();
const focusErrBtn = findButtonByText(main, "ERR-10");
assert.ok(focusErrBtn, "Expected clickable ERR-10 chip in Focus Mode");
focusErrBtn.click();
await flush();

const errFromFocus = main.querySelector('.error-card[data-error-id="10"]');
assert.ok(errFromFocus && errFromFocus.classList.contains("error-card-highlight"));
"""
    )


def test_ui_modal_and_view_replacement_race_guard():
    """#90: Slow inspectLinkedCard/focusError must never overwrite a newer modal or view."""
    _run_ui_node_test(
        r"""
const cardDeferred = deferred();
const errDeferred = deferred();

globalThis.fetch = async (url) => {
  const path = String(url);
  if (path === "/health") return jsonResponse({ status: "ok" });
  if (path.startsWith("/decks?")) {
    return jsonResponse([{ id: 1, name: "Cloud", description: "" }]);
  }
  if (path.startsWith("/decks/1/due")) return jsonResponse([]);
  if (path.startsWith("/cards?deck_id=1&")) return jsonResponse([]);
  if (path.startsWith("/errors?")) {
    return jsonResponse([
      {
        id: 10, attempted: "old", corrected: "new", rationale: "r",
        status: "approved", card_id: 202,
      },
      {
        id: 20, attempted: "draft err", corrected: "fixed err", rationale: "r2",
        status: "draft", card_id: null,
      },
    ]);
  }
  if (path === "/cards/202") return cardDeferred.promise;
  if (path === "/decks/99") {
    return jsonResponse({ id: 99, name: "Slow Deck", description: "" });
  }
  if (path.startsWith("/cards?deck_id=99")) {
    return jsonResponse([
      {
        id: 202, deck_id: 99, front: "F", back: "B", kind: "vocabulary",
        due_date: "2026-01-01", repetitions: 0,
      },
    ]);
  }
  if (path.startsWith("/decks/99/due")) return jsonResponse([]);
  if (path === "/errors/303") return errDeferred.promise;
  if (path === "/templates") return jsonResponse([]);
  if (path.startsWith("/sources")) return jsonResponse([]);
  if (path.startsWith("/analytics/learning")) return emptyAnalytics();
  if (path.startsWith("/study/next")) {
    return jsonResponse({
      card_id: 300, deck_id: 1, front: "Study Q", kind: "vocabulary",
      source_label: "error:303", error_id: 303, due_date: "2026-01-01",
      repetitions: 0, interval_days: 0, ease_factor: 2.5,
    });
  }
  return jsonResponse({ detail: `unhandled ${path}` }, 404);
};

await import(appUrl);
await flush();

// Slow inspectLinkedCard(202) while user opens Editar ERR-20 modal
const main = byId.get("main-content");
byId.get("nav-errors").click();
await flush();
findButtonByText(main, "Tarjeta #202").click();
await flush(2);

const err20Card = main.querySelector('.error-card[data-error-id="20"]');
findButtonByText(err20Card, "Editar").click();
await flush(2);
assert.equal(byId.get("modal-title").textContent, "Editar ERR-20");

cardDeferred.resolve(
  jsonResponse({
    id: 202, deck_id: 99, front: "F", back: "B", kind: "vocabulary",
    due_date: "2026-01-01", repetitions: 0,
  })
);
await flush();
assert.equal(byId.get("modal-backdrop").hidden, false);
assert.equal(
  byId.get("modal-title").textContent,
  "Editar ERR-20",
  "Slow inspectLinkedCard must not overwrite Editar ERR-20 modal"
);

// Slow focusError(303) while user navigates to dashboard
byId.get("modal-close-btn").click();
await flush();
byId.get("nav-study").click();
await flush();
findButtonByText(main, "ERR-303").click();
await flush(2);
byId.get("nav-dashboard").click();
await flush(2);

errDeferred.resolve(
  jsonResponse({
    id: 303, attempted: "a", corrected: "b", rationale: "c",
    status: "approved", card_id: 300,
  })
);
await flush();
assert.equal(
  byId.get("mobile-view-title").textContent,
  "Cabina",
  "Slow focusError must not yank user away from newer view"
);
"""
    )


def test_ui_beyond_cap_deck_and_concurrent_card_deletion_guard():
    """#90 + concurrency: beyond-cap deck opens cleanly; deleted card is not resurrected."""
    _run_ui_node_test(
        r"""
globalThis.fetch = async (url) => {
  const path = String(url);
  if (path === "/health") return jsonResponse({ status: "ok" });
  if (path.startsWith("/decks?")) {
    return jsonResponse([{ id: 1, name: "Deck 1", description: "" }]);
  }
  if (path.startsWith("/decks/1/due")) return jsonResponse([]);
  if (path.startsWith("/cards?deck_id=1&")) return jsonResponse([]);
  if (path.startsWith("/errors?")) {
    return jsonResponse([
      {
        id: 30, attempted: "a", corrected: "b", rationale: "r",
        status: "approved", card_id: 301,
      },
      {
        id: 31, attempted: "c", corrected: "d", rationale: "r",
        status: "approved", card_id: 302,
      },
    ]);
  }
  if (path === "/cards/301") {
    return jsonResponse({
      id: 301, deck_id: 1001, front: "Beyond Cap Q", back: "A",
      kind: "vocabulary", due_date: "2026-01-01", repetitions: 0, error_id: 30,
    });
  }
  if (path === "/decks/1001") {
    return jsonResponse({ id: 1001, name: "Beyond Cap Deck", description: "" });
  }
  if (path.startsWith("/cards?deck_id=1001")) {
    return jsonResponse([
      {
        id: 301, deck_id: 1001, front: "Beyond Cap Q", back: "A",
        kind: "vocabulary", due_date: "2026-01-01", repetitions: 0, error_id: 30,
      },
    ]);
  }
  if (path.startsWith("/decks/1001/due")) {
    return jsonResponse([
      {
        id: 301, deck_id: 1001, front: "Beyond Cap Q", back: "A",
        kind: "vocabulary", due_date: "2026-01-01", repetitions: 0, error_id: 30,
      },
    ]);
  }
  if (path === "/cards/302") {
    return jsonResponse({
      id: 302, deck_id: 1002, front: "Deleted Card Q", back: "A",
      kind: "vocabulary", due_date: "2026-01-01", repetitions: 0, error_id: 31,
    });
  }
  if (path === "/decks/1002") {
    return jsonResponse({ id: 1002, name: "Deck 1002", description: "" });
  }
  if (path.startsWith("/cards?deck_id=1002")) return jsonResponse([]);
  if (path.startsWith("/decks/1002/due")) return jsonResponse([]);
  if (path === "/templates") return jsonResponse([]);
  if (path.startsWith("/sources")) return jsonResponse([]);
  if (path.startsWith("/analytics/learning")) return emptyAnalytics();
  return jsonResponse({ detail: `unhandled ${path}` }, 404);
};

await import(appUrl);
await flush();

const main = byId.get("main-content");
const modalBody = byId.get("modal-body");
const toasts = byId.get("toast-region");
byId.get("nav-errors").click();
await flush();

// 1. Beyond-cap deck opens cleanly with no error toast
findButtonByText(main, "Tarjeta #301").click();
await flush();
assert.equal(byId.get("modal-backdrop").hidden, false);
assert.equal(byId.get("modal-title").textContent, "Beyond Cap Deck");
const card301 = modalBody.querySelector('.card-preview-item[data-card-id="301"]');
assert.ok(card301 && card301.classList.contains("card-preview-item-highlight"));
assert.equal(toasts.querySelectorAll(".toast-error").length, 0);

// 2. Concurrently deleted card: must not resurrect or highlight; must show honest toast
byId.get("modal-close-btn").click();
await flush();
findButtonByText(main, "Tarjeta #302").click();
await flush();
assert.equal(byId.get("modal-backdrop").hidden, true);
assert.equal(modalBody.querySelector('.card-preview-item[data-card-id="302"]'), null);
assert.ok(toasts.querySelectorAll(".toast-error").length >= 1);
"""
    )


def test_ui_focus_error_clears_stale_error_and_ignores_background_reload_failure():
    """#90: focusError clears stale errorsError on GET /errors/{id} fallback."""
    _run_ui_node_test(
        r"""
let errorsCallCount = 0;

globalThis.fetch = async (url) => {
  const path = String(url);
  if (path === "/health") return jsonResponse({ status: "ok" });
  if (path.startsWith("/decks?")) {
    return jsonResponse([{ id: 1, name: "Cloud", description: "" }]);
  }
  if (path.startsWith("/decks/1/due")) return jsonResponse([]);
  if (path.startsWith("/cards?deck_id=1&")) {
    return jsonResponse([
      {
        id: 420, deck_id: 1, front: "Q42", back: "A42", kind: "vocabulary",
        due_date: "2026-01-01", repetitions: 0, error_id: 42,
      },
    ]);
  }
  if (path.startsWith("/errors?")) {
    errorsCallCount += 1;
    return jsonResponse({ detail: "Temporary DB failure" }, 500);
  }
  if (path === "/errors/42") {
    return jsonResponse({
      id: 42, attempted: "bad", corrected: "good", rationale: "why",
      status: "approved", card_id: 420,
    });
  }
  if (path === "/templates") return jsonResponse([]);
  if (path.startsWith("/sources")) return jsonResponse([]);
  if (path.startsWith("/analytics/learning")) return emptyAnalytics();
  if (path.startsWith("/study/next")) {
    return jsonResponse({
      card_id: 420, deck_id: 1, front: "Q42", kind: "vocabulary",
      source_label: "error:42", error_id: 42, due_date: "2026-01-01",
      repetitions: 0, interval_days: 0, ease_factor: 2.5,
    });
  }
  return jsonResponse({ detail: `unhandled ${path}` }, 404);
};

await import(appUrl);
await flush();

const main = byId.get("main-content");
byId.get("nav-errors").click();
await flush();
assert.ok(main.querySelector(".inline-error-box"), "Expected inline error box");

byId.get("nav-study").click();
await flush();
findButtonByText(main, "ERR-42").click();
await flush();

assert.equal(main.querySelector(".inline-error-box"), null, "errorsError should clear");
const err42 = main.querySelector('.error-card[data-error-id="42"]');
assert.ok(err42 && err42.classList.contains("error-card-highlight"));
const approvedCol = main.querySelector('section[aria-label="Columna Aprobado"]');
assert.equal(approvedCol.dataset.mobileHidden, "false");
assert.ok(errorsCallCount >= 1);
"""
    )


def test_ui_background_reload_failure_does_not_hide_focused_cached_error():
    """#90: Background loadErrors() failure after focusing cached error must not hide board."""
    _run_ui_node_test(
        r"""
let errorsCallCount = 0;
const discardReloadDeferred = deferred();

globalThis.fetch = async (url, opts = {}) => {
  const path = String(url);
  if (path === "/health") return jsonResponse({ status: "ok" });
  if (path.startsWith("/decks?")) {
    return jsonResponse([{ id: 1, name: "Cloud", description: "" }]);
  }
  if (path.startsWith("/decks/1/due")) return jsonResponse([]);
  if (path.startsWith("/cards?deck_id=1&")) {
    return jsonResponse([
      {
        id: 101, deck_id: 1, front: "Q10", back: "A10", kind: "vocabulary",
        due_date: "2026-01-01", repetitions: 0, error_id: 10,
      },
    ]);
  }
  if (path.startsWith("/errors?")) {
    errorsCallCount += 1;
    if (errorsCallCount === 1) {
      return jsonResponse([
        {
          id: 10, attempted: "a10", corrected: "c10", rationale: "r10",
          status: "approved", card_id: 101,
        },
        {
          id: 20, attempted: "a20", corrected: "c20", rationale: "r20",
          status: "draft", card_id: null,
        },
      ]);
    }
    return discardReloadDeferred.promise;
  }
  if (path === "/errors/20/discard" && opts.method === "POST") {
    return jsonResponse({
      id: 20, attempted: "a20", corrected: "c20", rationale: "r20",
      status: "discarded", card_id: null,
    });
  }
  if (path === "/templates") return jsonResponse([]);
  if (path.startsWith("/sources")) return jsonResponse([]);
  if (path.startsWith("/analytics/learning")) return emptyAnalytics();
  return jsonResponse({ detail: `unhandled ${path}` }, 404);
};

await import(appUrl);
await flush();

const main = byId.get("main-content");
byId.get("nav-errors").click();
await flush();

const err20 = main.querySelector('.error-card[data-error-id="20"]');
findButtonByText(err20, "Descartar").click();
await flush(2);

findButtonByText(main, "Tarjeta #101").click();
await flush(2);
findButtonByText(byId.get("modal-body"), "ERR-10").click();
await flush(2);

discardReloadDeferred.resolve(jsonResponse({ detail: "Server error" }, 500));
await flush();

assert.equal(main.querySelector(".inline-error-box"), null);
const err10 = main.querySelector('.error-card[data-error-id="10"]');
assert.ok(err10 && err10.classList.contains("error-card-highlight"));
"""
    )


def test_ui_cached_focus_error_preserves_pending_post_mutation_reload():
    """#92: Cached focusError must not invalidate an in-flight post-mutation reload."""
    _run_ui_node_test(
        r"""
let errorsCallCount = 0;
const discardReloadDeferred = deferred();

globalThis.fetch = async (url, opts = {}) => {
  const path = String(url);
  if (path === "/health") return jsonResponse({ status: "ok" });
  if (path.startsWith("/decks?")) {
    return jsonResponse([{ id: 1, name: "Cloud", description: "" }]);
  }
  if (path.startsWith("/decks/1/due")) return jsonResponse([]);
  if (path.startsWith("/cards?deck_id=1&")) {
    return jsonResponse([
      {
        id: 101, deck_id: 1, front: "Q10", back: "A10", kind: "vocabulary",
        due_date: "2026-01-01", repetitions: 0, error_id: 10,
      },
    ]);
  }
  if (path.startsWith("/errors?")) {
    errorsCallCount += 1;
    if (errorsCallCount === 1) {
      return jsonResponse([
        {
          id: 10, attempted: "a10", corrected: "c10", rationale: "r10",
          status: "approved", card_id: 101,
        },
        {
          id: 20, attempted: "a20", corrected: "c20", rationale: "r20",
          status: "draft", card_id: null,
        },
      ]);
    }
    return discardReloadDeferred.promise;
  }
  if (path === "/errors/20/discard" && opts.method === "POST") {
    return jsonResponse({
      id: 20, attempted: "a20", corrected: "c20", rationale: "r20",
      status: "discarded", card_id: null,
    });
  }
  if (path === "/templates") return jsonResponse([]);
  if (path.startsWith("/sources")) return jsonResponse([]);
  if (path.startsWith("/analytics/learning")) return emptyAnalytics();
  return jsonResponse({ detail: `unhandled ${path}` }, 404);
};

await import(appUrl);
await flush();

const main = byId.get("main-content");
byId.get("nav-errors").click();
await flush();

const err20Before = main.querySelector('.error-card[data-error-id="20"]');
findButtonByText(err20Before, "Descartar").click();
await flush(2);

findButtonByText(main, "Tarjeta #101").click();
await flush(2);
findButtonByText(byId.get("modal-body"), "ERR-10").click();
await flush(2);

discardReloadDeferred.resolve(
  jsonResponse([
    {
      id: 10, attempted: "a10", corrected: "c10", rationale: "r10",
      status: "approved", card_id: 101,
    },
    {
      id: 20, attempted: "a20", corrected: "c20", rationale: "r20",
      status: "discarded", card_id: null,
    },
  ])
);
await flush();

const discardedCol = main.querySelector('section[aria-label="Columna Descartado"]');
assert.ok(discardedCol.querySelector('.error-card[data-error-id="20"]'));
const err10 = main.querySelector('.error-card[data-error-id="10"]');
assert.ok(err10 && err10.classList.contains("error-card-highlight"));
"""
    )


def test_ui_beyond_cap_focused_error_preserved_without_resurrecting_deleted():
    """#94: Capped reload preserves beyond-cap focused error without resurrecting deleted."""
    _run_ui_node_test(
        r"""
let firstCappedReloadDeferred = null;
let reloadPhase = 0;

function makePage(offset) {
  const arr = [];
  for (let i = 0; i < 100; i += 1) {
    const id = offset + i + 1;
    arr.push({
      id, attempted: `a${id}`, corrected: `c${id}`,
      rationale: "r", status: "draft", card_id: null,
    });
  }
  return arr;
}

globalThis.fetch = async (url, opts = {}) => {
  const path = String(url);
  if (path === "/health") return jsonResponse({ status: "ok" });
  if (path.startsWith("/decks?")) {
    return jsonResponse([{ id: 1, name: "Cloud", description: "" }]);
  }
  if (path.startsWith("/decks/1/due")) return jsonResponse([]);
  if (path.startsWith("/cards?deck_id=1&")) {
    return jsonResponse([
      {
        id: 10500, deck_id: 1, front: "Q1050", back: "A1050",
        kind: "vocabulary", due_date: "2026-01-01", repetitions: 0, error_id: 1050,
      },
    ]);
  }
  if (path.startsWith("/errors?")) {
    const u = new URL(`http://local${path}`);
    const offset = Number(u.searchParams.get("offset") || "0");
    if (offset === 0) reloadPhase += 1;
    if (reloadPhase === 2 && offset === 0) {
      firstCappedReloadDeferred = deferred();
      return firstCappedReloadDeferred.promise;
    }
    return jsonResponse(makePage(offset));
  }
  if (path === "/errors/1050" && (!opts.method || opts.method === "GET")) {
    return jsonResponse({
      id: 1050, attempted: "beyond cap", corrected: "fixed beyond cap",
      rationale: "r", status: "approved", card_id: 10500,
    });
  }
  if (path === "/errors/1/discard" && opts.method === "POST") {
    return jsonResponse({
      id: 1, attempted: "a1", corrected: "c1",
      rationale: "r", status: "discarded", card_id: null,
    });
  }
  if (path.startsWith("/errors/1050") && opts.method === "DELETE") {
    return jsonResponse(null, 204);
  }
  if (path === "/templates") return jsonResponse([]);
  if (path.startsWith("/sources")) return jsonResponse([]);
  if (path.startsWith("/analytics/learning")) return emptyAnalytics();
  if (path.startsWith("/study/next")) {
    return jsonResponse({
      card_id: 10500, deck_id: 1, front: "Q1050", kind: "vocabulary",
      source_label: "error:1050", error_id: 1050, due_date: "2026-01-01",
      repetitions: 0, interval_days: 0, ease_factor: 2.5,
    });
  }
  return jsonResponse({ detail: `unhandled ${path}` }, 404);
};

await import(appUrl);
await flush(20);

const main = byId.get("main-content");
byId.get("nav-errors").click();
await flush(5);
const err1 = main.querySelector('.error-card[data-error-id="1"]');
findButtonByText(err1, "Descartar").click();
await flush(4);
assert.ok(firstCappedReloadDeferred, "Expected pending capped loadErrors reload");

byId.get("nav-study").click();
await flush(4);
findButtonByText(main, "ERR-1050").click();
await flush(4);
assert.ok(main.querySelector('.error-card[data-error-id="1050"]'));

firstCappedReloadDeferred.resolve(jsonResponse(makePage(0)));
await flush(20);

const err1050 = main.querySelector('.error-card[data-error-id="1050"]');
assert.ok(err1050, "Pending capped reload must preserve beyond-cap ERR-1050");
assert.ok(err1050.classList.contains("error-card-highlight"));

findButtonByText(err1050, "Eliminar").click();
await flush(2);
byId.get("modal-body").querySelector(".btn-danger").click();
await flush(20);

assert.equal(main.querySelector('.error-card[data-error-id="1050"]'), null);
"""
    )


def test_ui_slow_get_error_does_not_overwrite_row_updated_by_inflight_reload():
    """#96: Slow GET /errors/{id} must not overwrite a row updated by in-flight reload."""
    _run_ui_node_test(
        r"""
const initialErrorsDeferred = deferred();
const slowGetErrorDeferred = deferred();

globalThis.fetch = async (url) => {
  const path = String(url);
  if (path === "/health") return jsonResponse({ status: "ok" });
  if (path.startsWith("/decks?")) {
    return jsonResponse([{ id: 1, name: "Cloud", description: "" }]);
  }
  if (path.startsWith("/decks/1/due")) return jsonResponse([]);
  if (path.startsWith("/cards?deck_id=1&")) return jsonResponse([]);
  if (path.startsWith("/errors?")) return initialErrorsDeferred.promise;
  if (path === "/errors/50") return slowGetErrorDeferred.promise;
  if (path === "/templates") return jsonResponse([]);
  if (path.startsWith("/sources")) return jsonResponse([]);
  if (path.startsWith("/analytics/learning")) return emptyAnalytics();
  if (path.startsWith("/study/next")) {
    return jsonResponse({
      card_id: 500, deck_id: 1, front: "Q50", kind: "vocabulary",
      source_label: "error:50", error_id: 50, due_date: "2026-01-01",
      repetitions: 0, interval_days: 0, ease_factor: 2.5,
    });
  }
  return jsonResponse({ detail: `unhandled ${path}` }, 404);
};

await import(appUrl);
await flush(4);
initialErrorsDeferred.resolve(jsonResponse([]));
await flush(8);

const inflightBoardReload = deferred();
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  const path = String(url);
  if (path.startsWith("/errors?")) return inflightBoardReload.promise;
  return origFetch(url, opts);
};

const main = byId.get("main-content");
byId.get("nav-errors").click();
await flush(2);

byId.get("nav-study").click();
await flush(4);
findButtonByText(main, "ERR-50").click();
await flush(2);

inflightBoardReload.resolve(
  jsonResponse([
    {
      id: 50, attempted: "old attempt", corrected: "Fresh server correction",
      rationale: "fresh", status: "approved", card_id: 500,
    },
  ])
);
await flush(4);

slowGetErrorDeferred.resolve(
  jsonResponse({
    id: 50, attempted: "old attempt", corrected: "Stale correction",
    rationale: "stale", status: "draft", card_id: null,
  })
);
await flush(6);

const approvedCol = main.querySelector('section[aria-label="Columna Aprobado"]');
const err50 = approvedCol.querySelector('.error-card[data-error-id="50"]');
assert.ok(err50, "ERR-50 must stay in Aprobado column from fresher reload");
assert.ok(err50.classList.contains("error-card-highlight"));
assert.ok(err50.textContent.includes("Fresh server correction"));
assert.ok(!err50.textContent.includes("Stale correction"));
"""
    )


def test_ui_capped_reload_and_cached_link_drop_deleted_beyond_cap_error():
    """Sol R1 #1A: Capped reload and cached link revalidate beyond-cap errors and drop 404s."""
    _run_ui_node_test(
        r"""
let err1050Deleted = false;
let err1051Deleted = false;
let studyErrorId = 1050;

function makePage(offset) {
  const arr = [];
  for (let i = 0; i < 100; i += 1) {
    const id = offset + i + 1;
    arr.push({
      id, attempted: `a${id}`, corrected: `c${id}`,
      rationale: "r", status: "draft", card_id: id === 2 ? 200 : null,
    });
  }
  return arr;
}

globalThis.fetch = async (url, opts = {}) => {
  const path = String(url);
  if (path === "/health") return jsonResponse({ status: "ok" });
  if (path.startsWith("/decks?")) {
    return jsonResponse([{ id: 1, name: "Cloud", description: "" }]);
  }
  if (path.startsWith("/decks/1/due")) return jsonResponse([]);
  if (path.startsWith("/cards?deck_id=1&")) {
    return jsonResponse([
      {
        id: 200, deck_id: 1, front: "Q1051", back: "A1051",
        kind: "vocabulary", due_date: "2026-01-01", repetitions: 0, error_id: 1051,
      },
    ]);
  }
  if (path.startsWith("/errors?")) {
    const u = new URL(`http://local${path}`);
    const offset = Number(u.searchParams.get("offset") || "0");
    return jsonResponse(makePage(offset));
  }
  if (path === "/errors/1/discard" && opts.method === "POST") {
    return jsonResponse({
      id: 1, attempted: "a1", corrected: "c1",
      rationale: "r", status: "discarded", card_id: null,
    });
  }
  if (path === "/errors/1050") {
    if (err1050Deleted) return jsonResponse({ detail: "Not found" }, 404);
    return jsonResponse({
      id: 1050, attempted: "beyond 1050", corrected: "fixed 1050",
      rationale: "r", status: "approved", card_id: 10500,
    });
  }
  if (path === "/errors/1051") {
    if (err1051Deleted) return jsonResponse({ detail: "Not found" }, 404);
    return jsonResponse({
      id: 1051, attempted: "beyond 1051", corrected: "fixed 1051",
      rationale: "r", status: "approved", card_id: 10510,
    });
  }
  if (path === "/templates") return jsonResponse([]);
  if (path.startsWith("/sources")) return jsonResponse([]);
  if (path.startsWith("/analytics/learning")) return emptyAnalytics();
  if (path.startsWith("/study/next")) {
    return jsonResponse({
      card_id: studyErrorId * 10, deck_id: 1, front: `Q${studyErrorId}`, kind: "vocabulary",
      source_label: `error:${studyErrorId}`, error_id: studyErrorId, due_date: "2026-01-01",
      repetitions: 0, interval_days: 0, ease_factor: 2.5,
    });
  }
  if (path.startsWith("/study/") && path.endsWith("/reveal")) {
    return jsonResponse({
      card_id: 10500, back: "A1050", example_sentence: "", notes: "",
    });
  }
  if (path.startsWith("/study/") && path.endsWith("/grade") && opts.method === "POST") {
    return jsonResponse({ ok: true });
  }
  return jsonResponse({ detail: `unhandled ${path}` }, 404);
};

await import(appUrl);
await flush(20);

const main = byId.get("main-content");
const toasts = byId.get("toast-region");

// 1. Focus beyond-cap ERR-1050 so it is pinned on the board
byId.get("nav-study").click();
await flush(6);
findButtonByText(main, "ERR-1050").click();
await flush(6);
assert.ok(main.querySelector('.error-card[data-error-id="1050"]'));

// Another tab deletes ERR-1050, then this tab triggers a capped reload via discard
err1050Deleted = true;
const err1 = main.querySelector('.error-card[data-error-id="1"]');
findButtonByText(err1, "Descartar").click();
await flush(25);
assert.equal(
  main.querySelector('.error-card[data-error-id="1050"]'),
  null,
  "Capped reload must revalidate and drop deleted beyond-cap ERR-1050"
);

// 2. Focus beyond-cap ERR-1051 via Deck Inspector, then another tab deletes it before any reload
findButtonByText(main, "Tarjeta #200").click();
await flush(4);
findButtonByText(byId.get("modal-body"), "ERR-1051").click();
await flush(6);
assert.ok(main.querySelector('.error-card[data-error-id="1051"]'));

// Click cached link to ERR-1051 after another tab deletes it (no reload in between)
findButtonByText(main, "Tarjeta #200").click();
await flush(4);
err1051Deleted = true;
findButtonByText(byId.get("modal-body"), "ERR-1051").click();
await flush(6);
assert.equal(
  main.querySelector('.error-card[data-error-id="1051"]'),
  null,
  "Cached link to beyond-cap ERR-1051 must revalidate and not open stale row"
);
assert.ok(toasts.querySelectorAll(".toast-error").length >= 1);
"""
    )


def test_ui_delayed_get_error_does_not_reinsert_deleted_error_after_capped_reload():
    """Sol R1 #1B: Delayed GET /errors/{id} must not reinsert deleted row after capped reload."""
    _run_ui_node_test(
        r"""
let reloadPhase = 0;
let cappedReloadDeferred = null;
const slowGetError1050 = deferred();
let getError1050Calls = 0;

function makePage(offset) {
  const arr = [];
  for (let i = 0; i < 100; i += 1) {
    const id = offset + i + 1;
    arr.push({
      id, attempted: `a${id}`, corrected: `c${id}`,
      rationale: "r", status: "draft", card_id: id === 2 ? 200 : null,
    });
  }
  return arr;
}

globalThis.fetch = async (url, opts = {}) => {
  const path = String(url);
  if (path === "/health") return jsonResponse({ status: "ok" });
  if (path.startsWith("/decks?")) {
    return jsonResponse([{ id: 1, name: "Cloud", description: "" }]);
  }
  if (path.startsWith("/decks/1/due")) return jsonResponse([]);
  if (path.startsWith("/cards?deck_id=1&")) {
    return jsonResponse([
      {
        id: 200, deck_id: 1, front: "Q1051", back: "A1051",
        kind: "vocabulary", due_date: "2026-01-01", repetitions: 0, error_id: 1051,
      },
    ]);
  }
  if (path.startsWith("/errors?")) {
    const u = new URL(`http://local${path}`);
    const offset = Number(u.searchParams.get("offset") || "0");
    if (offset === 0) reloadPhase += 1;
    if (reloadPhase === 2 && offset === 0) {
      cappedReloadDeferred = deferred();
      return cappedReloadDeferred.promise;
    }
    return jsonResponse(makePage(offset));
  }
  if (path === "/errors/1/discard" && opts.method === "POST") {
    return jsonResponse({
      id: 1, attempted: "a1", corrected: "c1",
      rationale: "r", status: "discarded", card_id: null,
    });
  }
  if (path === "/errors/1050") {
    getError1050Calls += 1;
    if (getError1050Calls === 1) return slowGetError1050.promise;
    return jsonResponse({ detail: "Not found" }, 404);
  }
  if (path === "/templates") return jsonResponse([]);
  if (path.startsWith("/sources")) return jsonResponse([]);
  if (path.startsWith("/analytics/learning")) return emptyAnalytics();
  if (path.startsWith("/study/next")) {
    return jsonResponse({
      card_id: 10500, deck_id: 1, front: "Q1050", kind: "vocabulary",
      source_label: "error:1050", error_id: 1050, due_date: "2026-01-01",
      repetitions: 0, interval_days: 0, ease_factor: 2.5,
    });
  }
  return jsonResponse({ detail: `unhandled ${path}` }, 404);
};

await import(appUrl);
await flush(20);

const main = byId.get("main-content");
const toasts = byId.get("toast-region");

// Start a capped board reload that stays in flight
byId.get("nav-errors").click();
await flush(4);
const err1 = main.querySelector('.error-card[data-error-id="1"]');
findButtonByText(err1, "Descartar").click();
await flush(4);
assert.ok(cappedReloadDeferred, "Expected pending capped reload");

// Navigate to Study and click ERR-1050; first GET /errors/1050 stays pending
byId.get("nav-study").click();
await flush(4);
findButtonByText(main, "ERR-1050").click();
await flush(4);

// Capped reload finishes (hasMore === true) while ERR-1050 was deleted on server
cappedReloadDeferred.resolve(jsonResponse(makePage(0)));
await flush(20);

// Delayed pre-deletion GET /errors/1050 #1 resolves with stale 200
slowGetError1050.resolve(
  jsonResponse({
    id: 1050, attempted: "stale", corrected: "stale fix",
    rationale: "r", status: "approved", card_id: 10500,
  })
);
await flush(10);

assert.equal(getError1050Calls, 2, "Must revalidate instead of inserting stale pre-reload row");
assert.equal(
  main.querySelector('.error-card[data-error-id="1050"]'),
  null,
  "Deleted ERR-1050 must not be reinserted"
);
assert.ok(toasts.querySelectorAll(".toast-error").length >= 1);
"""
    )


def test_ui_inspect_linked_card_beyond_1000_card_deck_cap():
    """Sol R1 #2: Beyond-1000 card opens when hasMore; !hasMore still treats missing as deleted."""
    _run_ui_node_test(
        r"""
let card1051Calls = 0;

function makeCardPage(deckId, offset) {
  const arr = [];
  for (let i = 0; i < 100; i += 1) {
    const id = offset + i + 1;
    arr.push({
      id, deck_id: deckId, front: `Q${id}`, back: `A${id}`,
      kind: "vocabulary", due_date: "2026-01-01", repetitions: 0, error_id: null,
    });
  }
  return arr;
}

globalThis.fetch = async (url) => {
  const path = String(url);
  if (path === "/health") return jsonResponse({ status: "ok" });
  if (path.startsWith("/decks?")) {
    return jsonResponse([
      { id: 1, name: "Huge Deck", description: "" },
      { id: 2, name: "Small Deck", description: "" },
    ]);
  }
  if (path.startsWith("/decks/1/due")) return jsonResponse([]);
  if (path.startsWith("/decks/2/due")) return jsonResponse([]);
  if (path.startsWith("/cards?deck_id=1&")) {
    const u = new URL(`http://local${path}`);
    const offset = Number(u.searchParams.get("offset") || "0");
    return jsonResponse(makeCardPage(1, offset));
  }
  if (path.startsWith("/cards?deck_id=2&")) return jsonResponse([]);
  if (path.startsWith("/errors?")) {
    return jsonResponse([
      { id: 30, attempted: "a", corrected: "b", rationale: "r", status: "approved", card_id: 1050 },
      { id: 31, attempted: "c", corrected: "d", rationale: "r", status: "approved", card_id: 1051 },
      { id: 32, attempted: "e", corrected: "f", rationale: "r", status: "approved", card_id: 2050 },
    ]);
  }
  if (path === "/cards/1050") {
    return jsonResponse({
      id: 1050, deck_id: 1, front: "Beyond 1000 Q", back: "Beyond 1000 A",
      kind: "vocabulary", due_date: "2026-01-01", repetitions: 0, error_id: 30,
    });
  }
  if (path === "/cards/1051") {
    card1051Calls += 1;
    if (card1051Calls === 1) {
      return jsonResponse({
        id: 1051, deck_id: 1, front: "Vanished Q", back: "Vanished A",
        kind: "vocabulary", due_date: "2026-01-01", repetitions: 0, error_id: 31,
      });
    }
    return jsonResponse({ detail: "Not found" }, 404);
  }
  if (path === "/cards/2050") {
    return jsonResponse({
      id: 2050, deck_id: 2, front: "Deleted Small Deck Q", back: "A",
      kind: "vocabulary", due_date: "2026-01-01", repetitions: 0, error_id: 32,
    });
  }
  if (path === "/templates") return jsonResponse([]);
  if (path.startsWith("/sources")) return jsonResponse([]);
  if (path.startsWith("/analytics/learning")) return emptyAnalytics();
  return jsonResponse({ detail: `unhandled ${path}` }, 404);
};

await import(appUrl);
await flush(25);

const main = byId.get("main-content");
const modalBody = byId.get("modal-body");
const toasts = byId.get("toast-region");
byId.get("nav-errors").click();
await flush(6);

// 1. Valid card beyond 1,000-card deck cap opens and highlights cleanly
findButtonByText(main, "Tarjeta #1050").click();
await flush(25);
assert.equal(byId.get("modal-backdrop").hidden, false);
assert.equal(byId.get("modal-title").textContent, "Huge Deck");
const card1050 = modalBody.querySelector('.card-preview-item[data-card-id="1050"]');
assert.ok(card1050 && card1050.classList.contains("card-preview-item-highlight"));
assert.equal(toasts.querySelectorAll(".toast-error").length, 0);

// 2. Beyond-cap card deleted before re-check shows honest toast and does not open
byId.get("modal-close-btn").click();
await flush(4);
findButtonByText(main, "Tarjeta #1051").click();
await flush(25);
assert.equal(byId.get("modal-backdrop").hidden, true);
assert.equal(card1051Calls, 2);
assert.equal(toasts.querySelectorAll(".toast-error").length, 1);

// 3. Uncapped deck (!hasMore) missing card still treated as deleted
findButtonByText(main, "Tarjeta #2050").click();
await flush(10);
assert.equal(byId.get("modal-backdrop").hidden, true);
assert.equal(toasts.querySelectorAll(".toast-error").length, 2);
"""
    )


def test_ui_command_palette_prevents_slow_card_lookup_from_stealing_focus():
    """Sol R1 #3: Opening command palette via Ctrl+K stops slow card lookup from stealing focus."""
    _run_ui_node_test(
        r"""
const slowCardDeferred = deferred();

globalThis.fetch = async (url) => {
  const path = String(url);
  if (path === "/health") return jsonResponse({ status: "ok" });
  if (path.startsWith("/decks?")) {
    return jsonResponse([{ id: 1, name: "Cloud", description: "" }]);
  }
  if (path.startsWith("/decks/1/due")) return jsonResponse([]);
  if (path.startsWith("/cards?deck_id=1&")) return jsonResponse([]);
  if (path.startsWith("/errors?")) {
    return jsonResponse([
      { id: 90, attempted: "a", corrected: "b", rationale: "r", status: "approved", card_id: 901 },
    ]);
  }
  if (path === "/cards/901") return slowCardDeferred.promise;
  if (path === "/decks/99") {
    return jsonResponse({ id: 99, name: "Other Deck", description: "" });
  }
  if (path.startsWith("/cards?deck_id=99&")) {
    return jsonResponse([
      {
        id: 901, deck_id: 99, front: "Slow Card Q", back: "Slow Card A",
        kind: "vocabulary", due_date: "2026-01-01", repetitions: 0, error_id: 90,
      },
    ]);
  }
  if (path.startsWith("/decks/99/due")) return jsonResponse([]);
  if (path === "/templates") return jsonResponse([]);
  if (path.startsWith("/sources")) return jsonResponse([]);
  if (path.startsWith("/analytics/learning")) return emptyAnalytics();
  return jsonResponse({ detail: `unhandled ${path}` }, 404);
};

await import(appUrl);
await flush(8);

const main = byId.get("main-content");
const cmdBackdrop = byId.get("command-palette-backdrop");
const cmdInput = byId.get("cmd-input");

byId.get("nav-errors").click();
await flush(4);

// Click Tarjeta #901 -> triggers slow GET /cards/901 (not cached under numeric deck id)
findButtonByText(main, "Tarjeta #901").click();
await flush(2);

// User opens Command Palette with Ctrl+K while lookup is pending
document.dispatchEvent({
  type: "keydown",
  ctrlKey: true,
  key: "k",
  preventDefault() {},
  stopPropagation() {},
});
await flush(2);

assert.equal(cmdBackdrop.hidden, false, "Command palette should be open");
assert.equal(document.activeElement, cmdInput, "Command palette input should have focus");

// Now slow card lookup resolves
slowCardDeferred.resolve(
  jsonResponse({
    id: 901, deck_id: 99, front: "Slow Card Q", back: "Slow Card A",
    kind: "vocabulary", due_date: "2026-01-01", repetitions: 0, error_id: 90,
  })
);
await flush(8);

assert.equal(byId.get("modal-backdrop").hidden, true, "Delayed inspector must not open");
assert.equal(cmdBackdrop.hidden, false, "Command palette must stay open");
assert.equal(document.activeElement, cmdInput, "Command palette must retain focus");
"""
    )
