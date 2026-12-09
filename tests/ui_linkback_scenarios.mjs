import assert from "node:assert/strict";

/* ==========================================================================
   Minimal Deterministic DOM & Fetch Harness for app/static/ui/app.js
   ========================================================================== */

class FakeClassList {
  constructor(owner) {
    this._owner = owner;
    this._set = new Set();
  }
  _syncFromString(str) {
    this._set = new Set(String(str || "").split(/\s+/).filter(Boolean));
  }
  _toString() {
    return Array.from(this._set).join(" ");
  }
  add(...names) {
    names.forEach((n) => n && this._set.add(n));
    this._owner._className = this._toString();
  }
  remove(...names) {
    names.forEach((n) => this._set.delete(n));
    this._owner._className = this._toString();
  }
  toggle(name, force) {
    if (force === undefined) {
      if (this._set.has(name)) this._set.delete(name);
      else this._set.add(name);
    } else if (force) {
      this._set.add(name);
    } else {
      this._set.delete(name);
    }
    this._owner._className = this._toString();
    return this._set.has(name);
  }
  contains(name) {
    return this._set.has(name);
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
    this.parentNode.childNodes = this.parentNode.childNodes.filter((c) => c !== this);
    this.parentNode = null;
  }
}

class FakeTextNode extends FakeNode {
  constructor(text) {
    super(3);
    this.textContent = String(text);
  }
}

class FakeElement extends FakeNode {
  constructor(tagName) {
    super(1);
    this.tagName = String(tagName).toUpperCase();
    this._className = "";
    this.classList = new FakeClassList(this);
    this.attributes = new Map();
    this.dataset = {};
    this.listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.selected = false;
    this.value = "";
    this.style = "";
    this.id = "";
    this._textContent = "";
    this.offsetParent = {};
  }
  get className() {
    return this._className;
  }
  set className(val) {
    this._className = String(val || "");
    this.classList._syncFromString(this._className);
  }
  get textContent() {
    if (this.childNodes.length === 0) return this._textContent;
    return this.childNodes.map((c) => c.textContent || "").join("");
  }
  set textContent(val) {
    this._textContent = String(val ?? "");
    this.childNodes = [];
  }
  setAttribute(k, v) {
    this.attributes.set(k, String(v));
    if (k === "id") this.id = String(v);
    if (k === "class") this.className = String(v);
  }
  getAttribute(k) {
    return this.attributes.has(k) ? this.attributes.get(k) : null;
  }
  removeAttribute(k) {
    this.attributes.delete(k);
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatchEvent(evt) {
    const list = this.listeners.get(evt.type) || [];
    for (const fn of list) fn(evt);
  }
  click() {
    this.dispatchEvent({ type: "click", target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} });
  }
  focus() {
    globalThis.document.activeElement = this;
  }
  scrollIntoView() {}
  append(...nodes) {
    for (const n of nodes) {
      if (n === null || n === undefined) continue;
      const node = n instanceof FakeNode ? n : new FakeTextNode(n);
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }
  replaceChildren(...nodes) {
    this.childNodes.forEach((c) => (c.parentNode = null));
    this.childNodes = [];
    this._textContent = "";
    this.append(...nodes);
  }
  contains(other) {
    if (other === this) return true;
    for (const c of this.childNodes) {
      if (c === other || (c.contains && c.contains(other))) return true;
    }
    return false;
  }
  _matches(selector) {
    if (!selector) return false;
    const parts = selector.split(",").map((s) => s.trim()).filter(Boolean);
    return parts.some((sel) => {
      if (sel.startsWith(".")) {
        const classes = sel.slice(1).split(".").filter(Boolean);
        return classes.every((c) => this.classList.contains(c));
      }
      if (sel.startsWith("[") && sel.endsWith("]")) {
        const inner = sel.slice(1, -1);
        const eqIdx = inner.indexOf("=");
        if (eqIdx === -1) {
          const attr = inner;
          if (attr.startsWith("data-")) {
            const key = attr.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
            return key in this.dataset || this.attributes.has(attr);
          }
          return this.attributes.has(attr);
        }
        const attr = inner.slice(0, eqIdx);
        const val = inner.slice(eqIdx + 1).replace(/^["']|["']$/g, "");
        if (attr.startsWith("data-")) {
          const key = attr.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          return this.dataset[key] === val || this.attributes.get(attr) === val;
        }
        return this.attributes.get(attr) === val;
      }
      if (sel.includes(":not([disabled])")) {
        const tag = sel.split(":")[0].toUpperCase();
        return (!tag || this.tagName === tag) && !this.disabled;
      }
      if (sel.includes(".")) {
        const [tag, ...classes] = sel.split(".");
        if (tag && this.tagName !== tag.toUpperCase()) return false;
        return classes.every((c) => this.classList.contains(c));
      }
      return this.tagName === sel.toUpperCase();
    });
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

const byId = new Map();
function makeEl(id, tag = "div", hidden = false) {
  const el = new FakeElement(tag);
  el.id = id;
  el.hidden = hidden;
  byId.set(id, el);
  return el;
}

const REQUIRED_IDS = [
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
for (const [id, tag, hidden] of REQUIRED_IDS) makeEl(id, tag, hidden);

const docListeners = new Map();
const fakeDocument = {
  documentElement: new FakeElement("html"),
  body: new FakeElement("body"),
  activeElement: null,
  hidden: false,
  getElementById: (id) => byId.get(id) || null,
  createElement: (tag) => new FakeElement(tag),
  createElementNS: (_ns, tag) => new FakeElement(tag),
  createTextNode: (text) => new FakeTextNode(text),
  querySelectorAll: () => [],
  querySelector: () => null,
  addEventListener: (type, fn) => {
    if (!docListeners.has(type)) docListeners.set(type, []);
    docListeners.get(type).push(fn);
  },
};

const storage = new Map();
globalThis.Node = FakeNode;
globalThis.document = fakeDocument;
globalThis.localStorage = {
  getItem: (k) => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: (k) => storage.delete(k),
};
globalThis.window = {
  location: { href: "http://127.0.0.1:8000/ui/", search: "" },
  history: { replaceState() {} },
  matchMedia: () => ({ matches: true }),
  setTimeout: (fn) => {
    // Keep modal/toast timers deterministic in tests without keeping event loop open
    const t = setTimeout(fn, 0);
    if (t.unref) t.unref();
    return t;
  },
  clearTimeout: (t) => clearTimeout(t),
};

// Mock fetch router
let fetchHandler = async (url, init) => {
  throw new Error(`Unhandled fetch: ${init?.method || "GET"} ${url}`);
};
globalThis.fetch = async (url, init = {}) => fetchHandler(String(url), init);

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
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks(n = 6) {
  let p = Promise.resolve();
  for (let i = 0; i < n; i += 1) p = p.then(() => {});
  return p;
}

globalThis.__TECHCARDS_SKIP_AUTO_INIT__ = true;

const { actions, loadErrors, modal, refreshAll, refreshDeckDueCount, refreshDeckStats, state } =
  await import("../app/static/ui/app.js");
const { buildDeckInspectorContent, renderErrorsView, renderStudyView } =
  await import("../app/static/ui/views.js");

function makeDeck(id, name = `Deck ${id}`) {
  return { id: String(id), name, description: "" };
}

function makeCard(id, deckId, overrides = {}) {
  return {
    id: String(id),
    deck_id: String(deckId),
    front: `Front #${id}`,
    back: `Back #${id}`,
    kind: "concept",
    source_label: "",
    accepted_answers: [],
    explanation: null,
    error_id: null,
    repetitions: 0,
    interval_days: 0,
    ease_factor: 2.5,
    due_date: state.todayKey,
    ...overrides,
  };
}

function makeError(id, overrides = {}) {
  return {
    id: String(id),
    attempted: `Attempted ${id}`,
    corrected: `Corrected ${id}`,
    rationale: `Rationale ${id}`,
    status: "approved",
    card_id: null,
    ...overrides,
  };
}

function resetStateForTest() {
  // Toggle demo -> live resets all internal tracking maps/sequences cleanly
  fetchHandler = async () => jsonRes([]);
  actions.setDemoMode(true);
  // Reset back to live without letting refreshAll fail noisily
  fetchHandler = async (url) => {
    if (url === "/health") return jsonRes({ status: "ok" });
    if (url.startsWith("/analytics/learning")) {
      return jsonRes({ reviews: { recall: { denominator: 0 } }, practice: {} });
    }
    return jsonRes([]);
  };
  actions.setDemoMode(false);
}

async function runCleanLiveTest(name, fn) {
  resetStateForTest();
  await flushMicrotasks(12);
  modal.close({ immediate: true });
  state.view = "dashboard";
  state.decks = [];
  state.deckStats = {};
  state.errors = [];
  state.errorsError = "";
  state.errorsLoading = false;
  state.focusedErrorId = "";
  state.errorsMobileCol = "draft";
  await fn();
  console.log(`PASS: ${name}`);
}

/* ==========================================================================
   Test Suite — Issues #16, #90, #92, #94, #96, #112, #114, #116, #118,
                #120, #122, #124, #126, #128, #130
   ========================================================================== */

// 1. Issue #16: Interactive chips & inspector auto-expansion
await runCleanLiveTest("#16 interactive study/errors/inspector link-back & auto-expand", async () => {
  let focusedErr = "";
  let inspectedCard = "";
  let closed = false;

  // Study view renders interactive ERR-<id> button
  const studyEl = renderStudyView({
    state: {
      ...state,
      decks: [makeDeck("1")],
      study: {
        ...state.study,
        deckId: "1",
        loading: false,
        card: {
          card_id: "55",
          deck_id: "1",
          front: "Question?",
          kind: "concept",
          source_label: "error:9",
          error_id: "9",
          repetitions: 0,
          interval_days: 0,
          ease_factor: 2.5,
        },
        reveal: null,
      },
    },
    actions: { ...actions, focusError: (id) => (focusedErr = id) },
  });
  const errBtn = studyEl.querySelector(".kind-chip-link");
  assert.ok(errBtn, "Study view must render interactive ERR chip button");
  assert.equal(errBtn.textContent, "ERR-9");
  errBtn.click();
  assert.equal(focusedErr, "9");

  // Errors view renders interactive Tarjeta #<id> button and highlights focused error
  const errorsEl = renderErrorsView({
    state: {
      ...state,
      errors: [makeError("9", { status: "approved", card_id: "55" })],
      focusedErrorId: "9",
      errorsLoading: false,
      errorsError: "",
    },
    actions: { ...actions, inspectLinkedCard: (id) => (inspectedCard = id) },
  });
  const focusedArticle = errorsEl.querySelector(".error-card.is-focused");
  assert.ok(focusedArticle, "Focused error must have .is-focused");
  assert.equal(focusedArticle.dataset.errorId, "9");
  assert.equal(focusedArticle.dataset.focused, "true");
  const cardBtn = focusedArticle.querySelector(".kind-chip-link");
  assert.equal(cardBtn.textContent, "Tarjeta #55");
  cardBtn.click();
  assert.equal(inspectedCard, "55");

  // buildDeckInspectorContent auto-expands beyond PAGE_SIZE=40 for card at index 45
  const manyCards = Array.from({ length: 50 }, (_, i) =>
    makeCard(String(i + 1), "1", i === 45 ? { error_id: "9" } : {})
  );
  const inspectorEl = buildDeckInspectorContent({
    deck: makeDeck("1"),
    cards: manyCards,
    stats: { total: 50, due: 50, mastered: 0, cards: manyCards },
    focusedCardId: "46",
    onFocusError: (id) => (focusedErr = id),
    onStudy: () => {},
    onEditDeck: () => {},
    onDeleteDeck: () => {},
    onEditCard: () => {},
    onDeleteCard: () => {},
    onClose: () => (closed = true),
  });
  const items = inspectorEl.querySelectorAll(".card-preview-item");
  assert.equal(items.length, 50, "Auto-expands visibleCount to multiple of 40 (80) so index 45 is visible");
  const focusedItem = inspectorEl.querySelector(".card-preview-item.is-focused");
  assert.ok(focusedItem);
  assert.equal(focusedItem.dataset.cardId, "46");
  assert.equal(focusedItem.dataset.focused, "true");
  focusedErr = "";
  focusedItem.querySelector(".kind-chip-link").click();
  assert.equal(closed, true);
  assert.equal(focusedErr, "9");
});

// 2. Issue #90: modalActionSeq guard, beyond-cap deck fetch, clear errorsError on focusError
await runCleanLiveTest("#90-1 slow inspectLinkedCard never replaces newer modal/view", async () => {
  const cardDef = deferred();
  fetchHandler = async (url) => {
    if (url === "/cards/77") return cardDef.promise;
    return jsonRes([]);
  };

  const p = actions.inspectLinkedCard("77");
  // User opens another modal while GET /cards/77 is still in flight
  modal.open({ title: "Newer Modal", content: document.createElement("div") });
  cardDef.resolve(jsonRes(makeCard("77", "1")));
  await p;
  assert.equal(byId.get("modal-title").textContent, "Newer Modal");
});

await runCleanLiveTest("#90-2 beyond 1000-deck cap loads via GET /decks/{id}", async () => {
  const deck1001 = makeDeck("1001", "Beyond Cap Deck");
  const card1001 = makeCard("5001", "1001");
  fetchHandler = async (url) => {
    if (url === "/cards/5001") return jsonRes(card1001);
    if (url === "/decks/1001") return jsonRes(deck1001);
    if (url.startsWith("/decks/1001/due")) return jsonRes([card1001]);
    if (url.startsWith("/cards?deck_id=1001")) return jsonRes([card1001]);
    return jsonRes([]);
  };

  await actions.inspectLinkedCard("5001");
  assert.ok(state.decks.some((d) => d.id === "1001"));
  assert.equal(modal.isOpen(), true);
  assert.equal(byId.get("modal-title").textContent, "Beyond Cap Deck");
});

await runCleanLiveTest("#90-3 focusError clears errorsError after prior list failure", async () => {
  state.errorsError = "Error HTTP 500";
  fetchHandler = async (url) => {
    if (url === "/errors/42") return jsonRes(makeError("42", { status: "approved", card_id: "10" }));
    return jsonRes([]);
  };
  await actions.focusError("42");
  assert.equal(state.errorsError, "");
  assert.equal(state.focusedErrorId, "42");
  assert.equal(state.view, "errors");
});

// 3. Issue #92: Cached focusError must NOT invalidate in-flight loadErrors()
await runCleanLiveTest("#92 cached focusError does not invalidate in-flight loadErrors", async () => {
  state.errors = [makeError("1", { attempted: "Old 1" })];
  const listDef = deferred();
  fetchHandler = async (url) => {
    if (url.startsWith("/errors?")) return listDef.promise;
    return jsonRes([]);
  };

  const loadP = loadErrors();
  await actions.focusError("1");
  listDef.resolve(jsonRes([makeError("1", { attempted: "Fresh 1" }), makeError("2")]));
  await loadP;
  assert.equal(state.errors.length, 2);
  assert.equal(state.errors.find((e) => e.id === "1").attempted, "Fresh 1");
});

// 4. Issue #94: Capped loadErrors preserves pinnedFocusedError
await runCleanLiveTest("#94 pending capped loadErrors preserves pinnedFocusedError", async () => {
  const cappedPage = Array.from({ length: 100 }, (_, i) => makeError(String(i + 1)));
  const listDef = deferred();
  let pageCount = 0;
  fetchHandler = async (url) => {
    if (url === "/errors/1500") return jsonRes(makeError("1500", { status: "approved" }));
    if (url.startsWith("/errors?")) {
      pageCount += 1;
      if (pageCount === 1) return listDef.promise;
      return jsonRes(cappedPage);
    }
    return jsonRes([]);
  };

  const loadP = loadErrors();
  await actions.focusError("1500");
  assert.equal(state.focusedErrorId, "1500");
  listDef.resolve(jsonRes(cappedPage));
  await loadP;
  await flushMicrotasks();

  assert.equal(state.focusedErrorId, "1500");
  assert.ok(state.errors.some((e) => e.id === "1500"), "Pinned beyond-cap error must survive capped reload");
});

// 5. Issue #96: Stale GET /errors/{id} must not overwrite newer board list row
await runCleanLiveTest("#96 focusError prefers newer row from state.errors when board applied mid-flight", async () => {
  const errDef = deferred();
  fetchHandler = async (url) => {
    if (url === "/errors/5") return errDef.promise;
    if (url.startsWith("/errors?")) {
      return jsonRes([makeError("5", { corrected: "Newer Board Correction" })]);
    }
    return jsonRes([]);
  };

  const focusP = actions.focusError("5");
  await loadErrors();
  errDef.resolve(jsonRes(makeError("5", { corrected: "Stale GET Correction" })));
  await focusP;

  assert.equal(state.focusedErrorId, "5");
  assert.equal(state.errors.find((e) => e.id === "5").corrected, "Newer Board Correction");
});

// 6. Issue #112: revalidatePinnedError invalidation + beyondCapCardIds revalidation
await runCleanLiveTest("#112-1 applyErrorsList invalidates pending revalidatePinnedError", async () => {
  const cappedPage = Array.from({ length: 100 }, (_, i) => makeError(String(i + 1)));
  const revalDef = deferred();
  let getErrCalls = 0;
  let mode = "capped";

  fetchHandler = async (url) => {
    if (url === "/errors/1500") {
      getErrCalls += 1;
      if (getErrCalls === 1) return jsonRes(makeError("1500", { corrected: "Initial 1500" }));
      return revalDef.promise;
    }
    if (url.startsWith("/errors?")) {
      if (mode === "capped") return jsonRes(cappedPage);
      return jsonRes([makeError("1500", { corrected: "Fresh Complete Board 1500" })]);
    }
    return jsonRes([]);
  };

  await actions.focusError("1500");
  await loadErrors(); // capped -> triggers revalidatePinnedError("1500")
  mode = "complete";
  await loadErrors(); // complete board includes 1500 with fresh text, invalidating pending revalidation
  revalDef.resolve(jsonRes(makeError("1500", { corrected: "Stale Reval 1500" })));
  await flushMicrotasks();

  assert.equal(state.errors.find((e) => e.id === "1500").corrected, "Fresh Complete Board 1500");
});

await runCleanLiveTest("#112-2 reopening beyond-cap card revalidates via GET /cards/{id} and handles 404", async () => {
  const deck1 = makeDeck("1");
  const cappedCards = Array.from({ length: 100 }, (_, i) => makeCard(String(i + 1), "1"));
  let card1500Alive = true;

  fetchHandler = async (url) => {
    if (url.startsWith("/decks/1/due")) return jsonRes([]);
    if (url.startsWith("/cards?deck_id=1")) return jsonRes(cappedCards);
    if (url === "/cards/1500") {
      return card1500Alive ? jsonRes(makeCard("1500", "1")) : jsonRes({ detail: "Not found" }, 404);
    }
    return jsonRes([]);
  };

  state.decks = [deck1];
  await refreshDeckStats([deck1]);
  await actions.inspectLinkedCard("1500");
  assert.equal(modal.isOpen(), true);
  assert.ok(state.deckStats["1"].cards.some((c) => c.id === "1500"));

  modal.close({ immediate: true });
  card1500Alive = false;
  await actions.inspectLinkedCard("1500");
  assert.equal(modal.isOpen(), false, "Deleted beyond-cap card must not open inspector");
  assert.equal(state.deckStats["1"].cards.some((c) => c.id === "1500"), false);
});

// 7. Issue #114: discardError demo guard, no resurrection, dueCapped refreshDeckDueCount
await runCleanLiveTest("#114-1 discardError does not leak live response into demo mode", async () => {
  state.errors = [makeError("10", { status: "draft" })];
  const discardDef = deferred();
  fetchHandler = async (url) => {
    if (url === "/errors/10/discard") return discardDef.promise;
    return jsonRes([]);
  };

  const p = actions.discardError("10");
  actions.setDemoMode(true);
  discardDef.resolve(jsonRes(makeError("10", { status: "discarded" })));
  await p;
  assert.equal(state.demoMode, true);
  assert.equal(state.errors.some((e) => e.id === "10"), false);
});

await runCleanLiveTest("#114-2 discardError never resurrects an error deleted while in flight", async () => {
  state.errors = [makeError("10", { status: "draft" })];
  const discardDef = deferred();
  fetchHandler = async (url, init) => {
    if (url === "/errors/10/discard") return discardDef.promise;
    if (url === "/errors/10" && init?.method === "DELETE") return jsonRes(null, 204);
    if (url.startsWith("/errors?")) return jsonRes([]);
    return jsonRes([]);
  };

  const discardP = actions.discardError("10");
  // Error 10 gets deleted (via 404 on focusError after removal) while discard is in flight
  fetchHandler = async (url) => {
    if (url === "/errors/10") return jsonRes({ detail: "not found" }, 404);
    if (url.startsWith("/errors?")) return jsonRes([]);
    return jsonRes([]);
  };
  state.errors = [];
  await actions.focusError("10"); // records deletedErrorAtSeq for 10 at newer opSeq

  discardDef.resolve(jsonRes(makeError("10", { status: "discarded" })));
  await discardP;
  assert.equal(state.errors.some((e) => e.id === "10"), false, "Must never resurrect deleted error");
});

await runCleanLiveTest("#114-3 removing 404 card from dueCapped deck calls refreshDeckDueCount", async () => {
  const deck1 = makeDeck("1");
  const cappedDue = Array.from({ length: 100 }, (_, i) => makeCard(String(i + 1), "1"));
  let dueRefreshCalls = 0;

  fetchHandler = async (url) => {
    if (url.startsWith("/decks/1/due")) {
      dueRefreshCalls += 1;
      if (dueRefreshCalls <= 10) return jsonRes(cappedDue);
      return jsonRes(Array.from({ length: 50 }, (_, i) => makeCard(String(i + 1), "1")));
    }
    if (url.startsWith("/cards?deck_id=1")) return jsonRes(cappedDue);
    if (url === "/cards/1500") return jsonRes({ detail: "gone" }, 404);
    return jsonRes([]);
  };

  state.decks = [deck1];
  await refreshDeckStats([deck1]);
  // Simulate beyond-cap due card id in dueIds while dueCapped === true
  state.deckStats["1"].dueIds.add("1500");
  state.deckStats["1"].dueCapped = true;
  state.deckStats["1"].due = 1000;

  await actions.inspectLinkedCard("1500");
  await flushMicrotasks(12);
  assert.ok(dueRefreshCalls > 10, "Must call refreshDeckDueCount instead of decrementing 1000 -> 999");
  assert.equal(state.deckStats["1"].due, 50);
});

// 8. Issue #116: pinnedApplySeq, late loadErrors failure, cross-deck beyond-cap due move
await runCleanLiveTest("#116-1 delayed focusError never overwrites newer revalidatePinnedError", async () => {
  const cappedPage = Array.from({ length: 100 }, (_, i) => makeError(String(i + 1)));
  const delayedFocusDef = deferred();
  let callNum = 0;

  fetchHandler = async (url) => {
    if (url === "/errors/1500") {
      callNum += 1;
      if (callNum === 1) return delayedFocusDef.promise;
      return jsonRes(makeError("1500", { card_id: null, corrected: "Revalidated cleared card_id" }));
    }
    if (url.startsWith("/errors?")) return jsonRes(cappedPage);
    return jsonRes([]);
  };

  // Start delayed focusError("1500")
  const p1 = actions.focusError("1500");
  // Meanwhile, a second focusError("1500") succeeds with cleared card_id
  await actions.focusError("1500");
  assert.equal(state.errors.find((e) => e.id === "1500").card_id, null);

  // Delayed first response arrives with stale card_id: "99"
  delayedFocusDef.resolve(jsonRes(makeError("1500", { card_id: "99", corrected: "Stale" })));
  await p1;
  assert.equal(state.errors.find((e) => e.id === "1500").card_id, null);
});

await runCleanLiveTest("#116-2 late loadErrors failure does not hide focused error behind retry screen", async () => {
  const listDef = deferred();
  fetchHandler = async (url) => {
    if (url.startsWith("/errors?")) return listDef.promise;
    if (url === "/errors/7") return jsonRes(makeError("7"));
    return jsonRes([]);
  };

  const loadP = loadErrors();
  await actions.focusError("7");
  listDef.resolve(jsonRes({ detail: "boom" }, 500));
  await loadP;

  assert.equal(state.focusedErrorId, "7");
  assert.equal(state.errorsError, "", "Late failure of prior loadErrors must not clobber focused error");

  // Also verify views.js renders inline banner when errorsError && errors.length > 0
  const el = renderErrorsView({
    state: { ...state, errorsError: "Network hiccup", errors: [makeError("7")], focusedErrorId: "7" },
    actions,
  });
  assert.ok(el.querySelector(".inline-error-box"), "Shows inline error banner");
  assert.ok(el.querySelector(".error-card.is-focused"), "Keeps focused error visible on board");
});

await runCleanLiveTest("#116-3 moving cached beyond-cap due card updates both decks", async () => {
  const deckA = makeDeck("A");
  const deckB = makeDeck("B");
  const cappedA = Array.from({ length: 100 }, (_, i) => makeCard(`A${i}`, "A", { due_date: "2099-01-01" }));
  let cardDeck = "A";

  fetchHandler = async (url) => {
    if (url.startsWith("/decks/A/due")) return jsonRes([makeCard("1500", "A")]);
    if (url.startsWith("/cards?deck_id=A")) return jsonRes(cappedA);
    if (url.startsWith("/decks/B/due")) return jsonRes([]);
    if (url.startsWith("/cards?deck_id=B")) return jsonRes([]);
    if (url === "/cards/1500") return jsonRes(makeCard("1500", cardDeck));
    return jsonRes([]);
  };

  state.decks = [deckA, deckB];
  await refreshDeckStats([deckA, deckB]);
  assert.equal(state.deckStats["A"].due, 1);
  assert.equal(state.deckStats["B"].due, 0);

  await actions.inspectLinkedCard("1500"); // caches in A & marks beyondCapCardIds
  modal.close({ immediate: true });

  // Card moves from A -> B on server
  cardDeck = "B";
  await actions.inspectLinkedCard("1500");
  assert.equal(state.deckStats["A"].due, 0);
  assert.equal(state.deckStats["B"].due, 1);
  assert.equal(state.deckStats["A"].dueIds.has("1500"), false);
  assert.equal(state.deckStats["B"].dueIds.has("1500"), true);
});

// 9. Issue #118: beyond-cap due card reviewed elsewhere (1 -> 0) or 404 (1 -> 0)
await runCleanLiveTest("#118-1 beyond-cap due card reviewed elsewhere decrements due 1 -> 0", async () => {
  const deckA = makeDeck("A");
  const cappedA = Array.from({ length: 100 }, (_, i) => makeCard(`A${i}`, "A", { due_date: "2099-01-01" }));
  fetchHandler = async (url) => {
    if (url.startsWith("/decks/A/due")) return jsonRes([makeCard("1500", "A")]);
    if (url.startsWith("/cards?deck_id=A")) return jsonRes(cappedA);
    if (url === "/cards/1500") return jsonRes(makeCard("1500", "A", { due_date: "2099-12-31" }));
    return jsonRes([]);
  };

  state.decks = [deckA];
  await refreshDeckStats([deckA]);
  assert.equal(state.deckStats["A"].due, 1);

  await actions.inspectLinkedCard("1500");
  assert.equal(state.deckStats["A"].due, 0);
  assert.equal(state.deckStats["A"].dueIds.has("1500"), false);
});

await runCleanLiveTest("#118-2 beyond-cap due card deleted elsewhere (404) decrements due 1 -> 0", async () => {
  const deckA = makeDeck("A");
  const cappedA = Array.from({ length: 100 }, (_, i) => makeCard(`A${i}`, "A", { due_date: "2099-01-01" }));
  fetchHandler = async (url) => {
    if (url.startsWith("/decks/A/due")) return jsonRes([makeCard("1500", "A")]);
    if (url.startsWith("/cards?deck_id=A")) return jsonRes(cappedA);
    if (url === "/cards/1500") return jsonRes({ detail: "not found" }, 404);
    return jsonRes([]);
  };

  state.decks = [deckA];
  await refreshDeckStats([deckA]);
  assert.equal(state.deckStats["A"].due, 1);
  // Note: card 1500 is NOT in deckStats["A"].cards (findCardLocation is null), ONLY in dueIds!
  assert.equal(state.deckStats["A"].cards.some((c) => c.id === "1500"), false);

  await actions.inspectLinkedCard("1500");
  assert.equal(state.deckStats["A"].due, 0);
  assert.equal(state.deckStats["A"].dueIds.has("1500"), false);
});

// 10. Issue #120: complete reload then capped reload vs delayed focusError; uncapped omission in inspectLinkedCard
await runCleanLiveTest("#120-1 complete reload omitting error blocks delayed 200 even after later capped reload", async () => {
  const errDef = deferred();
  const cappedPage = Array.from({ length: 100 }, (_, i) => makeError(String(i + 100)));
  let phase = "complete";

  fetchHandler = async (url) => {
    if (url === "/errors/5") return errDef.promise;
    if (url.startsWith("/errors?")) {
      if (phase === "complete") return jsonRes([makeError("1")]); // !hasMore, omits 5
      return jsonRes(cappedPage); // hasMore: true, omits 5
    }
    return jsonRes([]);
  };

  const focusP = actions.focusError("5");
  await loadErrors(); // complete reload omits 5
  phase = "capped";
  await loadErrors(); // subsequent capped reload also omits 5

  errDef.resolve(jsonRes(makeError("5")));
  await focusP;

  assert.equal(state.errors.some((e) => e.id === "5"), false, "Delayed 200 must not restore deleted error");
  assert.notEqual(state.focusedErrorId, "5");
});

await runCleanLiveTest("#120-2 inspectLinkedCard does not insert stale card when uncapped deck omits it", async () => {
  fetchHandler = async (url) => {
    if (url === "/cards/88") return jsonRes(makeCard("88", "D1"));
    if (url === "/decks/D1") return jsonRes(makeDeck("D1"));
    if (url.startsWith("/decks/D1/due")) return jsonRes([]);
    if (url.startsWith("/cards?deck_id=D1")) return jsonRes([makeCard("1", "D1")]); // uncapped, omits 88
    return jsonRes([]);
  };

  await actions.inspectLinkedCard("88");
  assert.equal(modal.isOpen(), false);
  assert.equal(state.deckStats["D1"].cards.some((c) => c.id === "88"), false);
});

// 11. Issue #122: fresher loaded deck check + immediate errorsMobileCol sync
await runCleanLiveTest("#122-1 omission from deck A opens fresher loaded deck B if B has card", async () => {
  const deckA = makeDeck("A");
  const deckB = makeDeck("B");
  const cardDef = deferred();

  fetchHandler = async (url) => {
    if (url === "/cards/50") return cardDef.promise;
    if (url.startsWith("/decks/A/due")) return jsonRes([]);
    if (url.startsWith("/cards?deck_id=A")) return jsonRes([]);
    if (url.startsWith("/decks/B/due")) return jsonRes([makeCard("50", "B")]);
    if (url.startsWith("/cards?deck_id=B")) return jsonRes([makeCard("50", "B")]);
    return jsonRes([]);
  };

  state.decks = [deckA, deckB];
  const inspectP = actions.inspectLinkedCard("50");
  await refreshDeckStats([deckA, deckB]); // B now has card 50 with fresher sequence
  cardDef.resolve(jsonRes(makeCard("50", "A"))); // stale GET /cards/50 says deck A
  await inspectP;

  assert.equal(modal.isOpen(), true);
  assert.equal(byId.get("modal-title").textContent, "Deck B");
});

await runCleanLiveTest("#122-2 focused error status transition syncs errorsMobileCol even if loadErrors fails", async () => {
  state.errors = [makeError("20", { status: "draft" })];
  state.focusedErrorId = "20";
  state.errorsMobileCol = "draft";

  fetchHandler = async (url) => {
    if (url === "/errors/20/discard") return jsonRes(makeError("20", { status: "discarded" }));
    if (url.startsWith("/errors?")) return jsonRes({ detail: "offline" }, 500);
    return jsonRes([]);
  };

  await actions.discardError("20");
  assert.equal(state.errorsMobileCol, "discarded");
  assert.equal(state.errors.find((e) => e.id === "20").status, "discarded");
});

// 12. Issue #124: stale inspectLinkedCard no cache write; capped A prefers fresher B; shared due seq
await runCleanLiveTest("#124-1 superseded inspectLinkedCard never writes deleted card back after 404", async () => {
  const deckA = makeDeck("A");
  state.decks = [deckA];
  state.deckStats["A"] = {
    total: 0,
    due: 0,
    mastered: 0,
    cards: [],
    dueIds: new Set(),
    cardsCapped: true,
    dueCapped: false,
    hasFullStats: true,
    cardsRequestSeq: 1,
    dueRequestSeq: 1,
  };

  const slowDef = deferred();
  let calls = 0;
  fetchHandler = async (url) => {
    if (url === "/cards/99") {
      calls += 1;
      if (calls === 1) return slowDef.promise;
      return jsonRes({ detail: "deleted" }, 404);
    }
    return jsonRes([]);
  };

  const p1 = actions.inspectLinkedCard("99");
  await actions.inspectLinkedCard("99"); // gets 404
  slowDef.resolve(jsonRes(makeCard("99", "A"))); // stale 200 arrives later
  await p1;

  assert.equal(state.deckStats["A"].cards.some((c) => c.id === "99"), false);
  assert.equal(modal.isOpen(), false);
});

await runCleanLiveTest("#124-2 capped deck A still prefers fresher loaded deck B", async () => {
  const deckA = makeDeck("A");
  const deckB = makeDeck("B");
  const cappedA = Array.from({ length: 100 }, (_, i) => makeCard(`A${i}`, "A"));
  const cardDef = deferred();

  fetchHandler = async (url) => {
    if (url === "/cards/500") return cardDef.promise;
    if (url.startsWith("/decks/A/due")) return jsonRes([]);
    if (url.startsWith("/cards?deck_id=A")) return jsonRes(cappedA);
    if (url.startsWith("/decks/B/due")) return jsonRes([makeCard("500", "B")]);
    if (url.startsWith("/cards?deck_id=B")) return jsonRes([makeCard("500", "B")]);
    return jsonRes([]);
  };

  state.decks = [deckA, deckB];
  await refreshDeckStats([deckA]);
  const inspectP = actions.inspectLinkedCard("500");
  await refreshDeckStats([deckB]); // fresher B has card 500
  cardDef.resolve(jsonRes(makeCard("500", "A"))); // stale says capped A
  await inspectP;

  assert.equal(byId.get("modal-title").textContent, "Deck B");
  assert.equal(state.deckStats["A"].cards.some((c) => c.id === "500"), false);
});

await runCleanLiveTest("#124-3 older refreshDeckDueCount cannot overwrite newer refreshDeckStats", async () => {
  const deckA = makeDeck("A");
  const olderDueDef = deferred();
  let dueCalls = 0;

  fetchHandler = async (url) => {
    if (url.startsWith("/decks/A/due")) {
      dueCalls += 1;
      if (dueCalls === 1) return olderDueDef.promise;
      return jsonRes([makeCard("2", "A")]);
    }
    if (url.startsWith("/cards?deck_id=A")) return jsonRes([makeCard("2", "A")]);
    return jsonRes([]);
  };

  state.decks = [deckA];
  const oldDueP = refreshDeckDueCount("A");
  await refreshDeckStats([deckA]);
  assert.equal(state.deckStats["A"].due, 1);
  assert.ok(state.deckStats["A"].dueIds.has("2"));

  olderDueDef.resolve(jsonRes([makeCard("1", "A"), makeCard("2", "A"), makeCard("3", "A")]));
  await oldDueP;

  assert.equal(state.deckStats["A"].due, 1, "Stale refreshDeckDueCount must not overwrite newer refreshDeckStats");
  assert.equal(state.deckStats["A"].dueIds.has("1"), false);
});

// 13. Issue #126: beyond-cap deck mid-flight navigation + revalidatePinnedError vs discardError
await runCleanLiveTest("#126-1 navigating away mid-flight does not register beyond-cap deck or mark hasFullStats", async () => {
  const cardsDef = deferred();
  let calls = 0;

  fetchHandler = async (url) => {
    if (url === "/cards/300") return jsonRes(makeCard("300", "D300"));
    if (url === "/decks/D300") return jsonRes(makeDeck("D300", "Deck 300"));
    if (url.startsWith("/decks/D300/due")) return jsonRes([makeCard("300", "D300")]);
    if (url.startsWith("/cards?deck_id=D300")) {
      calls += 1;
      if (calls === 1) return cardsDef.promise;
      return jsonRes([makeCard("300", "D300")]);
    }
    return jsonRes([]);
  };

  const p1 = actions.inspectLinkedCard("300");
  await flushMicrotasks();
  actions.navigate("errors"); // bumps modalActionSeq mid-flight
  cardsDef.resolve(jsonRes([makeCard("300", "D300")]));
  await p1;

  assert.equal(state.decks.some((d) => d.id === "D300"), false);
  assert.equal(Boolean(state.deckStats["D300"]?.hasFullStats), false);

  // Reopening fetches full stats cleanly
  await actions.inspectLinkedCard("300");
  assert.equal(state.decks.some((d) => d.id === "D300"), true);
  assert.equal(state.deckStats["D300"].hasFullStats, true);
  assert.equal(modal.isOpen(), true);
});

await runCleanLiveTest("#126-2 stale revalidatePinnedError never overwrites discardError or reverts errorsMobileCol", async () => {
  const cappedPage = Array.from({ length: 100 }, (_, i) => makeError(String(i + 1)));
  const revalDef = deferred();
  let getCalls = 0;

  fetchHandler = async (url) => {
    if (url === "/errors/1500") {
      getCalls += 1;
      if (getCalls === 1) return jsonRes(makeError("1500", { status: "draft" }));
      return revalDef.promise;
    }
    if (url === "/errors/1500/discard") return jsonRes(makeError("1500", { status: "discarded" }));
    if (url.startsWith("/errors?")) return jsonRes(cappedPage);
    return jsonRes([]);
  };

  await actions.focusError("1500");
  await loadErrors(); // capped -> starts revalidatePinnedError("1500")

  // User discards ERR-1500 while revalidation is in flight
  fetchHandler = async (url) => {
    if (url === "/errors/1500/discard") return jsonRes(makeError("1500", { status: "discarded" }));
    if (url.startsWith("/errors?")) return jsonRes({ detail: "fail" }, 500);
    return jsonRes([]);
  };
  await actions.discardError("1500");
  assert.equal(state.errorsMobileCol, "discarded");

  // Stale revalidation resolves with status: "draft"
  revalDef.resolve(jsonRes(makeError("1500", { status: "draft" })));
  await flushMicrotasks();

  assert.equal(state.errors.find((e) => e.id === "1500").status, "discarded");
  assert.equal(state.errorsMobileCol, "discarded");
});

// 14. Issue #128 (all 5 findings)
await runCleanLiveTest("#128-1 older complete board response never hides newly created focused error", async () => {
  const olderListDef = deferred();
  fetchHandler = async (url) => {
    if (url.startsWith("/errors?")) return olderListDef.promise;
    if (url === "/errors/999") return jsonRes(makeError("999", { status: "draft" }));
    return jsonRes([]);
  };

  const olderLoadP = loadErrors(); // started BEFORE ERR-999 was created
  await actions.focusError("999"); // fetches newly created ERR-999
  olderListDef.resolve(jsonRes([makeError("1")])); // older complete board omits 999
  await olderLoadP;

  assert.ok(state.errors.some((e) => e.id === "999"), "Older complete board must not hide newer focused error");
  assert.equal(state.focusedErrorId, "999");
});

await runCleanLiveTest("#128-2 request-start sequence stops stale deck A refresh from reclaiming card moved to B", async () => {
  const deckA = makeDeck("A");
  const deckB = makeDeck("B");
  const staleACards = deferred();
  const staleADue = deferred();

  fetchHandler = async (url) => {
    if (url.startsWith("/cards?deck_id=A")) return staleACards.promise;
    if (url.startsWith("/decks/A/due")) return staleADue.promise;
    if (url.startsWith("/cards?deck_id=B")) return jsonRes([makeCard("42", "B")]);
    if (url.startsWith("/decks/B/due")) return jsonRes([makeCard("42", "B")]);
    return jsonRes([]);
  };

  state.decks = [deckA, deckB];
  const staleAP = refreshDeckStats([deckA]); // started earlier
  await refreshDeckStats([deckB]); // started later & finishes first with card 42

  // Now older A finishes claiming card 42 is still in A
  staleACards.resolve(jsonRes([makeCard("42", "A")]));
  staleADue.resolve(jsonRes([makeCard("42", "A")]));
  await staleAP;

  assert.equal(state.deckStats["B"].cards.some((c) => c.id === "42"), true);
  assert.equal(state.deckStats["A"].cards.some((c) => c.id === "42"), false);
  assert.equal(state.deckStats["A"].dueIds.has("42"), false);
});

await runCleanLiveTest("#128-3 older refreshDeckStats started before 404 does not restore deleted card", async () => {
  const deckA = makeDeck("A");
  const oldCards = deferred();
  const oldDue = deferred();

  fetchHandler = async (url) => {
    if (url.startsWith("/cards?deck_id=A")) return oldCards.promise;
    if (url.startsWith("/decks/A/due")) return oldDue.promise;
    if (url === "/cards/77") return jsonRes({ detail: "deleted" }, 404);
    return jsonRes([]);
  };

  state.decks = [deckA];
  const oldRefreshP = refreshDeckStats([deckA]);
  await actions.inspectLinkedCard("77"); // gets 404

  oldCards.resolve(jsonRes([makeCard("77", "A")]));
  oldDue.resolve(jsonRes([makeCard("77", "A")]));
  await oldRefreshP;

  assert.equal(state.deckStats["A"].cards.some((c) => c.id === "77"), false);
  assert.equal(state.deckStats["A"].dueIds.has("77"), false);
});

await runCleanLiveTest("#128-4 partial refreshDeckStats (cards ok, due fails) leaves hasFullStats=false", async () => {
  const deckA = makeDeck("A");
  let dueFails = true;
  fetchHandler = async (url) => {
    if (url.startsWith("/cards?deck_id=A")) return jsonRes([makeCard("10", "A")]);
    if (url.startsWith("/decks/A/due")) {
      return dueFails ? jsonRes({ detail: "err" }, 500) : jsonRes([makeCard("10", "A")]);
    }
    if (url === "/cards/10") return jsonRes(makeCard("10", "A"));
    return jsonRes([]);
  };

  state.decks = [deckA];
  await refreshDeckStats([deckA]);
  assert.equal(state.deckStats["A"].hasFullStats, false);

  // inspectLinkedCard must still require full stats to succeed
  await actions.inspectLinkedCard("10");
  assert.equal(modal.isOpen(), false);
  assert.equal(state.deckStats["A"].hasFullStats, false);

  // Once due succeeds, inspectLinkedCard opens cleanly
  dueFails = false;
  await actions.inspectLinkedCard("10");
  assert.equal(state.deckStats["A"].hasFullStats, true);
  assert.equal(modal.isOpen(), true);
});

await runCleanLiveTest("#128-5 cross-deck move cleans up dueIds for beyond-cap card in deck A", async () => {
  const deckA = makeDeck("A");
  const deckB = makeDeck("B");
  const cappedA = Array.from({ length: 100 }, (_, i) => makeCard(`A${i}`, "A", { due_date: "2099-01-01" }));

  fetchHandler = async (url) => {
    if (url.startsWith("/decks/A/due")) return jsonRes([makeCard("1500", "A")]);
    if (url.startsWith("/cards?deck_id=A")) return jsonRes(cappedA);
    if (url.startsWith("/decks/B/due")) return jsonRes([makeCard("1500", "B")]);
    if (url.startsWith("/cards?deck_id=B")) return jsonRes([makeCard("1500", "B")]);
    return jsonRes([]);
  };

  state.decks = [deckA, deckB];
  await refreshDeckStats([deckA]);
  assert.equal(state.deckStats["A"].due, 1);
  assert.equal(state.deckStats["A"].dueIds.has("1500"), true);

  // Deck B refresh discovers card 1500 moved to B
  await refreshDeckStats([deckB]);
  assert.equal(state.deckStats["A"].due, 0);
  assert.equal(state.deckStats["A"].dueIds.has("1500"), false);
  assert.equal(state.deckStats["B"].due, 1);
});

// 15. Issue #130 (all 3 Sol round-2 findings — CRITICAL!)
await runCleanLiveTest("#130-1 uncapped listCards omission does NOT globally tombstone moved card", async () => {
  const deckA = makeDeck("A");
  const deckB = makeDeck("B");
  let phase = 1;

  fetchHandler = async (url) => {
    if (url === "/cards/50") {
      // Phase 1: GET /cards/50 says Deck A, but by the time listCards(A) runs, card 50 moved to B!
      // Phase 2: GET /cards/50 now says Deck B.
      return jsonRes(makeCard("50", phase === 1 ? "A" : "B"));
    }
    if (url === "/decks/A") return jsonRes(deckA);
    if (url === "/decks/B") return jsonRes(deckB);
    if (url.startsWith("/decks/A/due")) return jsonRes([]);
    if (url.startsWith("/cards?deck_id=A")) return jsonRes([]); // uncapped, omits 50
    if (url.startsWith("/decks/B/due")) return jsonRes([makeCard("50", "B")]);
    if (url.startsWith("/cards?deck_id=B")) return jsonRes([makeCard("50", "B")]);
    return jsonRes([]);
  };

  // Phase 1: omitted from uncapped Deck A -> does not insert into A, does NOT globally tombstone!
  await actions.inspectLinkedCard("50");
  assert.equal(modal.isOpen(), false);
  assert.equal(state.deckStats["A"].cards.some((c) => c.id === "50"), false);

  // Phase 2: refresh Deck B or inspect card 50 again -> card 50 is NOT blacklisted!
  phase = 2;
  await actions.inspectLinkedCard("50");
  assert.equal(modal.isOpen(), true);
  assert.equal(byId.get("modal-title").textContent, "Deck B");
  assert.equal(state.deckStats["B"].cards.some((c) => c.id === "50"), true);

  // Also verify a 404 tombstone is cleared if a fresher GET /cards/{id} 200 started after the 404
  modal.close({ immediate: true });
  let alive = false;
  fetchHandler = async (url) => {
    if (url === "/cards/60") return alive ? jsonRes(makeCard("60", "B")) : jsonRes({ detail: "404" }, 404);
    return jsonRes([]);
  };
  await actions.inspectLinkedCard("60");
  assert.equal(modal.isOpen(), false);
  alive = true;
  await actions.inspectLinkedCard("60");
  assert.equal(modal.isOpen(), true);
  assert.equal(state.deckStats["B"].cards.some((c) => c.id === "60"), true);
});

await runCleanLiveTest("#130-2 offset pagination skip in !hasMore listErrors never blacklists live error", async () => {
  // Simulate offset pagination skipping live ERR-101 when ERR-1 was deleted between pages,
  // producing a short final page (!hasMore) that omits ERR-101.
  let include101 = false;
  fetchHandler = async (url) => {
    if (url.startsWith("/errors?")) {
      return jsonRes(include101 ? [makeError("2"), makeError("101")] : [makeError("2")]);
    }
    if (url === "/errors/101") return jsonRes(makeError("101", { status: "approved" }));
    return jsonRes([]);
  };

  // Initial state had ERR-101, then a !hasMore listErrors omits it due to offset shift
  state.errors = [makeError("2"), makeError("101")];
  await loadErrors();
  assert.equal(state.errors.some((e) => e.id === "101"), false);

  // Clicking ERR-101 via focusError must still fetch and display it (NOT permanently blacklisted!)
  await actions.focusError("101");
  assert.equal(state.focusedErrorId, "101");
  assert.equal(state.errors.some((e) => e.id === "101"), true);

  // And a subsequent loadErrors returning ERR-101 displays it normally
  include101 = true;
  await loadErrors();
  assert.equal(state.errors.some((e) => e.id === "101"), true);
});

await runCleanLiveTest("#130-3 applyDeckDueResponse filters dueIds against fresher cross-deck ownership", async () => {
  const deckA = makeDeck("A");
  const deckB = makeDeck("B");
  const staleACards = deferred();
  const staleADue = deferred();

  fetchHandler = async (url) => {
    if (url.startsWith("/cards?deck_id=A")) return staleACards.promise;
    if (url.startsWith("/decks/A/due")) return staleADue.promise;
    if (url.startsWith("/cards?deck_id=B")) return jsonRes([makeCard("42", "B")]);
    if (url.startsWith("/decks/B/due")) return jsonRes([makeCard("42", "B")]);
    return jsonRes([]);
  };

  state.decks = [deckA, deckB];
  // Older Deck A refresh starts while card 42 is still in Deck A
  const staleAP = refreshDeckStats([deckA]);
  // Card 42 moves to Deck B; newer Deck B refresh completes first
  await refreshDeckStats([deckB]);
  assert.equal(state.deckStats["B"].dueIds.has("42"), true);
  assert.equal(state.deckStats["B"].due, 1);

  // Older Deck A refresh finally resolves with card 42 in BOTH cards and due!
  staleACards.resolve(jsonRes([makeCard("42", "A")]));
  staleADue.resolve(jsonRes([makeCard("42", "A")]));
  await staleAP;

  assert.equal(state.deckStats["A"].cards.some((c) => c.id === "42"), false, "Deck A cards must filter moved card");
  assert.equal(state.deckStats["A"].dueIds.has("42"), false, "Deck A dueIds must filter moved card (#130-3)");
  assert.equal(state.deckStats["A"].due, 0, "Deck A due count must exclude moved card (#130-3)");
});

// 16. PR #131 Sol round-1 blocking findings
await runCleanLiveTest("#131-1 delayed focusError aborts after later navigation", async () => {
  const errDef = deferred();
  fetchHandler = async (url) => {
    if (url === "/errors/77") return errDef.promise;
    return jsonRes([]);
  };

  state.view = "study";
  const focusP = actions.focusError("77");
  // User navigates to dashboard while GET /errors/77 is still in flight
  actions.navigate("dashboard");
  assert.equal(state.view, "dashboard");

  errDef.resolve(jsonRes(makeError("77", { status: "approved" })));
  await focusP;

  assert.equal(state.view, "dashboard", "Stale focusError must not override later navigation");
  assert.equal(state.focusedErrorId, "", "Stale focusError must not set focusedErrorId");
  assert.equal(state.errors.some((e) => e.id === "77"), false, "Stale focusError must not mutate state.errors");
});

await runCleanLiveTest("#131-2 cached-focused error survives capped reload and drops on uncapped omission", async () => {
  const cappedPage = Array.from({ length: 100 }, (_, i) => makeError(String(i + 1)));
  let mode = "capped";
  let revalidatedCount = 0;

  fetchHandler = async (url) => {
    if (url.startsWith("/errors?")) {
      if (mode === "capped") return jsonRes(cappedPage);
      return jsonRes([makeError("1")]); // uncapped (!hasMore), omits ERR-900
    }
    if (url === "/errors/900") {
      revalidatedCount += 1;
      return jsonRes(makeError("900", { status: "approved", corrected: "Revalidated 900" }));
    }
    return jsonRes([]);
  };

  // Pre-cache ERR-900 and focus it via the cached branch
  state.errors = [makeError("900", { status: "draft", corrected: "Cached 900" })];
  await actions.focusError("900");
  assert.equal(state.focusedErrorId, "900");
  assert.equal(state.view, "errors");

  // Subsequent capped loadErrors omits ERR-900 (fell past 1,000-item cap) -> preserved & revalidated
  await loadErrors();
  await flushMicrotasks();
  assert.equal(state.focusedErrorId, "900", "Cached-focused error must stay focused across capped reload");
  assert.equal(state.errors.some((e) => e.id === "900"), true, "Cached-focused error must stay in state.errors");
  assert.equal(revalidatedCount, 1, "Capped reload omitting pinned cached error must trigger revalidation");
  assert.equal(
    state.errors.find((e) => e.id === "900")?.corrected,
    "Revalidated 900",
    "Revalidation must update pinned error data"
  );

  // Subsequent uncapped loadErrors (!hasMore) omits ERR-900 -> drops pin & clears focus without blacklisting
  mode = "uncapped";
  await loadErrors();
  await flushMicrotasks();
  assert.equal(state.focusedErrorId, "", "Uncapped omission must clear focusedErrorId");
  assert.equal(state.errors.some((e) => e.id === "900"), false, "Uncapped omission must drop pinned error");

  // Not blacklisted: focusing ERR-900 again fetches and displays it cleanly
  await actions.focusError("900");
  assert.equal(state.focusedErrorId, "900");
  assert.equal(state.errors.some((e) => e.id === "900"), true);
});

await runCleanLiveTest("#131-3 inspectLinkedCard re-checks fresher deck after needsFullStats resolves", async () => {
  const deckA = makeDeck("A");
  const deckB = makeDeck("B");
  const deckACardsDef = deferred();
  const deckADueDef = deferred();
  const cappedACards = Array.from({ length: 100 }, (_, i) => makeCard(`A${i}`, "A", { due_date: "2099-01-01" }));

  fetchHandler = async (url) => {
    if (url === "/cards/42") return jsonRes(makeCard("42", "A"));
    if (url.startsWith("/cards?deck_id=A")) return deckACardsDef.promise;
    if (url.startsWith("/decks/A/due")) return deckADueDef.promise;
    if (url.startsWith("/cards?deck_id=B")) return jsonRes([makeCard("42", "B")]);
    if (url.startsWith("/decks/B/due")) return jsonRes([makeCard("42", "B")]);
    return jsonRes([]);
  };

  state.decks = [deckA, deckB];
  // Deck A has no full stats yet, so inspectLinkedCard fetches GET /cards/42 then awaits Deck A stats
  const inspectP = actions.inspectLinkedCard("42");
  await flushMicrotasks();

  // While Deck A's needsFullStats is in flight, card 42 moves to Deck B and Deck B finishes refreshing
  await refreshDeckStats([deckB]);
  assert.equal(state.deckStats["B"].hasFullStats, true);
  assert.equal(state.deckStats["B"].cards.some((c) => c.id === "42"), true);

  // Now Deck A's capped listCards/listDueCards finally resolve
  deckACardsDef.resolve(jsonRes(cappedACards));
  deckADueDef.resolve(jsonRes([]));
  await inspectP;

  assert.equal(state.deckStats["B"].cards.some((c) => c.id === "42"), true, "Card 42 must remain in Deck B");
  assert.equal(state.deckStats["A"].cards.some((c) => c.id === "42"), false, "Card 42 must NOT be duplicated in Deck A");
  assert.equal(modal.isOpen(), true);
  assert.equal(byId.get("modal-title").textContent, "Deck B", "Inspector must open fresher Deck B, not stale Deck A");
});

await runCleanLiveTest("#131-4 delayed GET /cards/{id} does not overwrite fresher same-deck data", async () => {
  const deckA = makeDeck("A");
  const getCardDef = deferred();

  fetchHandler = async (url) => {
    if (url === "/cards/42") return getCardDef.promise;
    if (url.startsWith("/cards?deck_id=A")) {
      return jsonRes([makeCard("42", "A", { front: "Fresh front", due_date: "2099-01-01" })]);
    }
    if (url.startsWith("/decks/A/due")) return jsonRes([]);
    return jsonRes([]);
  };

  state.decks = [deckA];
  // Deck A is not yet loaded, so inspectLinkedCard issues GET /cards/42
  const inspectP = actions.inspectLinkedCard("42");
  await flushMicrotasks();

  // While GET /cards/42 is in flight, a fresher refreshDeckStats([deckA]) finishes with updated text and due=0
  await refreshDeckStats([deckA]);
  assert.equal(state.deckStats["A"].cards.find((c) => c.id === "42")?.front, "Fresh front");
  assert.equal(state.deckStats["A"].due, 0);
  assert.equal(state.deckStats["A"].dueIds.has("42"), false);

  // Now the delayed GET /cards/42 resolves with stale text and stale due_date = today
  getCardDef.resolve(jsonRes(makeCard("42", "A", { front: "Stale front", due_date: state.todayKey })));
  await inspectP;

  assert.equal(
    state.deckStats["A"].cards.find((c) => c.id === "42")?.front,
    "Fresh front",
    "Stale GET /cards/{id} must not overwrite fresher card text"
  );
  assert.equal(state.deckStats["A"].due, 0, "Stale GET /cards/{id} must not revert due count");
  assert.equal(state.deckStats["A"].dueIds.has("42"), false, "Stale GET /cards/{id} must not re-add to dueIds");
  assert.equal(modal.isOpen(), true);
  assert.equal(byId.get("modal-title").textContent, "Deck A");
});

console.log("ALL UI LINKBACK SCENARIOS PASSED");
