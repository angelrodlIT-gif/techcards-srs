/**
 * Deterministic Node.js regression harness for /ui/ bidirectional card <-> error
 * link-back (#16) and all race/pagination-cap follow-ups (#90..#128).
 *
 * Imports the real app/static/ui/app.js ES module in isolated instances using a
 * minimal DOM + deferred fetch harness. Zero external dependencies.
 */

import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_URL = pathToFileURL(path.resolve(__dirname, "../app/static/ui/app.js")).href;

/* ==========================================================================
   Minimal DOM & Browser Environment Harness
   ========================================================================== */

class FakeNode {
  constructor(nodeName) {
    this.nodeName = nodeName;
    this.childNodes = [];
    this.parentNode = null;
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n === null || n === undefined) continue;
      const child = typeof n === "string" ? new FakeTextNode(n) : n;
      child.parentNode = this;
      this.childNodes.push(child);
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
}

class FakeTextNode extends FakeNode {
  constructor(text) {
    super("#text");
    this.textContent = String(text);
  }
}

class FakeClassList {
  constructor(el) {
    this.el = el;
  }
  _set() {
    return new Set(String(this.el.className || "").split(/\s+/).filter(Boolean));
  }
  add(...names) {
    const s = this._set();
    names.forEach((n) => s.add(n));
    this.el.className = Array.from(s).join(" ");
  }
  remove(...names) {
    const s = this._set();
    names.forEach((n) => s.delete(n));
    this.el.className = Array.from(s).join(" ");
  }
  toggle(name, force) {
    const s = this._set();
    const has = s.has(name);
    const shouldHave = force !== undefined ? Boolean(force) : !has;
    if (shouldHave) s.add(name);
    else s.delete(name);
    this.el.className = Array.from(s).join(" ");
    return shouldHave;
  }
  contains(name) {
    return this._set().has(name);
  }
}

class FakeElement extends FakeNode {
  constructor(tagName) {
    super(String(tagName).toUpperCase());
    this.tagName = this.nodeName;
    this.id = "";
    this.className = "";
    this.classList = new FakeClassList(this);
    this.attributes = new Map();
    this.dataset = {};
    this.listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.selected = false;
    this.value = "";
    this.style = {};
    this._textContent = "";
    this.offsetParent = {};
  }
  get textContent() {
    if (this.childNodes.length === 0) return this._textContent;
    return this.childNodes.map((c) => c.textContent || "").join("");
  }
  set textContent(v) {
    this.childNodes = [];
    this._textContent = String(v);
  }
  setAttribute(k, v) {
    this.attributes.set(k, String(v));
    if (k === "id") this.id = String(v);
    if (k.startsWith("data-")) {
      const camel = k
        .slice(5)
        .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[camel] = String(v);
    }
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
  dispatchEvent(event) {
    const list = this.listeners.get(event.type) || [];
    for (const fn of list) fn(event);
  }
  click() {
    this.dispatchEvent({ type: "click", target: this, currentTarget: this, preventDefault() {} });
  }
  focus() {
    globalThis.document.activeElement = this;
  }
  scrollIntoView() {}
  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  _matches(selector) {
    if (selector.includes(",")) {
      return selector.split(",").some((part) => this._matches(part.trim()));
    }
    if (selector.startsWith("#")) return this.id === selector.slice(1);
    if (selector.startsWith(".")) return this.classList.contains(selector.slice(1));
    if (selector.startsWith("[")) {
      const m = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(selector);
      if (!m) return false;
      const [, attr, expected] = m;
      const actual = this.getAttribute(attr);
      if (expected === undefined) {
        if (actual !== null) return true;
        if (attr.startsWith("data-")) {
          const camel = attr.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          return this.dataset[camel] !== undefined;
        }
        return false;
      }
      if (actual === expected) return true;
      if (attr.startsWith("data-")) {
        const camel = attr.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        return this.dataset[camel] === expected;
      }
      return false;
    }
    const baseTag = selector.split(":")[0].toUpperCase();
    return this.tagName === baseTag;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.childNodes) {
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

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(body, status = 200) {
  const raw = body === null || status === 204 ? "" : typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return raw;
    },
    async blob() {
      return new Blob([raw]);
    },
  };
}

let harnessCaseId = 0;

function installFakeDom(fetchHandler) {
  const byId = new Map();
  const root = new FakeElement("html");
  const body = new FakeElement("body");
  root.append(body);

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
    const el = new FakeElement("div");
    el.id = id;
    if (id === "modal-backdrop" || id === "command-palette-backdrop") {
      el.hidden = true;
    }
    byId.set(id, el);
    body.append(el);
  }

  const docListeners = new Map();
  const fakeDocument = {
    documentElement: root,
    body,
    activeElement: null,
    hidden: false,
    getElementById(id) {
      return byId.get(id) || null;
    },
    createElement(tag) {
      return new FakeElement(tag);
    },
    createElementNS(_ns, tag) {
      return new FakeElement(tag);
    },
    createTextNode(text) {
      return new FakeTextNode(text);
    },
    querySelectorAll(sel) {
      return body.querySelectorAll(sel);
    },
    querySelector(sel) {
      return body.querySelector(sel);
    },
    addEventListener(type, fn) {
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
  };
  globalThis.window = {
    location: { href: "http://127.0.0.1:8000/ui/" },
    history: { replaceState() {} },
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms || 0, 5)),
    clearTimeout: (id) => clearTimeout(id),
    matchMedia: () => ({ matches: true }),
  };
  Object.defineProperty(globalThis, "navigator", {
    value: { platform: "Linux", userAgent: "NodeTest" },
    configurable: true,
  });
  globalThis.fetch = fetchHandler;

  return { byId, document: fakeDocument };
}

async function flushMicrotasks(ticks = 8) {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
}

async function bootApp(customFetch) {
  harnessCaseId += 1;
  const dom = installFakeDom(customFetch);
  const mod = await import(`${APP_URL}?case=${harnessCaseId}`);
  await flushMicrotasks();
  return { ...mod, dom };
}

function defaultBootstrapFetch(routes = {}) {
  return async (url, opts = {}) => {
    const method = (opts.method || "GET").toUpperCase();
    const key = `${method} ${url}`;
    if (routes[key]) {
      return typeof routes[key] === "function" ? routes[key](url, opts) : routes[key];
    }
    for (const [pattern, handler] of Object.entries(routes)) {
      if (pattern.endsWith("*") && key.startsWith(pattern.slice(0, -1))) {
        return typeof handler === "function" ? handler(url, opts) : handler;
      }
    }
    if (url === "/health") return jsonResponse({ status: "ok" });
    if (url.startsWith("/decks?") || url === "/decks") return jsonResponse([]);
    if (url.startsWith("/errors?")) return jsonResponse([]);
    if (url === "/templates") return jsonResponse([]);
    if (url.startsWith("/sources?")) return jsonResponse([]);
    if (url.startsWith("/analytics/learning")) {
      return jsonResponse({ reviews: { recall: { numerator: 0, denominator: 0 } }, practice: {} });
    }
    return jsonResponse({ detail: `Unhandled mock route: ${key}` }, 404);
  };
}

function makeCard(id, deckId, overrides = {}) {
  return {
    id: String(id),
    deck_id: String(deckId),
    front: `Front ${id}`,
    back: `Back ${id}`,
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

function makeError(id, overrides = {}) {
  return {
    id: String(id),
    attempted: `Attempted ${id}`,
    corrected: `Corrected ${id}`,
    rationale: `Rationale ${id}`,
    status: "draft",
    card_id: null,
    ...overrides,
  };
}

function makeCappedListHandler(prefix, countPerPage = 100) {
  return (url) => {
    const u = new URL(url, "http://127.0.0.1");
    const offset = Number(u.searchParams.get("offset") || "0");
    const items = [];
    for (let i = 0; i < countPerPage; i += 1) {
      const id = String(offset + i + 1);
      if (prefix === "err") {
        items.push(makeError(id, { status: "approved" }));
      } else {
        items.push(makeCard(id, prefix, { due_date: "2099-01-01" }));
      }
    }
    return jsonResponse(items);
  };
}

/* ==========================================================================
   Scenario Suite (#16 + #90..#128)
   ========================================================================== */

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// 1. #16: Bidirectional link-back in demo & live modes + large int ID preservation + auto-expand >40
test("#16 bidirectional ERR-<id> <-> Tarjeta #<id> navigation, auto-expand & large IDs", async () => {
  const bigDeckId = "9007199254740993101";
  const bigCardId = "9007199254740993202";
  const bigErrId = "9007199254740993303";
  const cards = [];
  for (let i = 1; i <= 45; i += 1) {
    cards.push(makeCard(String(i), bigDeckId));
  }
  cards.push(makeCard(bigCardId, bigDeckId, { error_id: bigErrId }));

  const { state, actions, dom } = await bootApp(
    defaultBootstrapFetch({
      "GET /decks?offset=0&limit=100": jsonResponse(
        `[{"id":${bigDeckId},"name":"Big Deck","description":"Big IDs"}]`
      ),
      [`GET /cards?deck_id=${bigDeckId}&offset=0&limit=100`]: jsonResponse(
        "[" +
          cards
            .map(
              (c) =>
                `{"id":${c.id},"deck_id":${c.deck_id},"front":${JSON.stringify(c.front)},"back":${JSON.stringify(c.back)},"kind":"interview_phrase","accepted_answers":[],"error_id":${c.error_id ? c.error_id : "null"},"repetitions":0,"interval_days":0,"ease_factor":2.5,"due_date":"2020-01-01"}`
            )
            .join(",") +
          "]"
      ),
      [`GET /decks/${bigDeckId}/due?offset=0&limit=100`]: jsonResponse("[]"),
      "GET /errors?offset=0&limit=100": jsonResponse(
        `[{"id":${bigErrId},"attempted":"bad","corrected":"good","rationale":"why","status":"approved","card_id":${bigCardId}}]`
      ),
    })
  );

  // Navigate to errors and click Tarjeta #<bigCardId>
  actions.navigate("errors");
  const cardLinkBtn = dom.byId.get("main-content").querySelector(`[data-link-card-id="${bigCardId}"]`);
  assert.ok(cardLinkBtn, "Error Log should render interactive Tarjeta #<id> button");
  cardLinkBtn.click();
  await flushMicrotasks();

  assert.equal(dom.byId.get("modal-backdrop").hidden, false, "Deck Inspector modal should open");
  const focusedCardEl = dom.byId.get("modal-body").querySelector(`[data-card-id="${bigCardId}"]`);
  assert.ok(focusedCardEl, "Deck Inspector should auto-expand past 40 items to show linked card");
  assert.equal(focusedCardEl.dataset.focused, "true");

  // Click ERR-<bigErrId> chip inside Deck Inspector
  const errLinkBtn = focusedCardEl.querySelector(`[data-link-error-id="${bigErrId}"]`);
  assert.ok(errLinkBtn, "Deck Inspector card should render ERR-<id> link chip");
  errLinkBtn.click();
  await flushMicrotasks();

  assert.equal(state.view, "errors");
  assert.equal(state.focusedErrorId, bigErrId);
  assert.equal(state.errorsMobileCol, "approved");
  const focusedErrEl = dom.byId.get("main-content").querySelector(`[data-error-id="${bigErrId}"]`);
  assert.ok(focusedErrEl);
  assert.equal(focusedErrEl.dataset.focused, "true");

  // Demo mode: Study view renders interactive ERR-<id> chip -> focuses error -> opens card
  actions.setDemoMode(true, "demo");
  await actions.startStudy("101");
  await actions.setStudyFilter({ remediationOnly: true });
  const studyErrBtn = dom.byId.get("main-content").querySelector('[data-link-error-id="502"]');
  assert.ok(studyErrBtn, "Study view should render interactive ERR-502 chip for remediation card");
  studyErrBtn.click();
  await flushMicrotasks();
  assert.equal(state.view, "errors");
  assert.equal(state.focusedErrorId, "502");
  assert.equal(state.errorsMobileCol, "approved");
});

// 2. #90 #1: Slow inspectLinkedCard never replaces a newer open modal
test("#90-1 slow inspectLinkedCard does not replace a newer open modal", async () => {
  const cardDef = createDeferred();
  const { actions, dom } = await bootApp(
    defaultBootstrapFetch({
      "GET /decks?offset=0&limit=100": jsonResponse([{ id: "1", name: "Deck 1", description: "" }]),
      "GET /cards?deck_id=1&offset=0&limit=100": jsonResponse([]),
      "GET /decks/1/due?offset=0&limit=100": jsonResponse([]),
      "GET /cards/55": () => cardDef.promise,
    })
  );

  const pending = actions.inspectLinkedCard("55");
  actions.openEditErrorModal(makeError("10"));
  assert.equal(dom.byId.get("modal-title").textContent, "Editar ERR-10");

  cardDef.resolve(jsonResponse(makeCard("55", "1")));
  await pending;
  await flushMicrotasks();

  assert.equal(dom.byId.get("modal-title").textContent, "Editar ERR-10", "Newer modal must remain open");
});

// 3. #90 #2: Beyond-cap deck lookup fetches GET /decks/{deck_id} and opens inspector
test("#90-2 inspectLinkedCard fetches beyond-cap deck via GET /decks/{deck_id}", async () => {
  const { state, actions, dom } = await bootApp(
    defaultBootstrapFetch({
      "GET /decks?offset=0&limit=100": jsonResponse([]),
      "GET /cards/901": jsonResponse(makeCard("901", "2001")),
      "GET /decks/2001": jsonResponse({ id: "2001", name: "Beyond Cap Deck", description: "" }),
      "GET /cards?deck_id=2001&offset=0&limit=100": jsonResponse([makeCard("901", "2001")]),
      "GET /decks/2001/due?offset=0&limit=100": jsonResponse([makeCard("901", "2001")]),
    })
  );

  await actions.inspectLinkedCard("901");
  await flushMicrotasks();

  assert.ok(state.decks.some((d) => d.id === "2001"));
  assert.equal(state.deckStats["2001"].hasFullStats, true);
  assert.equal(dom.byId.get("modal-title").textContent, "Beyond Cap Deck");
  assert.ok(dom.byId.get("modal-body").querySelector('[data-card-id="901"]'));
});

// 4. #90 #3: focusError clears stale errorsError after GET /errors/{id} succeeds
test("#90-3 focusError clears stale errorsError when GET /errors/{id} succeeds", async () => {
  const { state, actions, dom } = await bootApp(
    defaultBootstrapFetch({
      "GET /errors?offset=0&limit=100": jsonResponse({ detail: "boom" }, 500),
      "GET /errors/77": jsonResponse(makeError("77", { status: "approved" })),
    })
  );

  await actions.loadErrors();
  assert.ok(state.errorsError.length > 0);

  await actions.focusError("77");
  assert.equal(state.errorsError, "");
  assert.equal(state.focusedErrorId, "77");
  assert.equal(state.errorsMobileCol, "approved");
  assert.ok(dom.byId.get("main-content").querySelector('[data-error-id="77"]'));
});

// 5. #92: Focusing cached error never invalidates a pending post-mutation board reload
test("#92 focusing cached error preserves pending post-mutation board reload", async () => {
  const reloadDef = createDeferred();
  let listCalls = 0;
  const { state, actions } = await bootApp(
    defaultBootstrapFetch({
      "GET /errors?offset=0&limit=100": () => {
        listCalls += 1;
        if (listCalls === 1) {
          return jsonResponse([makeError("10", { status: "approved" }), makeError("20", { status: "draft" })]);
        }
        return reloadDef.promise;
      },
      "POST /errors/20/discard": jsonResponse(makeError("20", { status: "discarded" })),
    })
  );

  // Start discard -> triggers reloadDef
  const discardPromise = actions.discardError("20");
  await flushMicrotasks();

  // Focus cached ERR-10 while reload is pending
  await actions.focusError("10");
  assert.equal(state.focusedErrorId, "10");

  // Reload finishes with ERR-20 discarded
  reloadDef.resolve(
    jsonResponse([makeError("10", { status: "approved" }), makeError("20", { status: "discarded" })])
  );
  await discardPromise;

  assert.equal(state.errors.find((e) => e.id === "20")?.status, "discarded");
});

// 6. #94: Pending capped board reload preserves beyond-cap focusError target
test("#94 pending capped board reload preserves beyond-cap focusError target", async () => {
  const cappedPage0 = createDeferred();
  let listStartCount = 0;
  const cappedHandler = makeCappedListHandler("err", 100);

  const { state, actions } = await bootApp(
    defaultBootstrapFetch({
      "GET /errors?*": (url) => {
        if (url === "/errors?offset=0&limit=100") {
          listStartCount += 1;
          if (listStartCount === 1) return jsonResponse([makeError("1", { status: "draft" })]);
          return cappedPage0.promise;
        }
        return cappedHandler(url);
      },
      "GET /errors/1500": jsonResponse(makeError("1500", { status: "approved" })),
    })
  );

  const pendingReload = actions.loadErrors();
  await flushMicrotasks();

  await actions.focusError("1500");
  assert.equal(state.focusedErrorId, "1500");
  assert.ok(state.errors.some((e) => e.id === "1500"));

  cappedPage0.resolve(cappedHandler("/errors?offset=0&limit=100"));
  await pendingReload;
  await flushMicrotasks();

  assert.equal(state.focusedErrorId, "1500", "Beyond-cap error stays focused after capped reload");
  assert.ok(state.errors.some((e) => e.id === "1500"), "Beyond-cap error stays on board");
});

// 7. #96: Slow GET /errors/{id} never overwrites row updated by already-in-flight board reload
test("#96 slow GET /errors/{id} does not overwrite row updated by already-in-flight reload", async () => {
  const reloadDef = createDeferred();
  const getDef = createDeferred();
  let listCalls = 0;

  const { state, actions } = await bootApp(
    defaultBootstrapFetch({
      "GET /errors?offset=0&limit=100": () => {
        listCalls += 1;
        if (listCalls === 1) return jsonResponse([]);
        return reloadDef.promise;
      },
      "GET /errors/50": () => getDef.promise,
    })
  );

  const reloadPromise = actions.loadErrors();
  const focusPromise = actions.focusError("50");
  await flushMicrotasks();

  // Already-in-flight reload finishes FIRST with fresh text
  reloadDef.resolve(jsonResponse([makeError("50", { corrected: "FRESH FROM BOARD", status: "approved" })]));
  await reloadPromise;

  // Slow GET /errors/50 finishes SECOND with stale text
  getDef.resolve(jsonResponse(makeError("50", { corrected: "STALE FROM GET", status: "draft" })));
  await focusPromise;

  const row = state.errors.find((e) => e.id === "50");
  assert.equal(row.corrected, "FRESH FROM BOARD");
  assert.equal(state.errorsMobileCol, "approved");
});

// 8. #112 #1: Delayed revalidatePinnedError never overwrites newer board row
test("#112-1 delayed revalidatePinnedError does not overwrite newer board row", async () => {
  const revalDef = createDeferred();
  let listPhase = 0;
  let get1500Calls = 0;
  const cappedHandler = makeCappedListHandler("err", 100);

  const { state, actions } = await bootApp(
    defaultBootstrapFetch({
      "GET /errors?*": (url) => {
        if (url === "/errors?offset=0&limit=100") {
          listPhase += 1;
          if (listPhase === 1) return jsonResponse([]);
          if (listPhase === 2) return cappedHandler(url);
          return jsonResponse([makeError("1500", { corrected: "NEW BOARD TEXT", status: "approved" })]);
        }
        return cappedHandler(url);
      },
      "GET /errors/1500": () => {
        get1500Calls += 1;
        if (get1500Calls === 1) return jsonResponse(makeError("1500", { corrected: "INITIAL", status: "approved" }));
        return revalDef.promise;
      },
    })
  );

  await actions.focusError("1500");
  // Capped reload triggers revalidatePinnedError (revalDef)
  await actions.loadErrors();
  // Second reload brings updated row for 1500 directly in the board
  await actions.loadErrors();
  assert.equal(state.errors.find((e) => e.id === "1500")?.corrected, "NEW BOARD TEXT");

  // Delayed revalidation resolves with stale text
  revalDef.resolve(jsonResponse(makeError("1500", { corrected: "STALE REVAL", status: "draft" })));
  await flushMicrotasks();

  assert.equal(state.errors.find((e) => e.id === "1500")?.corrected, "NEW BOARD TEXT");
});

// 9. #112 #2: Reopening previously inspected beyond-cap card revalidates and handles 404
test("#112-2 reopening beyond-cap card revalidates via GET /cards/{id} and drops on 404", async () => {
  let cardGetCalls = 0;
  const cappedCards = makeCappedListHandler("1", 100);

  const { state, actions, modal } = await bootApp(
    defaultBootstrapFetch({
      "GET /decks?offset=0&limit=100": jsonResponse([{ id: "1", name: "Big", description: "" }]),
      "GET /cards?deck_id=1*": cappedCards,
      "GET /decks/1/due?offset=0&limit=100": jsonResponse([]),
      "GET /cards/1500": () => {
        cardGetCalls += 1;
        if (cardGetCalls === 1) return jsonResponse(makeCard("1500", "1", { due_date: "2099-01-01" }));
        return jsonResponse({ detail: "Card not found" }, 404);
      },
    })
  );

  await actions.inspectLinkedCard("1500");
  assert.equal(modal.isOpen(), true);
  assert.ok(state.deckStats["1"].cards.some((c) => c.id === "1500"));

  modal.close({ immediate: true });
  await actions.inspectLinkedCard("1500");

  assert.equal(cardGetCalls, 2, "Must revalidate beyond-cap card on reopen");
  assert.equal(modal.isOpen(), false, "Must not open deleted card");
  assert.equal(state.deckStats["1"].cards.some((c) => c.id === "1500"), false);
});

// 10. #114 #1 & #2: Late discardError never resurrects deleted error or leaks into demo mode
test("#114-1&2 late discardError never resurrects deleted error or leaks into demo mode", async () => {
  const discardDef1 = createDeferred();
  const discardDef2 = createDeferred();
  let listCount = 0;

  const { state, actions } = await bootApp(
    defaultBootstrapFetch({
      "GET /errors?offset=0&limit=100": () => {
        listCount += 1;
        if (listCount === 1) return jsonResponse([makeError("1500"), makeError("1501")]);
        return jsonResponse([makeError("1501")]); // 1500 deleted
      },
      "POST /errors/1500/discard": () => discardDef1.promise,
      "POST /errors/1501/discard": () => discardDef2.promise,
    })
  );

  // Scenario A: discard 1500 pending, complete reload omits 1500 (deleted)
  const d1 = actions.discardError("1500");
  await actions.loadErrors();
  assert.equal(state.errors.some((e) => e.id === "1500"), false);

  discardDef1.resolve(jsonResponse(makeError("1500", { status: "discarded" })));
  await d1;
  assert.equal(state.errors.some((e) => e.id === "1500"), false, "Deleted error must not be resurrected");

  // Scenario B: start discard 1501 in live mode, switch to demo mode before it resolves
  const d2 = actions.discardError("1501");
  actions.setDemoMode(true, "demo");
  discardDef2.resolve(jsonResponse(makeError("1501", { status: "discarded" })));
  await d2;
  assert.equal(state.demoMode, true);
  assert.equal(state.errors.some((e) => e.id === "1501"), false, "Live error must not leak into demo dataset");
});

// 11. #114 #3: 404 beyond-cap card removal never undercounts a capped due queue
test("#114-3 404 beyond-cap card removal keeps capped due queue at 1000", async () => {
  const cappedCards = makeCappedListHandler("1", 100);
  let cardCalls = 0;

  const { state, actions, modal } = await bootApp(
    defaultBootstrapFetch({
      "GET /decks?offset=0&limit=100": jsonResponse([{ id: "1", name: "BigDue", description: "" }]),
      "GET /cards?deck_id=1*": cappedCards,
      "GET /decks/1/due*": (url) => {
        const u = new URL(url, "http://127.0.0.1");
        const offset = Number(u.searchParams.get("offset") || "0");
        const items = [];
        for (let i = 0; i < 100; i += 1) {
          items.push(makeCard(String(offset + i + 1), "1", { due_date: "2020-01-01" }));
        }
        return jsonResponse(items);
      },
      "GET /cards/1001": () => {
        cardCalls += 1;
        if (cardCalls === 1) return jsonResponse(makeCard("1001", "1", { due_date: "2020-01-01" }));
        return jsonResponse({ detail: "Not found" }, 404);
      },
    })
  );

  assert.equal(state.deckStats["1"].due, 1000);
  assert.equal(state.deckStats["1"].dueCapped, true);

  await actions.inspectLinkedCard("1001");
  modal.close({ immediate: true });
  await actions.inspectLinkedCard("1001");
  await flushMicrotasks();

  assert.equal(state.deckStats["1"].due, 1000, "Capped due count must remain 1000 after 404 refresh");
});

// 12. #116 #1: Delayed focusError GET never overwrites newer revalidatePinnedError result
test("#116-1 delayed focusError GET does not restore cleared card_id from revalidatePinnedError", async () => {
  const focusGetDef = createDeferred();
  const revalGetDef = createDeferred();
  const cappedHandler = makeCappedListHandler("err", 100);
  let get1500Calls = 0;
  let listCalls = 0;

  const { state, actions } = await bootApp(
    defaultBootstrapFetch({
      "GET /errors?*": (url) => {
        if (url === "/errors?offset=0&limit=100") {
          listCalls += 1;
          if (listCalls === 1) return jsonResponse([]);
          return cappedHandler(url);
        }
        return cappedHandler(url);
      },
      "GET /errors/1500": () => {
        get1500Calls += 1;
        if (get1500Calls === 1) return jsonResponse(makeError("1500", { status: "approved", card_id: "777" }));
        if (get1500Calls === 2) return focusGetDef.promise;
        return revalGetDef.promise;
      },
    })
  );

  // Initial pin of ERR-1500 with card_id 777
  await actions.focusError("1500");
  assert.equal(state.errors.find((e) => e.id === "1500")?.card_id, "777");

  // Refocus pinned ERR-1500 (starts focusGetDef) while capped reload triggers revalidatePinnedError (revalGetDef)
  const refocusP = actions.focusError("1500");
  await actions.loadErrors();

  // revalidatePinnedError finishes FIRST with card_id cleared
  revalGetDef.resolve(jsonResponse(makeError("1500", { status: "approved", card_id: null })));
  await flushMicrotasks();
  assert.equal(state.errors.find((e) => e.id === "1500")?.card_id, null);

  // Earlier focusError GET finishes SECOND with stale card_id 777
  focusGetDef.resolve(jsonResponse(makeError("1500", { status: "approved", card_id: "777" })));
  await refocusP;

  assert.equal(state.errors.find((e) => e.id === "1500")?.card_id, null, "Must not restore stale card_id");
});

// 13. #116 #2: Late loadErrors() failure never hides successfully focused error
test("#116-2 late loadErrors failure does not hide successfully focused error", async () => {
  const listDef = createDeferred();
  let listCalls = 0;

  const { state, actions, dom } = await bootApp(
    defaultBootstrapFetch({
      "GET /errors?offset=0&limit=100": () => {
        listCalls += 1;
        if (listCalls === 1) return jsonResponse([]);
        return listDef.promise;
      },
      "GET /errors/88": jsonResponse(makeError("88", { status: "approved" })),
    })
  );

  const pendingList = actions.loadErrors();
  await actions.focusError("88");
  assert.equal(state.focusedErrorId, "88");

  listDef.resolve(jsonResponse({ detail: "500 error" }, 500));
  await pendingList;

  assert.equal(state.errorsError, "");
  assert.ok(dom.byId.get("main-content").querySelector('[data-error-id="88"]'), "Focused error must remain visible");
});

// 14. #116 #3: Moving cached beyond-cap due card between two loaded decks updates both due counts
test("#116-3 moving cached beyond-cap due card updates both old and new deck due counts", async () => {
  const cappedA = makeCappedListHandler("1", 100);
  let cardGetCalls = 0;

  const { state, actions, modal } = await bootApp(
    defaultBootstrapFetch({
      "GET /decks?offset=0&limit=100": jsonResponse([
        { id: "1", name: "Deck A", description: "" },
        { id: "2", name: "Deck B", description: "" },
      ]),
      "GET /cards?deck_id=1*": cappedA,
      "GET /decks/1/due?offset=0&limit=100": jsonResponse([makeCard("1500", "1", { due_date: "2020-01-01" })]),
      "GET /cards?deck_id=2&offset=0&limit=100": jsonResponse([]),
      "GET /decks/2/due?offset=0&limit=100": jsonResponse([]),
      "GET /cards/1500": () => {
        cardGetCalls += 1;
        if (cardGetCalls === 1) return jsonResponse(makeCard("1500", "1", { due_date: "2020-01-01" }));
        return jsonResponse(makeCard("1500", "2", { due_date: "2020-01-01" }));
      },
    })
  );

  await actions.inspectLinkedCard("1500");
  assert.equal(state.deckStats["1"].due, 1);
  assert.equal(state.deckStats["2"].due, 0);
  modal.close({ immediate: true });

  // Card moved to Deck B on server; simulate Deck B being capped so card is accepted via point-lookup
  state.deckStats["2"].cardsCapped = true;
  await actions.inspectLinkedCard("1500");

  assert.equal(state.deckStats["1"].due, 0, "Old deck due count must decrement");
  assert.equal(state.deckStats["2"].due, 1, "New deck due count must increment");
});

// 15. #118 A & B: Reconcile uncapped dueIds for beyond-cap cards on review or 404
test("#118 A&B reconcile uncapped dueIds for beyond-cap cards on review and on 404", async () => {
  const cappedCards = makeCappedListHandler("1", 100);

  const { state, actions, modal } = await bootApp(
    defaultBootstrapFetch({
      "GET /decks?offset=0&limit=100": jsonResponse([{ id: "1", name: "Deck 1", description: "" }]),
      "GET /cards?deck_id=1*": cappedCards,
      "GET /decks/1/due?offset=0&limit=100": jsonResponse([
        makeCard("1501", "1", { due_date: "2020-01-01" }),
        makeCard("1502", "1", { due_date: "2020-01-01" }),
      ]),
      "GET /cards/1501": jsonResponse(makeCard("1501", "1", { due_date: "2099-01-01" })), // reviewed elsewhere
      "GET /cards/1502": jsonResponse({ detail: "Not found" }, 404), // deleted elsewhere
    })
  );

  assert.equal(state.deckStats["1"].due, 2);

  // Scenario A: reviewed elsewhere (now non-due)
  await actions.inspectLinkedCard("1501");
  assert.equal(state.deckStats["1"].due, 1, "Reviewed beyond-cap card must decrement due count");
  assert.equal(state.deckStats["1"].dueIds.has("1501"), false);
  modal.close({ immediate: true });

  // Scenario B: deleted elsewhere (404)
  await actions.inspectLinkedCard("1502");
  assert.equal(state.deckStats["1"].due, 0, "404 beyond-cap card in dueIds must decrement due count");
  assert.equal(state.deckStats["1"].dueIds.has("1502"), false);
});

// 16. #120 #1: Capped reload never erases complete-reload deletion evidence
test("#120-1 capped reload does not erase complete-reload deletion evidence for delayed GET /errors/{id}", async () => {
  const get1500Def = createDeferred();
  const cappedHandler = makeCappedListHandler("err", 100);
  let listPhase = 0;

  const { state, actions } = await bootApp(
    defaultBootstrapFetch({
      "GET /errors?*": (url) => {
        if (url === "/errors?offset=0&limit=100") {
          listPhase += 1;
          if (listPhase === 1) return jsonResponse([]);
          if (listPhase === 2) return jsonResponse([makeError("1")]); // complete (!hasMore), omits 1500
          return cappedHandler(url); // subsequent capped reload (1..1000), also omits 1500
        }
        return cappedHandler(url);
      },
      "GET /errors/1500": () => get1500Def.promise,
    })
  );

  const focusP = actions.focusError("1500");
  await flushMicrotasks();

  await actions.loadErrors(); // complete reload omitting 1500
  await actions.loadErrors(); // capped reload omitting 1500

  get1500Def.resolve(jsonResponse(makeError("1500")));
  await focusP;

  assert.equal(state.errors.some((e) => e.id === "1500"), false, "Delayed GET must not restore deleted error");
});

// 17. #120 #2: inspectLinkedCard never inserts stale GET /cards/{id} when uncapped deck list omits it
test("#120-2 inspectLinkedCard does not insert card omitted by subsequent uncapped deck list", async () => {
  const { state, actions, modal } = await bootApp(
    defaultBootstrapFetch({
      "GET /decks?offset=0&limit=100": jsonResponse([]),
      "GET /cards/888": jsonResponse(makeCard("888", "10")),
      "GET /decks/10": jsonResponse({ id: "10", name: "Deck 10", description: "" }),
      "GET /cards?deck_id=10&offset=0&limit=100": jsonResponse([]), // uncapped, omits 888
      "GET /decks/10/due?offset=0&limit=100": jsonResponse([]),
    })
  );

  await actions.inspectLinkedCard("888");
  assert.equal(modal.isOpen(), false, "Inspector must not open for deleted card");
  assert.equal(state.deckStats["10"].cards.some((c) => c.id === "888"), false);
});

// 18. #122 #1: Delayed getCard never removes live card that moved from deck A to deck B
test("#122-1 delayed getCard does not delete live card moved from deck A to deck B", async () => {
  const get700Def = createDeferred();
  let deckAListCalls = 0;
  let deckBListCalls = 0;

  const { state, actions, refreshDeckStats, dom } = await bootApp(
    defaultBootstrapFetch({
      "GET /decks?offset=0&limit=100": jsonResponse([
        { id: "A", name: "Deck A", description: "" },
        { id: "B", name: "Deck B", description: "" },
      ]),
      "GET /cards?deck_id=A&offset=0&limit=100": () => {
        deckAListCalls += 1;
        return jsonResponse([]);
      },
      "GET /decks/A/due?offset=0&limit=100": jsonResponse([]),
      "GET /cards?deck_id=B&offset=0&limit=100": () => {
        deckBListCalls += 1;
        if (deckBListCalls === 1) return jsonResponse([]);
        return jsonResponse([makeCard("700", "B")]);
      },
      "GET /decks/B/due?offset=0&limit=100": jsonResponse([]),
      "GET /cards/700": () => get700Def.promise,
    })
  );

  const inspectP = actions.inspectLinkedCard("700");
  await flushMicrotasks();

  // Newer refresh puts card 700 in Deck B and omits it from uncapped Deck A
  await refreshDeckStats(state.decks);
  assert.ok(state.deckStats["B"].cards.some((c) => c.id === "700"));

  // Delayed getCard returns old Deck A
  get700Def.resolve(jsonResponse(makeCard("700", "A")));
  await inspectP;

  assert.ok(state.deckStats["B"].cards.some((c) => c.id === "700"), "Card 700 must remain in Deck B");
  assert.equal(dom.byId.get("modal-title").textContent, "Deck B");
});

// 19. #122 #2: Approving focused Draft error on mobile syncs errorsMobileCol immediately even if reload fails
test("#122-2 approving focused Draft error syncs errorsMobileCol immediately when reload fails", async () => {
  let listCalls = 0;
  const { state, actions, dom } = await bootApp(
    defaultBootstrapFetch({
      "GET /decks?offset=0&limit=100": jsonResponse([{ id: "1", name: "Deck 1", description: "" }]),
      "GET /cards?deck_id=1&offset=0&limit=100": jsonResponse([]),
      "GET /decks/1/due?offset=0&limit=100": jsonResponse([]),
      "GET /errors?offset=0&limit=100": () => {
        listCalls += 1;
        if (listCalls === 1) return jsonResponse([makeError("42", { status: "draft" })]);
        return jsonResponse({ detail: "reload failed" }, 500);
      },
      "POST /errors/42/approve": jsonResponse({
        error: makeError("42", { status: "approved", card_id: "99" }),
        card: makeCard("99", "1", { error_id: "42" }),
      }, 201),
    })
  );

  await actions.focusError("42");
  assert.equal(state.errorsMobileCol, "draft");

  actions.openApproveErrorModal(state.errors[0]);
  const form = dom.byId.get("modal-body").querySelector("form");
  assert.ok(form);
  form.dispatchEvent({ type: "submit", preventDefault() {} });
  await flushMicrotasks();

  assert.equal(state.errorsMobileCol, "approved", "Mobile column must sync immediately even if reload fails");
});

// 20. #124 #1: Superseded inspectLinkedCard never writes deleted card back after newer 404
test("#124-1 superseded inspectLinkedCard does not restore deleted card after newer 404", async () => {
  const firstDef = createDeferred();
  let calls = 0;

  const { state, actions } = await bootApp(
    defaultBootstrapFetch({
      "GET /decks?offset=0&limit=100": jsonResponse([{ id: "1", name: "Deck 1", description: "" }]),
      "GET /cards?deck_id=1*": makeCappedListHandler("1", 100),
      "GET /decks/1/due?offset=0&limit=100": jsonResponse([]),
      "GET /cards/1900": () => {
        calls += 1;
        if (calls === 1) return firstDef.promise;
        return jsonResponse({ detail: "Not found" }, 404);
      },
    })
  );

  const p1 = actions.inspectLinkedCard("1900");
  const p2 = actions.inspectLinkedCard("1900");
  await p2; // receives 404

  firstDef.resolve(jsonResponse(makeCard("1900", "1")));
  await p1;

  assert.equal(state.deckStats["1"].cards.some((c) => c.id === "1900"), false);
});

// 21. #124 #2: Delayed inspectLinkedCard never moves card back into capped old deck
test("#124-2 delayed inspectLinkedCard does not move card back into capped old deck", async () => {
  const getDef = createDeferred();
  let deckBRefresh = 0;

  const { state, actions, refreshDeckStats, dom } = await bootApp(
    defaultBootstrapFetch({
      "GET /decks?offset=0&limit=100": jsonResponse([
        { id: "A", name: "Capped A", description: "" },
        { id: "B", name: "Deck B", description: "" },
      ]),
      "GET /cards?deck_id=A*": makeCappedListHandler("A", 100),
      "GET /decks/A/due?offset=0&limit=100": jsonResponse([]),
      "GET /cards?deck_id=B&offset=0&limit=100": () => {
        deckBRefresh += 1;
        if (deckBRefresh === 1) return jsonResponse([]);
        return jsonResponse([makeCard("1777", "B")]);
      },
      "GET /decks/B/due?offset=0&limit=100": jsonResponse([]),
      "GET /cards/1777": () => getDef.promise,
    })
  );

  const inspectP = actions.inspectLinkedCard("1777");
  await flushMicrotasks();

  await refreshDeckStats([state.decks[1]]); // Deck B now has 1777
  getDef.resolve(jsonResponse(makeCard("1777", "A"))); // delayed lookup says capped Deck A
  await inspectP;

  assert.ok(state.deckStats["B"].cards.some((c) => c.id === "1777"));
  assert.equal(state.deckStats["A"].cards.some((c) => c.id === "1777"), false);
  assert.equal(dom.byId.get("modal-title").textContent, "Deck B");
});

// 22. #124 #3: Delayed refreshDeckDueCount never overwrites newer full refreshDeckStats
test("#124-3 delayed refreshDeckDueCount does not overwrite newer full refreshDeckStats", async () => {
  const delayedDue = createDeferred();
  let dueCalls = 0;

  const { state, refreshDeckDueCount, refreshDeckStats } = await bootApp(
    defaultBootstrapFetch({
      "GET /decks?offset=0&limit=100": jsonResponse([{ id: "1", name: "Deck 1", description: "" }]),
      "GET /cards?deck_id=1&offset=0&limit=100": jsonResponse([makeCard("10", "1", { due_date: "2099-01-01" })]),
      "GET /decks/1/due?offset=0&limit=100": () => {
        dueCalls += 1;
        if (dueCalls === 1) return jsonResponse([makeCard("10", "1")]);
        if (dueCalls === 2) return delayedDue.promise; // from refreshDeckDueCount
        return jsonResponse([]); // from newer full refreshDeckStats
      },
    })
  );

  const dueP = refreshDeckDueCount("1");
  await refreshDeckStats(state.decks);
  assert.equal(state.deckStats["1"].due, 0);

  delayedDue.resolve(jsonResponse([makeCard("10", "1")]));
  await dueP;

  assert.equal(state.deckStats["1"].due, 0, "Stale due refresh must not overwrite newer full refresh");
  assert.equal(state.deckStats["1"].dueIds.size, 0);
});

// 23. #126 #1: Navigating away during beyond-cap deck lookup never registers deck without stats
test("#126-1 navigating away during beyond-cap deck lookup does not register deck without stats", async () => {
  const deckDef = createDeferred();
  let deckFetchCalls = 0;
  const fullCards = [
    makeCard("9901", "999", { due_date: "2020-01-01" }),
    makeCard("9902", "999", { due_date: "2020-01-01" }),
    makeCard("9903", "999", { due_date: "2099-01-01" }),
  ];

  const { state, actions, dom } = await bootApp(
    defaultBootstrapFetch({
      "GET /decks?offset=0&limit=100": jsonResponse([]),
      "GET /cards/9901": jsonResponse(fullCards[0]),
      "GET /decks/999": () => {
        deckFetchCalls += 1;
        if (deckFetchCalls === 1) return deckDef.promise;
        return jsonResponse({ id: "999", name: "Beyond 999", description: "" });
      },
      "GET /cards?deck_id=999&offset=0&limit=100": jsonResponse(fullCards),
      "GET /decks/999/due?offset=0&limit=100": jsonResponse(fullCards.slice(0, 2)),
    })
  );

  const p1 = actions.inspectLinkedCard("9901");
  await flushMicrotasks();
  actions.navigate("dashboard"); // navigate away before deckDef resolves

  deckDef.resolve(jsonResponse({ id: "999", name: "Beyond 999", description: "" }));
  await p1;

  assert.equal(state.decks.some((d) => d.id === "999"), false, "Superseded lookup must not register deck");

  // Reopen link -> must fetch full stats (3 cards, 2 due)
  await actions.inspectLinkedCard("9901");
  assert.equal(state.deckStats["999"].total, 3);
  assert.equal(state.deckStats["999"].due, 2);
  assert.equal(dom.byId.get("modal-title").textContent, "Beyond 999");
});

// 24. #126 #2: Pending revalidatePinnedError never overwrites successful discardError
test("#126-2 pending revalidatePinnedError does not overwrite successful discardError", async () => {
  const revalDef = createDeferred();
  const cappedHandler = makeCappedListHandler("err", 100);
  let listPhase = 0;
  let get1500Calls = 0;

  const { state, actions } = await bootApp(
    defaultBootstrapFetch({
      "GET /errors?*": (url) => {
        if (url === "/errors?offset=0&limit=100") {
          listPhase += 1;
          if (listPhase === 1) return jsonResponse([]);
          if (listPhase === 2) return cappedHandler(url);
          return jsonResponse({ detail: "reload failed" }, 500);
        }
        return cappedHandler(url);
      },
      "GET /errors/1500": () => {
        get1500Calls += 1;
        if (get1500Calls === 1) return jsonResponse(makeError("1500", { status: "draft" }));
        return revalDef.promise;
      },
      "POST /errors/1500/discard": jsonResponse(makeError("1500", { status: "discarded" })),
    })
  );

  await actions.focusError("1500");
  await actions.loadErrors(); // capped -> starts revalidatePinnedError (revalDef)

  await actions.discardError("1500"); // succeeds, follow-up reload fails
  assert.equal(state.errors.find((e) => e.id === "1500")?.status, "discarded");
  assert.equal(state.errorsMobileCol, "discarded");

  // Older revalidatePinnedError resolves with draft
  revalDef.resolve(jsonResponse(makeError("1500", { status: "draft" })));
  await flushMicrotasks();

  assert.equal(state.errors.find((e) => e.id === "1500")?.status, "discarded");
  assert.equal(state.errorsMobileCol, "discarded");
});

// 25. #128 #1: Older complete board response never hides newly created error discovered via GET /errors/{id}
test("#128-1 older complete board snapshot does not hide newly created error in deletedErrorIds", async () => {
  const oldCompleteDef = createDeferred();
  let listPhase = 0;

  const { state, actions } = await bootApp(
    defaultBootstrapFetch({
      "GET /errors?offset=0&limit=100": () => {
        listPhase += 1;
        if (listPhase === 1) return jsonResponse([makeError("1")]);
        if (listPhase === 2) return oldCompleteDef.promise; // started before 9999 was created
        return jsonResponse([makeError("1"), makeError("9999", { status: "approved" })]); // newer reload
      },
      "GET /errors/9999": jsonResponse(makeError("9999", { status: "approved" })),
    })
  );

  const oldReloadP = actions.loadErrors();
  await flushMicrotasks();

  // Point lookup discovers newly created ERR-9999 while oldCompleteDef is in flight
  await actions.focusError("9999");
  assert.ok(state.errors.some((e) => e.id === "9999"));

  // Older complete snapshot arrives omitting 9999
  oldCompleteDef.resolve(jsonResponse([makeError("1")]));
  await oldReloadP;
  await flushMicrotasks();

  assert.ok(state.errors.some((e) => e.id === "9999"), "Newly created error must remain visible");

  // Subsequent board reload includes 9999 -> must NOT be filtered out by deletedErrorIds!
  await actions.loadErrors();
  assert.ok(state.errors.some((e) => e.id === "9999"), "Subsequent reload must not filter out newly created error");
});

// 26. #128 #2: Stale source-deck snapshot arriving after destination snapshot never wins
test("#128-2 stale source-deck snapshot arriving after destination snapshot does not win", async () => {
  const staleADef = createDeferred();
  const get600Def = createDeferred();
  let aCalls = 0;
  let bCalls = 0;

  const { state, actions, refreshDeckStats, dom } = await bootApp(
    defaultBootstrapFetch({
      "GET /decks?offset=0&limit=100": jsonResponse([
        { id: "A", name: "Deck A", description: "" },
        { id: "B", name: "Deck B", description: "" },
      ]),
      "GET /cards?deck_id=A&offset=0&limit=100": () => {
        aCalls += 1;
        if (aCalls === 1) return jsonResponse([]);
        return staleADef.promise;
      },
      "GET /decks/A/due?offset=0&limit=100": jsonResponse([]),
      "GET /cards?deck_id=B&offset=0&limit=100": () => {
        bCalls += 1;
        if (bCalls === 1) return jsonResponse([]);
        return jsonResponse([makeCard("600", "B")]);
      },
      "GET /decks/B/due?offset=0&limit=100": jsonResponse([]),
      "GET /cards/600": () => get600Def.promise,
    })
  );

  // Delayed card lookup starts first
  const inspectP = actions.inspectLinkedCard("600");
  // Stale refresh on Deck A starts (request seq N)
  const refreshAP = refreshDeckStats([state.decks[0]]);
  // Fresher refresh on Deck B starts (request seq N+1) and lands FIRST
  await refreshDeckStats([state.decks[1]]);
  // Stale refresh on Deck A lands SECOND with card 600
  staleADef.resolve(jsonResponse([makeCard("600", "A")]));
  await refreshAP;

  assert.ok(
    state.deckStats["B"].cardsRequestSeq > state.deckStats["A"].cardsRequestSeq,
    "Deck B must have higher request-start sequence than stale Deck A"
  );

  // Delayed card lookup resolves with old Deck A -> must open Deck B!
  get600Def.resolve(jsonResponse(makeCard("600", "A")));
  await inspectP;

  assert.equal(dom.byId.get("modal-title").textContent, "Deck B");
});

// 27. #128 #3: Older full refreshDeckStats arriving after 404 never restores deleted card
test("#128-3 older full refreshDeckStats arriving after 404 does not restore deleted card", async () => {
  const oldRefreshCards = createDeferred();
  let aCalls = 0;

  const { state, actions, refreshDeckStats, modal } = await bootApp(
    defaultBootstrapFetch({
      "GET /decks?offset=0&limit=100": jsonResponse([{ id: "A", name: "Deck A", description: "" }]),
      "GET /cards?deck_id=A&offset=0&limit=100": () => {
        aCalls += 1;
        if (aCalls === 1) return jsonResponse([makeCard("555", "A")]);
        return oldRefreshCards.promise;
      },
      "GET /decks/A/due?offset=0&limit=100": jsonResponse([makeCard("555", "A")]),
      "GET /cards/555": jsonResponse({ detail: "Not found" }, 404),
    })
  );

  // Mark 555 as beyond-cap (or trigger lookup) while an older full refresh is pending
  state.deckStats["A"].cardsCapped = true;
  const oldRefreshP = refreshDeckStats([state.decks[0]]);
  await actions.inspectLinkedCard("555"); // returns 404, removes 555
  assert.equal(state.deckStats["A"].cards.some((c) => c.id === "555"), false);

  // Older full refresh returns with 555 still present
  oldRefreshCards.resolve(jsonResponse([makeCard("555", "A")]));
  await oldRefreshP;

  assert.equal(state.deckStats["A"].cards.some((c) => c.id === "555"), false, "404-deleted card must not be restored");
  assert.equal(modal.isOpen(), false);
});

// 28. #128 #4: Concurrent refresh with failed due list never bypasses beyond-cap load check
test("#128-4 concurrent refresh with failed due list does not bypass beyond-cap hasFullStats check", async () => {
  const { state, actions, refreshDeckStats, modal } = await bootApp(
    defaultBootstrapFetch({
      "GET /decks?offset=0&limit=100": jsonResponse([]),
      "GET /cards/7701": jsonResponse(makeCard("7701", "777")),
      "GET /decks/777": jsonResponse({ id: "777", name: "Deck 777", description: "" }),
      "GET /cards?deck_id=777&offset=0&limit=100": jsonResponse([makeCard("7701", "777")]),
      "GET /decks/777/due?offset=0&limit=100": jsonResponse({ detail: "db error" }, 500),
    })
  );

  // Concurrent refresh succeeds on listCards but fails on listDueCards
  await refreshDeckStats([{ id: "777", name: "Deck 777", description: "" }]);
  assert.equal(state.deckStats["777"].hasFullStats, false);

  await actions.inspectLinkedCard("7701");
  assert.equal(modal.isOpen(), false, "Must not open inspector when hasFullStats is false and due list failed");
  assert.equal(state.decks.some((d) => d.id === "777"), false, "Must not register beyond-cap deck without full stats");
});

// 29. #128 #5: Moving due card beyond source deck's 1,000-card cap updates source dueIds & due
test("#128-5 moving due card beyond source deck 1000-card cap cleans up source dueIds and due count", async () => {
  const cappedA = makeCappedListHandler("A", 100);

  const { state, actions } = await bootApp(
    defaultBootstrapFetch({
      "GET /decks?offset=0&limit=100": jsonResponse([
        { id: "A", name: "Source Capped A", description: "" },
        { id: "B", name: "Dest B", description: "" },
      ]),
      "GET /cards?deck_id=A*": cappedA,
      "GET /decks/A/due?offset=0&limit=100": jsonResponse([makeCard("8888", "A", { due_date: "2020-01-01" })]),
      "GET /cards?deck_id=B&offset=0&limit=100": jsonResponse([makeCard("8888", "B", { due_date: "2020-01-01" })]),
      "GET /decks/B/due?offset=0&limit=100": jsonResponse([makeCard("8888", "B", { due_date: "2020-01-01" })]),
      "GET /cards/8888": jsonResponse(makeCard("8888", "B", { due_date: "2020-01-01" })),
    })
  );

  // Card 8888 is NOT in Deck A's cards (beyond 1,000 cap) but IS in Deck A's dueIds
  assert.equal(state.deckStats["A"].cards.some((c) => c.id === "8888"), false);
  assert.equal(state.deckStats["A"].dueIds.has("8888"), true);
  assert.equal(state.deckStats["A"].due, 1);

  // Mark B as capped so inspectLinkedCard runs point-lookup & cross-deck cleanup
  state.deckStats["B"].cardsCapped = true;
  await actions.inspectLinkedCard("8888");

  assert.equal(state.deckStats["A"].dueIds.has("8888"), false, "Source dueIds must drop moved beyond-cap card");
  assert.equal(state.deckStats["A"].due, 0, "Source deck due count must decrement from 1 to 0");
  assert.equal(state.deckStats["B"].due, 1, "Destination deck due count must be 1");
});

// 30. #129 #1: Older complete Errors list started before ERR-9999 creation and finishing during focusError
test("#129-1 older complete Errors list finishing during newer focusError does not mark ERR-9999 deleted", async () => {
  const oldCompleteDef = createDeferred();
  const get9999Def = createDeferred();
  let listCalls = 0;

  const { state, actions } = await bootApp(
    defaultBootstrapFetch({
      "GET /errors?offset=0&limit=100": () => {
        listCalls += 1;
        if (listCalls === 1) return jsonResponse([makeError("1")]);
        if (listCalls === 2) return oldCompleteDef.promise; // complete list started BEFORE ERR-9999 existed
        return jsonResponse([makeError("1"), makeError("9999", { status: "approved" })]);
      },
      "GET /errors/9999": () => get9999Def.promise,
    })
  );

  // Older complete list starts before ERR-9999 is created
  const oldReloadP = actions.loadErrors();
  await flushMicrotasks();

  // ERR-9999 is created and focusError("9999") starts while oldReloadP is still in flight
  const focusP = actions.focusError("9999");
  await flushMicrotasks();

  // Older complete list finishes WHILE focusError("9999") is pending, omitting 9999
  oldCompleteDef.resolve(jsonResponse([makeError("1")]));
  await oldReloadP;
  await flushMicrotasks();

  // Newer GET /errors/9999 now resolves -> must focus ERR-9999 and NOT record it in deletedErrorIds
  get9999Def.resolve(jsonResponse(makeError("9999", { status: "approved" })));
  await focusP;

  assert.equal(state.focusedErrorId, "9999", "ERR-9999 must be focused");
  assert.ok(state.errors.some((e) => e.id === "9999"), "ERR-9999 must be present in state.errors");

  // Subsequent board reload includes 9999 -> must NOT be filtered out by deletedErrorIds
  await actions.loadErrors();
  assert.ok(state.errors.some((e) => e.id === "9999"), "Subsequent reload must retain ERR-9999");
});

// 31. #129 #2: Reopening card link after #128-2 race opens Deck B, never stale Deck A
test("#129-2 reopening card link after #128-2 race opens Deck B and cleans stale Deck A copy", async () => {
  const staleADef = createDeferred();
  const get600Def = createDeferred();
  let aCalls = 0;
  let bCalls = 0;

  const { state, actions, refreshDeckStats, modal, dom } = await bootApp(
    defaultBootstrapFetch({
      "GET /decks?offset=0&limit=100": jsonResponse([
        { id: "A", name: "Deck A", description: "" },
        { id: "B", name: "Deck B", description: "" },
      ]),
      "GET /cards?deck_id=A&offset=0&limit=100": () => {
        aCalls += 1;
        if (aCalls === 1) return jsonResponse([]);
        return staleADef.promise;
      },
      "GET /decks/A/due?offset=0&limit=100": jsonResponse([]),
      "GET /cards?deck_id=B&offset=0&limit=100": () => {
        bCalls += 1;
        if (bCalls === 1) return jsonResponse([]);
        return jsonResponse([makeCard("600", "B")]);
      },
      "GET /decks/B/due?offset=0&limit=100": jsonResponse([]),
      "GET /cards/600": () => get600Def.promise,
    })
  );

  // Trigger #128-2 race
  const inspectP = actions.inspectLinkedCard("600");
  const refreshAP = refreshDeckStats([state.decks[0]]);
  await refreshDeckStats([state.decks[1]]);
  staleADef.resolve(jsonResponse([makeCard("600", "A")]));
  await refreshAP;

  get600Def.resolve(jsonResponse(makeCard("600", "A")));
  await inspectP;
  assert.equal(dom.byId.get("modal-title").textContent, "Deck B");
  assert.equal(state.deckStats["A"].cards.some((c) => c.id === "600"), false, "Stale Deck A must not retain card 600");

  // Close and reopen link -> must still open Deck B via cached path
  modal.close({ immediate: true });
  await actions.inspectLinkedCard("600");
  assert.equal(dom.byId.get("modal-title").textContent, "Deck B", "Reopening link must open Deck B");

  // Even if both caches somehow retain card 600 with different cardsRequestSeq, highest seq wins & cleans older deck
  modal.close({ immediate: true });
  state.deckStats["A"].cards.push(makeCard("600", "A"));
  await actions.inspectLinkedCard("600");
  assert.equal(dom.byId.get("modal-title").textContent, "Deck B", "Cached lookup must pick highest cardsRequestSeq");
  assert.equal(state.deckStats["A"].cards.some((c) => c.id === "600"), false, "Older-seq Deck A copy must be cleaned up");
});

// 32. #129 #3: Fresh lookup finds card moved from beyond Deck A cap into already-loaded uncapped Deck B
test("#129-3 fresh lookup for card moved beyond Deck A cap into already-loaded uncapped Deck B re-fetches Deck B", async () => {
  const cappedA = makeCappedListHandler("A", 100);
  let bCardCalls = 0;
  let bDueCalls = 0;

  const { state, actions, refreshDeckStats, modal, dom } = await bootApp(
    defaultBootstrapFetch({
      "GET /decks?offset=0&limit=100": jsonResponse([
        { id: "A", name: "Capped A", description: "" },
        { id: "B", name: "Uncapped B", description: "" },
      ]),
      "GET /cards?deck_id=A*": cappedA,
      "GET /decks/A/due?offset=0&limit=100": jsonResponse([makeCard("8889", "A", { due_date: "2020-01-01" })]),
      "GET /cards?deck_id=B&offset=0&limit=100": () => {
        bCardCalls += 1;
        // First call (bootstrap) is uncapped and omits 8889; subsequent calls reflect move into Deck B
        if (bCardCalls === 1) return jsonResponse([]);
        return jsonResponse([makeCard("8889", "B", { due_date: "2020-01-01" })]);
      },
      "GET /decks/B/due?offset=0&limit=100": () => {
        bDueCalls += 1;
        if (bDueCalls === 1) return jsonResponse([]);
        return jsonResponse([makeCard("8889", "B", { due_date: "2020-01-01" })]);
      },
      "GET /cards/8889": jsonResponse(makeCard("8889", "B", { due_date: "2020-01-01" })),
    })
  );

  // Confirm initial state: Deck B is already loaded, uncapped, and does not yet have 8889
  assert.equal(state.deckStats["B"].hasFullStats, true);
  assert.equal(state.deckStats["B"].cardsCapped, false);
  assert.equal(state.deckStats["B"].cards.some((c) => c.id === "8889"), false);

  // Fresh lookup discovers 8889 moved into Deck B -> must re-fetch Deck B instead of treating older cache as deletion
  await actions.inspectLinkedCard("8889");

  assert.equal(modal.isOpen(), true, "Inspector must open for card moved into uncapped Deck B");
  assert.equal(dom.byId.get("modal-title").textContent, "Uncapped B");
  assert.ok(state.deckStats["B"].cards.some((c) => c.id === "8889"), "Deck B must contain card 8889");
  assert.equal(state.deckStats["A"].dueIds.has("8889"), false, "Deck A dueIds must drop moved card 8889");
  assert.equal(state.deckStats["A"].due, 0, "Deck A due count must decrement to 0");
  assert.equal(state.deckStats["B"].due, 1, "Deck B due count must reflect card 8889");

  // Later refresh must NOT filter out 8889 via deletedCardIds
  await refreshDeckStats(state.decks);
  assert.ok(state.deckStats["B"].cards.some((c) => c.id === "8889"), "Later refresh must retain card 8889 in Deck B");
});

/* ==========================================================================
   Runner
   ========================================================================== */

let passed = 0;
let failed = 0;

for (const { name, fn } of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${name}`);
    console.error(err);
  }
}

console.log(`\nUI link-back scenarios: ${passed}/${tests.length} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
