import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_JS = path.resolve(__dirname, "..", "app", "static", "ui", "app.js");

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 60) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function jsonResponse(data, status = 200) {
  const raw = status === 204 ? "" : JSON.stringify(data);
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return raw;
    },
  };
}

class BaseNode {}

class FakeClassList {
  constructor(el) {
    this.el = el;
    this.set = new Set();
  }
  syncFrom(str) {
    this.set = new Set(String(str || "").split(/\s+/).filter(Boolean));
  }
  add(...cls) {
    for (const c of cls) if (c) this.set.add(c);
    this.el._className = Array.from(this.set).join(" ");
  }
  remove(...cls) {
    for (const c of cls) this.set.delete(c);
    this.el._className = Array.from(this.set).join(" ");
  }
  contains(c) {
    return this.set.has(c);
  }
  toggle(c, force) {
    if (force === undefined) {
      if (this.set.has(c)) this.set.delete(c);
      else this.set.add(c);
    } else if (force) {
      this.set.add(c);
    } else {
      this.set.delete(c);
    }
    this.el._className = Array.from(this.set).join(" ");
    return this.set.has(c);
  }
}

class FakeNode extends BaseNode {
  constructor(tagName) {
    super();
    this.tagName = String(tagName || "DIV").toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attrs = new Map();
    this.listeners = new Map();
    this._className = "";
    this.classList = new FakeClassList(this);
    this._textContent = "";
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = "";
    this.style = "";
    this.id = "";
    this.offsetParent = {};
    this.scrolledIntoView = false;
    this.dataset = new Proxy(
      {},
      {
        set: (target, prop, val) => {
          target[prop] = String(val);
          const attr = "data-" + String(prop).replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
          this.attrs.set(attr, String(val));
          return true;
        },
        get: (target, prop) => target[prop],
      }
    );
  }
  get className() {
    return this._className;
  }
  set className(val) {
    this._className = String(val || "");
    this.classList.syncFrom(this._className);
  }
  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((c) => c.textContent).join("");
  }
  set textContent(val) {
    this._textContent = String(val ?? "");
    this.children = [];
  }
  setAttribute(name, val) {
    const s = String(val);
    this.attrs.set(name, s);
    if (name === "id") this.id = s;
    if (name === "class") this.className = s;
    if (name.startsWith("data-")) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[camel] = s;
    }
  }
  getAttribute(name) {
    if (name === "id") return this.id || null;
    if (name === "class") return this.className || null;
    return this.attrs.has(name) ? this.attrs.get(name) : null;
  }
  removeAttribute(name) {
    this.attrs.delete(name);
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n === null || n === undefined || n === false) continue;
      const child = typeof n === "string" || typeof n === "number" ? new FakeText(String(n)) : n;
      child.parentNode = this;
      this.children.push(child);
    }
  }
  replaceChildren(...nodes) {
    this.children = [];
    this._textContent = "";
    this.append(...nodes);
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
    this.parentNode = null;
  }
  contains(node) {
    if (node === this) return true;
    return this.children.some((c) => c.contains && c.contains(node));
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
    this.dispatchEvent({ type: "click", target: this, preventDefault() {}, stopPropagation() {} });
  }
  focus() {
    globalThis.document.activeElement = this;
  }
  scrollIntoView() {
    this.scrolledIntoView = true;
  }
  matches(selector) {
    return selector.split(",").some((part) => matchesSingle(this, part.trim()));
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const c of node.children || []) {
        if (c instanceof FakeNode) {
          if (c.matches(selector)) out.push(c);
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

class FakeText extends BaseNode {
  constructor(text) {
    super();
    this.textContent = text;
    this.parentNode = null;
  }
}

function matchesSingle(el, sel) {
  if (!sel) return false;
  let rest = sel;
  if (rest.includes(":not([disabled])")) {
    if (el.disabled) return false;
    rest = rest.replaceAll(":not([disabled])", "");
  }
  if (rest.includes(':not([tabindex="-1"])')) {
    if (el.getAttribute("tabindex") === "-1") return false;
    rest = rest.replaceAll(':not([tabindex="-1"])', "");
  }
  const attrMatches = [...rest.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)];
  for (const m of attrMatches) {
    const attrName = m[1];
    const attrVal = m[2];
    const actual = el.getAttribute(attrName);
    if (attrVal === undefined) {
      if (actual === null) return false;
    } else if (actual !== attrVal) {
      return false;
    }
    rest = rest.replace(m[0], "");
  }
  const classMatches = [...rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)];
  for (const m of classMatches) {
    if (!el.classList.contains(m[1])) return false;
    rest = rest.replace(m[0], "");
  }
  const idMatch = rest.match(/#([a-zA-Z0-9_-]+)/);
  if (idMatch) {
    if (el.id !== idMatch[1]) return false;
    rest = rest.replace(idMatch[0], "");
  }
  rest = rest.trim();
  if (rest && el.tagName !== rest.toUpperCase()) return false;
  return true;
}

function installDom(fetchImpl) {
  const byId = new Map();
  const root = new FakeNode("HTML");
  const body = new FakeNode("BODY");
  root.append(body);

  const mk = (tag, id, attrs = {}) => {
    const el = new FakeNode(tag);
    if (id) {
      el.setAttribute("id", id);
      byId.set(id, el);
    }
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    body.append(el);
    return el;
  };

  mk("div", "app-shell");
  mk("main", "main-content");
  mk("span", "mobile-view-title");
  mk("span", "api-status-label");
  mk("span", "api-status-dot");
  mk("span", "mobile-status-dot");
  mk("span", "nav-badge-due");
  mk("span", "nav-badge-errors");
  mk("span", "mobile-badge-due");
  const demoToggle = mk("input", "demo-mode-toggle");
  mk("div", "demo-variant-bar");
  mk("div", "demo-banner");
  mk("span", "demo-banner-title");
  mk("span", "demo-banner-desc");
  mk("button", "theme-toggle-btn");
  mk("span", "theme-toggle-label");
  mk("span", "theme-toggle-icon");
  mk("span", "mobile-theme-icon");
  mk("meta", "theme-color-meta");
  mk("span", "cmd-shortcut-hint");
  mk("div", "toast-region");

  const modalBackdrop = mk("div", "modal-backdrop");
  modalBackdrop.hidden = true;
  const modalPanel = mk("div", "modal-panel");
  const modalTitle = mk("h2", "modal-title");
  const modalBody = mk("div", "modal-body");
  const modalClose = mk("button", "modal-close-btn");
  modalBackdrop.append(modalPanel);
  modalPanel.append(modalTitle, modalBody, modalClose);

  const cmdBackdrop = mk("div", "command-palette-backdrop");
  cmdBackdrop.hidden = true;
  const cmdInput = mk("input", "cmd-input");
  const cmdResults = mk("div", "cmd-results");
  cmdBackdrop.append(cmdInput, cmdResults);

  for (const view of ["dashboard", "study", "create", "errors", "analytics"]) {
    mk("button", `nav-${view}`, { "data-view": view });
  }

  const docListeners = new Map();
  globalThis.Node = BaseNode;
  globalThis.document = {
    documentElement: root,
    body,
    hidden: false,
    activeElement: null,
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    createTextNode: (text) => new FakeText(text),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    querySelector: (sel) => body.querySelector(sel),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };

  const storage = new Map();
  globalThis.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
  };

  globalThis.window = {
    location: { href: "http://127.0.0.1:8000/ui/", search: "" },
    history: { replaceState() {} },
    matchMedia: () => ({ matches: true }),
    setTimeout: () => 1,
    clearTimeout: () => {},
  };

  globalThis.fetch = fetchImpl;

  return {
    byId,
    demoToggle,
    modalBackdrop,
    modalTitle,
    modalBody,
    modalClose,
    toastRegion: byId.get("toast-region"),
    main: byId.get("main-content"),
    navBadgeDue: byId.get("nav-badge-due"),
  };
}

async function bootApp() {
  const url = pathToFileURL(APP_JS).href + `?t=${Date.now()}-${Math.random()}`;
  await import(url);
  await flushMicrotasks();
}

function findButtonByText(container, text) {
  return container
    .querySelectorAll("button")
    .find((btn) => btn.textContent.trim().includes(text));
}

const scenarios = {
  async issue_90_bidirectional_and_modal_and_deck_cap() {
    const slowCard1500 = createDeferred();
    const deck2000 = { id: "2000", name: "Beyond Cap Deck", description: "Outside 1000 cap" };
    const card2500 = {
      id: "2500",
      deck_id: "2000",
      front: "Explain DNS recursion.",
      back: "Recursive resolver queries root, TLD, authoritative.",
      kind: "technical_term",
      source_label: "error:10",
      error_id: "10",
      due_date: "2026-12-05",
      repetitions: 0,
      interval_days: 0,
      ease_factor: 2.5,
    };
    const err10 = {
      id: "10",
      attempted: "DNS did not resolved.",
      corrected: "DNS did not resolve.",
      rationale: "Use base verb after did not.",
      status: "approved",
      card_id: "2500",
    };
    const err20 = {
      id: "20",
      attempted: "Subnet route failed.",
      corrected: "Subnet routing failed.",
      rationale: "Use noun form.",
      status: "draft",
      card_id: null,
    };
    const err30 = {
      id: "30",
      attempted: "Slow card link.",
      corrected: "Fast card link.",
      rationale: "Test modal race.",
      status: "approved",
      card_id: "1500",
    };

    const dom = installDom(async (p) => {
      if (p === "/health") return jsonResponse({ status: "ok" });
      if (p.startsWith("/decks?")) return jsonResponse([{ id: "1", name: "Main Deck", description: "" }]);
      if (p === "/decks/1/due?offset=0&limit=100") return jsonResponse([]);
      if (p === "/cards?deck_id=1&offset=0&limit=100") return jsonResponse([]);
      if (p.startsWith("/errors?")) return jsonResponse([err10, err20, err30]);
      if (p === "/templates") return jsonResponse([]);
      if (p.startsWith("/sources")) return jsonResponse([]);
      if (p.startsWith("/analytics/learning")) return jsonResponse({ reviews: { recall: { denominator: 0 } } });
      if (p === "/cards/2500") return jsonResponse(card2500);
      if (p === "/decks/2000") return jsonResponse(deck2000);
      if (p === "/decks/2000/due?offset=0&limit=100") return jsonResponse([card2500]);
      if (p === "/cards?deck_id=2000&offset=0&limit=100") return jsonResponse([card2500]);
      if (p === "/cards/1500") return await slowCard1500.promise;
      return jsonResponse({ detail: "Not found" }, 404);
    });

    await bootApp();
    dom.byId.get("nav-errors").click();
    await flushMicrotasks();

    const card2500Btn = findButtonByText(dom.main, "Tarjeta #2500");
    assert.ok(card2500Btn);
    card2500Btn.click();
    await flushMicrotasks();

    assert.equal(dom.modalBackdrop.hidden, false);
    assert.equal(dom.modalTitle.textContent, "Beyond Cap Deck");
    assert.ok(dom.modalBody.querySelector('[data-card-id="2500"]')?.classList.contains("card-preview-item-highlighted"));

    findButtonByText(dom.modalBody, "ERR-10").click();
    await flushMicrotasks();

    assert.equal(dom.modalBackdrop.hidden, true);
    assert.ok(dom.main.querySelector('[data-error-id="10"]')?.classList.contains("error-card-highlighted"));

    findButtonByText(dom.main, "Tarjeta #1500").click();
    await flushMicrotasks(2);

    findButtonByText(dom.main.querySelector('[data-error-id="20"]'), "Editar").click();
    await flushMicrotasks();
    assert.equal(dom.modalTitle.textContent, "Editar ERR-20");

    slowCard1500.resolve(
      jsonResponse({
        id: "1500",
        deck_id: "1",
        front: "Late card",
        back: "Back",
        kind: "technical_term",
        due_date: "2026-12-05",
        repetitions: 0,
      })
    );
    await flushMicrotasks();
    assert.equal(dom.modalTitle.textContent, "Editar ERR-20");
  },

  async issue_90_stale_errors_error_fallback() {
    const studyCard = {
      card_id: "101",
      deck_id: "1",
      front: "Explain VPC route tables.",
      kind: "technical_term",
      source_label: "error:10",
      error_id: "10",
      due_date: "2026-12-05",
      repetitions: 0,
      interval_days: 0,
      ease_factor: 2.5,
    };
    const err10 = {
      id: "10",
      attempted: "Route table did not forwarded.",
      corrected: "Route table did not forward.",
      rationale: "Use base verb.",
      status: "approved",
      card_id: "101",
    };

    const dom = installDom(async (p) => {
      if (p === "/health") return jsonResponse({ status: "ok" });
      if (p.startsWith("/decks?")) return jsonResponse([{ id: "1", name: "Net", description: "" }]);
      if (p === "/decks/1/due?offset=0&limit=100") return jsonResponse([studyCard]);
      if (p === "/cards?deck_id=1&offset=0&limit=100") return jsonResponse([]);
      if (p.startsWith("/errors?")) return jsonResponse({ detail: "DB down" }, 500);
      if (p === "/errors/10") return jsonResponse(err10);
      if (p.startsWith("/study/next")) return jsonResponse(studyCard);
      if (p === "/templates") return jsonResponse([]);
      if (p.startsWith("/sources")) return jsonResponse([]);
      if (p.startsWith("/analytics/learning")) return jsonResponse({ reviews: { recall: { denominator: 0 } } });
      return jsonResponse({ detail: "Not found" }, 404);
    });

    await bootApp();
    dom.byId.get("nav-study").click();
    await flushMicrotasks();
    findButtonByText(dom.main, "ERR-10").click();
    await flushMicrotasks();

    assert.equal(dom.main.querySelector(".inline-error-box"), null);
    assert.ok(dom.main.querySelector('[data-error-id="10"]')?.classList.contains("error-card-highlighted"));
    assert.equal(findButtonByText(dom.main, "Aprobado")?.getAttribute("aria-selected"), "true");
  },

  async issue_92_cached_focus_preserves_reload_and_ordering() {
    const err10 = { id: "10", attempted: "A10", corrected: "C10", rationale: "R10", status: "approved", card_id: "101" };
    const err20 = { id: "20", attempted: "A20", corrected: "C20", rationale: "R20", status: "draft", card_id: null };
    const card101 = { id: "101", deck_id: "1", front: "F101", back: "B101", kind: "technical_term", error_id: "10", due_date: "2026-12-05", repetitions: 0 };
    const card999 = { id: "999", deck_id: "1", front: "F999", back: "B999", kind: "technical_term", error_id: "99", due_date: "2026-12-05", repetitions: 0 };

    let errorsListCalls = 0;
    const postDiscardReload = createDeferred();
    const slowErr99 = createDeferred();

    const dom = installDom(async (p, opts = {}) => {
      if (p === "/health") return jsonResponse({ status: "ok" });
      if (p.startsWith("/decks?")) return jsonResponse([{ id: "1", name: "Deck 1", description: "" }]);
      if (p === "/decks/1/due?offset=0&limit=100") return jsonResponse([card101, card999]);
      if (p === "/cards?deck_id=1&offset=0&limit=100") return jsonResponse([card101, card999]);
      if (p.startsWith("/errors?")) {
        errorsListCalls += 1;
        if (errorsListCalls === 1) return jsonResponse([err10, err20]);
        return await postDiscardReload.promise;
      }
      if (p === "/errors/20/discard" && opts.method === "POST") {
        return jsonResponse({ ...err20, status: "discarded" });
      }
      if (p === "/errors/99") return await slowErr99.promise;
      if (p === "/templates") return jsonResponse([]);
      if (p.startsWith("/sources")) return jsonResponse([]);
      if (p.startsWith("/analytics/learning")) return jsonResponse({ reviews: { recall: { denominator: 0 } } });
      return jsonResponse({ detail: "Not found" }, 404);
    });

    await bootApp();
    dom.byId.get("nav-errors").click();
    await flushMicrotasks();

    findButtonByText(dom.main.querySelector('[data-error-id="20"]'), "Descartar").click();
    await flushMicrotasks(6);

    dom.byId.get("nav-dashboard").click();
    await flushMicrotasks();
    findButtonByText(dom.main, "Tarjetas").click();
    await flushMicrotasks();
    findButtonByText(dom.modalBody, "ERR-10").click();
    await flushMicrotasks();

    postDiscardReload.resolve(jsonResponse([err10, { ...err20, status: "discarded" }]));
    await flushMicrotasks();

    const err20Node = dom.main.querySelector('[data-error-id="20"]');
    assert.ok(err20Node);
    assert.equal(findButtonByText(err20Node, "Descartar"), undefined);

    findButtonByText(dom.main, "Tarjeta #101").click();
    await flushMicrotasks();
    findButtonByText(dom.modalBody, "ERR-99").click();
    await flushMicrotasks(2);
    findButtonByText(dom.main, "Tarjeta #101").click();
    await flushMicrotasks();
    findButtonByText(dom.modalBody, "ERR-10").click();
    await flushMicrotasks();
    assert.ok(dom.main.querySelector('[data-error-id="10"]')?.classList.contains("error-card-highlighted"));

    slowErr99.resolve(jsonResponse({ id: "99", attempted: "A99", corrected: "C99", rationale: "R99", status: "draft", card_id: "999" }));
    await flushMicrotasks();
    assert.ok(dom.main.querySelector('[data-error-id="10"]')?.classList.contains("error-card-highlighted"));
    assert.equal(dom.main.querySelector('[data-error-id="99"]'), null);
  },

  async issue_94_beyond_cap_preserved_without_resurrection() {
    const makeBatch = (offset) =>
      Array.from({ length: 100 }, (_, i) => {
        const id = String(offset + i + 1);
        return { id, attempted: `A${id}`, corrected: `C${id}`, rationale: "R", status: "draft", card_id: null };
      });
    const err1500 = { id: "1500", attempted: "Beyond cap", corrected: "Corrected 1500", rationale: "R1500", status: "approved", card_id: "1500" };
    const studyCard = { card_id: "1500", deck_id: "1", front: "F1500", kind: "technical_term", error_id: "1500", due_date: "2026-12-05", repetitions: 0, interval_days: 0, ease_factor: 2.5 };

    let reloadCount = 0;
    const cappedReloadGate = createDeferred();
    let err1500Deleted = false;

    const dom = installDom(async (p, opts = {}) => {
      if (p === "/health") return jsonResponse({ status: "ok" });
      if (p.startsWith("/decks?")) return jsonResponse([{ id: "1", name: "Deck 1", description: "" }]);
      if (p === "/decks/1/due?offset=0&limit=100") return jsonResponse([studyCard]);
      if (p === "/cards?deck_id=1&offset=0&limit=100") return jsonResponse([]);
      if (p.startsWith("/study/next")) return jsonResponse(studyCard);
      if (p.startsWith("/errors?")) {
        const m = p.match(/offset=(\d+)/);
        const offset = m ? Number(m[1]) : 0;
        if (offset === 0) reloadCount += 1;
        if (reloadCount === 2 && offset === 0) await cappedReloadGate.promise;
        return jsonResponse(makeBatch(offset));
      }
      if (p === "/errors/1/discard" && opts.method === "POST") {
        return jsonResponse({ id: "1", attempted: "A1", corrected: "C1", rationale: "R", status: "discarded", card_id: null });
      }
      if (p === "/errors/1500" && opts.method === "DELETE") {
        err1500Deleted = true;
        return jsonResponse(null, 204);
      }
      if (p === "/errors/1500") {
        if (err1500Deleted) return jsonResponse({ detail: "Not found" }, 404);
        return jsonResponse(err1500);
      }
      if (p === "/templates") return jsonResponse([]);
      if (p.startsWith("/sources")) return jsonResponse([]);
      if (p.startsWith("/analytics/learning")) return jsonResponse({ reviews: { recall: { denominator: 0 } } });
      return jsonResponse({ detail: "Not found" }, 404);
    });

    await bootApp();
    dom.byId.get("nav-errors").click();
    await flushMicrotasks();

    findButtonByText(dom.main.querySelector('[data-error-id="1"]'), "Descartar").click();
    await flushMicrotasks(6);

    dom.byId.get("nav-study").click();
    await flushMicrotasks();
    findButtonByText(dom.main, "ERR-1500").click();
    await flushMicrotasks();
    assert.ok(dom.main.querySelector('[data-error-id="1500"]')?.classList.contains("error-card-highlighted"));

    cappedReloadGate.resolve();
    await flushMicrotasks();
    assert.ok(dom.main.querySelector('[data-error-id="1500"]')?.classList.contains("error-card-highlighted"));

    findButtonByText(dom.main.querySelector('[data-error-id="1500"]'), "Eliminar").click();
    await flushMicrotasks();
    findButtonByText(dom.modalBody, "Eliminar").click();
    await flushMicrotasks();
    assert.equal(dom.main.querySelector('[data-error-id="1500"]'), null);
  },

  async issue_96_in_flight_reload_wins_over_slow_get_error() {
    const studyCard10 = { card_id: "101", deck_id: "1", front: "F10", kind: "technical_term", error_id: "10", due_date: "2026-12-05", repetitions: 0, interval_days: 0, ease_factor: 2.5 };
    const err10Old = { id: "10", attempted: "A10", corrected: "Old corrected text", rationale: "R10", status: "approved", card_id: "101" };
    const err10New = { id: "10", attempted: "A10", corrected: "New corrected text", rationale: "R10", status: "approved", card_id: "101" };
    const err20 = { id: "20", attempted: "A20", corrected: "C20", rationale: "R20", status: "draft", card_id: null };

    let errorsCalls = 0;
    const inFlightReload = createDeferred();
    const slowGetErr10 = createDeferred();

    const dom = installDom(async (p, opts = {}) => {
      if (p === "/health") return jsonResponse({ status: "ok" });
      if (p.startsWith("/decks?")) return jsonResponse([{ id: "1", name: "Deck 1", description: "" }]);
      if (p === "/decks/1/due?offset=0&limit=100") return jsonResponse([studyCard10]);
      if (p === "/cards?deck_id=1&offset=0&limit=100") return jsonResponse([]);
      if (p.startsWith("/study/next")) return jsonResponse(studyCard10);
      if (p.startsWith("/errors?")) {
        errorsCalls += 1;
        if (errorsCalls === 1) return jsonResponse([err20]);
        return await inFlightReload.promise;
      }
      if (p === "/errors/20/discard" && opts.method === "POST") {
        return jsonResponse({ ...err20, status: "discarded" });
      }
      if (p === "/errors/10") return await slowGetErr10.promise;
      if (p === "/templates") return jsonResponse([]);
      if (p.startsWith("/sources")) return jsonResponse([]);
      if (p.startsWith("/analytics/learning")) return jsonResponse({ reviews: { recall: { denominator: 0 } } });
      return jsonResponse({ detail: "Not found" }, 404);
    });

    await bootApp();
    dom.byId.get("nav-errors").click();
    await flushMicrotasks();

    findButtonByText(dom.main.querySelector('[data-error-id="20"]'), "Descartar").click();
    await flushMicrotasks(6);

    dom.byId.get("nav-study").click();
    await flushMicrotasks();
    findButtonByText(dom.main, "ERR-10").click();
    await flushMicrotasks(6);

    inFlightReload.resolve(jsonResponse([err10New, { ...err20, status: "discarded" }]));
    await flushMicrotasks();

    slowGetErr10.resolve(jsonResponse(err10Old));
    await flushMicrotasks();

    const err10Node = dom.main.querySelector('[data-error-id="10"]');
    assert.ok(err10Node);
    assert.ok(err10Node.textContent.includes("New corrected text"));
    assert.equal(err10Node.textContent.includes("Old corrected text"), false);
  },

  async issue_96_capped_reload_finishing_first_still_pins_beyond_cap() {
    const makeErrorBatch = (offset) =>
      Array.from({ length: 100 }, (_, i) => {
        const id = String(offset + i + 1);
        return { id, attempted: `A${id}`, corrected: `C${id}`, rationale: "R", status: "draft", card_id: null };
      });
    const studyCard1500 = { card_id: "1500", deck_id: "1", front: "F1500", kind: "technical_term", error_id: "1500", due_date: "2026-12-05", repetitions: 0, interval_days: 0, ease_factor: 2.5 };
    const err1500 = { id: "1500", attempted: "A1500", corrected: "Beyond cap 1500", rationale: "R1500", status: "approved", card_id: "1500" };

    let reloadCycle = 0;
    const cappedReloadGate = createDeferred();
    const slowGetErr1500 = createDeferred();

    const dom = installDom(async (p, opts = {}) => {
      if (p === "/health") return jsonResponse({ status: "ok" });
      if (p.startsWith("/decks?")) return jsonResponse([{ id: "1", name: "Deck 1", description: "" }]);
      if (p === "/decks/1/due?offset=0&limit=100") return jsonResponse([studyCard1500]);
      if (p === "/cards?deck_id=1&offset=0&limit=100") return jsonResponse([]);
      if (p.startsWith("/study/next")) return jsonResponse(studyCard1500);
      if (p.startsWith("/errors?")) {
        const m = p.match(/offset=(\d+)/);
        const offset = m ? Number(m[1]) : 0;
        if (offset === 0) reloadCycle += 1;
        if (reloadCycle === 2 && offset === 0) await cappedReloadGate.promise;
        return jsonResponse(makeErrorBatch(offset));
      }
      if (p === "/errors/1/discard" && opts.method === "POST") {
        return jsonResponse({ id: "1", attempted: "A1", corrected: "C1", rationale: "R", status: "discarded", card_id: null });
      }
      if (p === "/errors/1500") return await slowGetErr1500.promise;
      if (p === "/templates") return jsonResponse([]);
      if (p.startsWith("/sources")) return jsonResponse([]);
      if (p.startsWith("/analytics/learning")) return jsonResponse({ reviews: { recall: { denominator: 0 } } });
      return jsonResponse({ detail: "Not found" }, 404);
    });

    await bootApp();
    dom.byId.get("nav-errors").click();
    await flushMicrotasks();

    findButtonByText(dom.main.querySelector('[data-error-id="1"]'), "Descartar").click();
    await flushMicrotasks(6);

    dom.byId.get("nav-study").click();
    await flushMicrotasks();
    findButtonByText(dom.main, "ERR-1500").click();
    await flushMicrotasks(6);

    cappedReloadGate.resolve();
    await flushMicrotasks();

    slowGetErr1500.resolve(jsonResponse(err1500));
    await flushMicrotasks();

    assert.ok(dom.main.querySelector('[data-error-id="1500"]')?.classList.contains("error-card-highlighted"));
  },

  async issue_112_revalidate_invalidation_and_beyond_cap_card_404() {
    const makeErrorBatch = (offset) =>
      Array.from({ length: 100 }, (_, i) => {
        const id = String(offset + i + 1);
        return { id, attempted: `A${id}`, corrected: `C${id}`, rationale: "R", status: "draft", card_id: null };
      });
    const makeCardBatch = (offset) =>
      Array.from({ length: 100 }, (_, i) => {
        const id = String(offset + i + 1);
        return { id, deck_id: "1", front: `F${id}`, back: `B${id}`, kind: "technical_term", due_date: "2099-01-01", repetitions: 0 };
      });

    const err1500V1 = { id: "1500", attempted: "A1500", corrected: "Initial 1500", rationale: "R", status: "draft", card_id: "1500" };
    const err1500Fresh = { id: "1500", attempted: "A1500", corrected: "Fresh list 1500", rationale: "R", status: "draft", card_id: "1500" };
    const card1500 = { id: "1500", deck_id: "1", front: "Beyond cap card", back: "Back", kind: "technical_term", error_id: "1500", due_date: "2099-01-01", repetitions: 0 };
    const studyCard1500 = { card_id: "1500", deck_id: "1", front: "Beyond cap card", kind: "technical_term", error_id: "1500", due_date: "2026-12-05", repetitions: 0, interval_days: 0, ease_factor: 2.5 };

    let err1500Calls = 0;
    const delayedRevalidate = createDeferred();
    let errorReloadCycle = 0;
    let card1500Deleted = false;

    const dom = installDom(async (p, opts = {}) => {
      if (p === "/health") return jsonResponse({ status: "ok" });
      if (p.startsWith("/decks?")) return jsonResponse([{ id: "1", name: "Deck 1", description: "" }]);
      if (p.startsWith("/decks/1/due?")) return jsonResponse([]);
      if (p.startsWith("/cards?deck_id=1")) {
        const m = p.match(/offset=(\d+)/);
        return jsonResponse(makeCardBatch(m ? Number(m[1]) : 0));
      }
      if (p.startsWith("/study/next")) return jsonResponse(studyCard1500);
      if (p.startsWith("/errors?")) {
        const m = p.match(/offset=(\d+)/);
        const offset = m ? Number(m[1]) : 0;
        if (offset === 0) errorReloadCycle += 1;
        if (errorReloadCycle >= 3) return jsonResponse(offset === 0 ? [err1500Fresh] : []);
        return jsonResponse(makeErrorBatch(offset));
      }
      if (p === "/errors/1500") {
        err1500Calls += 1;
        if (err1500Calls === 1) return jsonResponse(err1500V1);
        return await delayedRevalidate.promise;
      }
      if (p === "/errors/1/discard" && opts.method === "POST") {
        return jsonResponse({ id: "1", attempted: "A1", corrected: "C1", rationale: "R", status: "discarded", card_id: null });
      }
      if (p === "/errors/2/discard" && opts.method === "POST") {
        return jsonResponse({ id: "2", attempted: "A2", corrected: "C2", rationale: "R", status: "discarded", card_id: null });
      }
      if (p === "/cards/1500") {
        if (card1500Deleted) return jsonResponse({ detail: "Card not found" }, 404);
        return jsonResponse(card1500);
      }
      if (p === "/templates") return jsonResponse([]);
      if (p.startsWith("/sources")) return jsonResponse([]);
      if (p.startsWith("/analytics/learning")) return jsonResponse({ reviews: { recall: { denominator: 0 } } });
      return jsonResponse({ detail: "Not found" }, 404);
    });

    await bootApp();
    dom.byId.get("nav-study").click();
    await flushMicrotasks();
    findButtonByText(dom.main, "ERR-1500").click();
    await flushMicrotasks();

    findButtonByText(dom.main.querySelector('[data-error-id="1"]'), "Descartar").click();
    await flushMicrotasks();
    assert.equal(err1500Calls, 2);

    findButtonByText(dom.main.querySelector('[data-error-id="2"]'), "Descartar").click();
    await flushMicrotasks();
    assert.ok(dom.main.querySelector('[data-error-id="1500"]')?.textContent.includes("Fresh list 1500"));

    delayedRevalidate.resolve(jsonResponse({ ...err1500V1, corrected: "Stale revalidated 1500" }));
    await flushMicrotasks();
    assert.ok(dom.main.querySelector('[data-error-id="1500"]')?.textContent.includes("Fresh list 1500"));

    findButtonByText(dom.main.querySelector('[data-error-id="1500"]'), "Tarjeta #1500").click();
    await flushMicrotasks();
    assert.equal(dom.modalBackdrop.hidden, false);
    dom.modalClose.click();
    await flushMicrotasks();

    card1500Deleted = true;
    findButtonByText(dom.main.querySelector('[data-error-id="1500"]'), "Tarjeta #1500").click();
    await flushMicrotasks();
    assert.equal(dom.modalBackdrop.hidden, true);
    assert.ok(dom.toastRegion.textContent.includes("404"));
  },

  async issue_112_delayed_revalidate_invalidated_by_discard() {
    const makeErrorBatch = (offset) =>
      Array.from({ length: 100 }, (_, i) => {
        const id = String(offset + i + 1);
        return { id, attempted: `A${id}`, corrected: `C${id}`, rationale: "R", status: "draft", card_id: null };
      });
    const err1500Draft = { id: "1500", attempted: "A1500", corrected: "Draft 1500", rationale: "R", status: "draft", card_id: null };
    const err1500Discarded = { ...err1500Draft, status: "discarded" };
    const studyCard1500 = { card_id: "1500", deck_id: "1", front: "F1500", kind: "technical_term", error_id: "1500", due_date: "2026-12-05", repetitions: 0, interval_days: 0, ease_factor: 2.5 };

    let err1500Calls = 0;
    let err1500DiscardedOnServer = false;
    const delayedRevalidate = createDeferred();
    const postDiscardReload = createDeferred();
    let reloadCycle = 0;

    const dom = installDom(async (p, opts = {}) => {
      if (p === "/health") return jsonResponse({ status: "ok" });
      if (p.startsWith("/decks?")) return jsonResponse([{ id: "1", name: "Deck 1", description: "" }]);
      if (p === "/decks/1/due?offset=0&limit=100") return jsonResponse([studyCard1500]);
      if (p === "/cards?deck_id=1&offset=0&limit=100") return jsonResponse([]);
      if (p.startsWith("/study/next")) return jsonResponse(studyCard1500);
      if (p.startsWith("/errors?")) {
        const m = p.match(/offset=(\d+)/);
        const offset = m ? Number(m[1]) : 0;
        if (offset === 0) reloadCycle += 1;
        if (reloadCycle === 3 && offset === 0) await postDiscardReload.promise;
        return jsonResponse(makeErrorBatch(offset));
      }
      if (p === "/errors/1500") {
        err1500Calls += 1;
        if (err1500Calls === 1) return jsonResponse(err1500Draft);
        if (err1500Calls === 2) return await delayedRevalidate.promise;
        return jsonResponse(err1500DiscardedOnServer ? err1500Discarded : err1500Draft);
      }
      if (p === "/errors/1/discard" && opts.method === "POST") {
        return jsonResponse({ id: "1", attempted: "A1", corrected: "C1", rationale: "R", status: "discarded", card_id: null });
      }
      if (p === "/errors/1500/discard" && opts.method === "POST") {
        err1500DiscardedOnServer = true;
        return jsonResponse(err1500Discarded);
      }
      if (p === "/templates") return jsonResponse([]);
      if (p.startsWith("/sources")) return jsonResponse([]);
      if (p.startsWith("/analytics/learning")) return jsonResponse({ reviews: { recall: { denominator: 0 } } });
      return jsonResponse({ detail: "Not found" }, 404);
    });

    await bootApp();
    dom.byId.get("nav-study").click();
    await flushMicrotasks();
    findButtonByText(dom.main, "ERR-1500").click();
    await flushMicrotasks();

    findButtonByText(dom.main.querySelector('[data-error-id="1"]'), "Descartar").click();
    await flushMicrotasks();
    assert.equal(err1500Calls, 2);

    findButtonByText(dom.main.querySelector('[data-error-id="1500"]'), "Descartar").click();
    await flushMicrotasks(6);

    delayedRevalidate.resolve(jsonResponse(err1500Draft));
    await flushMicrotasks();

    postDiscardReload.resolve();
    await flushMicrotasks();

    const node = dom.main.querySelector('[data-error-id="1500"]');
    assert.ok(node);
    assert.equal(Boolean(findButtonByText(node, "Descartar")), false);
  },

  async issue_114_discard_races_and_capped_due_integrity() {
    const makeBatch = (offset, prefix) =>
      Array.from({ length: 100 }, (_, i) => {
        const id = String(offset + i + 1);
        return {
          id,
          deck_id: "1",
          front: `${prefix}${id}`,
          back: "B",
          kind: "technical_term",
          due_date: "2026-12-05",
          repetitions: 0,
        };
      });

    const err1500 = { id: "1500", attempted: "A1500", corrected: "C1500", rationale: "R", status: "draft", card_id: "1500" };
    const err20 = { id: "20", attempted: "Live error 20", corrected: "C20", rationale: "R", status: "draft", card_id: null };
    const card1500 = { id: "1500", deck_id: "1", front: "Due beyond cap", back: "B", kind: "technical_term", error_id: "1500", due_date: "2026-12-05", repetitions: 0 };

    const delayedDiscard1500 = createDeferred();
    const delayedDiscard20 = createDeferred();
    let err1500Deleted = false;
    let card1500Deleted = false;

    const dom = installDom(async (p, opts = {}) => {
      if (p === "/health") return jsonResponse({ status: "ok" });
      if (p.startsWith("/decks?")) return jsonResponse([{ id: "1", name: "Capped Deck", description: "" }]);
      if (p.startsWith("/decks/1/due?")) {
        const m = p.match(/offset=(\d+)/);
        return jsonResponse(makeBatch(m ? Number(m[1]) : 0, "Due"));
      }
      if (p.startsWith("/cards?deck_id=1")) {
        const m = p.match(/offset=(\d+)/);
        return jsonResponse(makeBatch(m ? Number(m[1]) : 0, "Card"));
      }
      if (p.startsWith("/errors?")) {
        return jsonResponse(err1500Deleted ? [err20] : [err1500, err20]);
      }
      if (p === "/errors/1500/discard" && opts.method === "POST") return await delayedDiscard1500.promise;
      if (p === "/errors/20/discard" && opts.method === "POST") return await delayedDiscard20.promise;
      if (p === "/errors/1500" && opts.method === "DELETE") {
        err1500Deleted = true;
        return jsonResponse(null, 204);
      }
      if (p === "/cards/1500") {
        if (card1500Deleted) return jsonResponse({ detail: "Not found" }, 404);
        return jsonResponse(card1500);
      }
      if (p === "/templates") return jsonResponse([]);
      if (p.startsWith("/sources")) return jsonResponse([]);
      if (p.startsWith("/analytics/learning")) return jsonResponse({ reviews: { recall: { denominator: 0 } } });
      return jsonResponse({ detail: "Not found" }, 404);
    });

    await bootApp();
    assert.equal(dom.navBadgeDue.textContent, "1,000");

    dom.byId.get("nav-errors").click();
    await flushMicrotasks();

    findButtonByText(dom.main.querySelector('[data-error-id="1500"]'), "Tarjeta #1500").click();
    await flushMicrotasks();
    assert.equal(dom.modalBackdrop.hidden, false);
    assert.ok(dom.modalBody.textContent.includes("1,000 hoy") || dom.modalBody.textContent.includes("1000 hoy"));
    dom.modalClose.click();
    await flushMicrotasks();

    card1500Deleted = true;
    findButtonByText(dom.main.querySelector('[data-error-id="1500"]'), "Tarjeta #1500").click();
    await flushMicrotasks();
    assert.equal(dom.modalBackdrop.hidden, true);
    assert.equal(dom.navBadgeDue.textContent, "1,000");

    findButtonByText(dom.main.querySelector('[data-error-id="1500"]'), "Descartar").click();
    await flushMicrotasks(2);
    findButtonByText(dom.main.querySelector('[data-error-id="1500"]'), "Eliminar").click();
    await flushMicrotasks();
    findButtonByText(dom.modalBody, "Eliminar").click();
    await flushMicrotasks();
    assert.equal(dom.main.querySelector('[data-error-id="1500"]'), null);

    delayedDiscard1500.resolve(jsonResponse({ ...err1500, status: "discarded" }));
    await flushMicrotasks();
    assert.equal(dom.main.querySelector('[data-error-id="1500"]'), null);

    findButtonByText(dom.main.querySelector('[data-error-id="20"]'), "Descartar").click();
    await flushMicrotasks(2);
    dom.demoToggle.checked = true;
    dom.demoToggle.dispatchEvent({ type: "change", target: dom.demoToggle });
    await flushMicrotasks();
    delayedDiscard20.resolve(jsonResponse({ ...err20, status: "discarded" }));
    await flushMicrotasks();
    assert.equal(dom.main.querySelector('[data-error-id="20"]'), null);
  },

  async issue_115_capped_reload_keeps_refocused_beyond_cap_error_pinned() {
    const makeErrorBatch = (offset) =>
      Array.from({ length: 100 }, (_, i) => {
        const id = String(offset + i + 1);
        return { id, attempted: `A${id}`, corrected: `C${id}`, rationale: "R", status: "draft", card_id: null };
      });
    const studyCard1500 = {
      card_id: "1500",
      deck_id: "1",
      front: "F1500",
      kind: "technical_term",
      error_id: "1500",
      due_date: "2026-12-05",
      repetitions: 0,
      interval_days: 0,
      ease_factor: 2.5,
    };
    const err1500V1 = { id: "1500", attempted: "A1500", corrected: "Pinned v1", rationale: "R", status: "approved", card_id: "1500" };
    const err1500V2 = { id: "1500", attempted: "A1500", corrected: "Refocused v2", rationale: "R", status: "approved", card_id: "1500" };
    const err1500Stale = { id: "1500", attempted: "A1500", corrected: "Stale reval", rationale: "R", status: "approved", card_id: "1500" };

    let reloadCycle = 0;
    let err1500Calls = 0;
    const cappedReload2Gate = createDeferred();
    const refocusErr1500 = createDeferred();
    const staleRevalidateErr1500 = createDeferred();

    const dom = installDom(async (p, opts = {}) => {
      if (p === "/health") return jsonResponse({ status: "ok" });
      if (p.startsWith("/decks?")) return jsonResponse([{ id: "1", name: "Deck 1", description: "" }]);
      if (p === "/decks/1/due?offset=0&limit=100") return jsonResponse([studyCard1500]);
      if (p === "/cards?deck_id=1&offset=0&limit=100") return jsonResponse([]);
      if (p.startsWith("/study/next")) return jsonResponse(studyCard1500);
      if (p.startsWith("/errors?")) {
        const m = p.match(/offset=(\d+)/);
        const offset = m ? Number(m[1]) : 0;
        if (offset === 0) reloadCycle += 1;
        if (reloadCycle === 2 && offset === 0) await cappedReload2Gate.promise;
        return jsonResponse(makeErrorBatch(offset));
      }
      if (p === "/errors/1500") {
        err1500Calls += 1;
        if (err1500Calls === 1) return jsonResponse(err1500V1);
        if (err1500Calls === 2) return await refocusErr1500.promise;
        if (err1500Calls === 3) return await staleRevalidateErr1500.promise;
        return jsonResponse(err1500V2);
      }
      if (p === "/errors/1/discard" && opts.method === "POST") {
        return jsonResponse({ id: "1", attempted: "A1", corrected: "C1", rationale: "R", status: "discarded", card_id: null });
      }
      if (p === "/errors/2/discard" && opts.method === "POST") {
        return jsonResponse({ id: "2", attempted: "A2", corrected: "C2", rationale: "R", status: "discarded", card_id: null });
      }
      if (p === "/templates") return jsonResponse([]);
      if (p.startsWith("/sources")) return jsonResponse([]);
      if (p.startsWith("/analytics/learning")) return jsonResponse({ reviews: { recall: { denominator: 0 } } });
      return jsonResponse({ detail: "Not found" }, 404);
    });

    await bootApp();
    dom.byId.get("nav-study").click();
    await flushMicrotasks();
    findButtonByText(dom.main, "ERR-1500").click();
    await flushMicrotasks();
    assert.ok(dom.main.querySelector('[data-error-id="1500"]')?.classList.contains("error-card-highlighted"));

    // Start capped reload #2 in the background
    findButtonByText(dom.main.querySelector('[data-error-id="1"]'), "Descartar").click();
    await flushMicrotasks(6);

    // While reload #2 is in flight, follow the same beyond-cap ERR-1500 link
    dom.byId.get("nav-study").click();
    await flushMicrotasks();
    findButtonByText(dom.main, "ERR-1500").click();
    await flushMicrotasks(6);
    assert.equal(err1500Calls, 2);

    // Capped reload #2 finishes first, reinserting pinned snapshot and starting revalidatePinnedError (#3)
    cappedReload2Gate.resolve();
    await flushMicrotasks();
    assert.equal(err1500Calls, 3);

    // focusError's GET /errors/1500 (#2) finishes next -> must keep ERR-1500 pinned and invalidate #3
    refocusErr1500.resolve(jsonResponse(err1500V2));
    await flushMicrotasks();
    let node = dom.main.querySelector('[data-error-id="1500"]');
    assert.ok(node?.classList.contains("error-card-highlighted"));
    assert.ok(node.textContent.includes("Refocused v2"));

    // Older in-flight revalidatePinnedError (#3) finishes late -> must be ignored
    staleRevalidateErr1500.resolve(jsonResponse(err1500Stale));
    await flushMicrotasks();
    node = dom.main.querySelector('[data-error-id="1500"]');
    assert.ok(node?.textContent.includes("Refocused v2"));
    assert.equal(node.textContent.includes("Stale reval"), false);

    // Next capped reload (#3) must still preserve the highlighted ERR-1500
    findButtonByText(dom.main.querySelector('[data-error-id="2"]'), "Descartar").click();
    await flushMicrotasks();
    node = dom.main.querySelector('[data-error-id="1500"]');
    assert.ok(node?.classList.contains("error-card-highlighted"));
    assert.ok(node.textContent.includes("Refocused v2"));
  },

  async issue_115_out_of_order_404_due_refresh_keeps_newer_count() {
    const makeDueSlice = (offset, totalCount) => {
      const remaining = Math.max(0, totalCount - offset);
      const count = Math.min(100, remaining);
      return Array.from({ length: count }, (_, i) => {
        const id = String(offset + i + 1);
        return {
          id,
          deck_id: "1",
          front: `Due${id}`,
          back: "B",
          kind: "technical_term",
          due_date: "2026-12-05",
          repetitions: 0,
        };
      });
    };

    const err1500 = { id: "1500", attempted: "A1500", corrected: "C1500", rationale: "R", status: "approved", card_id: "1500" };
    const err1501 = { id: "1501", attempted: "A1501", corrected: "C1501", rationale: "R", status: "approved", card_id: "1501" };
    const card1500 = { id: "1500", deck_id: "1", front: "Beyond cap 1500", back: "B", kind: "technical_term", error_id: "1500", due_date: "2026-12-05", repetitions: 0 };
    const card1501 = { id: "1501", deck_id: "1", front: "Beyond cap 1501", back: "B", kind: "technical_term", error_id: "1501", due_date: "2026-12-05", repetitions: 0 };

    const deletedCards = new Set();
    let dueRefreshStarts = 0;
    let currentDueCount = 1000;
    const olderDueRefreshGate = createDeferred();

    const dom = installDom(async (p) => {
      if (p === "/health") return jsonResponse({ status: "ok" });
      if (p.startsWith("/decks?")) return jsonResponse([{ id: "1", name: "Capped Deck", description: "" }]);
      if (p.startsWith("/decks/1/due?")) {
        const m = p.match(/offset=(\d+)/);
        const offset = m ? Number(m[1]) : 0;
        if (offset === 0) {
          dueRefreshStarts += 1;
          if (dueRefreshStarts === 2) {
            await olderDueRefreshGate.promise;
            return jsonResponse(makeDueSlice(0, 999));
          }
          if (dueRefreshStarts === 3) {
            currentDueCount = 998;
          }
        }
        return jsonResponse(makeDueSlice(offset, currentDueCount));
      }
      if (p.startsWith("/cards?deck_id=1")) {
        const m = p.match(/offset=(\d+)/);
        return jsonResponse(makeDueSlice(m ? Number(m[1]) : 0, 1000));
      }
      if (p.startsWith("/errors?")) return jsonResponse([err1500, err1501]);
      if (p === "/cards/1500") {
        if (deletedCards.has("1500")) return jsonResponse({ detail: "Not found" }, 404);
        return jsonResponse(card1500);
      }
      if (p === "/cards/1501") {
        if (deletedCards.has("1501")) return jsonResponse({ detail: "Not found" }, 404);
        return jsonResponse(card1501);
      }
      if (p === "/templates") return jsonResponse([]);
      if (p.startsWith("/sources")) return jsonResponse([]);
      if (p.startsWith("/analytics/learning")) return jsonResponse({ reviews: { recall: { denominator: 0 } } });
      return jsonResponse({ detail: "Not found" }, 404);
    });

    await bootApp();
    assert.equal(dom.navBadgeDue.textContent, "1,000");

    dom.byId.get("nav-errors").click();
    await flushMicrotasks();

    // Load both beyond-cap cards into deck 1 stats
    findButtonByText(dom.main.querySelector('[data-error-id="1500"]'), "Tarjeta #1500").click();
    await flushMicrotasks();
    dom.modalClose.click();
    await flushMicrotasks();

    findButtonByText(dom.main.querySelector('[data-error-id="1501"]'), "Tarjeta #1501").click();
    await flushMicrotasks();
    dom.modalClose.click();
    await flushMicrotasks();

    // Both cards are deleted on the server
    deletedCards.add("1500");
    deletedCards.add("1501");

    // First 404 starts older due refresh (gated)
    findButtonByText(dom.main.querySelector('[data-error-id="1500"]'), "Tarjeta #1500").click();
    await flushMicrotasks(6);
    assert.equal(dueRefreshStarts, 2);

    // Second 404 starts newer due refresh -> returns 998 first
    findButtonByText(dom.main.querySelector('[data-error-id="1501"]'), "Tarjeta #1501").click();
    await flushMicrotasks();
    assert.equal(dueRefreshStarts, 3);
    assert.equal(dom.navBadgeDue.textContent, "998");

    // Older due refresh now completes with 999 -> must NOT overwrite 998
    currentDueCount = 999;
    olderDueRefreshGate.resolve();
    await flushMicrotasks();
    assert.equal(dom.navBadgeDue.textContent, "998");
  },
};

const name = process.argv[2];
if (!name || !(name in scenarios)) {
  console.error(`Unknown scenario: ${name}. Available: ${Object.keys(scenarios).join(", ")}`);
  process.exit(2);
}

await scenarios[name]();
