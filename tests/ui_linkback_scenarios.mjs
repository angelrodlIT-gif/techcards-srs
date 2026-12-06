/**
 * Regression test suite for bidirectional card <-> error link-back and concurrency
 * invariants in app/static/ui/app.js (#16, #90, #92, #94, #96, #112, #114, #116, #118, #120).
 *
 * Runs directly in Node 20+ with a lightweight DOM + deferred fetch harness.
 */

import assert from "node:assert/strict";

/* ==========================================================================
   Minimal DOM & Browser Environment Shim
   ========================================================================== */

class FakeNode {}

class FakeTextNode extends FakeNode {
  constructor(text) {
    super();
    this.nodeType = 3;
    this.textContent = String(text);
  }
}

class FakeClassList {
  constructor(el) {
    this._el = el;
    this._set = new Set();
  }
  _syncFrom(str) {
    this._set = new Set(String(str || "").split(/\s+/).filter(Boolean));
  }
  add(...names) {
    names.forEach((n) => n && this._set.add(n));
    this._el._className = Array.from(this._set).join(" ");
  }
  remove(...names) {
    names.forEach((n) => this._set.delete(n));
    this._el._className = Array.from(this._set).join(" ");
  }
  toggle(name, force) {
    const on = force === undefined ? !this._set.has(name) : Boolean(force);
    if (on) this._set.add(name);
    else this._set.delete(name);
    this._el._className = Array.from(this._set).join(" ");
    return on;
  }
  contains(name) {
    return this._set.has(name);
  }
}

class FakeElement extends FakeNode {
  constructor(tagName, id = "") {
    super();
    this.nodeType = 1;
    this.tagName = String(tagName || "DIV").toUpperCase();
    this.id = id;
    this._className = "";
    this.classList = new FakeClassList(this);
    this.attributes = new Map();
    this.dataset = {};
    this.children = [];
    this.listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = "";
    this.style = {};
    this.offsetParent = {};
    this._textContent = "";
    this.scrollIntoViewCalls = 0;
  }
  get className() {
    return this._className;
  }
  set className(val) {
    this._className = String(val || "");
    this.classList._syncFrom(this._className);
  }
  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this.children.map((c) => c.textContent || "").join("");
  }
  set textContent(val) {
    this._textContent = String(val ?? "");
    this.children = [];
  }
  setAttribute(name, val) {
    this.attributes.set(name, String(val));
    if (name === "id") this.id = String(val);
    if (name === "class") this.className = String(val);
    if (name.startsWith("data-")) {
      const camel = name
        .slice(5)
        .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[camel] = String(val);
    }
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  removeAttribute(name) {
    this.attributes.delete(name);
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n !== null && n !== undefined) {
        this.children.push(typeof n === "string" ? new FakeTextNode(n) : n);
      }
    }
  }
  replaceChildren(...nodes) {
    this.children = [];
    this._textContent = "";
    this.append(...nodes);
  }
  remove() {
    // no-op for detached toast cleanup
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  focus() {
    globalThis.document.activeElement = this;
  }
  scrollIntoView() {
    this.scrollIntoViewCalls += 1;
  }
  contains(node) {
    if (node === this) return true;
    for (const c of this.children) {
      if (c === node || (c instanceof FakeElement && c.contains(node))) return true;
    }
    return false;
  }
  querySelectorAll(selector) {
    const results = [];
    const walk = (el) => {
      for (const c of el.children) {
        if (!(c instanceof FakeElement)) continue;
        if (matchesSelector(c, selector)) results.push(c);
        walk(c);
      }
    };
    walk(this);
    return results;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function matchesSelector(el, selector) {
  const parts = selector.split(",").map((s) => s.trim());
  return parts.some((sel) => {
    const attrEq = /^\[([a-zA-Z0-9_-]+)="([^"]*)"\]$/.exec(sel);
    if (attrEq) {
      const [, attr, val] = attrEq;
      if (attr.startsWith("data-")) {
        const camel = attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        return el.dataset[camel] === val;
      }
      return el.getAttribute(attr) === val;
    }
    const attrOnly = /^\[([a-zA-Z0-9_-]+)\]$/.exec(sel);
    if (attrOnly) {
      const attr = attrOnly[1];
      if (attr.startsWith("data-")) {
        const camel = attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        return camel in el.dataset;
      }
      return el.attributes.has(attr);
    }
    if (sel.startsWith(".")) {
      return el.classList.contains(sel.slice(1));
    }
    if (sel.startsWith("#")) {
      return el.id === sel.slice(1);
    }
    return el.tagName.toLowerCase() === sel.toLowerCase();
  });
}

const byId = new Map();
const requiredIds = [
  "app-shell",
  "main-content",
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
  "toast-region",
  "modal-backdrop",
  "modal-panel",
  "modal-title",
  "modal-body",
  "modal-close-btn",
  "command-palette-backdrop",
  "cmd-input",
  "cmd-results",
];
for (const id of requiredIds) {
  const el = new FakeElement(id === "cmd-input" ? "input" : "div", id);
  if (id === "modal-backdrop" || id === "command-palette-backdrop") {
    el.hidden = true;
  }
  byId.set(id, el);
}

const docEl = new FakeElement("html");
const bodyEl = new FakeElement("body");
for (const el of byId.values()) bodyEl.append(el);

globalThis.Node = FakeNode;
globalThis.CSS = { escape: (s) => String(s) };
globalThis.localStorage = {
  _map: new Map(),
  getItem(k) {
    return this._map.has(k) ? this._map.get(k) : null;
  },
  setItem(k, v) {
    this._map.set(k, String(v));
  },
};
Object.defineProperty(globalThis, "navigator", {
  value: { platform: "Linux", userAgent: "Node" },
  configurable: true,
});
globalThis.window = {
  location: { href: "http://127.0.0.1:8000/ui/", search: "" },
  history: { replaceState() {} },
  matchMedia: () => ({ matches: true }),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    if (typeof t.unref === "function") t.unref();
    return t;
  },
  clearTimeout: (id) => clearTimeout(id),
  requestAnimationFrame: (cb) => cb(),
};
globalThis.document = {
  documentElement: docEl,
  body: bodyEl,
  hidden: false,
  activeElement: null,
  getElementById: (id) => byId.get(id) || null,
  createElement: (tag) => new FakeElement(tag),
  createElementNS: (_ns, tag) => new FakeElement(tag),
  createTextNode: (text) => new FakeTextNode(text),
  querySelectorAll: (sel) => bodyEl.querySelectorAll(sel),
  querySelector: (sel) => bodyEl.querySelector(sel),
  addEventListener() {},
};

/* ==========================================================================
   Controllable Fetch Router + Deferred Helpers
   ========================================================================== */

let fetchHandler = async () => jsonResponse(404, { detail: "Not mocked" });
globalThis.fetch = (path, options) => fetchHandler(path, options);

function jsonResponse(status, body) {
  const raw = body === null || body === undefined ? "" : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return raw;
    },
  };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeCard(overrides = {}) {
  return {
    id: "100",
    deck_id: "1",
    front: "Front text",
    back: "Back text",
    kind: "interview_phrase",
    source_label: null,
    accepted_answers: [],
    explanation: null,
    error_id: null,
    repetitions: 0,
    interval_days: 0,
    ease_factor: 2.5,
    due_date: "2020-01-01",
    ...overrides,
  };
}

function makeError(overrides = {}) {
  return {
    id: "50",
    attempted: "The server did not responded.",
    corrected: "The server did not respond.",
    rationale: "Use base verb after did not.",
    status: "approved",
    card_id: "100",
    ...overrides,
  };
}

function makeDeck(overrides = {}) {
  return {
    id: "1",
    name: "Cloud interviews",
    description: "AWS & Linux",
    ...overrides,
  };
}

globalThis.__TECHCARDS_SKIP_AUTO_INIT__ = true;
const { __test } = await import("../app/static/ui/app.js");
const { state, actions, modal } = __test;

const modalTitleEl = byId.get("modal-title");
const modalBodyEl = byId.get("modal-body");
const mainEl = byId.get("main-content");

let passed = 0;
async function runScenario(name, fn) {
  __test.resetForTests();
  fetchHandler = async () => jsonResponse(404, { detail: "Unexpected fetch" });
  await fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

/* ==========================================================================
   Scenarios (#16, #90, #92, #94, #96, #112, #114, #116, #118, #120)
   ========================================================================== */

await runScenario("#16 bidirectional link-back in demo and worst-case modes", async () => {
  actions.setDemoMode(true, "demo");
  await actions.focusError("502");
  assert.equal(state.view, "errors");
  assert.equal(state.focusedErrorId, "502");
  assert.equal(state.errorsMobileCol, "approved");
  assert.ok(mainEl.querySelector('[data-error-id="502"]'));

  await actions.inspectLinkedCard("1003");
  assert.equal(modal.isOpen(), true);
  assert.equal(modalTitleEl.textContent, "Cloud & AWS Interviews");
  assert.ok(modalBodyEl.querySelector('[data-card-id="1003"]'));

  // Worst-case 64-bit IDs round-trip cleanly without Number precision loss
  actions.setDemoVariant("worst");
  await actions.focusError("9007199254740999002");
  assert.equal(state.focusedErrorId, "9007199254740999002");
  await actions.inspectLinkedCard("18446744073709551601");
  assert.equal(modal.isOpen(), true);
  assert.ok(modalBodyEl.querySelector('[data-card-id="18446744073709551601"]'));
});

await runScenario("#90 modal replacement race and view change guard in inspectLinkedCard", async () => {
  state.view = "errors";
  state.decks = [makeDeck({ id: "1", name: "Deck One" })];
  state.deckStats = {
    "1": { total: 0, due: 0, mastered: 0, cards: [], dueIds: new Set(), cardsCapped: true, dueCapped: false },
  };

  const slowCard = createDeferred();
  fetchHandler = async (path) => {
    if (path === "/cards/999") return slowCard.promise;
    return jsonResponse(404, { detail: "not found" });
  };

  const inspectPromise = actions.inspectLinkedCard("999");
  await flushMicrotasks();

  // User opens another modal while GET /cards/999 is still in flight
  actions.openNewDeckModal();
  assert.equal(modalTitleEl.textContent, "Nuevo mazo");

  slowCard.resolve(jsonResponse(200, makeCard({ id: "999", deck_id: "1" })));
  await inspectPromise;

  // Newer modal must NOT be overwritten
  assert.equal(modal.isOpen(), true);
  assert.equal(modalTitleEl.textContent, "Nuevo mazo");

  // Also verify view-change guard
  modal.close({ immediate: true });
  const slowCard2 = createDeferred();
  fetchHandler = async (path) => {
    if (path === "/cards/998") return slowCard2.promise;
    return jsonResponse(404, { detail: "not found" });
  };
  const inspectPromise2 = actions.inspectLinkedCard("998");
  await flushMicrotasks();
  actions.navigate("dashboard");
  slowCard2.resolve(jsonResponse(200, makeCard({ id: "998", deck_id: "1" })));
  await inspectPromise2;
  assert.equal(modal.isOpen(), false);
});

await runScenario("#90 beyond-cap deck pagination fetches GET /decks/{deck_id} and opens inspector", async () => {
  state.view = "errors";
  state.decks = [makeDeck({ id: "1", name: "Deck 1" })];
  state.deckStats = {
    "1": { total: 0, due: 0, mastered: 0, cards: [], dueIds: new Set(), cardsCapped: false, dueCapped: false },
  };

  const linkedCard = makeCard({ id: "5001", deck_id: "2001", error_id: "701" });
  fetchHandler = async (path) => {
    if (path === "/cards/5001") return jsonResponse(200, linkedCard);
    if (path === "/decks/2001") return jsonResponse(200, makeDeck({ id: "2001", name: "Beyond-Cap Deck" }));
    if (path.startsWith("/decks/2001/due")) return jsonResponse(200, [linkedCard]);
    if (path.startsWith("/cards?deck_id=2001")) return jsonResponse(200, [linkedCard]);
    return jsonResponse(404, { detail: "unexpected" });
  };

  await actions.inspectLinkedCard("5001");
  assert.ok(state.decks.some((d) => d.id === "2001"));
  assert.equal(state.deckStats["2001"].total, 1);
  assert.equal(state.deckStats["2001"].due, 1);
  assert.equal(modal.isOpen(), true);
  assert.equal(modalTitleEl.textContent, "Beyond-Cap Deck");
  assert.ok(modalBodyEl.querySelector('[data-card-id="5001"]'));
});

await runScenario("#90 stale errorsError cleared after GET /errors/{id} fallback", async () => {
  state.view = "errors";
  state.errors = [];
  state.errorsError = "Error HTTP 500";

  const err701 = makeError({ id: "701", status: "approved", card_id: "5001" });
  fetchHandler = async (path) => {
    if (path === "/errors/701") return jsonResponse(200, err701);
    return jsonResponse(404, { detail: "unexpected" });
  };

  await actions.focusError("701");
  assert.equal(state.errorsError, "");
  assert.equal(state.focusedErrorId, "701");
  assert.equal(state.errorsMobileCol, "approved");
  assert.ok(mainEl.querySelector('[data-error-id="701"]'));
});

await runScenario("#92 cached focusError preserves pending post-mutation board reload", async () => {
  const err10 = makeError({ id: "10", status: "draft", card_id: null, corrected: "Before reload" });
  __test.applyErrorsList([err10], { hasMore: false });

  const deferredList = createDeferred();
  fetchHandler = async (path) => {
    if (path.startsWith("/errors?")) return deferredList.promise;
    return jsonResponse(404, { detail: "unexpected" });
  };

  const reloadPromise = actions.loadErrors();
  await flushMicrotasks();
  const seqBeforeFocus = __test.getTrackingSnapshot().errorsRequestSeq;

  // Cached hit must NOT bump errorsRequestSeq
  await actions.focusError("10");
  assert.equal(__test.getTrackingSnapshot().errorsRequestSeq, seqBeforeFocus);
  assert.equal(state.focusedErrorId, "10");

  // Pending reload finishes and must still be applied!
  const updated10 = makeError({ id: "10", status: "approved", card_id: "42", corrected: "After reload" });
  deferredList.resolve(jsonResponse(200, [updated10]));
  await reloadPromise;

  assert.equal(state.errors.find((e) => e.id === "10")?.corrected, "After reload");
});

await runScenario("#94 preserve beyond-cap linked error across capped reload without resurrecting deleted error", async () => {
  const err9001 = makeError({ id: "9001", status: "approved", card_id: "901" });
  fetchHandler = async (path) => {
    if (path === "/errors/9001") return jsonResponse(200, err9001);
    return jsonResponse(404, { detail: "unexpected" });
  };

  await actions.focusError("9001");
  assert.equal(state.focusedErrorId, "9001");
  assert.ok(state.errors.some((e) => e.id === "9001"));

  // Capped reload omitting 9001 preserves pinned 9001
  __test.applyErrorsList([makeError({ id: "1" })], { hasMore: true });
  await flushMicrotasks();
  assert.ok(state.errors.some((e) => e.id === "9001"));
  assert.equal(state.focusedErrorId, "9001");

  // Once deleted, capped reload must NEVER resurrect 9001
  __test.markErrorDeleted("9001");
  __test.applyErrorsList([makeError({ id: "1" }), err9001], { hasMore: true });
  assert.equal(state.errors.some((e) => e.id === "9001"), false);
});

await runScenario("#96 slow GET /errors/{id} does not overwrite row updated by already-in-flight reload", async () => {
  const slowGet = createDeferred();
  fetchHandler = async (path) => {
    if (path === "/errors/801") return slowGet.promise;
    return jsonResponse(404, { detail: "unexpected" });
  };

  const focusPromise = actions.focusError("801");
  await flushMicrotasks();

  // In-flight board reload applies fresher version of 801
  __test.applyErrorsList([makeError({ id: "801", corrected: "Fresh updated text" })], {
    hasMore: false,
  });

  // Delayed GET /errors/801 returns stale text
  slowGet.resolve(jsonResponse(200, makeError({ id: "801", corrected: "Stale old text" })));
  await focusPromise;

  assert.equal(state.errors.find((e) => e.id === "801")?.corrected, "Fresh updated text");
  assert.equal(__test.getTrackingSnapshot().pinnedFocusedError, null);
});

await runScenario("#112 invalidate pending revalidatePinnedError and beyond-cap card cache on 404", async () => {
  // Part A: revalidatePinnedError invalidated by applyErrorsList
  const err9101 = makeError({ id: "9101", corrected: "Initial pinned" });
  fetchHandler = async (path) => {
    if (path === "/errors/9101") return jsonResponse(200, err9101);
    return jsonResponse(404, { detail: "unexpected" });
  };
  await actions.focusError("9101");

  const slowReval = createDeferred();
  fetchHandler = async (path) => {
    if (path === "/errors/9101") return slowReval.promise;
    return jsonResponse(404, { detail: "unexpected" });
  };
  const revalPromise = __test.revalidatePinnedError("9101");
  await flushMicrotasks();

  // Newer board list applies while revalidation is in flight
  __test.applyErrorsList([makeError({ id: "9101", corrected: "Newer list version" })], {
    hasMore: false,
  });

  slowReval.resolve(jsonResponse(200, makeError({ id: "9101", corrected: "Stale reval version" })));
  await revalPromise;
  assert.equal(state.errors.find((e) => e.id === "9101")?.corrected, "Newer list version");

  // Part B: beyond-cap card revalidates on reopen and drops on 404
  state.view = "errors";
  state.decks = [makeDeck({ id: "10" })];
  state.deckStats = {
    "10": {
      total: 1000,
      due: 5,
      mastered: 0,
      cards: [],
      dueIds: new Set(["6001"]),
      cardsCapped: true,
      dueCapped: false,
    },
  };

  let card6001Exists = true;
  fetchHandler = async (path) => {
    if (path === "/cards/6001") {
      return card6001Exists
        ? jsonResponse(200, makeCard({ id: "6001", deck_id: "10" }))
        : jsonResponse(404, { detail: "Card not found" });
    }
    return jsonResponse(404, { detail: "unexpected" });
  };

  await actions.inspectLinkedCard("6001");
  assert.equal(modal.isOpen(), true);
  assert.ok(__test.getTrackingSnapshot().beyondCapCardIds.includes("6001"));
  modal.close({ immediate: true });

  // Deleted in another session -> reopen must revalidate and drop
  card6001Exists = false;
  await actions.inspectLinkedCard("6001");
  assert.equal(modal.isOpen(), false);
  assert.equal(state.deckStats["10"].cards.some((c) => c.id === "6001"), false);
  assert.equal(state.deckStats["10"].due, 4);
});

await runScenario("#114 discard races (delete & demo switch) and capped due-count refresh on 404", async () => {
  // Part A: late discard response must not resurrect deleted error
  const err301 = makeError({ id: "301", status: "draft", card_id: null });
  __test.applyErrorsList([err301], { hasMore: false });
  const slowDiscard = createDeferred();
  fetchHandler = async (path) => {
    if (path === "/errors/301/discard") return slowDiscard.promise;
    if (path.startsWith("/errors?")) return jsonResponse(200, []);
    return jsonResponse(404, { detail: "unexpected" });
  };

  const discardPromise = actions.discardError("301");
  await flushMicrotasks();
  __test.markErrorDeleted("301");
  slowDiscard.resolve(jsonResponse(200, { ...err301, status: "discarded" }));
  await discardPromise;
  assert.equal(state.errors.some((e) => e.id === "301"), false);

  // Part B: late live discard response must not leak into demo mode
  const err302 = makeError({ id: "302", status: "draft", card_id: null });
  __test.applyErrorsList([err302], { hasMore: false });
  const slowDiscard2 = createDeferred();
  fetchHandler = async (path) => {
    if (path === "/errors/302/discard") return slowDiscard2.promise;
    return jsonResponse(404, { detail: "unexpected" });
  };
  const discardPromise2 = actions.discardError("302");
  await flushMicrotasks();
  actions.setDemoMode(true, "demo");
  slowDiscard2.resolve(jsonResponse(200, { ...err302, status: "discarded" }));
  await discardPromise2;
  assert.equal(state.demoMode, true);
  assert.equal(state.errors.some((e) => e.id === "302"), false);

  // Part C: capped due queue refreshes via /decks/{id}/due instead of undercounting on 404
  __test.resetForTests();
  state.view = "errors";
  state.decks = [makeDeck({ id: "10" })];
  const dueThousand = Array.from({ length: 100 }, (_, i) => makeCard({ id: `d-${i}`, deck_id: "10" }));
  state.deckStats = {
    "10": {
      total: 1001,
      due: 1000,
      mastered: 0,
      cards: [makeCard({ id: "6010", deck_id: "10" })],
      dueIds: new Set(["6010"]),
      cardsCapped: true,
      dueCapped: true,
    },
  };
  let dueRefreshCalls = 0;
  fetchHandler = async (path) => {
    if (path === "/cards/6010") return jsonResponse(404, { detail: "Card not found" });
    if (path.startsWith("/decks/10/due")) {
      dueRefreshCalls += 1;
      // Return full 100-item pages for all 10 pages -> 1000 due cards with hasMore: true
      return jsonResponse(200, dueThousand);
    }
    return jsonResponse(404, { detail: "unexpected" });
  };
  await actions.inspectLinkedCard("6010");
  await flushMicrotasks();
  assert.ok(dueRefreshCalls >= 1);
  assert.equal(state.deckStats["10"].due, 1000);
  assert.equal(state.deckStats["10"].dueCapped, true);
});

await runScenario("#116 pinned-error refocus, late loadErrors failure, and moved beyond-cap due card", async () => {
  // Part A: delayed focusError does not overwrite newer revalidatePinnedError update on pinnedFocusedError
  fetchHandler = async (path) => {
    if (path === "/errors/9201") {
      return jsonResponse(200, makeError({ id: "9201", corrected: "Initial pinned" }));
    }
    return jsonResponse(404, { detail: "unexpected" });
  };
  await actions.focusError("9201");
  assert.equal(__test.getTrackingSnapshot().pinnedFocusedError?.id, "9201");

  // Start a revalidatePinnedError that will resolve with fresh text
  const slowReval = createDeferred();
  const slowFocus = createDeferred();
  let getCalls = 0;
  fetchHandler = async (path) => {
    if (path === "/errors/9201") {
      getCalls += 1;
      return getCalls === 1 ? slowReval.promise : slowFocus.promise;
    }
    return jsonResponse(404, { detail: "unexpected" });
  };

  const revalPromise = __test.revalidatePinnedError("9201");
  await flushMicrotasks();
  // Remove from state.errors temporarily so focusError issues a fresh GET /errors/9201
  state.errors = [];
  const pFocus = actions.focusError("9201");
  await flushMicrotasks();

  // revalidatePinnedError finishes FIRST with newer text (bumps pinnedApplySeq)
  slowReval.resolve(jsonResponse(200, makeError({ id: "9201", corrected: "Fresh revalidated" })));
  await revalPromise;
  assert.equal(__test.getTrackingSnapshot().pinnedFocusedError?.corrected, "Fresh revalidated");

  // Delayed focusError resolves LATER with stale text -> must NOT overwrite pinnedFocusedError
  slowFocus.resolve(jsonResponse(200, makeError({ id: "9201", corrected: "Stale focus" })));
  await pFocus;
  assert.equal(__test.getTrackingSnapshot().pinnedFocusedError?.corrected, "Fresh revalidated");
  assert.equal(state.errors.find((e) => e.id === "9201")?.corrected, "Fresh revalidated");

  // Part B: late loadErrors() failure must not overwrite board when focusError succeeded
  __test.resetForTests();
  state.view = "errors";
  const slowList = createDeferred();
  fetchHandler = async (path) => {
    if (path.startsWith("/errors?")) return slowList.promise;
    if (path === "/errors/9301") return jsonResponse(200, makeError({ id: "9301", status: "approved" }));
    return jsonResponse(404, { detail: "unexpected" });
  };
  const listPromise = actions.loadErrors();
  await flushMicrotasks();
  await actions.focusError("9301");
  assert.equal(state.focusedErrorId, "9301");

  slowList.resolve(jsonResponse(500, { detail: "Server hiccup" }));
  await listPromise;
  assert.equal(state.errorsError, "");
  assert.ok(mainEl.querySelector('[data-error-id="9301"]'));

  // Part C: moving a cached beyond-cap due card between two loaded decks updates both due counts
  __test.resetForTests();
  state.view = "errors";
  state.decks = [makeDeck({ id: "10", name: "Deck A" }), makeDeck({ id: "20", name: "Deck B" })];
  const card6100InA = makeCard({ id: "6100", deck_id: "10", due_date: "2020-01-01" });
  state.deckStats = {
    "10": {
      total: 1001,
      due: 5,
      mastered: 0,
      cards: [card6100InA],
      dueIds: new Set(["6100", "a1", "a2", "a3", "a4"]),
      cardsCapped: true,
      dueCapped: false,
    },
    "20": {
      total: 2,
      due: 2,
      mastered: 0,
      cards: [makeCard({ id: "b1", deck_id: "20" }), makeCard({ id: "b2", deck_id: "20" })],
      dueIds: new Set(["b1", "b2"]),
      cardsCapped: false,
      dueCapped: false,
    },
  };
  fetchHandler = async (path) => {
    if (path === "/cards/6100") {
      return jsonResponse(200, makeCard({ id: "6100", deck_id: "20", due_date: "2020-01-01" }));
    }
    return jsonResponse(404, { detail: "unexpected" });
  };
  await actions.inspectLinkedCard("6100");
  assert.equal(state.deckStats["10"].due, 4);
  assert.equal(state.deckStats["10"].cards.some((c) => c.id === "6100"), false);
  assert.equal(state.deckStats["20"].due, 3);
  assert.equal(state.deckStats["20"].cards.some((c) => c.id === "6100"), true);

  // Part C2: when old deck has dueCapped: true, moving a card triggers refreshDeckDueCount
  __test.resetForTests();
  state.view = "errors";
  state.decks = [makeDeck({ id: "11", name: "Capped Deck" }), makeDeck({ id: "21", name: "Target Deck" })];
  const duePage = Array.from({ length: 100 }, (_, i) => makeCard({ id: `c-${i}`, deck_id: "11" }));
  state.deckStats = {
    "11": {
      total: 1001,
      due: 1000,
      mastered: 0,
      cards: [makeCard({ id: "6101", deck_id: "11", due_date: "2020-01-01" })],
      dueIds: new Set(["6101"]),
      cardsCapped: true,
      dueCapped: true,
    },
    "21": {
      total: 1,
      due: 1,
      mastered: 0,
      cards: [makeCard({ id: "t1", deck_id: "21" })],
      dueIds: new Set(["t1"]),
      cardsCapped: false,
      dueCapped: false,
    },
  };
  let refreshedDeck11 = 0;
  fetchHandler = async (path) => {
    if (path === "/cards/6101") {
      return jsonResponse(200, makeCard({ id: "6101", deck_id: "21", due_date: "2020-01-01" }));
    }
    if (path.startsWith("/decks/11/due")) {
      refreshedDeck11 += 1;
      return jsonResponse(200, duePage);
    }
    return jsonResponse(404, { detail: "unexpected" });
  };
  await actions.inspectLinkedCard("6101");
  await flushMicrotasks();
  assert.ok(refreshedDeck11 >= 1);
  assert.equal(state.deckStats["11"].due, 1000);
  assert.equal(state.deckStats["21"].due, 2);
});

await runScenario("#118 reconcile uncapped dueIds for beyond-cap cards on review (Scenario A) and 404 (Scenario B)", async () => {
  // Scenario A: beyond-cap card in dueIds reviewed elsewhere (now non-due)
  state.view = "errors";
  state.decks = [makeDeck({ id: "30", name: "Deck 30" })];
  state.deckStats = {
    "30": {
      total: 1000,
      due: 3,
      mastered: 0,
      cards: [],
      dueIds: new Set(["7001", "7002", "7003"]),
      cardsCapped: true,
      dueCapped: false,
    },
  };
  fetchHandler = async (path) => {
    if (path === "/cards/7001") {
      return jsonResponse(200, makeCard({ id: "7001", deck_id: "30", due_date: "2099-01-01" }));
    }
    return jsonResponse(404, { detail: "unexpected" });
  };
  await actions.inspectLinkedCard("7001");
  assert.equal(state.deckStats["30"].dueIds.has("7001"), false);
  assert.equal(state.deckStats["30"].due, 2);

  // Scenario B: beyond-cap card NOT in stats.cards (findCardLocation === null) but in dueIds, returns 404
  __test.resetForTests();
  state.view = "errors";
  state.decks = [makeDeck({ id: "31", name: "Deck 31" })];
  state.deckStats = {
    "31": {
      total: 1000,
      due: 3,
      mastered: 0,
      cards: [],
      dueIds: new Set(["7101", "7102", "7103"]),
      cardsCapped: true,
      dueCapped: false,
    },
  };
  assert.equal(__test.findCardLocation("7101"), null);
  fetchHandler = async (path) => {
    if (path === "/cards/7101") return jsonResponse(404, { detail: "Card not found" });
    return jsonResponse(404, { detail: "unexpected" });
  };
  await actions.inspectLinkedCard("7101");
  assert.equal(state.deckStats["31"].dueIds.has("7101"), false);
  assert.equal(state.deckStats["31"].due, 2);
});

await runScenario("#120 capped error reload after complete reload does not restore deleted error", async () => {
  const slowGet = createDeferred();
  fetchHandler = async (path) => {
    if (path === "/errors/9401") return slowGet.promise;
    return jsonResponse(404, { detail: "unexpected" });
  };

  const focusPromise = actions.focusError("9401");
  await flushMicrotasks();

  // 1) Complete (uncapped) reload finishes and omits 9401
  __test.applyErrorsList([makeError({ id: "1" })], { hasMore: false });
  // 2) Subsequent capped reload also omits 9401 (overwrites errorsListHasMore -> true)
  __test.applyErrorsList([makeError({ id: "1" }), makeError({ id: "2" })], { hasMore: true });

  // 3) Delayed 200 from GET /errors/9401 arrives with pre-deletion record
  slowGet.resolve(jsonResponse(200, makeError({ id: "9401", status: "approved" })));
  await focusPromise;

  assert.equal(state.errors.some((e) => e.id === "9401"), false);
  assert.equal(__test.getTrackingSnapshot().pinnedFocusedError, null);
  assert.notEqual(state.focusedErrorId, "9401");
});

await runScenario("#120 beyond-cap card reload omits deleted card in complete deck list and does not restore/open it", async () => {
  state.view = "errors";
  state.decks = [];
  state.deckStats = {};

  const deletedCard = makeCard({ id: "8001", deck_id: "400" });
  const survivingCard = makeCard({ id: "8002", deck_id: "400" });
  fetchHandler = async (path) => {
    if (path === "/cards/8001") return jsonResponse(200, deletedCard);
    if (path === "/decks/400") return jsonResponse(200, makeDeck({ id: "400", name: "Deck 400" }));
    if (path.startsWith("/decks/400/due")) return jsonResponse(200, [survivingCard]);
    if (path.startsWith("/cards?deck_id=400")) {
      // Complete (uncapped, < 100 items) list that omits 8001
      return jsonResponse(200, [survivingCard]);
    }
    return jsonResponse(404, { detail: "unexpected" });
  };

  await actions.inspectLinkedCard("8001");
  assert.equal(modal.isOpen(), false);
  assert.equal(state.deckStats["400"].cards.some((c) => c.id === "8001"), false);
  assert.equal(state.deckStats["400"].cards.length, 1);
  assert.equal(state.deckStats["400"].cards[0].id, "8002");
});

await runScenario("#120 delayed getCard on already-loaded deck does not restore card omitted by complete refreshDeckStats", async () => {
  state.view = "errors";
  state.decks = [makeDeck({ id: "500", name: "Already Loaded Deck" })];
  const survivingCard = makeCard({ id: "8502", deck_id: "500" });
  const deletedCard = makeCard({ id: "8501", deck_id: "500" });
  state.deckStats = {
    "500": {
      total: 1000,
      due: 1,
      mastered: 0,
      cards: [survivingCard],
      dueIds: new Set(["8502"]),
      cardsCapped: true,
      dueCapped: false,
    },
  };

  const slowGetCard = createDeferred();
  let listCardsMode = "complete";
  const cappedPage = Array.from({ length: 100 }, (_, i) => makeCard({ id: `c500-${i}`, deck_id: "500" }));

  fetchHandler = async (path) => {
    if (path === "/cards/8501") return slowGetCard.promise;
    if (path.startsWith("/decks/500/due")) return jsonResponse(200, [survivingCard]);
    if (path.startsWith("/cards?deck_id=500")) {
      return listCardsMode === "complete"
        ? jsonResponse(200, [survivingCard])
        : jsonResponse(200, cappedPage);
    }
    return jsonResponse(404, { detail: "unexpected" });
  };

  // Start inspectLinkedCard while deck and stats are already loaded (cardsCapped: true)
  const inspectPromise = actions.inspectLinkedCard("8501");
  await flushMicrotasks();

  // Complete (uncapped) refreshDeckStats applies while GET /cards/8501 is in flight and omits 8501
  await __test.refreshDeckStats(state.decks);
  assert.equal(state.deckStats["500"].cardsCapped, false);
  assert.equal(state.deckStats["500"].cards.some((c) => c.id === "8501"), false);

  // Even if a subsequent capped refreshDeckStats applies, 8501 must remain omitted
  listCardsMode = "capped";
  await __test.refreshDeckStats(state.decks);
  assert.equal(state.deckStats["500"].cardsCapped, true);

  // Delayed 200 arrives for deleted card 8501 -> must NOT restore it or open inspector
  slowGetCard.resolve(jsonResponse(200, deletedCard));
  await inspectPromise;

  assert.equal(modal.isOpen(), false);
  assert.equal(state.deckStats["500"].cards.some((c) => c.id === "8501"), false);
});

await runScenario("#116 revalidatePinnedError started before edit does not overwrite saved row when reload fails", async () => {
  state.view = "errors";
  const initial = makeError({ id: "9501", status: "draft", card_id: null, corrected: "Before edit" });
  fetchHandler = async (path) => {
    if (path === "/errors/9501") return jsonResponse(200, initial);
    return jsonResponse(404, { detail: "unexpected" });
  };
  await actions.focusError("9501");
  assert.equal(__test.getTrackingSnapshot().pinnedFocusedError?.id, "9501");

  // Start revalidation before edit
  const slowReval = createDeferred();
  const slowReload = createDeferred();
  fetchHandler = async (path) => {
    if (path === "/errors/9501") return slowReval.promise;
    if (path.startsWith("/errors?")) return slowReload.promise;
    return jsonResponse(404, { detail: "unexpected" });
  };

  const revalPromise = __test.revalidatePinnedError("9501");
  await flushMicrotasks();

  // Edit succeeds locally (upsertErrorInState bumps pinnedApplySeq) and triggers post-edit reload
  const edited = makeError({ id: "9501", status: "draft", card_id: null, corrected: "After edit saved" });
  __test.upsertErrorInState(edited);
  const reloadPromise = actions.loadErrors();
  await flushMicrotasks();

  // Delayed pre-edit revalidation resolves while post-edit reload is still pending
  slowReval.resolve(jsonResponse(200, initial));
  await revalPromise;

  // Post-edit reload fails -> board must still show the saved edit, never the stale pre-edit text
  slowReload.resolve(jsonResponse(500, { detail: "Reload failed" }));
  await reloadPromise;

  assert.equal(state.errors.find((e) => e.id === "9501")?.corrected, "After edit saved");
  assert.equal(__test.getTrackingSnapshot().pinnedFocusedError?.corrected, "After edit saved");
});

await runScenario("#92 applyErrorsList syncs errorsMobileCol when pending reload moves focused error from draft to approved", async () => {
  state.view = "errors";
  const err10 = makeError({ id: "10", status: "draft", card_id: null, corrected: "Draft version" });
  __test.applyErrorsList([err10], { hasMore: false });

  const deferredList = createDeferred();
  fetchHandler = async (path) => {
    if (path.startsWith("/errors?")) return deferredList.promise;
    return jsonResponse(404, { detail: "unexpected" });
  };

  const reloadPromise = actions.loadErrors();
  await flushMicrotasks();

  // Focusing cached draft selects mobile Draft column
  await actions.focusError("10");
  assert.equal(state.focusedErrorId, "10");
  assert.equal(state.errorsMobileCol, "draft");

  // Pending reload returns error 10 as Approved -> mobile column must sync to Approved
  const approved10 = makeError({ id: "10", status: "approved", card_id: "42", corrected: "Approved version" });
  deferredList.resolve(jsonResponse(200, [approved10]));
  await reloadPromise;

  assert.equal(state.focusedErrorId, "10");
  assert.equal(state.errorsMobileCol, "approved");
  assert.equal(state.errors.find((e) => e.id === "10")?.status, "approved");
});

console.log(`All ${passed} link-back scenarios passed.`);
