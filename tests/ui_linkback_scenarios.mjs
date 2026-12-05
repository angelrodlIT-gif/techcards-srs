/**
 * Deterministic Node.js regression suite for TechCards SRS UI bidirectional
 * card <-> error link-back (#16) and concurrency/cap guards
 * (#90, #92, #94, #96, #112, #114, #116).
 *
 * Runs directly against the real ES module `app/static/ui/app.js` using a
 * minimal in-memory DOM & controllable `fetch` harness (zero npm dependencies).
 */

import assert from "node:assert/strict";

/* ==========================================================================
   Minimal DOM + Browser Globals Shim
   ========================================================================== */

class FakeClassList {
  constructor(el) {
    this.el = el;
    this.set = new Set();
  }
  _syncFromString(str) {
    this.set = new Set(String(str || "").split(/\s+/).filter(Boolean));
  }
  _toString() {
    return Array.from(this.set).join(" ");
  }
  add(...names) {
    names.forEach((n) => n && this.set.add(n));
  }
  remove(...names) {
    names.forEach((n) => this.set.delete(n));
  }
  toggle(name, force) {
    if (force === undefined) {
      if (this.set.has(name)) {
        this.set.delete(name);
        return false;
      }
      this.set.add(name);
      return true;
    }
    if (force) {
      this.set.add(name);
      return true;
    }
    this.set.delete(name);
    return false;
  }
  contains(name) {
    return this.set.has(name);
  }
}

class FakeNode {
  constructor(nodeType = 1) {
    this.nodeType = nodeType;
    this.parentNode = null;
    this.childNodes = [];
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
}

class FakeTextNode extends FakeNode {
  constructor(text) {
    super(3);
    this._text = String(text ?? "");
  }
  get textContent() {
    return this._text;
  }
  set textContent(v) {
    this._text = String(v ?? "");
  }
}

class FakeElement extends FakeNode {
  constructor(tagName) {
    super(1);
    this.tagName = String(tagName || "DIV").toUpperCase();
    this.attributes = new Map();
    this.dataset = {};
    this.listeners = new Map();
    this.classList = new FakeClassList(this);
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = "";
    this.style = {};
    this.scrollIntoViewCalls = 0;
  }

  get id() {
    return this.attributes.get("id") || "";
  }
  set id(v) {
    this.attributes.set("id", String(v));
  }

  get className() {
    return this.classList._toString();
  }
  set className(v) {
    this.classList._syncFromString(v);
  }

  get textContent() {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    this.childNodes = [];
    if (v !== null && v !== undefined && String(v) !== "") {
      const tn = new FakeTextNode(String(v));
      tn.parentNode = this;
      this.childNodes.push(tn);
    }
  }

  setAttribute(k, v) {
    const val = String(v);
    this.attributes.set(k, val);
    if (k === "class") this.classList._syncFromString(val);
    if (k === "id") this.attributes.set("id", val);
    if (k.startsWith("data-")) {
      const camel = k
        .slice(5)
        .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[camel] = val;
    }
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
      const child = n instanceof FakeNode ? n : new FakeTextNode(String(n));
      child.remove();
      child.parentNode = this;
      this.childNodes.push(child);
    }
  }
  replaceChildren(...nodes) {
    for (const c of this.childNodes) c.parentNode = null;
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
    this.dispatchEvent({ type: "click", target: this, preventDefault() {}, stopPropagation() {} });
  }
  focus() {
    globalThis.document.activeElement = this;
  }
  scrollIntoView() {
    this.scrollIntoViewCalls += 1;
  }
  contains(node) {
    if (node === this) return true;
    for (const c of this.childNodes) {
      if (c === node) return true;
      if (c instanceof FakeElement && c.contains(node)) return true;
    }
    return false;
  }

  _matches(selector) {
    if (!selector) return false;
    const trimmed = selector.trim();
    if (trimmed.includes(",")) {
      return trimmed.split(",").some((part) => this._matches(part));
    }
    const attrEq = /^\[([a-zA-Z0-9_-]+)="([^"]*)"\]$/.exec(trimmed);
    if (attrEq) {
      const [, attr, expected] = attrEq;
      if (attr.startsWith("data-")) {
        const camel = attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        return this.dataset[camel] === expected || this.attributes.get(attr) === expected;
      }
      return this.attributes.get(attr) === expected;
    }
    const attrOnly = /^\[([a-zA-Z0-9_-]+)\]$/.exec(trimmed);
    if (attrOnly) {
      return this.attributes.has(attrOnly[1]);
    }
    if (trimmed.startsWith(".")) {
      return this.classList.contains(trimmed.slice(1));
    }
    if (trimmed.startsWith("#")) {
      return this.id === trimmed.slice(1);
    }
    const tagOnly = /^[a-zA-Z0-9]+$/.exec(trimmed);
    if (tagOnly) {
      return this.tagName === trimmed.toUpperCase();
    }
    return false;
  }

  querySelectorAll(selector) {
    const out = [];
    const walk = (el) => {
      for (const child of el.childNodes) {
        if (child instanceof FakeElement) {
          if (child._matches(selector)) out.push(child);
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

const byId = new Map();
function makeEl(id, tag = "div", hidden = false) {
  const el = new FakeElement(tag);
  if (id) {
    el.id = id;
    byId.set(id, el);
  }
  el.hidden = hidden;
  return el;
}

const rootBody = makeEl("", "body");
const docEl = makeEl("", "html");

// Populate all IDs expected by app.js
[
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
  ["demo-banner-title", "strong", false],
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
].forEach(([id, tag, hidden]) => {
  rootBody.append(makeEl(id, tag, hidden));
});

const docListeners = new Map();
globalThis.Node = FakeNode;
globalThis.document = {
  documentElement: docEl,
  body: rootBody,
  hidden: false,
  activeElement: null,
  getElementById: (id) => byId.get(id) || null,
  createElement: (tag) => new FakeElement(tag),
  createElementNS: (_ns, tag) => new FakeElement(tag),
  createTextNode: (text) => new FakeTextNode(text),
  querySelectorAll: (sel) => rootBody.querySelectorAll(sel),
  querySelector: (sel) => rootBody.querySelector(sel),
  addEventListener: (type, fn) => {
    if (!docListeners.has(type)) docListeners.set(type, []);
    docListeners.get(type).push(fn);
  },
};

globalThis.window = {
  location: { href: "http://127.0.0.1:8000/ui/", search: "" },
  history: { replaceState() {} },
  matchMedia: () => ({ matches: true }),
  setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms || 0, 5)),
  clearTimeout: (id) => clearTimeout(id),
};

Object.defineProperty(globalThis, "navigator", {
  value: { platform: "Linux", userAgent: "NodeTest" },
  configurable: true,
});

const storageMap = new Map();
globalThis.localStorage = {
  getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
  setItem: (k, v) => storageMap.set(k, String(v)),
};

globalThis.URL.createObjectURL = () => "blob:test";
globalThis.URL.revokeObjectURL = () => {};

/* ==========================================================================
   Controllable Mock Fetch
   ========================================================================== */

let fetchHandler = async () => jsonResponse(200, []);

function jsonResponse(status, body) {
  const text = status === 204 ? "" : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return text;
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

globalThis.fetch = async (url, opts = {}) => fetchHandler(String(url), opts);
globalThis.__TECHCARDS_SKIP_AUTO_INIT__ = true;

const { state, actions, modal, resetLinkbackTracking } = await import(
  "../app/static/ui/app.js"
);

/* ==========================================================================
   Helper Utilities for Scenarios
   ========================================================================== */

function resetAllState() {
  modal.close({ immediate: true });
  resetLinkbackTracking();
  state.demoMode = false;
  state.demoData = null;
  state.view = "dashboard";
  state.errorsMobileCol = "draft";
  state.decks = [];
  state.deckStats = {};
  state.selectedDeckId = "";
  state.errors = [];
  state.errorsLoading = false;
  state.errorsError = "";
  state.highlightedErrorId = "";
  byId.get("toast-region").replaceChildren();
  byId.get("main-content").replaceChildren();
}

function getToastMessages() {
  return byId
    .get("toast-region")
    .querySelectorAll(".toast-msg")
    .map((el) => el.textContent);
}

function makePageSlice(items, url) {
  const parsed = new URL(url, "http://127.0.0.1");
  const offset = Number(parsed.searchParams.get("offset") || 0);
  const limit = Number(parsed.searchParams.get("limit") || 100);
  return items.slice(offset, offset + limit);
}

async function flushMicrotasks(turns = 40) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
  await new Promise((r) => setTimeout(r, 0));
}

const scenarios = [];
function scenario(name, fn) {
  scenarios.push({ name, fn });
}

/* ==========================================================================
   Scenario 1 (#16 & #90): focusError clears prior list error on GET /errors/{id}
   ========================================================================== */
scenario("#90 focusError clears errorsError and highlights target after list failure", async () => {
  resetAllState();
  state.view = "errors";
  state.errors = [];
  state.errorsError = "Error 503: temporary list outage";

  fetchHandler = async (url) => {
    if (url === "/errors/502") {
      return jsonResponse(200, {
        id: 502,
        attempted: "depends of",
        corrected: "depends on",
        rationale: "preposition",
        status: "approved",
        card_id: 1003,
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  await actions.focusError("502");

  assert.equal(state.view, "errors");
  assert.equal(state.errorsError, "");
  assert.equal(state.highlightedErrorId, "502");
  assert.equal(state.errorsMobileCol, "approved");
  assert.equal(state.errors.length, 1);
  assert.equal(state.errors[0].id, "502");
  const highlighted = byId.get("main-content").querySelector('[data-error-id="502"]');
  assert.ok(highlighted, "Expected ERR-502 card rendered on errors board");
  assert.ok(highlighted.classList.contains("error-card-highlighted"));
});

/* ==========================================================================
   Scenario 2 (#90): inspectLinkedCard fetches beyond-cap deck & opens inspector
   ========================================================================== */
scenario("#90 inspectLinkedCard fetches deck outside 1,000-deck cap and highlights card", async () => {
  resetAllState();
  state.view = "errors";
  state.decks = [{ id: "1", name: "Deck 1", description: "" }];
  state.deckStats = {
    "1": { total: 0, due: 0, mastered: 0, cards: [], cardsCapped: false, dueCapped: false },
  };

  const targetCard = {
    id: 2050,
    deck_id: 1200,
    front: "Beyond-cap deck card",
    back: "Answer",
    kind: "interview_phrase",
    error_id: 502,
    repetitions: 1,
    interval_days: 1,
    ease_factor: 2.5,
    due_date: state.todayKey,
  };

  fetchHandler = async (url) => {
    if (url === "/cards/2050") return jsonResponse(200, targetCard);
    if (url === "/decks/1200") return jsonResponse(200, { id: 1200, name: "Deck 1200", description: "Beyond cap" });
    if (url.startsWith("/decks/1200/due")) return jsonResponse(200, makePageSlice([targetCard], url));
    if (url.startsWith("/cards?deck_id=1200")) return jsonResponse(200, makePageSlice([targetCard], url));
    throw new Error(`Unexpected fetch: ${url}`);
  };

  await actions.inspectLinkedCard("2050");

  assert.ok(state.decks.some((d) => d.id === "1200"), "Expected deck 1200 upserted into state.decks");
  assert.equal(state.deckStats["1200"].total, 1);
  assert.equal(state.deckStats["1200"].due, 1);
  assert.equal(modal.isOpen(), true);
  assert.equal(byId.get("modal-title").textContent, "Deck 1200");
  const cardEl = byId.get("modal-body").querySelector('[data-card-id="2050"]');
  assert.ok(cardEl, "Expected highlighted card in deck inspector");
  assert.ok(cardEl.classList.contains("card-preview-item-highlighted"));
  assert.equal(getToastMessages().length, 0);
});

/* ==========================================================================
   Scenario 3 (#90): slow inspectLinkedCard never replaces newer modal or view
   ========================================================================== */
scenario("#90 slow inspectLinkedCard never replaces newer open modal or view change", async () => {
  resetAllState();
  state.view = "errors";
  state.decks = [{ id: "10", name: "Deck 10", description: "" }];
  state.deckStats = {
    "10": { total: 0, due: 0, mastered: 0, cards: [], cardsCapped: false, dueCapped: false },
  };

  const cardDeferred = deferred();
  fetchHandler = async (url) => {
    if (url === "/cards/999") return cardDeferred.promise;
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const inspectPromise = actions.inspectLinkedCard("999");

  // User opens an error edit modal while inspectLinkedCard is still in flight
  actions.openEditErrorModal({
    id: "50",
    attempted: "a",
    corrected: "b",
    rationale: "c",
    status: "draft",
  });
  assert.equal(byId.get("modal-title").textContent, "Editar ERR-50");

  cardDeferred.resolve(
    jsonResponse(200, {
      id: 999,
      deck_id: 10,
      front: "Late card",
      back: "Late back",
      kind: "vocabulary",
      due_date: state.todayKey,
      repetitions: 0,
      interval_days: 0,
      ease_factor: 2.5,
    })
  );
  await inspectPromise;

  assert.equal(modal.isOpen(), true);
  assert.equal(byId.get("modal-title").textContent, "Editar ERR-50", "Newer modal must NOT be replaced");

  // Also check view-change guard
  modal.close({ immediate: true });
  const cardDeferred2 = deferred();
  fetchHandler = async (url) => {
    if (url === "/cards/998") return cardDeferred2.promise;
    if (url.startsWith("/analytics/learning")) return jsonResponse(200, { reviews: { recall: { numerator: 0, denominator: 0 }, lapse: { numerator: 0, denominator: 0 } }, practice: {}, error_correction: {}, data_quality: {} });
    throw new Error(`Unexpected fetch: ${url}`);
  };
  const inspectPromise2 = actions.inspectLinkedCard("998");
  actions.navigate("analytics");
  cardDeferred2.resolve(
    jsonResponse(200, {
      id: 998,
      deck_id: 10,
      front: "Late card 2",
      back: "Late back 2",
      kind: "vocabulary",
      due_date: state.todayKey,
      repetitions: 0,
      interval_days: 0,
      ease_factor: 2.5,
    })
  );
  await inspectPromise2;
  assert.equal(modal.isOpen(), false, "Modal must NOT open after user navigated away");
});

/* ==========================================================================
   Scenario 4 (#92): cached focusError preserves pending post-mutation reload
   ========================================================================== */
scenario("#92 focusError on cached error never drops pending post-mutation board reload", async () => {
  resetAllState();
  state.view = "errors";
  state.errors = [
    { id: "10", attempted: "old 10", corrected: "new 10", rationale: "r", status: "draft", card_id: null },
    { id: "11", attempted: "old 11", corrected: "new 11", rationale: "r", status: "draft", card_id: null },
  ];

  const reloadDeferred = deferred();
  fetchHandler = async (url) => {
    if (url.startsWith("/errors?")) return reloadDeferred.promise;
    throw new Error(`Unexpected fetch: ${url}`);
  };

  // Start a post-mutation board reload
  const reloadPromise = actions.loadErrors();

  // Synchronously focus a cached error while reload is in flight
  await actions.focusError("10");
  assert.equal(state.highlightedErrorId, "10");

  // Now the pending reload resolves with post-mutation state (ERR-11 discarded)
  reloadDeferred.resolve(
    jsonResponse(200, [
      { id: 10, attempted: "old 10", corrected: "new 10", rationale: "r", status: "draft", card_id: null },
      { id: 11, attempted: "old 11", corrected: "new 11", rationale: "r", status: "discarded", card_id: null },
    ])
  );
  await reloadPromise;

  const err11 = state.errors.find((e) => e.id === "11");
  assert.ok(err11);
  assert.equal(err11.status, "discarded", "Pending post-mutation reload must NOT be dropped");
});

/* ==========================================================================
   Scenario 5 (#94): capped reload preserves pinned beyond-cap error, never resurrects deleted
   ========================================================================== */
scenario("#94 capped loadErrors preserves beyond-cap focused error and never resurrects deleted error", async () => {
  resetAllState();
  state.view = "errors";

  const thousandErrors = Array.from({ length: 1000 }, (_, i) => ({
    id: i + 1,
    attempted: `att ${i + 1}`,
    corrected: `cor ${i + 1}`,
    rationale: "r",
    status: "draft",
    card_id: null,
  }));

  const beyondCapErr = {
    id: 1500,
    attempted: "beyond cap",
    corrected: "beyond cap fixed",
    rationale: "r",
    status: "approved",
    card_id: 500,
  };

  fetchHandler = async (url) => {
    if (url === "/errors/1500") return jsonResponse(200, beyondCapErr);
    if (url.startsWith("/errors?")) return jsonResponse(200, makePageSlice(thousandErrors, url));
    throw new Error(`Unexpected fetch: ${url}`);
  };

  await actions.focusError("1500");
  assert.equal(state.highlightedErrorId, "1500");
  assert.ok(state.errors.some((e) => e.id === "1500"));

  // Capped reload (1,000 rows, hasMore: true) without ERR-1500
  await actions.loadErrors();
  await flushMicrotasks();

  assert.equal(state.highlightedErrorId, "1500", "Highlight must be preserved across capped reload");
  assert.ok(state.errors.some((e) => e.id === "1500"), "Beyond-cap pinned error must remain in board");

  // Now delete ERR-1500 via delete modal and ensure a subsequent capped reload does NOT resurrect it
  fetchHandler = async (url, opts) => {
    if (url === "/errors/1500" && opts.method === "DELETE") return jsonResponse(204, null);
    if (url.startsWith("/errors?")) return jsonResponse(200, makePageSlice(thousandErrors, url));
    throw new Error(`Unexpected fetch: ${url}`);
  };
  actions.openDeleteErrorModal(state.errors.find((e) => e.id === "1500"));
  const confirmBtn = byId.get("modal-body").querySelector(".btn-danger");
  assert.ok(confirmBtn);
  confirmBtn.click();
  await flushMicrotasks(25);

  assert.equal(state.errors.some((e) => e.id === "1500"), false, "Deleted error must NOT be resurrected");
  assert.equal(state.highlightedErrorId, "");
});

/* ==========================================================================
   Scenario 6 (#96): slow GET /errors/{id} never overwrites newer board row
   ========================================================================== */
scenario("#96 slow focusError never overwrites row applied by board list started earlier", async () => {
  resetAllState();
  state.view = "errors";
  state.errors = [];

  const listDeferred = deferred();
  const getErrDeferred = deferred();

  fetchHandler = async (url) => {
    if (url.startsWith("/errors?")) return listDeferred.promise;
    if (url === "/errors/42") return getErrDeferred.promise;
    throw new Error(`Unexpected fetch: ${url}`);
  };

  // List reload starts BEFORE focusError
  const listPromise = actions.loadErrors();
  const focusPromise = actions.focusError("42");

  // List reload finishes FIRST with fresh text
  listDeferred.resolve(
    jsonResponse(200, [
      { id: 42, attempted: "FRESH ATTEMPTED", corrected: "FRESH CORRECTED", rationale: "r", status: "draft", card_id: null },
    ])
  );
  await listPromise;

  // Now slow focusError resolves with STALE text
  getErrDeferred.resolve(
    jsonResponse(200, {
      id: 42,
      attempted: "STALE ATTEMPTED",
      corrected: "STALE CORRECTED",
      rationale: "r",
      status: "draft",
      card_id: null,
    })
  );
  await focusPromise;

  const row = state.errors.find((e) => e.id === "42");
  assert.ok(row);
  assert.equal(row.corrected, "FRESH CORRECTED", "Slow getError must NOT overwrite newer board row");
  assert.equal(state.highlightedErrorId, "42");
});

/* ==========================================================================
   Scenario 7 (#112): invalidate pending revalidatePinnedError & beyond-cap card 404
   ========================================================================== */
scenario("#112 newer applyErrorsList invalidates delayed revalidatePinnedError & beyond-cap card revalidates 404", async () => {
  resetAllState();
  state.view = "errors";

  const thousandErrors = Array.from({ length: 1000 }, (_, i) => ({
    id: i + 1,
    attempted: `a${i + 1}`,
    corrected: `c${i + 1}`,
    rationale: "r",
    status: "draft",
    card_id: null,
  }));

  let getErrorCalls = 0;
  const revalDeferred = deferred();

  fetchHandler = async (url) => {
    if (url === "/errors/1500") {
      getErrorCalls += 1;
      if (getErrorCalls === 1) {
        return jsonResponse(200, {
          id: 1500,
          attempted: "initial",
          corrected: "initial",
          rationale: "r",
          status: "approved",
          card_id: 500,
        });
      }
      return revalDeferred.promise;
    }
    if (url.startsWith("/errors?")) {
      return jsonResponse(200, makePageSlice(thousandErrors, url));
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  // Pin ERR-1500, then trigger capped loadErrors which starts revalidatePinnedError("1500")
  await actions.focusError("1500");
  await actions.loadErrors();
  assert.equal(getErrorCalls, 2, "Expected revalidatePinnedError to start");

  // Newer non-capped loadErrors completes with fresh ERR-1500 BEFORE revalDeferred resolves
  fetchHandler = async (url) => {
    if (url.startsWith("/errors?")) {
      return jsonResponse(200, [
        { id: 1500, attempted: "fresh", corrected: "FRESH FROM LIST", rationale: "r", status: "approved", card_id: 500 },
      ]);
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  await actions.loadErrors();

  // Delayed revalidatePinnedError now resolves with STALE data
  revalDeferred.resolve(
    jsonResponse(200, {
      id: 1500,
      attempted: "stale reval",
      corrected: "STALE REVAL",
      rationale: "r",
      status: "approved",
      card_id: 500,
    })
  );
  await flushMicrotasks();

  const row = state.errors.find((e) => e.id === "1500");
  assert.equal(row.corrected, "FRESH FROM LIST", "Delayed revalidatePinnedError must NOT overwrite newer list");

  // Part B of #112: Beyond-cap card revalidation drops 404 card & shows toast instead of opening modal
  state.decks = [{ id: "10", name: "Capped Deck", description: "" }];
  state.deckStats = {
    "10": { total: 1000, due: 5, mastered: 0, cards: [], cardsCapped: true, dueCapped: false },
  };
  fetchHandler = async (url) => {
    if (url === "/cards/9001") {
      return jsonResponse(200, {
        id: 9001,
        deck_id: 10,
        front: "Beyond cap card",
        back: "Back",
        kind: "vocabulary",
        due_date: state.todayKey,
        repetitions: 0,
        interval_days: 0,
        ease_factor: 2.5,
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  await actions.inspectLinkedCard("9001");
  assert.equal(modal.isOpen(), true);
  assert.ok(state.deckStats["10"].cards.some((c) => c.id === "9001"));
  modal.close({ immediate: true });

  // Card 9001 is deleted on server -> reopening must revalidate, drop from cache, toast, and NOT open modal
  fetchHandler = async (url) => {
    if (url === "/cards/9001") return jsonResponse(404, { detail: "Card not found" });
    throw new Error(`Unexpected fetch: ${url}`);
  };
  await actions.inspectLinkedCard("9001");
  assert.equal(modal.isOpen(), false, "Must NOT open deleted beyond-cap card");
  assert.equal(state.deckStats["10"].cards.some((c) => c.id === "9001"), false);
  assert.ok(getToastMessages().some((m) => m.includes("404")));
});

/* ==========================================================================
   Scenario 8 (#114): discardError races (deleted & demo switch) & capped due count
   ========================================================================== */
scenario("#114 guard discardError against deletedErrorIds & demo mode switch, and capped due count", async () => {
  resetAllState();
  state.view = "errors";
  const err77 = { id: "77", attempted: "a", corrected: "b", rationale: "r", status: "draft", card_id: null };
  state.errors = [err77];

  const discardDeferred = deferred();
  fetchHandler = async (url, opts) => {
    if (url === "/errors/77/discard" && opts.method === "POST") return discardDeferred.promise;
    if (url === "/errors/77" && opts.method === "DELETE") return jsonResponse(204, null);
    if (url.startsWith("/errors?")) return jsonResponse(200, []);
    throw new Error(`Unexpected fetch: ${url}`);
  };

  // Start slow discardError("77"), then delete ERR-77 before discard resolves
  const discardPromise = actions.discardError("77");
  actions.openDeleteErrorModal(err77);
  byId.get("modal-body").querySelector(".btn-danger").click();
  await flushMicrotasks(10);
  assert.equal(state.errors.some((e) => e.id === "77"), false);

  // Now late discard response arrives -> must NOT resurrect ERR-77
  discardDeferred.resolve(jsonResponse(200, { ...err77, id: 77, status: "discarded" }));
  await discardPromise;
  assert.equal(state.errors.some((e) => e.id === "77"), false, "Late discard must NOT resurrect deleted error");

  // Part B: discardError in flight when switching to demo mode must NOT leak live data
  resetAllState();
  state.view = "errors";
  state.errors = [{ id: "88", attempted: "live", corrected: "live", rationale: "r", status: "draft", card_id: null }];
  const discardDemoDeferred = deferred();
  fetchHandler = async (url, opts) => {
    if (url === "/errors/88/discard" && opts.method === "POST") return discardDemoDeferred.promise;
    throw new Error(`Unexpected fetch: ${url}`);
  };
  const liveDiscardPromise = actions.discardError("88");
  actions.setDemoMode(true, "demo");
  assert.equal(state.demoMode, true);
  discardDemoDeferred.resolve(
    jsonResponse(200, { id: 88, attempted: "live", corrected: "live", rationale: "r", status: "discarded", card_id: null })
  );
  await liveDiscardPromise;
  assert.equal(state.errors.some((e) => e.id === "88"), false, "Live discard must NOT leak into demo mode");

  // Part C: Removing 404 beyond-cap due card from capped due queue (1,000) refreshes /decks/{id}/due instead of undercounting
  resetAllState();
  state.view = "errors";
  state.decks = [{ id: "20", name: "Huge Due Deck", description: "" }];
  state.deckStats = {
    "20": { total: 1000, due: 1000, mastered: 0, cards: [], cardsCapped: true, dueCapped: true },
  };
  const thousandDueCards = Array.from({ length: 1000 }, (_, i) => ({
    id: 5000 + i,
    deck_id: 20,
    front: `Q${i}`,
    back: `A${i}`,
    kind: "vocabulary",
    due_date: state.todayKey,
    repetitions: 0,
    interval_days: 0,
    ease_factor: 2.5,
  }));

  fetchHandler = async (url) => {
    if (url === "/cards/9002") {
      return jsonResponse(200, {
        id: 9002,
        deck_id: 20,
        front: "Beyond cap due",
        back: "Back",
        kind: "vocabulary",
        due_date: state.todayKey,
        repetitions: 0,
        interval_days: 0,
        ease_factor: 2.5,
      });
    }
    if (url.startsWith("/decks/20/due")) {
      return jsonResponse(200, makePageSlice(thousandDueCards, url));
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  await actions.inspectLinkedCard("9002");
  modal.close({ immediate: true });

  // Now card 9002 returns 404 while >1,000 due cards remain on server
  fetchHandler = async (url) => {
    if (url === "/cards/9002") return jsonResponse(404, { detail: "Card not found" });
    if (url.startsWith("/decks/20/due")) return jsonResponse(200, makePageSlice(thousandDueCards, url));
    throw new Error(`Unexpected fetch: ${url}`);
  };
  await actions.inspectLinkedCard("9002");
  await flushMicrotasks(15);

  assert.equal(state.deckStats["20"].due, 1000, "Capped due count must stay 1,000 when >1,000 due cards remain");
  assert.equal(state.deckStats["20"].dueCapped, true);
});

/* ==========================================================================
   Scenario 9 (#116.1): Delayed refocus never restores a deleted card_id
   ========================================================================== */
scenario("#116.1 delayed focusError never restores deleted card_id after revalidatePinnedError clears it", async () => {
  resetAllState();
  state.view = "errors";

  const thousandErrors = Array.from({ length: 1000 }, (_, i) => ({
    id: i + 1,
    attempted: `a${i + 1}`,
    corrected: `c${i + 1}`,
    rationale: "r",
    status: "draft",
    card_id: null,
  }));

  // Step 1: Pin ERR-1600 with card_id: 500
  fetchHandler = async (url) => {
    if (url === "/errors/1600") {
      return jsonResponse(200, {
        id: 1600,
        attempted: "att",
        corrected: "cor",
        rationale: "r",
        status: "approved",
        card_id: 500,
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  await actions.focusError("1600");
  assert.equal(state.errors.find((e) => e.id === "1600").card_id, "500");

  // Step 2: Simulate board temporarily missing ERR-1600 before a slow refocus starts,
  // while a capped reload + revalidatePinnedError clears card_id to null first.
  state.errors = [];
  const slowFocusDeferred = deferred();
  let get1600Count = 0;

  fetchHandler = async (url) => {
    if (url === "/errors/1600") {
      get1600Count += 1;
      if (get1600Count === 1) return slowFocusDeferred.promise;
      // Second call is from revalidatePinnedError -> card_id was deleted (now null)
      return jsonResponse(200, {
        id: 1600,
        attempted: "att",
        corrected: "cor",
        rationale: "r",
        status: "approved",
        card_id: null,
      });
    }
    if (url.startsWith("/errors?")) {
      return jsonResponse(200, makePageSlice(thousandErrors, url));
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const slowFocusPromise = actions.focusError("1600");
  await actions.loadErrors();
  await flushMicrotasks(12);

  // revalidatePinnedError has completed and cleared card_id to null
  assert.equal(state.errors.find((e) => e.id === "1600").card_id, null);

  // Now the delayed focusError resolves with stale card_id: 500
  slowFocusDeferred.resolve(
    jsonResponse(200, {
      id: 1600,
      attempted: "att",
      corrected: "cor",
      rationale: "r",
      status: "approved",
      card_id: 500,
    })
  );
  await slowFocusPromise;

  assert.equal(
    state.errors.find((e) => e.id === "1600").card_id,
    null,
    "Delayed focusError must NOT restore deleted card_id"
  );
});

/* ==========================================================================
   Scenario 10 (#116.2): Late list failure never hides a successfully focused error
   ========================================================================== */
scenario("#116.2 late loadErrors failure never hides a successfully focused error", async () => {
  resetAllState();
  state.view = "errors";
  state.errors = [];

  const listDeferred = deferred();
  fetchHandler = async (url) => {
    if (url.startsWith("/errors?")) return listDeferred.promise;
    if (url === "/errors/200") {
      return jsonResponse(200, {
        id: 200,
        attempted: "att 200",
        corrected: "cor 200",
        rationale: "r",
        status: "draft",
        card_id: null,
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  // Start list reload (slow, will fail)
  const listPromise = actions.loadErrors();

  // focusError succeeds while list reload is still in flight
  await actions.focusError("200");
  assert.equal(state.highlightedErrorId, "200");
  assert.equal(state.errorsError, "");

  // Earlier list reload now fails with 503
  listDeferred.resolve(jsonResponse(503, { detail: "Backend busy" }));
  await listPromise;

  assert.equal(state.errorsError, "", "Late list failure must NOT set blocking errorsError");
  assert.equal(state.highlightedErrorId, "200");
  assert.ok(state.errors.some((e) => e.id === "200"));
  const cardEl = byId.get("main-content").querySelector('[data-error-id="200"]');
  assert.ok(cardEl, "Focused error card must remain rendered on board");
  assert.ok(getToastMessages().length >= 1, "Expected non-blocking error toast");
});

/* ==========================================================================
   Scenario 11 (#116.3): Moved cached beyond-cap due card updates both decks' due counts
   ========================================================================== */
scenario("#116.3 moved beyond-cap due card updates uncapped and capped deck due counts accurately", async () => {
  // Part A: Uncapped source deck -> Uncapped destination deck
  resetAllState();
  state.view = "errors";
  state.decks = [
    { id: "10", name: "Deck A", description: "" },
    { id: "20", name: "Deck B", description: "" },
  ];
  state.deckStats = {
    "10": { total: 1000, due: 5, mastered: 0, cards: [], cardsCapped: true, dueCapped: false },
    "20": { total: 4, due: 2, mastered: 0, cards: [], cardsCapped: false, dueCapped: false },
  };

  fetchHandler = async (url) => {
    if (url === "/cards/7001") {
      return jsonResponse(200, {
        id: 7001,
        deck_id: 10,
        front: "Movable due card",
        back: "Back",
        kind: "vocabulary",
        due_date: state.todayKey,
        repetitions: 0,
        interval_days: 0,
        ease_factor: 2.5,
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  await actions.inspectLinkedCard("7001");
  assert.equal(state.deckStats["10"].due, 5, "Beyond-cap due card already counted in uncapped due queue must not double-count");
  modal.close({ immediate: true });

  // Server moves card 7001 from Deck 10 to Deck 20
  fetchHandler = async (url) => {
    if (url === "/cards/7001") {
      return jsonResponse(200, {
        id: 7001,
        deck_id: 20,
        front: "Movable due card",
        back: "Back",
        kind: "vocabulary",
        due_date: state.todayKey,
        repetitions: 0,
        interval_days: 0,
        ease_factor: 2.5,
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  await actions.inspectLinkedCard("7001");

  assert.equal(state.deckStats["10"].cards.some((c) => c.id === "7001"), false);
  assert.equal(state.deckStats["10"].due, 4, "Source uncapped deck due count must decrement");
  assert.equal(state.deckStats["20"].cards.some((c) => c.id === "7001"), true);
  assert.equal(state.deckStats["20"].due, 3, "Destination uncapped deck due count must increment");
  assert.equal(byId.get("modal-title").textContent, "Deck B");

  // Part B: Capped source deck -> Capped destination deck refreshes both via /decks/{id}/due
  resetAllState();
  state.view = "errors";
  state.decks = [
    { id: "30", name: "Capped A", description: "" },
    { id: "40", name: "Capped B", description: "" },
  ];
  state.deckStats = {
    "30": { total: 1000, due: 1000, mastered: 0, cards: [], cardsCapped: true, dueCapped: true },
    "40": { total: 1000, due: 1000, mastered: 0, cards: [], cardsCapped: true, dueCapped: true },
  };
  const cappedDueList = Array.from({ length: 1000 }, (_, i) => ({
    id: 8000 + i,
    deck_id: 30,
    front: `Q${i}`,
    back: `A${i}`,
    kind: "vocabulary",
    due_date: state.todayKey,
    repetitions: 0,
    interval_days: 0,
    ease_factor: 2.5,
  }));
  const refreshedDueFor30 = cappedDueList.slice(0, 999);
  let due30Calls = 0;
  let due40Calls = 0;

  fetchHandler = async (url) => {
    if (url === "/cards/7002") {
      return jsonResponse(200, {
        id: 7002,
        deck_id: 30,
        front: "Capped movable",
        back: "Back",
        kind: "vocabulary",
        due_date: state.todayKey,
        repetitions: 0,
        interval_days: 0,
        ease_factor: 2.5,
      });
    }
    if (url.startsWith("/decks/30/due")) {
      return jsonResponse(200, makePageSlice(cappedDueList, url));
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  await actions.inspectLinkedCard("7002");
  modal.close({ immediate: true });

  fetchHandler = async (url) => {
    if (url === "/cards/7002") {
      return jsonResponse(200, {
        id: 7002,
        deck_id: 40,
        front: "Capped movable",
        back: "Back",
        kind: "vocabulary",
        due_date: state.todayKey,
        repetitions: 0,
        interval_days: 0,
        ease_factor: 2.5,
      });
    }
    if (url.startsWith("/decks/30/due")) {
      due30Calls += 1;
      return jsonResponse(200, makePageSlice(refreshedDueFor30, url));
    }
    if (url.startsWith("/decks/40/due")) {
      due40Calls += 1;
      return jsonResponse(200, makePageSlice(cappedDueList, url));
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  await actions.inspectLinkedCard("7002");
  await flushMicrotasks(20);

  assert.ok(due30Calls > 0, "Expected capped source deck due queue refresh");
  assert.ok(due40Calls > 0, "Expected capped destination deck due queue refresh");
  assert.equal(state.deckStats["30"].due, 999);
  assert.equal(state.deckStats["30"].dueCapped, false);
  assert.equal(state.deckStats["40"].due, 1000);
  assert.equal(state.deckStats["40"].dueCapped, true);
});

/* ==========================================================================
   Scenario 12 (Sol #117 Finding 1): Beyond-cap due card never double-counts uncapped due queue
   ========================================================================== */
scenario("#117.1 inspecting beyond-cap due card never double-counts uncapped deck due count", async () => {
  resetAllState();
  state.view = "errors";

  const thousandNonDueCards = Array.from({ length: 1000 }, (_, i) => ({
    id: i + 1,
    deck_id: 50,
    front: `Non-due ${i + 1}`,
    back: `Back ${i + 1}`,
    kind: "vocabulary",
    due_date: "2099-01-01",
    repetitions: 3,
    interval_days: 30,
    ease_factor: 2.5,
  }));
  const beyondCapDueCard = {
    id: 1050,
    deck_id: 50,
    front: "Beyond-cap due card",
    back: "Answer",
    kind: "vocabulary",
    due_date: state.todayKey,
    repetitions: 0,
    interval_days: 0,
    ease_factor: 2.5,
  };

  // Part A: Deck loaded via real refreshAll() -> fetchDeckStat() (has dueIds, cardsCapped=true, dueCapped=false, due=1)
  fetchHandler = async (url) => {
    if (url === "/health") return jsonResponse(200, { status: "ok" });
    if (url.startsWith("/decks?")) return jsonResponse(200, makePageSlice([{ id: 50, name: "Big Deck", description: "" }], url));
    if (url.startsWith("/decks/50/due")) return jsonResponse(200, makePageSlice([beyondCapDueCard], url));
    if (url.startsWith("/cards?deck_id=50")) return jsonResponse(200, makePageSlice(thousandNonDueCards, url));
    if (url.startsWith("/errors?")) return jsonResponse(200, []);
    if (url.startsWith("/templates")) return jsonResponse(200, []);
    if (url.startsWith("/sources?")) return jsonResponse(200, []);
    if (url.startsWith("/analytics/learning")) {
      return jsonResponse(200, { reviews: { total: 0 }, practice: {}, error_correction: {}, data_quality: {} });
    }
    if (url === "/cards/1050") return jsonResponse(200, beyondCapDueCard);
    throw new Error(`Unexpected fetch: ${url}`);
  };

  await actions.refreshAll();
  assert.equal(state.deckStats["50"].cardsCapped, true);
  assert.equal(state.deckStats["50"].dueCapped, false);
  assert.equal(state.deckStats["50"].due, 1);
  assert.equal(state.deckStats["50"].cards.some((c) => c.id === "1050"), false);

  await actions.inspectLinkedCard("1050");
  assert.equal(modal.isOpen(), true);
  assert.equal(state.deckStats["50"].cards.some((c) => c.id === "1050"), true);
  assert.equal(state.deckStats["50"].due, 1, "Uncapped due count must remain 1 (not double-counted to 2)");
  assert.equal(byId.get("nav-badge-due").textContent, "1");
  modal.close({ immediate: true });

  // Part B: Synthetic deckStats without dueIds (cardsCapped=true, dueCapped=false, due=1)
  resetAllState();
  state.view = "errors";
  state.decks = [{ id: "51", name: "Synthetic Capped Deck", description: "" }];
  state.deckStats = {
    "51": { total: 1000, due: 1, mastered: 0, cards: [], cardsCapped: true, dueCapped: false },
  };
  fetchHandler = async (url) => {
    if (url === "/cards/1051") {
      return jsonResponse(200, {
        ...beyondCapDueCard,
        id: 1051,
        deck_id: 51,
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  await actions.inspectLinkedCard("1051");
  assert.equal(state.deckStats["51"].due, 1, "Uncapped due count must remain 1 even without pre-populated dueIds");
});

/* ==========================================================================
   Scenario 13 (Sol #117 Finding 2): Overlapping inspectLinkedCard never resurrects deleted card
   ========================================================================== */
scenario("#117.2 overlapping inspectLinkedCard delayed 200 never resurrects card deleted by newer 404", async () => {
  resetAllState();
  state.view = "errors";
  state.decks = [{ id: "60", name: "Deck 60", description: "" }];
  state.deckStats = {
    "60": {
      total: 1000,
      due: 1,
      mastered: 0,
      cards: [
        {
          id: "9060",
          deck_id: "60",
          front: "Soon-deleted card",
          back: "Back",
          kind: "vocabulary",
          due_date: state.todayKey,
          repetitions: 0,
          interval_days: 0,
          ease_factor: 2.5,
        },
      ],
      dueIds: new Set(["9060"]),
      cardsCapped: true,
      dueCapped: false,
    },
  };

  const firstInspectDeferred = deferred();
  let getCardCalls = 0;
  fetchHandler = async (url) => {
    if (url === "/cards/9060") {
      getCardCalls += 1;
      if (getCardCalls === 1) return firstInspectDeferred.promise;
      return jsonResponse(404, { detail: "Card not found" });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  // Inspection #1 starts and is slow
  const firstPromise = actions.inspectLinkedCard("9060");
  // Inspection #2 starts after #1 and returns 404 first
  await actions.inspectLinkedCard("9060");

  assert.equal(state.deckStats["60"].cards.some((c) => c.id === "9060"), false, "404 must remove card from deck cache");
  assert.equal(state.deckStats["60"].due, 0, "404 must decrement due count");
  assert.equal(modal.isOpen(), false);

  // Now Inspection #1's delayed 200 resolves -> must NOT resurrect card or open modal
  firstInspectDeferred.resolve(
    jsonResponse(200, {
      id: 9060,
      deck_id: 60,
      front: "Soon-deleted card",
      back: "Back",
      kind: "vocabulary",
      due_date: state.todayKey,
      repetitions: 0,
      interval_days: 0,
      ease_factor: 2.5,
    })
  );
  await firstPromise;

  assert.equal(
    state.deckStats["60"].cards.some((c) => c.id === "9060"),
    false,
    "Delayed 200 from older inspection must NOT resurrect deleted card in deck cache"
  );
  assert.equal(state.deckStats["60"].due, 0, "Delayed 200 must NOT re-increment due count");
  assert.equal(modal.isOpen(), false, "Delayed 200 must NOT open inspector modal");
});

/* ==========================================================================
   Scenario 14 (Sol #117 Finding 3): Older revalidatePinnedError never undoes discardError
   ========================================================================== */
scenario("#117.3 older revalidatePinnedError GET never reverts successful discardError when reload fails with 503", async () => {
  resetAllState();
  state.view = "errors";

  const thousandErrors = Array.from({ length: 1000 }, (_, i) => ({
    id: i + 1,
    attempted: `a${i + 1}`,
    corrected: `c${i + 1}`,
    rationale: "r",
    status: "draft",
    card_id: null,
  }));

  let get1700Calls = 0;
  const staleRevalDeferred = deferred();
  const postDiscardReloadDeferred = deferred();

  fetchHandler = async (url, opts) => {
    if (url === "/errors/1700") {
      get1700Calls += 1;
      if (get1700Calls === 1) {
        return jsonResponse(200, {
          id: 1700,
          attempted: "draft err",
          corrected: "fixed err",
          rationale: "r",
          status: "draft",
          card_id: null,
        });
      }
      // Second GET /errors/1700 is revalidatePinnedError (slow, will return stale "draft")
      return staleRevalDeferred.promise;
    }
    if (url === "/errors/1700/discard" && opts.method === "POST") {
      return jsonResponse(200, {
        id: 1700,
        attempted: "draft err",
        corrected: "fixed err",
        rationale: "r",
        status: "discarded",
        card_id: null,
      });
    }
    if (url.startsWith("/errors?")) {
      if (get1700Calls < 2) {
        return jsonResponse(200, makePageSlice(thousandErrors, url));
      }
      return postDiscardReloadDeferred.promise;
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  // Step 1: Pin beyond-cap ERR-1700 in draft, then trigger capped loadErrors -> starts revalidatePinnedError("1700")
  await actions.focusError("1700");
  await actions.loadErrors();
  assert.equal(get1700Calls, 2, "Expected revalidatePinnedError GET to be in flight");

  // Step 2: User discards ERR-1700 -> POST /errors/1700/discard succeeds (status: discarded),
  // and post-mutation loadErrors() is now pending.
  const discardPromise = actions.discardError("1700");
  await flushMicrotasks(10);
  assert.equal(
    state.errors.find((e) => e.id === "1700")?.status,
    "discarded",
    "discardError must move row to discarded immediately"
  );

  // Step 3: Older revalidatePinnedError resolves with stale "draft" while post-mutation reload is still pending
  staleRevalDeferred.resolve(
    jsonResponse(200, {
      id: 1700,
      attempted: "draft err",
      corrected: "fixed err",
      rationale: "r",
      status: "draft",
      card_id: null,
    })
  );
  await flushMicrotasks(10);

  // Step 4: Post-mutation loadErrors() fails with 503
  postDiscardReloadDeferred.resolve(jsonResponse(503, { detail: "Temporary outage" }));
  await discardPromise;

  const row = state.errors.find((e) => e.id === "1700");
  assert.ok(row, "ERR-1700 must still be present on board");
  assert.equal(
    row.status,
    "discarded",
    "Older revalidatePinnedError must NOT revert discarded row back to draft"
  );
});

/* ==========================================================================
   Scenario 15 (#118 Scenario A): Beyond-cap card in dueIds reviewed elsewhere
   ========================================================================== */
scenario("#118.A beyond-cap card in dueIds reviewed elsewhere decrements uncapped and refreshes capped due count", async () => {
  // Part A: Uncapped due queue (due=1 -> due=0)
  resetAllState();
  state.view = "errors";

  const thousandNonDueCards = Array.from({ length: 1000 }, (_, i) => ({
    id: i + 1,
    deck_id: 70,
    front: `Non-due ${i + 1}`,
    back: `Back ${i + 1}`,
    kind: "vocabulary",
    due_date: "2099-01-01",
    repetitions: 3,
    interval_days: 30,
    ease_factor: 2.5,
  }));
  const beyondCapDueCard = {
    id: 2050,
    deck_id: 70,
    front: "Beyond-cap due card",
    back: "Answer",
    kind: "vocabulary",
    due_date: state.todayKey,
    repetitions: 0,
    interval_days: 0,
    ease_factor: 2.5,
  };
  const reviewedCard = {
    ...beyondCapDueCard,
    due_date: "2099-01-01",
    repetitions: 1,
    interval_days: 1,
  };

  fetchHandler = async (url) => {
    if (url === "/health") return jsonResponse(200, { status: "ok" });
    if (url.startsWith("/decks?")) return jsonResponse(200, makePageSlice([{ id: 70, name: "Deck 70", description: "" }], url));
    if (url.startsWith("/decks/70/due")) return jsonResponse(200, makePageSlice([beyondCapDueCard], url));
    if (url.startsWith("/cards?deck_id=70")) return jsonResponse(200, makePageSlice(thousandNonDueCards, url));
    if (url.startsWith("/errors?")) return jsonResponse(200, []);
    if (url.startsWith("/templates")) return jsonResponse(200, []);
    if (url.startsWith("/sources?")) return jsonResponse(200, []);
    if (url.startsWith("/analytics/learning")) {
      return jsonResponse(200, { reviews: { total: 0 }, practice: {}, error_correction: {}, data_quality: {} });
    }
    if (url === "/cards/2050") return jsonResponse(200, reviewedCard);
    throw new Error(`Unexpected fetch: ${url}`);
  };

  await actions.refreshAll();
  assert.equal(state.deckStats["70"].cardsCapped, true);
  assert.equal(state.deckStats["70"].dueCapped, false);
  assert.equal(state.deckStats["70"].due, 1);
  assert.equal(state.deckStats["70"].dueIds.has("2050"), true);
  assert.equal(state.deckStats["70"].cards.some((c) => c.id === "2050"), false);

  await actions.inspectLinkedCard("2050");
  assert.equal(modal.isOpen(), true);
  assert.equal(state.deckStats["70"].cards.some((c) => c.id === "2050"), true);
  assert.equal(state.deckStats["70"].dueIds.has("2050"), false);
  assert.equal(state.deckStats["70"].due, 0, "Uncapped due count must decrement from 1 to 0 when beyond-cap due card was reviewed elsewhere");
  assert.equal(byId.get("nav-badge-due").textContent, "0");
  modal.close({ immediate: true });

  // Part B: Capped due queue refreshes /decks/{id}/due instead of blindly subtracting 1
  resetAllState();
  state.view = "errors";
  state.decks = [{ id: "71", name: "Capped Due 71", description: "" }];
  state.deckStats = {
    "71": {
      total: 1000,
      due: 1000,
      mastered: 0,
      cards: [],
      dueIds: new Set(["2051"]),
      cardsCapped: true,
      dueCapped: true,
    },
  };
  const refreshedDue71 = Array.from({ length: 1000 }, (_, i) => ({
    id: 3000 + i,
    deck_id: 71,
    front: `Q${i}`,
    back: `A${i}`,
    kind: "vocabulary",
    due_date: state.todayKey,
    repetitions: 0,
    interval_days: 0,
    ease_factor: 2.5,
  }));
  let due71Refreshes = 0;
  fetchHandler = async (url) => {
    if (url === "/cards/2051") {
      return jsonResponse(200, { ...reviewedCard, id: 2051, deck_id: 71 });
    }
    if (url.startsWith("/decks/71/due")) {
      due71Refreshes += 1;
      return jsonResponse(200, makePageSlice(refreshedDue71, url));
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  await actions.inspectLinkedCard("2051");
  await flushMicrotasks(15);
  assert.ok(due71Refreshes > 0, "Capped due queue must refresh via /decks/71/due when beyond-cap due card becomes non-due");
  assert.equal(state.deckStats["71"].due, 1000);
  assert.equal(state.deckStats["71"].dueCapped, true);
});

/* ==========================================================================
   Scenario 16 (#118 Scenario B): Beyond-cap card in dueIds deleted elsewhere (404)
   ========================================================================== */
scenario("#118.B beyond-cap card in dueIds returning 404 decrements uncapped and refreshes capped due count", async () => {
  // Part A: Uncapped due queue (due=1 -> due=0) when card is NOT in stats.cards
  resetAllState();
  state.view = "errors";

  const thousandNonDueCards = Array.from({ length: 1000 }, (_, i) => ({
    id: i + 1,
    deck_id: 80,
    front: `Non-due ${i + 1}`,
    back: `Back ${i + 1}`,
    kind: "vocabulary",
    due_date: "2099-01-01",
    repetitions: 3,
    interval_days: 30,
    ease_factor: 2.5,
  }));
  const beyondCapDueCard = {
    id: 2080,
    deck_id: 80,
    front: "Deleted beyond-cap card",
    back: "Answer",
    kind: "vocabulary",
    due_date: state.todayKey,
    repetitions: 0,
    interval_days: 0,
    ease_factor: 2.5,
  };

  fetchHandler = async (url) => {
    if (url === "/health") return jsonResponse(200, { status: "ok" });
    if (url.startsWith("/decks?")) return jsonResponse(200, makePageSlice([{ id: 80, name: "Deck 80", description: "" }], url));
    if (url.startsWith("/decks/80/due")) return jsonResponse(200, makePageSlice([beyondCapDueCard], url));
    if (url.startsWith("/cards?deck_id=80")) return jsonResponse(200, makePageSlice(thousandNonDueCards, url));
    if (url.startsWith("/errors?")) return jsonResponse(200, []);
    if (url.startsWith("/templates")) return jsonResponse(200, []);
    if (url.startsWith("/sources?")) return jsonResponse(200, []);
    if (url.startsWith("/analytics/learning")) {
      return jsonResponse(200, { reviews: { total: 0 }, practice: {}, error_correction: {}, data_quality: {} });
    }
    if (url === "/cards/2080") return jsonResponse(404, { detail: "Card not found" });
    throw new Error(`Unexpected fetch: ${url}`);
  };

  await actions.refreshAll();
  assert.equal(state.deckStats["80"].cardsCapped, true);
  assert.equal(state.deckStats["80"].dueCapped, false);
  assert.equal(state.deckStats["80"].due, 1);
  assert.equal(state.deckStats["80"].dueIds.has("2080"), true);
  assert.equal(state.deckStats["80"].cards.some((c) => c.id === "2080"), false);

  await actions.inspectLinkedCard("2080");
  assert.equal(modal.isOpen(), false);
  assert.equal(state.deckStats["80"].dueIds.has("2080"), false, "404 must remove beyond-cap card from dueIds");
  assert.equal(state.deckStats["80"].due, 0, "404 must decrement uncapped due count from 1 to 0 even when card is outside stats.cards");
  assert.equal(byId.get("nav-badge-due").textContent, "0");

  // Part B: Capped due queue refreshes /decks/{id}/due on 404 when card is NOT in stats.cards
  resetAllState();
  state.view = "errors";
  state.decks = [{ id: "81", name: "Capped Due 81", description: "" }];
  state.deckStats = {
    "81": {
      total: 1000,
      due: 1000,
      mastered: 0,
      cards: [],
      dueIds: new Set(["2081"]),
      cardsCapped: true,
      dueCapped: true,
    },
  };
  const remainingDue81 = Array.from({ length: 999 }, (_, i) => ({
    id: 4000 + i,
    deck_id: 81,
    front: `Q${i}`,
    back: `A${i}`,
    kind: "vocabulary",
    due_date: state.todayKey,
    repetitions: 0,
    interval_days: 0,
    ease_factor: 2.5,
  }));
  let due81Refreshes = 0;
  fetchHandler = async (url) => {
    if (url === "/cards/2081") return jsonResponse(404, { detail: "Card not found" });
    if (url.startsWith("/decks/81/due")) {
      due81Refreshes += 1;
      return jsonResponse(200, makePageSlice(remainingDue81, url));
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  await actions.inspectLinkedCard("2081");
  await flushMicrotasks(15);
  assert.ok(due81Refreshes > 0, "Capped due queue must refresh via /decks/81/due on 404 for beyond-cap due card");
  assert.equal(state.deckStats["81"].due, 999);
  assert.equal(state.deckStats["81"].dueCapped, false);
});

/* ==========================================================================
   Scenario 17 (#119.1): Moving cached card into beyond-cap deck removes it from source
   ========================================================================== */
scenario("#119.1 moving cached card into beyond-cap deck removes it from source cards, total, mastered, and due", async () => {
  resetAllState();
  state.view = "errors";

  // Source deck id "50" > destination beyond-cap deck id "2" so Object.entries
  // visits destination "2" before source "50".
  const cachedSourceCard = {
    id: "3001",
    deck_id: "50",
    front: "Moved mastered due card",
    back: "Answer",
    kind: "vocabulary",
    due_date: state.todayKey,
    repetitions: 3,
    interval_days: 30,
    ease_factor: 2.5,
  };
  state.decks = [{ id: "50", name: "Source Deck 50", description: "" }];
  state.deckStats = {
    "50": {
      total: 1000,
      due: 1,
      mastered: 1,
      cards: [cachedSourceCard],
      dueIds: new Set(["3001"]),
      cardsCapped: true,
      dueCapped: false,
    },
  };

  const movedCard = {
    id: 3001,
    deck_id: 2,
    front: "Moved mastered due card",
    back: "Answer",
    kind: "vocabulary",
    due_date: state.todayKey,
    repetitions: 3,
    interval_days: 30,
    ease_factor: 2.5,
  };

  fetchHandler = async (url) => {
    if (url === "/cards/3001") return jsonResponse(200, movedCard);
    if (url === "/decks/2") return jsonResponse(200, { id: 2, name: "Beyond-cap Deck 2", description: "" });
    if (url.startsWith("/decks/2/due")) return jsonResponse(200, makePageSlice([movedCard], url));
    if (url.startsWith("/cards?deck_id=2")) return jsonResponse(200, makePageSlice([movedCard], url));
    throw new Error(`Unexpected fetch: ${url}`);
  };

  await actions.inspectLinkedCard("3001");

  assert.equal(state.deckStats["50"].cards.some((c) => c.id === "3001"), false, "Source deck must no longer list moved card");
  assert.equal(state.deckStats["50"].dueIds.has("3001"), false, "Source deck dueIds must no longer include moved card");
  assert.equal(state.deckStats["50"].total, 999, "Source deck total must decrement");
  assert.equal(state.deckStats["50"].mastered, 0, "Source deck mastered count must update");
  assert.equal(state.deckStats["50"].due, 0, "Source deck due count must decrement");

  assert.ok(state.decks.some((d) => d.id === "2"), "Beyond-cap destination deck must be added");
  assert.equal(state.deckStats["2"].cards.some((c) => c.id === "3001"), true, "Destination deck must contain moved card");
  assert.equal(state.deckStats["2"].total, 1);
  assert.equal(state.deckStats["2"].mastered, 1);
  assert.equal(state.deckStats["2"].due, 1);
  assert.equal(modal.isOpen(), true);
  assert.equal(byId.get("modal-title").textContent, "Beyond-cap Deck 2");

  // Part B: Capped due queue on source deck refreshes /decks/{id}/due when moved to beyond-cap deck
  resetAllState();
  state.view = "errors";
  const cappedSourceCard = {
    id: "3002",
    deck_id: "51",
    front: "Moved from capped due source",
    back: "Answer",
    kind: "vocabulary",
    due_date: state.todayKey,
    repetitions: 3,
    interval_days: 30,
    ease_factor: 2.5,
  };
  state.decks = [{ id: "51", name: "Source Deck 51", description: "" }];
  state.deckStats = {
    "51": {
      total: 1000,
      due: 1000,
      mastered: 1,
      cards: [cappedSourceCard],
      dueIds: new Set(["3002"]),
      cardsCapped: true,
      dueCapped: true,
    },
  };
  const movedCard2 = {
    id: 3002,
    deck_id: 3,
    front: "Moved from capped due source",
    back: "Answer",
    kind: "vocabulary",
    due_date: state.todayKey,
    repetitions: 3,
    interval_days: 30,
    ease_factor: 2.5,
  };
  const remainingDue51 = Array.from({ length: 999 }, (_, i) => ({
    id: 5000 + i,
    deck_id: 51,
    front: `Q${i}`,
    back: `A${i}`,
    kind: "vocabulary",
    due_date: state.todayKey,
    repetitions: 0,
    interval_days: 0,
    ease_factor: 2.5,
  }));
  let due51Refreshes = 0;
  fetchHandler = async (url) => {
    if (url === "/cards/3002") return jsonResponse(200, movedCard2);
    if (url === "/decks/3") return jsonResponse(200, { id: 3, name: "Beyond-cap Deck 3", description: "" });
    if (url.startsWith("/decks/3/due")) return jsonResponse(200, makePageSlice([movedCard2], url));
    if (url.startsWith("/cards?deck_id=3")) return jsonResponse(200, makePageSlice([movedCard2], url));
    if (url.startsWith("/decks/51/due")) {
      due51Refreshes += 1;
      return jsonResponse(200, makePageSlice(remainingDue51, url));
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  await actions.inspectLinkedCard("3002");
  await flushMicrotasks(15);
  assert.equal(state.deckStats["51"].cards.some((c) => c.id === "3002"), false);
  assert.equal(state.deckStats["51"].total, 999);
  assert.equal(state.deckStats["51"].mastered, 0);
  assert.ok(due51Refreshes > 0, "Capped due source deck must refresh /decks/51/due");
  assert.equal(state.deckStats["51"].due, 999);
  assert.equal(state.deckStats["51"].dueCapped, false);
});

/* ==========================================================================
   Scenario 18 (#119.2): Delayed GET /errors/{id} never resurrects error omitted by uncapped reload
   ========================================================================== */
scenario("#119.2 delayed GET /errors/{id} after uncapped board reload omitting error does not pin or resurrect it", async () => {
  resetAllState();
  state.view = "errors";
  state.errors = [];

  const getErrDeferred = deferred();
  fetchHandler = async (url) => {
    if (url === "/errors/1776") return getErrDeferred.promise;
    if (url.startsWith("/errors?")) {
      return jsonResponse(200, [
        { id: 1, attempted: "a", corrected: "b", rationale: "r", status: "draft", card_id: null },
      ]);
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  // Start direct lookup before deletion in another session
  const focusPromise = actions.focusError("1776");

  // Complete (uncapped) board reload finishes while GET /errors/1776 is in flight and omits ERR-1776
  await actions.loadErrors();

  // Delayed GET /errors/1776 resolves with pre-deletion payload
  getErrDeferred.resolve(
    jsonResponse(200, {
      id: 1776,
      attempted: "deleted elsewhere",
      corrected: "deleted elsewhere fixed",
      rationale: "r",
      status: "draft",
      card_id: null,
    })
  );
  await focusPromise;

  assert.equal(state.errors.some((e) => e.id === "1776"), false, "Delayed GET /errors/1776 must NOT resurrect deleted error");
  assert.equal(state.highlightedErrorId, "", "Highlight must be cleared when uncapped reload omitted error");
  assert.ok(
    getToastMessages().some((m) => m.includes("ERR-1776")),
    "Expected missing-error toast for ERR-1776"
  );

  // Verify ERR-1776 was not pinned: a subsequent capped reload (ids 1..1000) must not re-add it
  const thousandErrors = Array.from({ length: 1000 }, (_, i) => ({
    id: i + 1,
    attempted: `a${i + 1}`,
    corrected: `c${i + 1}`,
    rationale: "r",
    status: "draft",
    card_id: null,
  }));
  fetchHandler = async (url) => {
    if (url.startsWith("/errors?")) return jsonResponse(200, makePageSlice(thousandErrors, url));
    throw new Error(`Unexpected fetch: ${url}`);
  };
  await actions.loadErrors();
  await flushMicrotasks();
  assert.equal(state.errors.some((e) => e.id === "1776"), false, "Deleted error must NOT be pinned across later reloads");

  // Part B: When the intervening reload was CAPPED (hasMore === true), beyond-cap lookup still pins & highlights
  resetAllState();
  state.view = "errors";
  state.errors = [];
  const getBeyondCapDeferred = deferred();
  fetchHandler = async (url) => {
    if (url === "/errors/1777") return getBeyondCapDeferred.promise;
    if (url.startsWith("/errors?")) return jsonResponse(200, makePageSlice(thousandErrors, url));
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const focusPromise2 = actions.focusError("1777");
  await actions.loadErrors();
  getBeyondCapDeferred.resolve(
    jsonResponse(200, {
      id: 1777,
      attempted: "beyond cap",
      corrected: "beyond cap fixed",
      rationale: "r",
      status: "approved",
      card_id: 900,
    })
  );
  await focusPromise2;

  assert.equal(state.errors.some((e) => e.id === "1777"), true, "Capped reload must still allow pinning beyond-cap error");
  assert.equal(state.highlightedErrorId, "1777");
  assert.equal(getToastMessages().length, 0);
});

/* ==========================================================================
   Runner
   ========================================================================== */

let passed = 0;
for (const { name, fn } of scenarios) {
  await fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}
console.log(`\nAll ${passed} UI link-back scenarios passed.`);
