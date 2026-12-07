/**
 * Standalone Node regression suite for bidirectional ERR-<id> <-> Tarjeta #<id>
 * link-back navigation and race-safety invariants (#16, #90, #92, #94, #96, #112,
 * #114, #116, #118, #120, #122, #124).
 */

import assert from "node:assert/strict";

globalThis.__TECHCARDS_NO_AUTO_INIT__ = true;

/* ==========================================================================
   Minimal DOM Shim (so views.js & components.js execute for real in Node)
   ========================================================================== */

class FakeNode {}
globalThis.Node = FakeNode;

class FakeTextNode extends FakeNode {
  constructor(text) {
    super();
    this.nodeType = 3;
    this.textContent = String(text);
  }
}

class FakeElement extends FakeNode {
  constructor(tagName) {
    super();
    this.tagName = String(tagName).toUpperCase();
    this.children = [];
    this.attributes = new Map();
    this.dataset = {};
    this.listeners = new Map();
    this.className = "";
    this.textContent = "";
    this.style = "";
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = "";
    this.type = "";
    this.id = "";
    this.title = "";
    this.dir = "";
    this.classList = {
      toggle: () => {},
      add: () => {},
      remove: () => {},
      contains: (cls) => this.className.split(/\s+/).includes(cls),
    };
  }

  setAttribute(name, val) {
    this.attributes.set(name, String(val));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  addEventListener(evt, fn) {
    if (!this.listeners.has(evt)) this.listeners.set(evt, []);
    this.listeners.get(evt).push(fn);
  }

  click() {
    for (const fn of this.listeners.get("click") || []) {
      fn({ target: this, preventDefault: () => {}, stopPropagation: () => {} });
    }
  }

  append(...nodes) {
    for (const n of nodes) {
      if (n !== null && n !== undefined && n !== false) {
        this.children.push(n);
      }
    }
  }

  replaceChildren(...nodes) {
    this.children = [];
    this.append(...nodes);
  }

  findAll(predicate, acc = []) {
    if (predicate(this)) acc.push(this);
    for (const child of this.children) {
      if (child instanceof FakeElement) child.findAll(predicate, acc);
    }
    return acc;
  }
}

globalThis.document = {
  createElement: (tag) => new FakeElement(tag),
  createElementNS: (_ns, tag) => new FakeElement(tag),
  createTextNode: (text) => new FakeTextNode(text),
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  body: new FakeElement("body"),
  documentElement: new FakeElement("html"),
};

const { createAppController } = await import("../app/static/ui/app.js");
const { buildDeckInspectorContent, renderErrorsView, renderStudyView } = await import(
  "../app/static/ui/views.js"
);

/* ==========================================================================
   Test Harness Utilities
   ========================================================================== */

function deferred() {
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

function makeMockApi(overrides = {}) {
  return {
    health: async () => ({ ok: true, status: 200, data: { status: "ok" }, error: "" }),
    listDecks: async () => ({ ok: true, status: 200, data: [], hasMore: false, error: "" }),
    getDeck: async () => ({ ok: false, status: 404, data: null, error: "Not found" }),
    listDueCards: async () => ({ ok: true, status: 200, data: [], hasMore: false, error: "" }),
    listCards: async () => ({ ok: true, status: 200, data: [], hasMore: false, error: "" }),
    getCard: async () => ({ ok: false, status: 404, data: null, error: "Not found" }),
    listErrors: async () => ({ ok: true, status: 200, data: [], hasMore: false, error: "" }),
    getError: async () => ({ ok: false, status: 404, data: null, error: "Not found" }),
    approveError: async () => ({ ok: false, status: 500, data: null, error: "Not mocked" }),
    discardError: async () => ({ ok: false, status: 500, data: null, error: "Not mocked" }),
    deleteError: async () => ({ ok: true, status: 204, data: null, error: "" }),
    updateError: async () => ({ ok: false, status: 500, data: null, error: "Not mocked" }),
    listTemplates: async () => ({ ok: true, status: 200, data: [], error: "" }),
    listSources: async () => ({ ok: true, status: 200, data: [], hasMore: false, error: "" }),
    learningSummary: async () => ({ ok: true, status: 200, data: {}, error: "" }),
    ...overrides,
  };
}

function createHarness(apiOverrides = {}, opts = {}) {
  const toasts = [];
  const modals = [];
  let modalOpen = false;
  let renderCount = 0;

  const modal = {
    open(payload) {
      modalOpen = true;
      modals.push(payload);
    },
    close() {
      modalOpen = false;
    },
    isOpen() {
      return modalOpen;
    },
  };

  const toast = {
    show(message, meta = {}) {
      toasts.push({ message, ...meta });
    },
  };

  const ctrl = createAppController({
    headless: true,
    todayKey: opts.todayKey || "2026-12-06",
    api: makeMockApi(apiOverrides),
    modal,
    toast,
    render: () => {
      renderCount += 1;
    },
    updateChrome: () => {},
  });

  return {
    ctrl,
    state: ctrl.state,
    actions: ctrl.actions,
    toasts,
    modals,
    modal,
    getRenderCount: () => renderCount,
  };
}

function makeCard(id, deckId, overrides = {}) {
  return {
    id: String(id),
    deck_id: String(deckId),
    front: `Front ${id}`,
    back: `Back ${id}`,
    kind: "basic",
    source_label: null,
    accepted_answers: [],
    explanation: null,
    error_id: null,
    repetitions: 0,
    interval_days: 0,
    ease_factor: 2.5,
    due_date: "2026-12-06",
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

const scenarios = [];
function scenario(name, fn) {
  scenarios.push({ name, fn });
}

/* ==========================================================================
   Scenario Definitions
   ========================================================================== */

scenario("#16: Bidirectional ERR-<id> <-> Tarjeta #<id> views & Deck Inspector auto-expand", async () => {
  const h = createHarness();
  h.state.decks = [{ id: "1", name: "Cloud", description: "" }];
  const manyCards = Array.from({ length: 65 }, (_, i) =>
    makeCard(String(i + 1), "1", i === 55 ? { error_id: "77" } : {})
  );
  h.state.deckStats["1"] = {
    total: 65,
    due: 65,
    mastered: 0,
    cards: manyCards,
    dueIds: new Set(manyCards.map((c) => c.id)),
    cardsCapped: false,
    dueCapped: false,
    beyondCapCardIds: new Set(),
    lastFullRefreshApplySeq: 1,
  };

  // Study view renders clickable ERR-77 chip
  h.state.study.deckId = "1";
  h.state.study.card = {
    card_id: "56",
    deck_id: "1",
    front: "Front 56",
    kind: "basic",
    source_label: null,
    error_id: "77",
    due_date: "2026-12-06",
    repetitions: 0,
    interval_days: 0,
    ease_factor: 2.5,
  };
  let focusedErr = "";
  const studyTree = renderStudyView({
    state: h.state,
    actions: { ...h.actions, focusError: (id) => (focusedErr = id) },
  });
  const errChips = studyTree.findAll((el) => el.dataset.errorLink === "77");
  assert.equal(errChips.length, 1);
  errChips[0].click();
  assert.equal(focusedErr, "77");

  // Deck Inspector auto-expands past page 1 (index 55 > PAGE_SIZE 40), highlights card 56, and links ERR-77
  let inspectorFocusedErr = "";
  const inspectorTree = buildDeckInspectorContent({
    deck: h.state.decks[0],
    cards: manyCards,
    stats: h.state.deckStats["1"],
    focusedCardId: "56",
    onFocusError: (id) => (inspectorFocusedErr = id),
    onStudy: () => {},
    onEditDeck: () => {},
    onDeleteDeck: () => {},
    onEditCard: () => {},
    onDeleteCard: () => {},
    onClose: () => {},
  });
  const focusedCards = inspectorTree.findAll((el) => el.classList.contains("card-preview-item-focused"));
  assert.equal(focusedCards.length, 1);
  assert.equal(focusedCards[0].dataset.cardId, "56");
  const inspectorErrBtn = focusedCards[0].findAll((el) => el.dataset.errorLink === "77");
  assert.equal(inspectorErrBtn.length, 1);
  inspectorErrBtn[0].click();
  assert.equal(inspectorFocusedErr, "77");

  // Errors view renders clickable Tarjeta #56 chip and .error-card-focused
  h.state.errors = [makeError("77", { status: "approved", card_id: "56" })];
  h.state.focusedErrorId = "77";
  h.state.highlightedErrorId = "77";
  let inspectedCard = "";
  const errorsTree = renderErrorsView({
    state: h.state,
    actions: { ...h.actions, inspectLinkedCard: (id) => (inspectedCard = id) },
  });
  const focusedErrCards = errorsTree.findAll((el) => el.classList.contains("error-card-focused"));
  assert.equal(focusedErrCards.length, 1);
  const cardBtn = focusedErrCards[0].findAll((el) => el.dataset.cardLink === "56");
  assert.equal(cardBtn.length, 1);
  cardBtn[0].click();
  assert.equal(inspectedCard, "56");
});

scenario("#90.1: Slow inspectLinkedCard never overwrites newer open modal or view change", async () => {
  const cardDef = deferred();
  const h = createHarness({
    getCard: () => cardDef.promise,
  });
  h.state.view = "errors";
  h.state.decks = [{ id: "1", name: "Deck 1", description: "" }];

  const p = h.actions.inspectLinkedCard("500");
  // User opens another modal while getCard is in flight
  h.actions.openNewDeckModal();
  const countBefore = h.modals.length;

  cardDef.resolve({ ok: true, status: 200, data: makeCard("500", "1"), error: "" });
  await p;

  assert.equal(h.modals.length, countBefore, "Slow inspectLinkedCard must not overwrite newer modal");
  assert.equal(h.state.deckStats["1"], undefined, "Superseded lookup must not write cache (#124.1)");

  // View change case
  const cardDef2 = deferred();
  const h2 = createHarness({ getCard: () => cardDef2.promise });
  h2.state.view = "errors";
  const p2 = h2.actions.inspectLinkedCard("501");
  h2.actions.navigate("dashboard");
  cardDef2.resolve({ ok: true, status: 200, data: makeCard("501", "1"), error: "" });
  await p2;
  assert.equal(h2.modals.length, 0, "Slow inspectLinkedCard must not open modal after view change");
});

scenario("#90.2: Beyond-1000 deck cap fetches GET /decks/{deck_id} and opens Deck Inspector", async () => {
  const card = makeCard("9001", "1005", { due_date: "2026-12-06" });
  const h = createHarness({
    getCard: async () => ({ ok: true, status: 200, data: card, error: "" }),
    getDeck: async (id) => ({
      ok: true,
      status: 200,
      data: { id, name: "Deck 1005", description: "Beyond cap" },
      error: "",
    }),
    listDueCards: async () => ({ ok: true, status: 200, data: [card], hasMore: false, error: "" }),
    listCards: async () => ({ ok: true, status: 200, data: [card], hasMore: false, error: "" }),
  });
  h.state.view = "errors";

  await h.actions.inspectLinkedCard("9001");

  assert.ok(h.state.decks.some((d) => d.id === "1005"), "Deck 1005 should be upserted into state.decks");
  assert.equal(h.state.deckStats["1005"].cards.length, 1);
  assert.equal(h.modals.length, 1);
  assert.equal(h.modals[0].title, "Deck 1005");
  assert.equal(h.toasts.filter((t) => t.tone === "error").length, 0);
});

scenario("#90.3: Stale errorsError cleared when focusError GET /errors/{id} succeeds", async () => {
  const h = createHarness({
    getError: async (id) => ({
      ok: true,
      status: 200,
      data: makeError(id, { status: "approved", card_id: "44" }),
      error: "",
    }),
  });
  h.state.errorsError = "Error 500: temporary failure";
  h.state.errorsMobileCol = "draft";

  await h.actions.focusError("88");

  assert.equal(h.state.errorsError, "");
  assert.equal(h.state.focusedErrorId, "88");
  assert.equal(h.state.highlightedErrorId, "88");
  assert.equal(h.state.errorsMobileCol, "approved");
  assert.ok(h.state.errors.some((e) => e.id === "88"));
});

scenario("#92: Cached-error focus never bumps errorsRequestSeq or drops pending board reload", async () => {
  const reloadDef = deferred();
  const h = createHarness({
    discardError: async (id) => ({
      ok: true,
      status: 200,
      data: makeError(id, { status: "discarded" }),
      error: "",
    }),
    listErrors: () => reloadDef.promise,
  });
  h.state.view = "errors";
  h.state.errors = [
    makeError("1", { status: "draft" }),
    makeError("2", { status: "approved", card_id: "10" }),
  ];

  const discardPromise = h.actions.discardError("1");
  await flushMicrotasks();
  const seqBeforeFocus = h.ctrl.getDebugState().errorsRequestSeq;

  // Focus cached error #2 while post-discard reload is still in flight
  await h.actions.focusError("2");
  assert.equal(
    h.ctrl.getDebugState().errorsRequestSeq,
    seqBeforeFocus,
    "Cached focusError must not bump errorsRequestSeq"
  );

  // Now pending reload resolves with updated board
  reloadDef.resolve({
    ok: true,
    status: 200,
    data: [
      makeError("1", { status: "discarded", rationale: "fresh-from-reload" }),
      makeError("2", { status: "approved", card_id: "10" }),
    ],
    hasMore: false,
    error: "",
  });
  await discardPromise;

  const e1 = h.state.errors.find((e) => e.id === "1");
  assert.equal(e1?.rationale, "fresh-from-reload", "Pending board reload must still apply");
});

scenario("#94: Pending capped reload preserves beyond-cap pinned error and never resurrects deleted error", async () => {
  const cappedReload1 = deferred();
  const h = createHarness({
    getError: async (id) => ({
      ok: true,
      status: 200,
      data: makeError(id, { status: "approved", card_id: "999" }),
      error: "",
    }),
    listErrors: () => cappedReload1.promise,
  });

  // Focus beyond-cap error 1005
  await h.actions.focusError("1005");
  assert.equal(h.state.focusedErrorId, "1005");

  // Pending capped reload (1000 rows, omitting 1005) resolves
  const loadP = h.actions.loadErrors();
  cappedReload1.resolve({
    ok: true,
    status: 200,
    data: [makeError("1")],
    hasMore: true,
    error: "",
  });
  await loadP;

  assert.ok(h.state.errors.some((e) => e.id === "1005"), "Pinned beyond-cap error must survive capped reload");
  assert.equal(h.state.highlightedErrorId, "1005");

  // Now delete error 1005; a subsequent capped reload must NEVER resurrect it
  const h2 = createHarness({
    getError: async (id) => ({ ok: true, status: 200, data: makeError(id), error: "" }),
    deleteError: async () => ({ ok: true, status: 204, data: null, error: "" }),
    listErrors: async () => ({
      ok: true,
      status: 200,
      data: [makeError("1005"), makeError("1")],
      hasMore: true,
      error: "",
    }),
  });
  await h2.actions.focusError("1005");
  h2.actions.openDeleteErrorModal(h2.state.errors.find((e) => e.id === "1005"));
  // Click the danger delete button in modal content
  const delBtn = h2.modals[0].content.findAll((el) => el.classList.contains("btn-danger"))[0];
  delBtn.click();
  await flushMicrotasks();
  assert.ok(!h2.state.errors.some((e) => e.id === "1005"), "Deleted error must never be resurrected");
});

scenario("#96: Slow GET /errors/{id} never overwrites fresher board list applied while in flight", async () => {
  const listDef = deferred();
  const getDef = deferred();
  const h = createHarness({
    listErrors: () => listDef.promise,
    getError: () => getDef.promise,
  });

  // Board reload starts BEFORE focusError
  const loadP = h.actions.loadErrors();
  const focusP = h.actions.focusError("50");

  // Board reload applies FIRST with fresher text
  listDef.resolve({
    ok: true,
    status: 200,
    data: [makeError("50", { corrected: "FRESH_TEXT", status: "approved" })],
    hasMore: false,
    error: "",
  });
  await loadP;

  // Slow GET /errors/50 resolves with stale text
  getDef.resolve({
    ok: true,
    status: 200,
    data: makeError("50", { corrected: "STALE_TEXT", status: "draft" }),
    error: "",
  });
  await focusP;

  const row = h.state.errors.find((e) => e.id === "50");
  assert.equal(row.corrected, "FRESH_TEXT", "Slow getError must not overwrite fresher board list row");
  assert.equal(h.state.errorsMobileCol, "approved");
});

scenario("#112.1: revalidatePinnedError invalidated by newer board list & switching focus A -> B", async () => {
  // Part A: newer applyErrorsList invalidates in-flight revalidatePinnedError
  const revDef = deferred();
  let getCalls = 0;
  const h = createHarness({
    getError: () => {
      getCalls += 1;
      if (getCalls === 1) {
        return Promise.resolve({ ok: true, status: 200, data: makeError("1005", { corrected: "V1" }), error: "" });
      }
      return revDef.promise;
    },
  });

  await h.actions.focusError("1005");
  // Trigger capped applyErrorsList -> spawns revalidatePinnedError("1005")
  h.ctrl.applyErrorsList([makeError("1")], { capped: true });
  // Before revalidation returns, a newer board list applies with fresher V3 for 1005
  h.ctrl.applyErrorsList([makeError("1005", { corrected: "V3" })], { capped: false });

  // Stale revalidation resolves with V2
  revDef.resolve({ ok: true, status: 200, data: makeError("1005", { corrected: "V2_STALE" }), error: "" });
  await flushMicrotasks();

  assert.equal(h.state.errors.find((e) => e.id === "1005").corrected, "V3");

  // Part B: delayed revalidatePinnedError for A never replaces pinnedFocusedError after user focuses B
  const revA = deferred();
  let callsB = 0;
  const h2 = createHarness({
    getError: (id) => {
      callsB += 1;
      if (id === "A" && callsB === 1) {
        return Promise.resolve({ ok: true, status: 200, data: makeError("A", { corrected: "A1" }), error: "" });
      }
      if (id === "A") return revA.promise;
      return Promise.resolve({ ok: true, status: 200, data: makeError("B", { corrected: "B1" }), error: "" });
    },
  });
  await h2.actions.focusError("A");
  h2.ctrl.applyErrorsList([makeError("1")], { capped: true }); // starts revalidatePinnedError("A")
  await h2.actions.focusError("B"); // user focuses B
  revA.resolve({ ok: true, status: 200, data: makeError("A", { corrected: "A2_LATE" }), error: "" });
  await flushMicrotasks();

  assert.equal(h2.ctrl.getDebugState().pinnedFocusedError?.id, "B");
  assert.equal(h2.state.focusedErrorId, "B");
});

scenario("#112.2: Reopening beyond-cap inspected card revalidates via GET /cards/{id} and handles 404", async () => {
  let getCardCalls = 0;
  const h = createHarness({
    getCard: async (id) => {
      getCardCalls += 1;
      if (getCardCalls === 1) {
        return { ok: true, status: 200, data: makeCard(id, "1"), error: "" };
      }
      return { ok: false, status: 404, data: null, error: "Card deleted" };
    },
  });
  h.state.decks = [{ id: "1", name: "Deck 1", description: "" }];
  h.state.deckStats["1"] = {
    total: 1000,
    due: 10,
    mastered: 0,
    cards: [],
    dueIds: new Set(),
    cardsCapped: true,
    dueCapped: false,
    beyondCapCardIds: new Set(),
    lastFullRefreshApplySeq: 1,
  };

  // First open fetches beyond-cap card 1500
  await h.actions.inspectLinkedCard("1500");
  assert.equal(getCardCalls, 1);
  assert.equal(h.modals.length, 1);
  assert.ok(h.state.deckStats["1"].beyondCapCardIds.has("1500"));

  // Close modal and reopen -> must revalidate via GET /cards/1500, get 404, drop it, show toast
  h.modal.close();
  await h.actions.inspectLinkedCard("1500");
  assert.equal(getCardCalls, 2);
  assert.equal(h.modals.length, 1, "Must not reopen deleted beyond-cap card");
  assert.ok(!h.state.deckStats["1"].cards.some((c) => c.id === "1500"));
  assert.ok(h.toasts.some((t) => t.tone === "error"));
});

scenario("#114.1: Late discardError response never resurrects a deleted error", async () => {
  const discardDef = deferred();
  const h = createHarness({
    discardError: () => discardDef.promise,
    deleteError: async () => ({ ok: true, status: 204, data: null, error: "" }),
    listErrors: async () => ({ ok: true, status: 200, data: [], hasMore: false, error: "" }),
  });
  h.state.view = "errors";
  h.state.errors = [makeError("33")];

  const discardP = h.actions.discardError("33");
  h.actions.openDeleteErrorModal(h.state.errors[0]);
  const delBtn = h.modals[0].content.findAll((el) => el.classList.contains("btn-danger"))[0];
  delBtn.click();
  await flushMicrotasks();

  // Late discard response resolves
  discardDef.resolve({ ok: true, status: 200, data: makeError("33", { status: "discarded" }), error: "" });
  await discardP;

  assert.ok(!h.state.errors.some((e) => e.id === "33"), "Deleted error must not be resurrected by late discard");
});

scenario("#114.2: Demo mode isolation aborts in-flight real API lookups/mutations", async () => {
  const errDef = deferred();
  const cardDef = deferred();
  const h = createHarness({
    getError: () => errDef.promise,
    getCard: () => cardDef.promise,
  });

  const pErr = h.actions.focusError("777");
  const pCard = h.actions.inspectLinkedCard("888");

  // Switch to demo mode while both are in flight
  h.actions.setDemoMode(true, "demo");
  const demoErrCount = h.state.errors.length;

  errDef.resolve({ ok: true, status: 200, data: makeError("777"), error: "" });
  cardDef.resolve({ ok: true, status: 200, data: makeCard("888", "1"), error: "" });
  await Promise.all([pErr, pCard]);

  assert.equal(h.state.demoMode, true);
  assert.equal(h.state.errors.length, demoErrCount);
  assert.ok(!h.state.errors.some((e) => e.id === "777"), "Real API error must not leak into demo state");
  assert.equal(h.modals.length, 0, "Real API card lookup must not open modal in demo mode");
});

scenario("#114.3: 404 removal on capped due queue refreshes /decks/{id}/due instead of undercounting", async () => {
  let dueRefreshes = 0;
  const h = createHarness({
    getCard: async () => ({ ok: false, status: 404, data: null, error: "Not found" }),
    listDueCards: async () => {
      dueRefreshes += 1;
      // Still 1,000 due cards (capped)
      return {
        ok: true,
        status: 200,
        data: Array.from({ length: 1000 }, (_, i) => makeCard(String(i + 1), "1")),
        hasMore: true,
        error: "",
      };
    },
  });
  h.state.decks = [{ id: "1", name: "Big Deck", description: "" }];
  h.state.deckStats["1"] = {
    total: 1200,
    due: 1000,
    mastered: 0,
    cards: [makeCard("1500", "1", { due_date: "2026-12-06" })],
    dueIds: new Set(["1500"]),
    cardsCapped: true,
    dueCapped: true,
    beyondCapCardIds: new Set(["1500"]),
    lastFullRefreshApplySeq: 1,
  };

  await h.actions.inspectLinkedCard("1500");
  await flushMicrotasks();

  assert.equal(dueRefreshes, 1, "Should refresh /decks/1/due when dueCapped is true");
  assert.equal(h.state.deckStats["1"].due, 1000, "Capped due count must stay 1000, not 999");
});

scenario("#116.1: Delayed focusError never overwrites newer revalidatePinnedError result", async () => {
  const slowFocus = deferred();
  let getCalls = 0;
  const h = createHarness({
    getError: () => {
      getCalls += 1;
      if (getCalls === 1) return slowFocus.promise;
      return Promise.resolve({ ok: true, status: 200, data: makeError("1005", { corrected: "REVALIDATED_NEW" }), error: "" });
    },
  });

  const focusP = h.actions.focusError("1005");
  // Simulate a newer revalidatePinnedError applying for 1005 while focusError is still slow
  await h.ctrl.revalidatePinnedError("1005");
  assert.equal(h.state.errors.find((e) => e.id === "1005")?.corrected, "REVALIDATED_NEW");

  // Slow focusError resolves with older text
  slowFocus.resolve({ ok: true, status: 200, data: makeError("1005", { corrected: "OLDER_FOCUS" }), error: "" });
  await focusP;

  assert.equal(
    h.state.errors.find((e) => e.id === "1005")?.corrected,
    "REVALIDATED_NEW",
    "Older focusError must not overwrite newer revalidatePinnedError"
  );
});

scenario("#116.2: Late loadErrors() failure shows non-blocking banner without hiding focused error", async () => {
  const listDef = deferred();
  const h = createHarness({
    listErrors: () => listDef.promise,
    getError: async (id) => ({ ok: true, status: 200, data: makeError(id, { status: "approved" }), error: "" }),
  });

  // Pre-focus loadErrors() starts
  const loadP = h.actions.loadErrors();
  // User focuses error 42 via GET /errors/42
  await h.actions.focusError("42");
  // Now the earlier loadErrors() fails
  listDef.resolve({ ok: false, status: 503, data: null, error: "Backend busy (503)" });
  await loadP;

  assert.equal(h.state.errorsError, "Backend busy (503)");
  const tree = renderErrorsView({ state: h.state, actions: h.actions });
  const alerts = tree.findAll((el) => el.classList.contains("inline-error-box"));
  const focusedCards = tree.findAll((el) => el.classList.contains("error-card-focused"));
  assert.equal(alerts.length, 1, "Should show non-blocking error banner");
  assert.equal(focusedCards.length, 1, "Must NOT hide focused error behind full-screen retry panel");
});

scenario("#116.3: Moving cached beyond-cap due card between two loaded decks updates both due counts", async () => {
  let dueRefreshesB = 0;
  const h = createHarness({
    getCard: async () => ({
      ok: true,
      status: 200,
      data: makeCard("1500", "2", { due_date: "2026-12-06" }),
      error: "",
    }),
    listDueCards: async (deckId) => {
      if (deckId === "2") dueRefreshesB += 1;
      return { ok: true, status: 200, data: Array.from({ length: 1000 }, (_, i) => makeCard(i + 1, deckId)), hasMore: true, error: "" };
    },
  });
  h.state.decks = [
    { id: "1", name: "Deck A", description: "" },
    { id: "2", name: "Deck B", description: "" },
  ];
  h.state.deckStats["1"] = {
    total: 5,
    due: 3,
    mastered: 0,
    cards: [makeCard("1500", "1", { due_date: "2026-12-06" })],
    dueIds: new Set(["1500", "1", "2"]),
    cardsCapped: true,
    dueCapped: false,
    beyondCapCardIds: new Set(["1500"]),
    lastFullRefreshApplySeq: 0,
  };
  h.state.deckStats["2"] = {
    total: 1000,
    due: 1000,
    mastered: 0,
    cards: [],
    dueIds: new Set(),
    cardsCapped: true,
    dueCapped: true,
    beyondCapCardIds: new Set(),
    lastFullRefreshApplySeq: 0,
  };

  await h.actions.inspectLinkedCard("1500");
  await flushMicrotasks();

  assert.equal(h.state.deckStats["1"].due, 2, "Old uncapped deck due count should decrement");
  assert.ok(!h.state.deckStats["1"].dueIds.has("1500"));
  assert.equal(dueRefreshesB, 1, "New capped deck should refresh due count");
  assert.ok(h.state.deckStats["2"].cards.some((c) => c.id === "1500"));
});

scenario("#118: Uncapped dueIds reconciliation for beyond-cap cards (Scenario A reviewed & Scenario B 404)", async () => {
  // Scenario A: uncached beyond-cap card is in stats.dueIds, fetched with future due_date (!isDue)
  const hA = createHarness({
    getCard: async () => ({
      ok: true,
      status: 200,
      data: makeCard("2001", "1", { due_date: "2026-12-20" }),
      error: "",
    }),
  });
  hA.state.decks = [{ id: "1", name: "Deck 1", description: "" }];
  hA.state.deckStats["1"] = {
    total: 1000,
    due: 5,
    mastered: 0,
    cards: [],
    dueIds: new Set(["2001", "2", "3", "4", "5"]),
    cardsCapped: true,
    dueCapped: false,
    beyondCapCardIds: new Set(),
    lastFullRefreshApplySeq: 0,
  };
  await hA.actions.inspectLinkedCard("2001");
  assert.equal(hA.state.deckStats["1"].due, 4, "Scenario A: due must decrement when card was reviewed elsewhere");
  assert.ok(!hA.state.deckStats["1"].dueIds.has("2001"));

  // Scenario B: uncached beyond-cap card deleted elsewhere -> 404 (prevLoc === null)
  const hB = createHarness({
    getCard: async () => ({ ok: false, status: 404, data: null, error: "Not found" }),
  });
  hB.state.decks = [{ id: "1", name: "Deck 1", description: "" }];
  hB.state.deckStats["1"] = {
    total: 1000,
    due: 5,
    mastered: 0,
    cards: [],
    dueIds: new Set(["2002", "2", "3", "4", "5"]),
    cardsCapped: true,
    dueCapped: false,
    beyondCapCardIds: new Set(),
    lastFullRefreshApplySeq: 0,
  };
  await hB.actions.inspectLinkedCard("2002");
  assert.equal(hB.state.deckStats["1"].due, 4, "Scenario B: due must decrement on 404 even when prevLoc is null");
  assert.ok(!hB.state.deckStats["1"].dueIds.has("2002"));
});

scenario("#120.1: Complete reload deletion evidence persists across subsequent capped reload", async () => {
  const getDef = deferred();
  const h = createHarness({
    getError: () => getDef.promise,
  });

  // focusError starts at applySeqAtFetch = 0
  const focusP = h.actions.focusError("999");

  // 1) Complete (uncapped) reload applies omitting 999 -> deletion evidence!
  h.ctrl.applyErrorsList([makeError("1")], { capped: false });
  // 2) Subsequent capped reload applies (also without 999)
  h.ctrl.applyErrorsList([makeError("1"), makeError("2")], { capped: true });

  // 3) Delayed GET /errors/999 resolves
  getDef.resolve({ ok: true, status: 200, data: makeError("999"), error: "" });
  await focusP;

  assert.ok(!h.state.errors.some((e) => e.id === "999"), "Must not restore deleted error after complete reload evidence");
  assert.equal(h.state.focusedErrorId, "");
  assert.equal(h.ctrl.getDebugState().pinnedFocusedError, null);
});

scenario("#120.2: Uncapped cardsCapped===false omission treats card as deleted; failed list never sets cardsCapped=false", async () => {
  // Part A: Uncapped fresh list omits card -> treat as deleted
  const h = createHarness({
    getCard: async () => ({ ok: true, status: 200, data: makeCard("700", "99"), error: "" }),
    getDeck: async () => ({ ok: true, status: 200, data: { id: "99", name: "Deck 99", description: "" }, error: "" }),
    listDueCards: async () => ({ ok: true, status: 200, data: [], hasMore: false, error: "" }),
    listCards: async () => ({ ok: true, status: 200, data: [makeCard("701", "99")], hasMore: false, error: "" }),
  });

  await h.actions.inspectLinkedCard("700");
  assert.ok(!h.state.deckStats["99"].cards.some((c) => c.id === "700"), "Must not insert stale omitted card");
  assert.equal(h.modals.length, 0);
  assert.ok(h.toasts.some((t) => t.tone === "error"));

  // Part B: Failed card-list request must NEVER produce cardsCapped === false
  const h2 = createHarness({
    listDueCards: async () => ({ ok: true, status: 200, data: [], hasMore: false, error: "" }),
    listCards: async () => ({ ok: false, status: 500, data: [], hasMore: false, error: "DB error" }),
  });
  h2.state.decks = [{ id: "1", name: "Deck 1", description: "" }];
  await h2.ctrl.refreshDeckStats(h2.state.decks);
  assert.notEqual(
    h2.state.deckStats["1"].cardsCapped,
    false,
    "Failed listCards must never produce cardsCapped === false"
  );
});

scenario("#122.1: Delayed getCard vs cross-deck move omission opens new deck instead of reporting deleted", async () => {
  const getCardDef = deferred();
  const h = createHarness({
    getCard: () => getCardDef.promise,
    listDueCards: async (deckId) => ({
      ok: true,
      status: 200,
      data: deckId === "2" ? [makeCard("55", "2")] : [],
      hasMore: false,
      error: "",
    }),
    listCards: async (deckId) => ({
      ok: true,
      status: 200,
      data: deckId === "2" ? [makeCard("55", "2")] : [],
      hasMore: false,
      error: "",
    }),
  });
  h.state.decks = [
    { id: "1", name: "Deck A", description: "" },
    { id: "2", name: "Deck B", description: "" },
  ];
  h.state.deckStats["1"] = {
    total: 0,
    due: 0,
    mastered: 0,
    cards: [],
    dueIds: new Set(),
    cardsCapped: false,
    dueCapped: false,
    beyondCapCardIds: new Set(),
    lastFullRefreshApplySeq: 0,
  };

  // Start getCard while card is still moving from deck 1 to deck 2
  const inspectP = h.actions.inspectLinkedCard("55");

  // Newer refreshDeckStats places card 55 in deck 2 (and uncapped deck 1 omits it)
  await h.ctrl.refreshDeckStats(h.state.decks);

  // Delayed getCard resolves with stale deck_id = "1"
  getCardDef.resolve({ ok: true, status: 200, data: makeCard("55", "1"), error: "" });
  await inspectP;

  assert.ok(h.state.deckStats["2"].cards.some((c) => c.id === "55"), "Live card must remain in Deck B");
  assert.equal(h.modals.length, 1);
  assert.equal(h.modals[0].title, "Deck B", "Should open Deck B instead of reporting deleted");
  assert.equal(h.toasts.filter((t) => t.tone === "error").length, 0);
});

scenario("#122.2: Mobile column syncs immediately on error approval even if board reload fails", async () => {
  const h = createHarness({
    approveError: async (id) => ({
      ok: true,
      status: 201,
      data: {
        error: makeError(id, { status: "approved", card_id: "300" }),
        card: makeCard("300", "1", { error_id: id }),
      },
      error: "",
    }),
    listErrors: async () => ({ ok: false, status: 500, data: null, error: "Reload failed" }),
  });
  h.state.view = "errors";
  h.state.decks = [{ id: "1", name: "Deck 1", description: "" }];
  h.state.selectedDeckId = "1";
  h.state.errors = [makeError("12", { status: "draft" })];
  h.state.focusedErrorId = "12";
  h.state.highlightedErrorId = "12";
  h.state.errorsMobileCol = "draft";

  // Open approve modal and trigger form submit directly
  h.actions.openApproveErrorModal(h.state.errors[0]);
  const form = h.modals[0].content;
  for (const fn of form.listeners.get("submit") || []) {
    await fn({ preventDefault: () => {} });
  }
  await flushMicrotasks();

  assert.equal(h.state.errorsMobileCol, "approved", "errorsMobileCol must sync immediately even if reload fails");
  assert.equal(h.state.errors.find((e) => e.id === "12")?.status, "approved");
});

scenario("#124.1: Delayed card lookup checks sequence guard BEFORE cache write and respects newer refreshDeckStats", async () => {
  // Part A: Superseded lookup #1 resolves AFTER lookup #2 got 404 and removed the card
  const firstGet = deferred();
  const secondGet = deferred();
  let calls = 0;
  const h = createHarness({
    getCard: () => {
      calls += 1;
      return calls === 1 ? firstGet.promise : secondGet.promise;
    },
  });
  h.state.decks = [{ id: "1", name: "Deck 1", description: "" }];
  h.state.deckStats["1"] = {
    total: 1001,
    due: 1,
    mastered: 0,
    cards: [makeCard("999", "1")],
    dueIds: new Set(["999"]),
    cardsCapped: true,
    dueCapped: false,
    beyondCapCardIds: new Set(["999"]),
    lastFullRefreshApplySeq: 1,
  };

  const p1 = h.actions.inspectLinkedCard("999");
  const p2 = h.actions.inspectLinkedCard("999");

  secondGet.resolve({ ok: false, status: 404, data: null, error: "Deleted" });
  await p2;
  assert.ok(!h.state.deckStats["1"].cards.some((c) => c.id === "999"));

  // Superseded lookup #1 resolves with stale card -> MUST NOT re-cache it!
  firstGet.resolve({ ok: true, status: 200, data: makeCard("999", "1"), error: "" });
  await p1;
  assert.ok(!h.state.deckStats["1"].cards.some((c) => c.id === "999"), "Superseded getCard must never write cache");

  // Part B: Delayed getCard never overwrites newer refreshDeckStats card/due state
  const slowGet = deferred();
  const h2 = createHarness({
    getCard: () => slowGet.promise,
    listCards: async () => ({
      ok: true,
      status: 200,
      data: [makeCard("50", "1", { front: "UPDATED_BY_REFRESH", due_date: "2026-12-30" })],
      hasMore: false,
      error: "",
    }),
    listDueCards: async () => ({ ok: true, status: 200, data: [], hasMore: false, error: "" }),
  });
  h2.state.decks = [{ id: "1", name: "Deck 1", description: "" }];
  const pSlow = h2.actions.inspectLinkedCard("50");
  await h2.ctrl.refreshDeckStats(h2.state.decks);
  slowGet.resolve({
    ok: true,
    status: 200,
    data: makeCard("50", "1", { front: "STALE_GET_CARD", due_date: "2026-12-06" }),
    error: "",
  });
  await pSlow;

  assert.equal(h2.state.deckStats["1"].cards[0].front, "UPDATED_BY_REFRESH");
  assert.equal(h2.state.deckStats["1"].due, 0);
});

scenario("#124.2: Delayed lookup never moves card back into a capped old deck A after refresh placed it in deck B", async () => {
  const slowGet = deferred();
  const h = createHarness({
    getCard: () => slowGet.promise,
    listCards: async (deckId) => {
      if (deckId === "A") {
        // Deck A is CAPPED (hasMore: true) and omits card 88
        return { ok: true, status: 200, data: [makeCard("1", "A")], hasMore: true, error: "" };
      }
      return { ok: true, status: 200, data: [makeCard("88", "B")], hasMore: false, error: "" };
    },
    listDueCards: async (deckId) => ({
      ok: true,
      status: 200,
      data: deckId === "B" ? [makeCard("88", "B")] : [],
      hasMore: false,
      error: "",
    }),
  });
  h.state.decks = [
    { id: "A", name: "Capped Deck A", description: "" },
    { id: "B", name: "Target Deck B", description: "" },
  ];
  h.state.deckStats["A"] = {
    total: 1000,
    due: 0,
    mastered: 0,
    cards: [],
    dueIds: new Set(),
    cardsCapped: true,
    dueCapped: false,
    beyondCapCardIds: new Set(),
    lastFullRefreshApplySeq: 0,
  };

  const inspectP = h.actions.inspectLinkedCard("88");
  // Newer refreshDeckStats puts card 88 in Deck B while Deck A remains capped
  await h.ctrl.refreshDeckStats(h.state.decks);
  assert.equal(h.state.deckStats["A"].cardsCapped, true);
  assert.ok(h.state.deckStats["B"].cards.some((c) => c.id === "88"));

  // Delayed getCard resolves with old deck_id = "A"
  slowGet.resolve({ ok: true, status: 200, data: makeCard("88", "A"), error: "" });
  await inspectP;

  assert.ok(h.state.deckStats["B"].cards.some((c) => c.id === "88"), "Card must stay in fresher Deck B");
  assert.ok(!h.state.deckStats["A"].cards.some((c) => c.id === "88"), "Card must NOT move back to capped Deck A");
  assert.equal(h.modals[0].title, "Target Deck B");
});

scenario("#124.3: Delayed refreshDeckDueCount never overwrites newer full refreshDeckStats", async () => {
  const slowDue = deferred();
  let dueCalls = 0;
  const h = createHarness({
    listDueCards: () => {
      dueCalls += 1;
      if (dueCalls === 1) return slowDue.promise;
      // Newer full refresh says 1 due card (card "2")
      return Promise.resolve({
        ok: true,
        status: 200,
        data: [makeCard("2", "1")],
        hasMore: false,
        error: "",
      });
    },
    listCards: async () => ({
      ok: true,
      status: 200,
      data: [makeCard("2", "1")],
      hasMore: false,
      error: "",
    }),
  });
  h.state.decks = [{ id: "1", name: "Deck 1", description: "" }];
  h.state.deckStats["1"] = {
    total: 2,
    due: 2,
    mastered: 0,
    cards: [makeCard("1", "1"), makeCard("2", "1")],
    dueIds: new Set(["1", "2"]),
    cardsCapped: false,
    dueCapped: false,
    beyondCapCardIds: new Set(),
    lastFullRefreshApplySeq: 0,
  };

  // Start slow due-only refresh
  const dueP = h.ctrl.refreshDeckDueCount("1");
  // Newer full refresh completes first
  await h.ctrl.refreshDeckStats(h.state.decks);
  assert.equal(h.state.deckStats["1"].due, 1);
  assert.deepEqual([...h.state.deckStats["1"].dueIds], ["2"]);

  // Delayed due-only refresh resolves with stale due list (["1", "2"])
  slowDue.resolve({
    ok: true,
    status: 200,
    data: [makeCard("1", "1"), makeCard("2", "1")],
    hasMore: false,
    error: "",
  });
  await dueP;

  assert.equal(h.state.deckStats["1"].due, 1, "Delayed due refresh must not overwrite newer full refresh");
  assert.deepEqual([...h.state.deckStats["1"].dueIds], ["2"]);
});

scenario("#125.1: Delayed beyond-cap link-back deck load never overwrites fresher full refreshDeckStats", async () => {
  const slowLinkbackCards = deferred();
  const slowLinkbackDue = deferred();
  let listCardsCalls = 0;
  let listDueCalls = 0;

  const h = createHarness({
    getCard: async () => ({
      ok: true,
      status: 200,
      data: makeCard("500", "1005", { front: "OLD_CARD_TEXT", due_date: "2026-12-06" }),
      error: "",
    }),
    getDeck: async (id) => ({
      ok: true,
      status: 200,
      data: { id: String(id), name: "Beyond-Cap Deck 1005", description: "" },
      error: "",
    }),
    listCards: (deckId) => {
      listCardsCalls += 1;
      if (listCardsCalls === 1) return slowLinkbackCards.promise;
      // Newer full refreshDeckStats returns fresher card text
      return Promise.resolve({
        ok: true,
        status: 200,
        data: [makeCard("500", deckId, { front: "FRESH_FROM_REFRESH", due_date: "2026-12-30" })],
        hasMore: false,
        error: "",
      });
    },
    listDueCards: () => {
      listDueCalls += 1;
      if (listDueCalls === 1) return slowLinkbackDue.promise;
      return Promise.resolve({ ok: true, status: 200, data: [], hasMore: false, error: "" });
    },
  });

  // Deck 1005 is NOT in state.decks initially (beyond pagination cap)
  const inspectP = h.actions.inspectLinkedCard("500");
  await flushMicrotasks();

  // Deck 1005 must NOT be registered in state.decks while link-back listCards/listDueCards is still pending (#126)
  assert.ok(!h.state.decks.some((d) => d.id === "1005"));

  // A fresher full refreshDeckStats runs for deck 1005 (e.g., via concurrent refreshAll) and finishes first
  h.state.decks = [{ id: "1005", name: "Beyond-Cap Deck 1005", description: "" }];
  await h.ctrl.refreshDeckStats(h.state.decks);
  assert.equal(h.state.deckStats["1005"].cards[0].front, "FRESH_FROM_REFRESH");
  assert.equal(h.state.deckStats["1005"].due, 0);

  // Now the delayed link-back deck load resolves with stale card text & due list
  slowLinkbackDue.resolve({
    ok: true,
    status: 200,
    data: [makeCard("500", "1005", { front: "OLD_CARD_TEXT", due_date: "2026-12-06" })],
    hasMore: false,
    error: "",
  });
  slowLinkbackCards.resolve({
    ok: true,
    status: 200,
    data: [makeCard("500", "1005", { front: "OLD_CARD_TEXT", due_date: "2026-12-06" })],
    hasMore: false,
    error: "",
  });
  await inspectP;

  assert.equal(
    h.state.deckStats["1005"].cards[0].front,
    "FRESH_FROM_REFRESH",
    "Delayed link-back deck load must NOT overwrite fresher deckStats"
  );
  assert.equal(h.state.deckStats["1005"].due, 0, "Fresher due count must be preserved");
  assert.equal(h.modals[0]?.title, "Beyond-Cap Deck 1005");
});

scenario("#125.2: Older full refreshDeckStats never undoes a newer refreshDeckDueCount correction", async () => {
  const slowCards = deferred();
  let dueCalls = 0;

  const h = createHarness({
    listDueCards: () => {
      dueCalls += 1;
      if (dueCalls === 1) {
        // Older full refresh's due list resolves immediately with stale [1, 2]
        return Promise.resolve({
          ok: true,
          status: 200,
          data: [makeCard("1", "1"), makeCard("2", "1")],
          hasMore: false,
          error: "",
        });
      }
      // Newer refreshDeckDueCount returns corrected [2] (card 1 was removed/reviewed)
      return Promise.resolve({
        ok: true,
        status: 200,
        data: [makeCard("2", "1")],
        hasMore: false,
        error: "",
      });
    },
    listCards: () => slowCards.promise,
  });

  h.state.decks = [{ id: "1", name: "Deck 1", description: "" }];
  h.state.deckStats["1"] = {
    total: 2,
    due: 2,
    mastered: 0,
    cards: [makeCard("1", "1"), makeCard("2", "1")],
    dueIds: new Set(["1", "2"]),
    cardsCapped: false,
    dueCapped: false,
    beyondCapCardIds: new Set(),
    lastFullRefreshApplySeq: 0,
  };

  // Start full refresh (due resolves immediately, listCards stays pending)
  const fullP = h.ctrl.refreshDeckStats(h.state.decks);
  await flushMicrotasks();

  // Newer due-only refresh completes while full refresh is still awaiting listCards
  await h.ctrl.refreshDeckDueCount("1");
  assert.equal(h.state.deckStats["1"].due, 1);
  assert.deepEqual([...h.state.deckStats["1"].dueIds], ["2"]);

  // Now older full refresh's listCards finishes
  slowCards.resolve({
    ok: true,
    status: 200,
    data: [makeCard("1", "1"), makeCard("2", "1")],
    hasMore: false,
    error: "",
  });
  await fullP;

  assert.equal(
    h.state.deckStats["1"].due,
    1,
    "Older full refresh must NOT restore stale due count over newer refreshDeckDueCount"
  );
  assert.deepEqual([...h.state.deckStats["1"].dueIds], ["2"]);
});

scenario("#125.3: Capped board reloads never leave a valid focused error missing (cached & uncached)", async () => {
  // Case A: Focusing a cached error pins it so an in-flight capped reload omitting it preserves the row
  const reloadDef = deferred();
  const hA = createHarness({
    listErrors: () => reloadDef.promise,
    getError: async (id) => ({
      ok: true,
      status: 200,
      data: makeError(id, { status: "approved", corrected: "REVALIDATED_17" }),
      error: "",
    }),
  });
  hA.state.view = "errors";
  hA.state.errors = [
    makeError("1", { status: "draft" }),
    makeError("17", { status: "approved", corrected: "CACHED_17" }),
  ];

  const loadP = hA.actions.loadErrors();
  const seqBeforeFocus = hA.ctrl.getDebugState().errorsRequestSeq;

  // Focus cached error 17 while capped reload is in flight (#92: must NOT bump errorsRequestSeq)
  await hA.actions.focusError("17");
  assert.equal(hA.ctrl.getDebugState().errorsRequestSeq, seqBeforeFocus);

  // In-flight capped reload resolves omitting error 17
  reloadDef.resolve({
    ok: true,
    status: 200,
    data: [makeError("1", { status: "draft" })],
    hasMore: true,
    error: "",
  });
  await loadP;
  await flushMicrotasks();

  assert.equal(hA.state.focusedErrorId, "17");
  assert.ok(
    hA.state.errors.some((e) => e.id === "17"),
    "Case A: Cached focused error 17 must remain on the board after capped reload"
  );
  assert.equal(hA.state.errors.find((e) => e.id === "17")?.corrected, "REVALIDATED_17");

  // Complete (uncapped) reload omitting 17 must still clear focus and never resurrect it (#94/#120.1)
  hA.ctrl.applyErrorsList([makeError("1")], { capped: false });
  assert.equal(hA.state.focusedErrorId, "");
  assert.ok(!hA.state.errors.some((e) => e.id === "17"));

  // Case B: Focusing an uncached error survives TWO capped reloads during its two lookups
  const lookup1 = deferred();
  const lookup2 = deferred();
  let getCalls = 0;
  const hB = createHarness({
    getError: (id) => {
      getCalls += 1;
      if (getCalls === 1) return lookup1.promise;
      if (getCalls === 2) return lookup2.promise;
      return Promise.resolve({
        ok: true,
        status: 200,
        data: makeError(id, { status: "approved", corrected: "REVALIDATED_V3" }),
        error: "",
      });
    },
  });
  hB.state.view = "errors";
  hB.state.errors = [makeError("1")];

  const focusP = hB.actions.focusError("17");
  // Capped reload #1 lands during lookup #1
  hB.ctrl.applyErrorsList([makeError("1"), makeError("2")], { capped: true });
  lookup1.resolve({
    ok: true,
    status: 200,
    data: makeError("17", { status: "approved", corrected: "V1" }),
    error: "",
  });
  await flushMicrotasks();

  // Capped reload #2 lands during lookup #2
  hB.ctrl.applyErrorsList([makeError("1"), makeError("3")], { capped: true });
  lookup2.resolve({
    ok: true,
    status: 200,
    data: makeError("17", { status: "approved", corrected: "V2" }),
    error: "",
  });
  await focusP;
  await flushMicrotasks();

  assert.equal(hB.state.focusedErrorId, "17");
  assert.ok(
    hB.state.errors.some((e) => e.id === "17"),
    "Case B: Uncached focused error 17 must remain on the board after two capped reloads"
  );
  assert.equal(hB.state.errors.find((e) => e.id === "17")?.corrected, "REVALIDATED_V3");
  assert.equal(hB.ctrl.getDebugState().pinnedFocusedError?.id, "17");
});

scenario("#126.1: Navigating away during beyond-cap deck lookup never leaves deck registered without full stats", async () => {
  const firstCards = deferred();
  const firstDue = deferred();
  let getDeckCalls = 0;
  let listCardsCalls = 0;
  let listDueCalls = 0;

  const fullCards = [
    makeCard("601", "1006", { due_date: "2026-12-06" }),
    makeCard("602", "1006", { due_date: "2026-12-06" }),
    makeCard("603", "1006", { due_date: "2026-12-30" }),
  ];
  const fullDue = [fullCards[0], fullCards[1]];

  const h = createHarness({
    getCard: async () => ({
      ok: true,
      status: 200,
      data: fullCards[0],
      error: "",
    }),
    getDeck: async (id) => {
      getDeckCalls += 1;
      return {
        ok: true,
        status: 200,
        data: { id: String(id), name: "Beyond-Cap Deck 1006", description: "" },
        error: "",
      };
    },
    listCards: () => {
      listCardsCalls += 1;
      if (listCardsCalls === 1) return firstCards.promise;
      return Promise.resolve({
        ok: true,
        status: 200,
        data: fullCards,
        hasMore: false,
        error: "",
      });
    },
    listDueCards: () => {
      listDueCalls += 1;
      if (listDueCalls === 1) return firstDue.promise;
      return Promise.resolve({
        ok: true,
        status: 200,
        data: fullDue,
        hasMore: false,
        error: "",
      });
    },
  });

  h.state.view = "errors";

  // Start beyond-cap card lookup; getCard and getDeck resolve, listCards/listDueCards stay pending
  const inspect1 = h.actions.inspectLinkedCard("601");
  await flushMicrotasks();

  assert.equal(getDeckCalls, 1);
  assert.equal(listCardsCalls, 1);
  assert.equal(listDueCalls, 1);
  assert.ok(
    !h.state.decks.some((d) => d.id === "1006"),
    "Deck must NOT be registered in state.decks before card/due lists complete"
  );
  assert.equal(h.state.deckStats["1006"], undefined);

  // User navigates away while card/due lists are still in flight
  h.actions.navigate("dashboard");
  firstDue.resolve({ ok: true, status: 200, data: fullDue, hasMore: false, error: "" });
  firstCards.resolve({ ok: true, status: 200, data: fullCards, hasMore: false, error: "" });
  await inspect1;

  assert.equal(h.modals.length, 0, "Stale inspector must not open after navigating away");
  assert.ok(
    !h.state.decks.some((d) => d.id === "1006"),
    "Aborted beyond-cap lookup must not leave deck registered in state.decks"
  );
  assert.equal(h.state.deckStats["1006"], undefined);

  // User returns to errors and clicks the link again -> fetches full stats cleanly (3 cards, 2 due)
  h.state.view = "errors";
  await h.actions.inspectLinkedCard("601");

  assert.equal(getDeckCalls, 2);
  assert.equal(listCardsCalls, 2);
  assert.equal(listDueCalls, 2);
  assert.ok(h.state.decks.some((d) => d.id === "1006"));
  assert.equal(h.state.deckStats["1006"].total, 3, "Reopened inspector must have all 3 cards");
  assert.equal(h.state.deckStats["1006"].due, 2, "Reopened inspector must have 2 due cards");
  assert.equal(h.state.deckStats["1006"].hasFullStats, true);
  assert.equal(h.modals.length, 1);
  assert.equal(h.modals[0].title, "Beyond-Cap Deck 1006");
});

scenario("#126.2: Pending revalidatePinnedError never overwrites a successful discardError or reverts mobile column", async () => {
  const slowRevalidate = deferred();

  const h = createHarness({
    getError: () => slowRevalidate.promise,
    discardError: async (id) => ({
      ok: true,
      status: 200,
      data: makeError(id, { status: "discarded", corrected: "DISCARDED_ROW" }),
      error: "",
    }),
    listErrors: async () => ({
      ok: false,
      status: 500,
      data: [],
      hasMore: false,
      error: "Error 500: board reload failed",
    }),
  });

  h.state.view = "errors";
  h.state.errors = [
    makeError("1", { status: "draft" }),
    makeError("42", { status: "draft", corrected: "DRAFT_ROW" }),
  ];

  // Focus error 42 (draft)
  await h.actions.focusError("42");
  assert.equal(h.state.focusedErrorId, "42");
  assert.equal(h.state.errorsMobileCol, "draft");

  // Capped board reload omits 42 -> preserves 42 and starts revalidatePinnedError("42")
  h.ctrl.applyErrorsList([makeError("1", { status: "draft" })], { capped: true });
  await flushMicrotasks();

  // While revalidatePinnedError is in flight, discardError succeeds and its follow-up loadErrors() fails
  await h.actions.discardError("42");
  assert.equal(h.state.errors.find((e) => e.id === "42")?.status, "discarded");
  assert.equal(h.state.errorsMobileCol, "discarded");
  assert.equal(h.ctrl.getDebugState().pinnedFocusedError?.status, "discarded");

  // Now the older revalidatePinnedError GET resolves with stale "draft"
  slowRevalidate.resolve({
    ok: true,
    status: 200,
    data: makeError("42", { status: "draft", corrected: "STALE_DRAFT_FROM_REVALIDATE" }),
    error: "",
  });
  await flushMicrotasks();

  assert.equal(
    h.state.errors.find((e) => e.id === "42")?.status,
    "discarded",
    "Stale revalidatePinnedError must NOT move discarded error back to draft"
  );
  assert.equal(
    h.state.errors.find((e) => e.id === "42")?.corrected,
    "DISCARDED_ROW",
    "Stale revalidatePinnedError must NOT overwrite discarded error text"
  );
  assert.equal(
    h.state.errorsMobileCol,
    "discarded",
    "Stale revalidatePinnedError must NOT revert state.errorsMobileCol to draft"
  );
  assert.equal(h.ctrl.getDebugState().pinnedFocusedError?.status, "discarded");
});

scenario("#127.1: Delayed discardError never resurrects an error omitted by a complete reload", async () => {
  const slowDiscard = deferred();
  const h = createHarness({
    discardError: () => slowDiscard.promise,
    listErrors: async () => ({
      ok: true,
      status: 200,
      data: [makeError("1", { status: "draft" })],
      hasMore: false,
      error: "",
    }),
  });

  h.state.view = "errors";
  h.state.errors = [
    makeError("1", { status: "draft" }),
    makeError("42", { status: "draft", corrected: "TO_BE_DELETED_ELSEWHERE" }),
  ];

  // Focus error 42
  await h.actions.focusError("42");
  assert.equal(h.state.focusedErrorId, "42");

  // Start discardError("42") whose response is delayed
  const discardP = h.actions.discardError("42");

  // Another session deletes 42 and a complete (!hasMore) reload lands omitting 42
  h.ctrl.applyErrorsList([makeError("1", { status: "draft" })], { capped: false });
  assert.equal(h.state.focusedErrorId, "");
  assert.ok(!h.state.errors.some((e) => e.id === "42"));
  assert.ok(
    h.ctrl.getDebugState().deletedErrorIds.has("42"),
    "Complete reload omitting previously known error 42 must record it in deletedErrorIds"
  );

  // Delayed discardError resolves successfully with discarded row
  slowDiscard.resolve({
    ok: true,
    status: 200,
    data: makeError("42", { status: "discarded", corrected: "RESURRECTED_DISCARD" }),
    error: "",
  });
  await discardP;

  assert.ok(
    !h.state.errors.some((e) => e.id === "42"),
    "Delayed discardError must NOT reinsert error 42 after complete reload omitted it"
  );
  assert.equal(h.state.focusedErrorId, "");
  assert.equal(
    h.ctrl.upsertErrorInState(makeError("42", { status: "discarded" })),
    false,
    "upsertErrorInState must reject error ID omitted by complete reload"
  );
});

scenario("#127.2: Fresher Deck B wins over stale Deck A when both caches briefly contain a moved card", async () => {
  const slowGetCard = deferred();
  const slowDeckACards = deferred();
  const slowDeckADue = deferred();

  const h = createHarness({
    getCard: () => slowGetCard.promise,
    listCards: (deckId) => {
      if (deckId === "A") return slowDeckACards.promise;
      return Promise.resolve({
        ok: true,
        status: 200,
        data: [makeCard("77", "B", { front: "MOVED_TO_B" })],
        hasMore: false,
        error: "",
      });
    },
    listDueCards: (deckId) => {
      if (deckId === "A") return slowDeckADue.promise;
      return Promise.resolve({
        ok: true,
        status: 200,
        data: [makeCard("77", "B", { front: "MOVED_TO_B" })],
        hasMore: false,
        error: "",
      });
    },
  });

  // Deck A is FIRST in state.decks and state.deckStats insertion order
  h.state.decks = [
    { id: "A", name: "Old Deck A", description: "" },
    { id: "B", name: "New Deck B", description: "" },
  ];
  h.state.deckStats["A"] = {
    total: 1001,
    due: 1,
    mastered: 0,
    cards: [makeCard("77", "A", { front: "STALE_IN_A" })],
    dueIds: new Set(["77"]),
    cardsCapped: true,
    dueCapped: false,
    beyondCapCardIds: new Set(["77"]),
    lastFullRefreshApplySeq: 0,
    hasFullStats: true,
  };
  h.state.deckStats["B"] = {
    total: 0,
    due: 0,
    mastered: 0,
    cards: [],
    dueIds: new Set(),
    cardsCapped: false,
    dueCapped: false,
    beyondCapCardIds: new Set(),
    lastFullRefreshApplySeq: 0,
    hasFullStats: true,
  };

  // Start link-back lookup for beyond-cap card 77
  const inspectP = h.actions.inspectLinkedCard("77");

  // Concurrent refreshDeckStats: Deck B lands FIRST while Deck A is still pending
  const refreshP = h.ctrl.refreshDeckStats(h.state.decks);
  await flushMicrotasks();

  // Both Deck A (stale, seq 0) and Deck B (fresh, seq 1) currently contain card 77
  assert.ok(h.state.deckStats["A"].cards.some((c) => c.id === "77"));
  assert.ok(h.state.deckStats["B"].cards.some((c) => c.id === "77"));

  // Delayed getCard resolves with stale deck_id = "A"
  slowGetCard.resolve({
    ok: true,
    status: 200,
    data: makeCard("77", "A", { front: "STALE_GET_CARD" }),
    error: "",
  });
  await inspectP;

  assert.equal(h.modals.length, 1);
  assert.equal(
    h.modals[0].title,
    "New Deck B",
    "Cross-deck check must pick fresher Deck B over stale Deck A regardless of cache key order"
  );

  // Cleanly finish pending Deck A refresh
  slowDeckADue.resolve({ ok: true, status: 200, data: [], hasMore: false, error: "" });
  slowDeckACards.resolve({ ok: true, status: 200, data: [], hasMore: true, error: "" });
  await refreshP;
});

scenario("#127.3: Older full refreshDeckStats never undoes a 404 uncapped due-count correction", async () => {
  const slowCards = deferred();
  const h = createHarness({
    getCard: async () => ({ ok: false, status: 404, data: null, error: "Card deleted" }),
    listDueCards: async () => ({
      ok: true,
      status: 200,
      data: [makeCard("10", "1"), makeCard("20", "1")],
      hasMore: false,
      error: "",
    }),
    listCards: () => slowCards.promise,
  });

  h.state.decks = [{ id: "1", name: "Deck 1", description: "" }];
  h.state.deckStats["1"] = {
    total: 2,
    due: 2,
    mastered: 0,
    cards: [makeCard("10", "1"), makeCard("20", "1")],
    dueIds: new Set(["10", "20"]),
    cardsCapped: false,
    dueCapped: false,
    beyondCapCardIds: new Set(["10"]),
    lastFullRefreshApplySeq: 0,
    hasFullStats: true,
  };

  // Start full refresh (due list resolves immediately with stale [10, 20], listCards stays pending)
  const fullP = h.ctrl.refreshDeckStats(h.state.decks);
  await flushMicrotasks();

  // While full refresh is pending, linked-card lookup gets 404 and updates uncapped dueIds/due locally
  await h.actions.inspectLinkedCard("10");
  assert.equal(h.state.deckStats["1"].due, 1);
  assert.deepEqual([...h.state.deckStats["1"].dueIds], ["20"]);

  // Now older full refresh completes
  slowCards.resolve({
    ok: true,
    status: 200,
    data: [makeCard("20", "1")],
    hasMore: false,
    error: "",
  });
  await fullP;

  assert.equal(
    h.state.deckStats["1"].due,
    1,
    "Older full refresh must NOT restore deleted card's due count on uncapped deck"
  );
  assert.deepEqual(
    [...h.state.deckStats["1"].dueIds],
    ["20"],
    "Older full refresh must NOT restore deleted card into dueIds"
  );
});

scenario("#127.4: Beyond-cap deck is NOT registered and inspector does NOT open when listCards or listDueCards fails", async () => {
  // Case A: listCards fails while listDueCards succeeds
  const hA = createHarness({
    getCard: async () => ({
      ok: true,
      status: 200,
      data: makeCard("701", "1007"),
      error: "",
    }),
    getDeck: async (id) => ({
      ok: true,
      status: 200,
      data: { id: String(id), name: "Beyond-Cap Deck 1007", description: "" },
      error: "",
    }),
    listCards: async () => ({ ok: false, status: 500, data: null, hasMore: false, error: "Cards load failed" }),
    listDueCards: async () => ({ ok: true, status: 200, data: [makeCard("701", "1007")], hasMore: false, error: "" }),
  });

  await hA.actions.inspectLinkedCard("701");

  assert.ok(
    !hA.state.decks.some((d) => d.id === "1007"),
    "Case A: Beyond-cap deck must NOT be appended to state.decks when listCards fails"
  );
  assert.equal(
    hA.state.deckStats["1007"],
    undefined,
    "Case A: Partial deckStats must NOT be published when listCards fails"
  );
  assert.equal(hA.modals.length, 0, "Case A: Misleading 1-card inspector must NOT open");
  assert.ok(hA.toasts.some((t) => t.tone === "error"), "Case A: Error toast must be shown");

  // Case B: listDueCards fails while listCards succeeds
  const hB = createHarness({
    getCard: async () => ({
      ok: true,
      status: 200,
      data: makeCard("801", "1008"),
      error: "",
    }),
    getDeck: async (id) => ({
      ok: true,
      status: 200,
      data: { id: String(id), name: "Beyond-Cap Deck 1008", description: "" },
      error: "",
    }),
    listCards: async () => ({
      ok: true,
      status: 200,
      data: [makeCard("801", "1008"), makeCard("802", "1008")],
      hasMore: false,
      error: "",
    }),
    listDueCards: async () => ({ ok: false, status: 500, data: null, hasMore: false, error: "Due load failed" }),
  });

  await hB.actions.inspectLinkedCard("801");

  assert.ok(
    !hB.state.decks.some((d) => d.id === "1008"),
    "Case B: Beyond-cap deck must NOT be appended to state.decks when listDueCards fails"
  );
  assert.equal(
    hB.state.deckStats["1008"],
    undefined,
    "Case B: Partial deckStats must NOT be published when listDueCards fails"
  );
  assert.equal(hB.modals.length, 0, "Case B: Inspector must NOT open when listDueCards fails");
  assert.ok(hB.toasts.some((t) => t.tone === "error"), "Case B: Error toast must be shown");
});

/* ==========================================================================
   Runner
   ========================================================================== */

let passed = 0;
let failed = 0;

for (const s of scenarios) {
  try {
    await s.fn();
    passed += 1;
    console.log(`PASS: ${s.name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL: ${s.name}`);
    console.error(err);
  }
}

console.log(`\n${passed}/${scenarios.length} link-back scenarios passed.`);
if (failed > 0) {
  process.exit(1);
}
