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
  assert.equal(state.deckStats["10"].due, 6); // 5 + newly cached due card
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
  assert.equal(state.deckStats["10"].due, 5, "Source uncapped deck due count must decrement");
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
   Runner
   ========================================================================== */

let passed = 0;
for (const { name, fn } of scenarios) {
  await fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}
console.log(`\nAll ${passed} UI link-back scenarios passed.`);
