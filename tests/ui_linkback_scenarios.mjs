#!/usr/bin/env node
/**
 * Standalone regression test suite for bidirectional card <-> error link-back
 * and concurrency / pagination-cap invariants (#16, #90, #92, #94, #96, #112,
 * #114, #116, #118, #120, #122).
 *
 * Executes directly against the real ES modules in app/static/ui/ using a
 * minimal DOM shim and controllable deferred fetch mock.
 */

import assert from "node:assert/strict";

/* ==========================================================================
   Minimal DOM & Browser Environment Shim
   ========================================================================== */

class FakeClassList {
  constructor(el) {
    this.el = el;
    this.set = new Set();
  }
  _syncFromString(str) {
    this.set = new Set(String(str || "").split(/\s+/).filter(Boolean));
  }
  add(...names) {
    for (const n of names) if (n) this.set.add(n);
  }
  remove(...names) {
    for (const n of names) this.set.delete(n);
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
    if (force) this.set.add(name);
    else this.set.delete(name);
    return Boolean(force);
  }
  contains(name) {
    return this.set.has(name);
  }
  toString() {
    return Array.from(this.set).join(" ");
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
    this.textContent = String(text);
  }
}

function camelToKebab(str) {
  return str.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

class FakeElement extends FakeNode {
  constructor(tagName) {
    super(1);
    this.tagName = String(tagName || "div").toUpperCase();
    this.attributes = new Map();
    this.classList = new FakeClassList(this);
    this.listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.selected = false;
    this.value = "";
    this.style = "";
    this.scrolledIntoView = false;
    this.dataset = new Proxy(
      {},
      {
        get: (target, prop) => target[prop],
        set: (target, prop, val) => {
          target[prop] = String(val);
          this.attributes.set(`data-${camelToKebab(String(prop))}`, String(val));
          return true;
        },
      }
    );
  }
  get className() {
    return this.classList.toString();
  }
  set className(val) {
    this.classList._syncFromString(val);
    this.attributes.set("class", this.classList.toString());
  }
  get textContent() {
    return this.childNodes.map((c) => c.textContent || "").join("");
  }
  set textContent(val) {
    this.childNodes = val === "" || val === null || val === undefined ? [] : [new FakeTextNode(val)];
  }
  setAttribute(name, val) {
    const strVal = String(val);
    this.attributes.set(name, strVal);
    if (name === "id") this.id = strVal;
    if (name === "class") this.classList._syncFromString(strVal);
    if (name.startsWith("data-")) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[camel] = strVal;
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
      if (n === null || n === undefined) continue;
      const node = n instanceof FakeNode ? n : new FakeTextNode(n);
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }
  replaceChildren(...nodes) {
    this.childNodes = [];
    this.append(...nodes);
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatchEvent(event) {
    const fns = this.listeners.get(event.type) || [];
    for (const fn of fns) fn(event);
  }
  click() {
    this.dispatchEvent({
      type: "click",
      target: this,
      currentTarget: this,
      preventDefault() {},
      stopPropagation() {},
    });
  }
  focus() {
    if (globalThis.document) globalThis.document.activeElement = this;
  }
  scrollIntoView() {
    this.scrolledIntoView = true;
  }
  contains(other) {
    if (other === this) return true;
    for (const c of this.childNodes) {
      if (c === other) return true;
      if (c instanceof FakeElement && c.contains(other)) return true;
    }
    return false;
  }
  _matches(selector) {
    if (selector.includes(",")) {
      return selector.split(",").some((part) => this._matches(part.trim()));
    }
    const attrMatch = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(selector);
    if (attrMatch) {
      const [, attr, expected] = attrMatch;
      if (!this.attributes.has(attr)) return false;
      return expected === undefined ? true : this.attributes.get(attr) === expected;
    }
    if (selector.startsWith(".")) {
      return this.classList.contains(selector.slice(1));
    }
    if (selector.startsWith("#")) {
      return this.id === selector.slice(1);
    }
    const tagOnly = selector.split(":")[0].toUpperCase();
    return this.tagName === tagOnly;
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

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      if (status === 204 || payload === null || payload === undefined) return "";
      return JSON.stringify(payload);
    },
    async blob() {
      return new Blob([]);
    },
  };
}

let scenarioCounter = 0;

async function createHarness(fetchHandler) {
  scenarioCounter += 1;
  const elementsById = new Map();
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
    elementsById.set(id, el);
  }

  const docRoot = new FakeElement("html");
  const docBody = new FakeElement("body");
  for (const el of elementsById.values()) docBody.append(el);
  docRoot.append(docBody);

  const docListeners = new Map();
  const fakeDocument = {
    documentElement: docRoot,
    body: docBody,
    activeElement: null,
    hidden: false,
    getElementById(id) {
      return elementsById.get(id) || null;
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
      return docRoot.querySelectorAll(sel);
    },
    querySelector(sel) {
      return docRoot.querySelector(sel);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };

  const storage = new Map();
  globalThis.__TECHCARDS_UI_NO_AUTO_INIT__ = true;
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
      // Keep timers non-blocking in tests
      return 0;
    },
    clearTimeout() {},
  };
  Object.defineProperty(globalThis, "navigator", {
    value: { platform: "Linux", userAgent: "NodeTest" },
    configurable: true,
  });

  const fetchCalls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const method = (opts.method || "GET").toUpperCase();
    fetchCalls.push({ method, url: String(url), opts });
    if (fetchHandler) {
      return await fetchHandler(String(url), { method, ...opts });
    }
    return jsonResponse(404, { detail: `Unhandled mock route: ${method} ${url}` });
  };

  const mod = await import(`../app/static/ui/app.js?scenario=${scenarioCounter}`);
  const app = mod.__test__;
  return {
    app,
    state: app.state,
    actions: app.actions,
    modal: app.modal,
    elements: elementsById,
    fetchCalls,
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

function makeDeck(id, name = `Deck ${id}`) {
  return { id: String(id), name, description: "" };
}

function makeCappedPageResponder(totalPages, itemFactory) {
  return (url) => {
    const u = new URL(url, "http://127.0.0.1");
    const offset = Number(u.searchParams.get("offset") || "0");
    const limit = Number(u.searchParams.get("limit") || "100");
    const page = Math.floor(offset / limit);
    if (page >= totalPages) return jsonResponse(200, []);
    const items = [];
    for (let i = 0; i < limit; i += 1) {
      items.push(itemFactory(offset + i + 1));
    }
    return jsonResponse(200, items);
  };
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

/* ==========================================================================
   Scenario Runner
   ========================================================================== */

const scenarios = [];
function test(name, fn) {
  scenarios.push({ name, fn });
}

// 1. Core #16: Bidirectional ERR-<id> <-> Tarjeta #<id> across Study, Errors, Deck Inspector
test("#16 bidirectional ERR-<id> <-> Tarjeta #<id> navigation & mobile column sync", async () => {
  const { state, actions, modal, elements } = await createHarness();
  state.decks = [makeDeck("10", "Cloud Interviews")];
  const card = makeCard("1003", "10", { error_id: "502", due_date: state.todayKey });
  state.deckStats["10"] = {
    total: 1,
    due: 1,
    mastered: 0,
    cards: [card],
    cardsCapped: false,
    dueCapped: false,
    dueIds: new Set(["1003"]),
  };
  state.errors = [makeError("502", { status: "approved", card_id: "1003" })];
  state.errorsMobileCol = "draft";

  // Study view renders ERR-502 link button
  state.view = "study";
  state.study.deckId = "10";
  state.study.card = {
    card_id: "1003",
    deck_id: "10",
    front: card.front,
    kind: card.kind,
    source_label: "error:502",
    error_id: "502",
    due_date: card.due_date,
    repetitions: 0,
    interval_days: 0,
    ease_factor: 2.5,
  };
  actions.navigate("study");
  const errLinkBtn = elements.get("main-content").querySelector('[data-error-link="502"]');
  assert.ok(errLinkBtn, "Study view must render clickable ERR-502 button");
  assert.equal(errLinkBtn.textContent, "ERR-502");

  // Click ERR-502 -> switches to errors view, focuses ERR-502, switches mobile col to approved
  errLinkBtn.click();
  await flushMicrotasks();
  assert.equal(state.view, "errors");
  assert.equal(state.focusedErrorId, "502");
  assert.equal(state.errorsMobileCol, "approved");
  const focusedErrCard = elements.get("main-content").querySelector('[data-error-id="502"]');
  assert.ok(focusedErrCard?.classList.contains("error-card-focused"));

  // Errors view renders clickable Tarjeta #1003 button -> opens Deck Inspector with card highlighted
  const cardLinkBtn = elements.get("main-content").querySelector('[data-card-link="1003"]');
  assert.ok(cardLinkBtn, "Errors board must render clickable Tarjeta #1003 button");
  assert.equal(cardLinkBtn.textContent, "Tarjeta #1003");
  cardLinkBtn.click();
  await flushMicrotasks();

  assert.equal(modal.isOpen(), true);
  const modalBody = elements.get("modal-body");
  const focusedCardEl = modalBody.querySelector('[data-card-id="1003"]');
  assert.ok(focusedCardEl?.classList.contains("card-preview-item-focused"));
  const inspectorErrBtn = modalBody.querySelector('[data-error-link="502"]');
  assert.ok(inspectorErrBtn, "Deck Inspector must render clickable ERR-502 button");

  // Click ERR-502 inside Deck Inspector -> closes modal & focuses ERR-502
  inspectorErrBtn.click();
  await flushMicrotasks();
  assert.equal(modal.isOpen(), false);
  assert.equal(state.view, "errors");
  assert.equal(state.focusedErrorId, "502");
});

// 2. #90.1: Slow inspectLinkedCard must never replace a newer open modal or discard input
test("#90.1 slow inspectLinkedCard does not replace newer open modal", async () => {
  const cardDef = createDeferred();
  const { state, actions, modal, elements } = await createHarness((url) => {
    if (url === "/cards/2001") return cardDef.promise;
    return jsonResponse(404, {});
  });
  state.view = "errors";
  state.decks = [makeDeck("10")];
  state.deckStats["10"] = {
    total: 1000,
    due: 0,
    mastered: 0,
    cards: [],
    cardsCapped: true,
    dueCapped: false,
    dueIds: new Set(),
  };
  const err = makeError("501", { status: "draft" });
  state.errors = [err];

  // Start slow inspectLinkedCard
  const pendingInspect = actions.inspectLinkedCard("2001");
  await flushMicrotasks();

  // User opens Edit Error modal while lookup is in flight
  actions.openEditErrorModal(err);
  assert.equal(modal.isOpen(), true);
  assert.equal(elements.get("modal-title").textContent, "Editar ERR-501");

  // Now slow GET /cards/2001 resolves
  cardDef.resolve(jsonResponse(200, makeCard("2001", "10")));
  await pendingInspect;

  // Edit Error modal must still be open and NOT replaced by Deck Inspector
  assert.equal(modal.isOpen(), true);
  assert.equal(elements.get("modal-title").textContent, "Editar ERR-501");
});

test("#90.1b view navigation while inspectLinkedCard is pending cancels modal open", async () => {
  const cardDef = createDeferred();
  const { state, actions, modal } = await createHarness((url) => {
    if (url === "/cards/2002") return cardDef.promise;
    return jsonResponse(404, {});
  });
  state.view = "errors";
  state.decks = [makeDeck("10")];
  state.deckStats["10"] = {
    total: 1000,
    due: 0,
    mastered: 0,
    cards: [],
    cardsCapped: true,
    dueCapped: false,
    dueIds: new Set(),
  };

  const pendingInspect = actions.inspectLinkedCard("2002");
  await flushMicrotasks();

  // User navigates to dashboard while lookup is in flight
  actions.navigate("dashboard");
  cardDef.resolve(jsonResponse(200, makeCard("2002", "10")));
  await pendingInspect;

  assert.equal(modal.isOpen(), false, "Pending inspectLinkedCard must not open modal after view change");
});

// 3. #90.2: Deck pagination cap on linked card fetches GET /decks/{deck_id}
test("#90.2 linked card whose deck is beyond 1,000-deck cap fetches GET /decks/{deck_id}", async () => {
  const { state, actions, modal, elements } = await createHarness((url) => {
    if (url === "/cards/9001") return jsonResponse(200, makeCard("9001", "9999"));
    if (url === "/decks/9999") return jsonResponse(200, makeDeck("9999", "Beyond Cap Deck"));
    if (url.startsWith("/decks/9999/due")) return jsonResponse(200, [makeCard("9001", "9999")]);
    if (url.startsWith("/cards?deck_id=9999")) return jsonResponse(200, [makeCard("9001", "9999")]);
    return jsonResponse(404, {});
  });
  state.view = "errors";
  state.decks = [makeDeck("1", "Deck 1")];

  await actions.inspectLinkedCard("9001");

  assert.ok(state.decks.some((d) => d.id === "9999"), "Deck 9999 must be upserted into state.decks");
  assert.ok(state.deckStats["9999"], "Deck 9999 stats must be populated");
  assert.equal(modal.isOpen(), true);
  assert.equal(elements.get("modal-title").textContent, "Beyond Cap Deck");
});

// 4. #90.3: Stale errorsError cleared when GET /errors/{id} fallback succeeds
test("#90.3 focusError clears stale errorsError when GET /errors/{id} succeeds", async () => {
  const { state, actions } = await createHarness((url) => {
    if (url.startsWith("/errors?")) return jsonResponse(500, { detail: "Server boom" });
    if (url === "/errors/502") return jsonResponse(200, makeError("502", { status: "approved", card_id: "1003" }));
    return jsonResponse(404, {});
  });

  await actions.loadErrors();
  assert.ok(state.errorsError.length > 0, "loadErrors failure should set errorsError");

  await actions.focusError("502");
  assert.equal(state.errorsError, "", "Successful GET /errors/{id} must clear stale errorsError");
  assert.equal(state.focusedErrorId, "502");
  assert.equal(state.errorsMobileCol, "approved");
  assert.ok(state.errors.some((e) => e.id === "502"));
});

// 5. #92: Cached-error focus must never bump errorsRequestSeq or drop pending reload
test("#92 focusError on cached error does not bump errorsRequestSeq or drop pending loadErrors", async () => {
  const listDef = createDeferred();
  const { app, state, actions } = await createHarness((url) => {
    if (url.startsWith("/errors?")) return listDef.promise;
    return jsonResponse(404, {});
  });

  state.errors = [makeError("501", { status: "draft" }), makeError("502", { status: "approved" })];
  const pendingReload = actions.loadErrors();
  const seqDuringReload = app.getInternals().errorsRequestSeq;

  // Focus cached error while loadErrors() is in flight
  await actions.focusError("502");
  assert.equal(app.getInternals().errorsRequestSeq, seqDuringReload, "errorsRequestSeq must NOT bump");

  // Pending reload resolves with updated data (501 now discarded)
  listDef.resolve(
    jsonResponse(200, [
      makeError("501", { status: "discarded" }),
      makeError("502", { status: "approved" }),
    ])
  );
  await pendingReload;
  assert.equal(state.errors.find((e) => e.id === "501")?.status, "discarded");
});

// 6. #94: Capped loadErrors() preserves beyond-cap pinnedFocusedError and revalidates
test("#94 capped loadErrors preserves beyond-cap focused error and drops it on 404 revalidation", async () => {
  const cappedResponder = makeCappedPageResponder(10, (i) => makeError(String(i)));
  const revalidateDef = createDeferred();
  let get1500Calls = 0;

  const { state, actions } = await createHarness((url) => {
    if (url === "/errors/1500") {
      get1500Calls += 1;
      if (get1500Calls === 1) return jsonResponse(200, makeError("1500", { status: "approved" }));
      return revalidateDef.promise;
    }
    if (url.startsWith("/errors?")) return cappedResponder(url);
    return jsonResponse(404, {});
  });

  await actions.focusError("1500");
  assert.equal(state.focusedErrorId, "1500");
  assert.ok(state.errors.some((e) => e.id === "1500"));

  // Capped reload (1,000 rows without 1500) must keep 1500 pinned and highlighted
  await actions.loadErrors();
  assert.equal(state.focusedErrorId, "1500");
  assert.ok(state.errors.some((e) => e.id === "1500"), "Capped reload must preserve pinned beyond-cap error");

  // Background revalidation returns 404 -> must remove 1500 and clear focus
  revalidateDef.resolve(jsonResponse(404, { detail: "Not found" }));
  await flushMicrotasks();
  assert.equal(state.errors.some((e) => e.id === "1500"), false);
  assert.equal(state.focusedErrorId, "");
});

// 7. #120.1: Complete reload deletion evidence is not erased by a later capped reload
test("#120.1 complete reload deletion evidence blocks delayed GET /errors/{id} even after later capped reload", async () => {
  const getDef = createDeferred();
  const { app, state, actions } = await createHarness((url) => {
    if (url === "/errors/1500") return getDef.promise;
    return jsonResponse(404, {});
  });

  // Initial list apply (seq 1)
  app.applyErrorsList([makeError("1")], { hasMore: false });

  // Start slow focusError("1500") at applySeqAtFetch = 1
  const pendingFocus = actions.focusError("1500");
  await flushMicrotasks();

  // Complete reload A omits 1500 (seq 2, lastCompleteErrorsApplySeq = 2)
  app.applyErrorsList([makeError("1"), makeError("2")], { hasMore: false });
  assert.equal(app.getInternals().lastCompleteErrorsApplySeq, 2);

  // Subsequent capped reload B also omits 1500 (seq 3, lastCompleteErrorsApplySeq must remain 2)
  app.applyErrorsList(
    Array.from({ length: 1000 }, (_, i) => makeError(String(i + 1))),
    { hasMore: true }
  );
  assert.equal(app.getInternals().lastCompleteErrorsApplySeq, 2);

  // Delayed GET /errors/1500 finally returns 200 -> MUST NOT resurrect 1500!
  getDef.resolve(jsonResponse(200, makeError("1500", { status: "approved" })));
  await pendingFocus;
  assert.equal(state.errors.some((e) => e.id === "1500"), false);
  assert.equal(state.focusedErrorId, "");
});

// 8. #96: Slow GET /errors/{id} must not overwrite a row updated by a newer list reload
test("#96 slow GET /errors/{id} does not overwrite row updated by newer applyErrorsList", async () => {
  const getDef = createDeferred();
  const { app, state, actions } = await createHarness((url) => {
    if (url === "/errors/502") return getDef.promise;
    return jsonResponse(404, {});
  });

  app.applyErrorsList([makeError("501")], { hasMore: false });
  const pendingFocus = actions.focusError("502");
  await flushMicrotasks();

  // Newer board reload arrives with 502 already approved
  app.applyErrorsList(
    [makeError("501"), makeError("502", { status: "approved", card_id: "1003" })],
    { hasMore: false }
  );

  // Stale GET /errors/502 returns old draft state
  getDef.resolve(jsonResponse(200, makeError("502", { status: "draft", card_id: null })));
  await pendingFocus;

  const row = state.errors.find((e) => e.id === "502");
  assert.equal(row.status, "approved", "Newer list row must not be overwritten by stale GET");
  assert.equal(row.card_id, "1003");
  assert.equal(state.focusedErrorId, "502");
  assert.equal(state.errorsMobileCol, "approved");
});

// 9. #112.1: Delayed revalidatePinnedError must not overwrite row updated by newer applyErrorsList
test("#112.1 delayed revalidatePinnedError is invalidated by newer applyErrorsList", async () => {
  const revalDef = createDeferred();
  const { app, state, actions } = await createHarness((url) => {
    if (url === "/errors/1500") return revalDef.promise;
    return jsonResponse(404, {});
  });

  // Pin 1500 initially
  const initial1500 = makeError("1500", { corrected: "v1" });
  state.errors = [initial1500];
  await actions.focusError("1500");

  // Capped reload #1 triggers revalidatePinnedError("1500")
  app.applyErrorsList(
    Array.from({ length: 1000 }, (_, i) => makeError(String(i + 1))),
    { hasMore: true }
  );
  await flushMicrotasks();

  // Newer list #2 includes 1500 with fresher corrected text "v2"
  app.applyErrorsList([makeError("1500", { corrected: "v2" })], { hasMore: false });
  assert.equal(state.errors.find((e) => e.id === "1500")?.corrected, "v2");

  // Delayed revalidatePinnedError resolves with stale "v1" -> must be ignored
  revalDef.resolve(jsonResponse(200, makeError("1500", { corrected: "v1-stale" })));
  await flushMicrotasks();
  assert.equal(state.errors.find((e) => e.id === "1500")?.corrected, "v2");
});

// 10. #112.2: Reopening previously inspected beyond-cap card revalidates via GET /cards/{id}
test("#112.2 reopening previously inspected beyond-cap card revalidates and drops on 404", async () => {
  let cardCallCount = 0;
  const { state, actions, modal } = await createHarness((url) => {
    if (url === "/cards/2001") {
      cardCallCount += 1;
      if (cardCallCount === 1) return jsonResponse(200, makeCard("2001", "10"));
      return jsonResponse(404, { detail: "Deleted" });
    }
    return jsonResponse(404, {});
  });

  state.view = "errors";
  state.decks = [makeDeck("10")];
  state.deckStats["10"] = {
    total: 1000,
    due: 5,
    mastered: 0,
    cards: [],
    cardsCapped: true,
    dueCapped: false,
    dueIds: new Set(["2001"]),
  };

  // First open succeeds and caches beyond-cap card 2001
  await actions.inspectLinkedCard("2001");
  assert.equal(modal.isOpen(), true);
  assert.ok(state.deckStats["10"].cards.some((c) => c.id === "2001"));
  modal.close({ immediate: true });

  // Second open MUST revalidate via GET /cards/2001, receive 404, drop it, and NOT open modal
  await actions.inspectLinkedCard("2001");
  assert.equal(cardCallCount, 2, "Must revalidate beyond-cap card on reopen");
  assert.equal(modal.isOpen(), false, "Must not open modal for deleted card");
  assert.equal(state.deckStats["10"].cards.some((c) => c.id === "2001"), false);
  assert.equal(state.deckStats["10"].due, 4);
});

// 11. #114.1 & #114.2: Late discardError never resurrects deleted error or leaks into demo mode
test("#114.1 & #114.2 late discardError never resurrects deleted error and never leaks into demo mode", async () => {
  // Part A: deletedErrorIds guard (#114.1)
  const discardDefA = createDeferred();
  const hA = await createHarness((url) => {
    if (url === "/errors/501/discard") return discardDefA.promise;
    if (url.startsWith("/errors?")) return jsonResponse(200, []);
    return jsonResponse(404, {});
  });
  hA.state.errors = [makeError("501", { status: "draft" })];
  const pendingDiscardA = hA.actions.discardError("501");
  await flushMicrotasks();

  // Error 501 is deleted while discard is in flight
  hA.app.getInternals().deletedErrorIds.add("501");
  hA.state.errors = [];
  discardDefA.resolve(jsonResponse(200, makeError("501", { status: "discarded" })));
  await pendingDiscardA;
  assert.equal(hA.state.errors.some((e) => e.id === "501"), false, "Deleted error must not be resurrected");

  // Part B: demo mode isolation (#114.2)
  const discardDefB = createDeferred();
  const hB = await createHarness((url) => {
    if (url === "/errors/501/discard") return discardDefB.promise;
    return jsonResponse(404, {});
  });
  hB.state.errors = [makeError("501", { status: "draft" })];
  const pendingDiscardB = hB.actions.discardError("501");
  await flushMicrotasks();

  // User switches to Demo Mode while live discardError is in flight
  hB.actions.setDemoMode(true, "demo");
  const demoStatusBefore = hB.state.errors.find((e) => e.id === "501")?.status;
  assert.equal(demoStatusBefore, "draft");

  discardDefB.resolve(jsonResponse(200, makeError("501", { status: "discarded" })));
  await pendingDiscardB;
  assert.equal(hB.state.demoMode, true);
  assert.equal(
    hB.state.errors.find((e) => e.id === "501")?.status,
    "draft",
    "Live discard response must not leak into demo mode"
  );
});

// 12. #114.3: 404 linked-card removal on capped due queue does not decrement below cap & refreshes with seq guard
test("#114.3 404 removal on capped due queue keeps 1000 and refreshes with deckDueRefreshSeq guard", async () => {
  const firstDueRefresh = createDeferred();
  const secondDueRefresh = createDeferred();
  let dueCalls = 0;

  const { app, state, actions } = await createHarness((url) => {
    if (url === "/cards/9001") return jsonResponse(404, { detail: "Not found" });
    if (url.startsWith("/decks/10/due")) {
      dueCalls += 1;
      return dueCalls === 1 ? firstDueRefresh.promise : secondDueRefresh.promise;
    }
    return jsonResponse(404, {});
  });

  state.view = "errors";
  state.decks = [makeDeck("10")];
  state.deckStats["10"] = {
    total: 1000,
    due: 1000,
    mastered: 0,
    cards: [makeCard("9001", "10", { due_date: state.todayKey })],
    cardsCapped: true,
    dueCapped: true,
    dueIds: new Set(["9001"]),
  };

  await actions.inspectLinkedCard("9001");
  assert.equal(state.deckStats["10"].due, 1000, "Must NOT decrement capped due count to 999");
  assert.equal(dueCalls, 1, "Must trigger refreshDeckDueCount");

  // Trigger a second newer due refresh before the first resolves
  const p2 = app.refreshDeckDueCount("10");
  await flushMicrotasks();
  assert.equal(dueCalls, 2);

  // Newer refresh resolves with 998 due cards
  secondDueRefresh.resolve(
    jsonResponse(200, Array.from({ length: 5 }, (_, i) => makeCard(String(i + 1), "10")))
  );
  await p2;
  assert.equal(state.deckStats["10"].due, 5);

  // Older refresh resolves late with stale 99 -> must be ignored by deckDueRefreshSeq
  firstDueRefresh.resolve(
    jsonResponse(200, Array.from({ length: 99 }, (_, i) => makeCard(String(i + 1), "10")))
  );
  await flushMicrotasks();
  assert.equal(state.deckStats["10"].due, 5, "Stale due refresh must not overwrite newer refresh");
});

// 13. #116.1: Delayed focusError GET must not overwrite newer revalidatePinnedError result
test("#116.1 delayed focusError GET does not overwrite newer revalidatePinnedError result", async () => {
  const focusGetDef = createDeferred();
  const revalDef = createDeferred();
  let getCalls = 0;

  const { app, state, actions } = await createHarness((url) => {
    if (url === "/errors/1500") {
      getCalls += 1;
      return getCalls === 1 ? focusGetDef.promise : revalDef.promise;
    }
    return jsonResponse(404, {});
  });

  // Start slow focusError("1500")
  const pendingFocus = actions.focusError("1500");
  await flushMicrotasks();

  // Meanwhile, revalidatePinnedError runs and completes with cleared card_id: null
  const revalPromise = app.revalidatePinnedError("1500", app.getInternals().errorsListApplySeq);
  await flushMicrotasks();
  revalDef.resolve(jsonResponse(200, makeError("1500", { status: "approved", card_id: null })));
  await revalPromise;
  assert.equal(state.errors.find((e) => e.id === "1500")?.card_id, null);

  // Now delayed focusError GET returns stale card_id: "9001" -> must NOT overwrite!
  focusGetDef.resolve(jsonResponse(200, makeError("1500", { status: "approved", card_id: "9001" })));
  await pendingFocus;
  assert.equal(
    state.errors.find((e) => e.id === "1500")?.card_id,
    null,
    "Stale focusError GET must not overwrite newer revalidatePinnedError result"
  );
});

// 14. #116.2: Late loadErrors() failure must not hide focused error
test("#116.2 late loadErrors failure does not hide focused error already fetched by focusError", async () => {
  const listDef = createDeferred();
  const { state, actions, elements } = await createHarness((url) => {
    if (url.startsWith("/errors?")) return listDef.promise;
    if (url === "/errors/502") return jsonResponse(200, makeError("502", { status: "approved" }));
    return jsonResponse(404, {});
  });

  state.view = "errors";
  const pendingLoad = actions.loadErrors();
  await flushMicrotasks();

  // focusError succeeds while loadErrors is still pending
  await actions.focusError("502");
  assert.equal(state.focusedErrorId, "502");

  // Late loadErrors fails with 500
  listDef.resolve(jsonResponse(500, { detail: "Database busy" }));
  await pendingLoad;

  assert.equal(state.focusedErrorId, "502");
  assert.ok(
    elements.get("main-content").querySelector('[data-error-id="502"]'),
    "Focused ERR-502 must remain visible on the board"
  );
});

// 15. #116.3: Moving a cached due card across decks updates both decks' due counts accurately
test("#116.3 moving a due card between decks updates both source and target due counts", async () => {
  const { app, state } = await createHarness();
  state.decks = [makeDeck("A"), makeDeck("B")];
  const card = makeCard("3001", "A", { due_date: state.todayKey });
  state.deckStats["A"] = {
    total: 1,
    due: 1,
    mastered: 0,
    cards: [card],
    cardsCapped: false,
    dueCapped: false,
    dueIds: new Set(["3001"]),
  };
  state.deckStats["B"] = {
    total: 0,
    due: 0,
    mastered: 0,
    cards: [],
    cardsCapped: false,
    dueCapped: false,
    dueIds: new Set(),
  };

  app.upsertCardIntoDeckStats(makeCard("3001", "B", { due_date: state.todayKey }));

  assert.equal(state.deckStats["A"].cards.length, 0);
  assert.equal(state.deckStats["A"].due, 0);
  assert.equal(state.deckStats["B"].cards.length, 1);
  assert.equal(state.deckStats["B"].due, 1);
});

// 16. #120.2 vs #122.1: Uncapped deck list omitting card -> deleted vs moved to another loaded deck
test("#120.2 uncapped deck list omitting card with no other deck containing it treats card as deleted", async () => {
  const { state, actions, modal } = await createHarness((url) => {
    if (url === "/cards/4001") return jsonResponse(200, makeCard("4001", "10"));
    if (url.startsWith("/decks/10/due")) return jsonResponse(200, []);
    if (url.startsWith("/cards?deck_id=10")) return jsonResponse(200, [makeCard("1", "10")]);
    return jsonResponse(404, {});
  });

  state.view = "errors";
  state.decks = [makeDeck("10")];
  // deckStats["10"] not yet loaded -> inspectLinkedCard fetches uncapped list omitting 4001

  await actions.inspectLinkedCard("4001");
  assert.equal(modal.isOpen(), false, "Must not open modal for card omitted by uncapped fresh list");
  assert.equal(state.deckStats["10"].cards.some((c) => c.id === "4001"), false);
});

test("#122.1 uncapped deck A list omitting card already moved to loaded deck B inspects from deck B", async () => {
  const { state, actions, modal, elements } = await createHarness((url) => {
    // Delayed GET /cards/4002 still reports old deck_id "A"
    if (url === "/cards/4002") return jsonResponse(200, makeCard("4002", "A"));
    // Fresh uncapped fetch of deck A omits 4002 (because it moved to B)
    if (url.startsWith("/decks/A/due")) return jsonResponse(200, []);
    if (url.startsWith("/cards?deck_id=A")) return jsonResponse(200, [makeCard("1", "A")]);
    return jsonResponse(404, {});
  });

  state.view = "errors";
  state.decks = [makeDeck("A", "Deck A"), makeDeck("B", "Deck B")];
  // Deck B is already loaded and contains 4002!
  state.deckStats["B"] = {
    total: 1,
    due: 1,
    mastered: 0,
    cards: [makeCard("4002", "B", { due_date: state.todayKey })],
    cardsCapped: true, // force GET /cards/4002 revalidation
    dueCapped: false,
    dueIds: new Set(["4002"]),
  };

  await actions.inspectLinkedCard("4002");
  assert.equal(modal.isOpen(), true, "Moved card must open instead of being treated as deleted");
  assert.equal(elements.get("modal-title").textContent, "Deck B");
  assert.ok(
    state.deckStats["B"].cards.some((c) => c.id === "4002"),
    "Card 4002 must remain in Deck B"
  );
});

// 17. #118: Uncapped dueIds reconciliation for beyond-cap cards on review (A) and 404 (B)
test("#118 Scenario A & B: uncapped dueIds reconciliation for beyond-cap cards on review and 404", async () => {
  const { app, state, actions } = await createHarness((url) => {
    if (url === "/cards/5002") return jsonResponse(404, { detail: "Not found" });
    return jsonResponse(404, {});
  });

  state.view = "errors";
  state.decks = [makeDeck("10")];
  state.deckStats["10"] = {
    total: 1000,
    due: 10,
    mastered: 0,
    cards: [], // neither 5001 nor 5002 is cached in cards[]
    cardsCapped: true,
    dueCapped: false,
    dueIds: new Set(["5001", "5002"]),
  };

  // Scenario A: 5001 reviewed elsewhere -> no longer due (future due_date)
  app.upsertCardIntoDeckStats(makeCard("5001", "10", { due_date: "2099-12-31" }), {
    beyondCap: true,
  });
  assert.equal(state.deckStats["10"].dueIds.has("5001"), false);
  assert.equal(state.deckStats["10"].due, 9, "Scenario A must decrement due count from 10 to 9");

  // Scenario B: 5002 deleted elsewhere -> 404 even though findCardLocation("5002") is null
  assert.equal(app.findCardLocation("5002"), null);
  await actions.inspectLinkedCard("5002");
  assert.equal(state.deckStats["10"].dueIds.has("5002"), false);
  assert.equal(state.deckStats["10"].due, 8, "Scenario B must decrement due count from 9 to 8");
});

// 18. #122.2: Immediate mobile column sync on focused error approve/transition even if reload fails
test("#122.2 immediate errorsMobileCol sync when focused error transitions status even if reload fails", async () => {
  const { state, actions } = await createHarness((url) => {
    if (url === "/errors/501/discard") {
      return jsonResponse(200, makeError("501", { status: "discarded" }));
    }
    if (url.startsWith("/errors?")) {
      return jsonResponse(500, { detail: "Reload failed" });
    }
    return jsonResponse(404, {});
  });

  state.errors = [makeError("501", { status: "draft" })];
  await actions.focusError("501");
  assert.equal(state.focusedErrorId, "501");
  assert.equal(state.errorsMobileCol, "draft");

  await actions.discardError("501");
  assert.equal(
    state.errorsMobileCol,
    "discarded",
    "errorsMobileCol must sync immediately to discarded even when follow-up loadErrors fails"
  );
});

test("#122.2b immediate errorsMobileCol sync when focused error is approved even if reload fails", async () => {
  const { state, actions, elements } = await createHarness((url) => {
    if (url === "/errors/501/approve") {
      return jsonResponse(201, {
        error: makeError("501", { status: "approved", card_id: "7001" }),
        card: makeCard("7001", "10", { error_id: "501" }),
      });
    }
    if (url.startsWith("/errors?")) {
      return jsonResponse(500, { detail: "Reload failed" });
    }
    if (url.startsWith("/decks/10/due") || url.startsWith("/cards?deck_id=10")) {
      return jsonResponse(200, [makeCard("7001", "10", { error_id: "501" })]);
    }
    return jsonResponse(404, {});
  });

  state.decks = [makeDeck("10")];
  state.deckStats["10"] = {
    total: 0,
    due: 0,
    mastered: 0,
    cards: [],
    cardsCapped: false,
    dueCapped: false,
    dueIds: new Set(),
  };
  const err = makeError("501", { status: "draft" });
  state.errors = [err];
  await actions.focusError("501");
  assert.equal(state.errorsMobileCol, "draft");

  actions.openApproveErrorModal(err);
  const form = elements.get("modal-body").querySelector("form");
  assert.ok(form, "Approve error modal must render form");
  form.dispatchEvent({ type: "submit", preventDefault() {} });
  await flushMicrotasks(12);

  assert.equal(
    state.errorsMobileCol,
    "approved",
    "errorsMobileCol must sync immediately to approved even when follow-up loadErrors fails"
  );
});

// 19. #123.1: Delayed revalidatePinnedError for error A must not replace pin after user focuses error B
test("#123.1 delayed revalidatePinnedError for error A does not overwrite pin moved to error B", async () => {
  const revalADef = createDeferred();
  const revalBDef = createDeferred();

  const { app, state, actions } = await createHarness((url) => {
    if (url === "/errors/6001") return revalADef.promise;
    if (url === "/errors/6002") return revalBDef.promise;
    return jsonResponse(404, {});
  });

  const errA = makeError("6001", { status: "draft", raw_input: "Error A" });
  const errB = makeError("6002", { status: "approved", raw_input: "Error B" });

  // Focus error A first -> pinnedFocusedError = A
  state.errors = [errA, errB];
  await actions.focusError("6001");
  assert.equal(state.focusedErrorId, "6001");
  assert.equal(app.getInternals().pinnedFocusedError?.id, "6001");

  // First capped reload omits A (keeps B) -> triggers background revalidatePinnedError("6001")
  app.applyErrorsList([errB], { hasMore: true });
  await flushMicrotasks();

  // While revalidatePinnedError("6001") is in flight, user focuses error B
  await actions.focusError("6002");
  assert.equal(state.focusedErrorId, "6002");
  assert.equal(app.getInternals().pinnedFocusedError?.id, "6002");

  // Delayed revalidatePinnedError("6001") resolves with 200 OK -> must NOT overwrite pin B!
  revalADef.resolve(jsonResponse(200, makeError("6001", { status: "draft", raw_input: "Error A updated" })));
  await flushMicrotasks(8);
  assert.equal(
    app.getInternals().pinnedFocusedError?.id,
    "6002",
    "Delayed revalidation for A must not overwrite pin that moved to B"
  );

  // Next capped reload omits BOTH A and B -> board must retain B (still focused) and drop A
  app.applyErrorsList([makeError("6003", { status: "draft" })], { hasMore: true });
  await flushMicrotasks();

  assert.equal(state.focusedErrorId, "6002");
  assert.equal(state.errors.some((e) => e.id === "6002"), true, "Board must retain focused error B");
  assert.equal(state.errors.some((e) => e.id === "6001"), false, "Board must drop unfocused error A");

  // Resolve B's revalidation cleanly
  revalBDef.resolve(jsonResponse(200, errB));
  await flushMicrotasks();
});

// 20. #123.2: Delayed GET /cards/{id} in inspectLinkedCard must not overwrite newer deck refresh
test("#123.2 delayed inspectLinkedCard GET does not overwrite fresher deck refresh", async () => {
  const cardGetDef = createDeferred();

  const { app, state, actions, modal } = await createHarness((url) => {
    if (url === "/cards/8001") return cardGetDef.promise;
    if (url.startsWith("/decks/10/due")) {
      // Card 8001 was reviewed -> no longer due
      return jsonResponse(200, []);
    }
    if (url.startsWith("/cards?deck_id=10")) {
      // Card 8001 was edited and reviewed
      return jsonResponse(200, [
        makeCard("8001", "10", {
          front: "Updated card prompt",
          back: "Updated answer",
          due_date: "2099-12-31",
        }),
      ]);
    }
    return jsonResponse(404, {});
  });

  state.view = "errors";
  state.decks = [makeDeck("10", "Backend Deck")];
  state.deckStats["10"] = {
    total: 1000,
    due: 1,
    mastered: 0,
    cards: [makeCard("8001", "10", { front: "Old prompt", due_date: state.todayKey })],
    cardsCapped: true,
    dueCapped: false,
    dueIds: new Set(["8001"]),
  };

  // Start slow inspectLinkedCard("8001") (captured before edit & review)
  const pendingInspect = actions.inspectLinkedCard("8001");
  await flushMicrotasks();

  // Meanwhile, a newer deck refresh lands with the edited, reviewed card (due = 0)
  await app.refreshDeckStats(state.decks);
  assert.equal(state.deckStats["10"].due, 0);
  assert.equal(state.deckStats["10"].cards.find((c) => c.id === "8001")?.front, "Updated card prompt");

  // Delayed GET /cards/8001 resolves with stale pre-edit, pre-review snapshot
  cardGetDef.resolve(
    jsonResponse(200, makeCard("8001", "10", { front: "Old prompt", due_date: state.todayKey }))
  );
  await pendingInspect;

  assert.equal(
    state.deckStats["10"].cards.find((c) => c.id === "8001")?.front,
    "Updated card prompt",
    "Stale GET /cards/8001 must not restore old card text over newer deck refresh"
  );
  assert.equal(
    state.deckStats["10"].due,
    0,
    "Stale GET /cards/8001 must not raise due count from 0 back to 1"
  );
  assert.equal(state.deckStats["10"].dueIds.has("8001"), false);
  assert.equal(modal.isOpen(), true, "Inspector modal must still open for the refreshed card");
});

// 21. #123.3: Failed GET /cards?deck_id=... must not be treated as empty uncapped deletion proof
test("#123.3 failed deck card-list refresh during inspectLinkedCard does not report card deleted or drop due count", async () => {
  const cardGetDef = createDeferred();

  const { app, state, actions, modal, elements } = await createHarness((url) => {
    if (url === "/cards/8002") return cardGetDef.promise;
    if (url.startsWith("/decks/10/due")) {
      // Due endpoint confirms card 8002 exists and is due
      return jsonResponse(200, [makeCard("8002", "10", { due_date: state.todayKey })]);
    }
    if (url.startsWith("/cards?deck_id=10")) {
      // Card list endpoint fails with 500
      return jsonResponse(500, { detail: "Temporary database error" });
    }
    return jsonResponse(404, {});
  });

  state.view = "errors";
  state.decks = [makeDeck("10", "Reliability Deck")];
  state.deckStats["10"] = {
    total: 1000,
    due: 1,
    mastered: 0,
    cards: [],
    cardsCapped: true,
    dueCapped: false,
    dueIds: new Set(["8002"]),
  };

  // Start linked-card inspection
  const pendingInspect = actions.inspectLinkedCard("8002");
  await flushMicrotasks();

  // Deck refresh lands while GET /cards/8002 is in flight: /due succeeds, /cards fails
  await app.refreshDeckStats(state.decks);
  assert.equal(state.deckStats["10"].cardsLoadFailed, true);
  assert.equal(state.deckStats["10"].cardsCapped, true);
  assert.equal(state.deckStats["10"].due, 1);
  assert.equal(state.deckStats["10"].dueIds.has("8002"), true);

  // GET /cards/8002 succeeds
  cardGetDef.resolve(
    jsonResponse(200, makeCard("8002", "10", { front: "Existing card", due_date: state.todayKey }))
  );
  await pendingInspect;

  assert.equal(modal.isOpen(), true, "Inspector must open when card-list fetch failed instead of reporting deleted");
  assert.equal(elements.get("modal-title").textContent, "Reliability Deck");
  assert.equal(state.deckStats["10"].due, 1, "Due count must remain 1 when both GET /cards/{id} and /due confirm card exists");
  assert.equal(state.deckStats["10"].dueIds.has("8002"), true);
  assert.equal(state.deckStats["10"].cards.some((c) => c.id === "8002"), true);
});

/* ==========================================================================
   Execute All Scenarios
   ========================================================================== */

let passed = 0;
let failed = 0;

for (const { name, fn } of scenarios) {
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

console.log(`\nSummary: ${passed} passed, ${failed} failed (${scenarios.length} total)`);
if (failed > 0) process.exit(1);
