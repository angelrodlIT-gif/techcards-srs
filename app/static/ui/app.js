/**
 * TechCards · Cabina de Entrenamiento (TechCards SRS)
 * Controller: state, real API orchestration, opt-in Demo/Worst-case mode,
 * theme persistence, Command Palette (Ctrl/Cmd+K), and Focus Mode shortcuts.
 */

import { api, fetchRealHeatmap } from "./api.js";
import {
  createIcon,
  createModalManager,
  createToastManager,
  h,
  hydrateIcons,
} from "./components.js";
import { buildDemoDataset, buildWorstCaseDataset } from "./fixtures.js";
import {
  addDaysToKey,
  computeDeckMastery,
  formatCompactCount,
  getLastNDaysKeys,
  pluralize,
  toCancunDateKey,
} from "./format.js";
import {
  buildApproveErrorModalContent,
  buildApproveSourceModalContent,
  buildCaptureErrorModalContent,
  buildDeckInspectorContent,
  buildDeckModalContent,
  buildEditCardModalContent,
  buildEditErrorModalContent,
  buildEditSourceModalContent,
  renderAnalyticsView,
  renderCreateView,
  renderDashboardView,
  renderErrorsView,
  renderStudyView,
} from "./views.js";

const THEME_STORAGE_KEY = "techcards:ui:theme";
const LIST_PAGE_CAP = 1000;
const VIEW_TITLES = {
  dashboard: "Cabina",
  study: "Modo foco",
  create: "Crear",
  errors: "Errores",
  analytics: "Analítica",
};

function isListCapped(res) {
  return Boolean(res?.hasMore) || (Array.isArray(res?.data) && res.data.length >= LIST_PAGE_CAP);
}

export function createAppController(overrides = {}) {
  const apiClient = overrides.api || api;
  const headless = Boolean(overrides.headless) || typeof document === "undefined";
  const isMac =
    typeof navigator !== "undefined" &&
    /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");

  const todayKey = overrides.todayKey || toCancunDateKey();
  const initialDateKeys = getLastNDaysKeys(84, todayKey);

  const state = {
    isMac,
    todayKey,
    view: "dashboard",
    createTab: "manual",
    templateCategory: "all",
    sourceFilter: "all",
    errorsMobileCol: "draft",

    // Data mode: real API by default; demo/worst-case strictly opt-in & read-only to API
    demoMode: false,
    demoVariant: "demo", // "demo" | "worst"
    demoData: null,

    apiStatus: "connecting", // "connecting" | "ok" | "demo" | "error"
    loadingInitial: true,
    loadError: "",

    decks: [],
    deckStats: {}, // { [deckId]: { total, due, mastered, cards, dueIds, cardsCapped, dueCapped, beyondCapCardIds, lastFullRefreshApplySeq } }
    selectedDeckId: "",
    lastGeneratedCards: [],

    templates: [],
    templatesLoading: false,
    templatesError: "",
    addedTemplateIds: new Set(),

    sources: [],
    sourcesLoading: false,
    sourcesError: "",

    errors: [],
    errorsLoading: false,
    errorsError: "",
    focusedErrorId: "",
    highlightedErrorId: "",

    heatmap: {
      dateKeys: initialDateKeys,
      counts: Object.fromEntries(initialDateKeys.map((k) => [k, 0])),
      loading: true,
      error: "",
    },
    sessionCompletedToday: 0,

    analytics: {
      preset: "all",
      start: "",
      end: "",
      data: null,
      loading: false,
      error: "",
    },

    study: {
      deckId: "",
      filterKind: "",
      remediationOnly: false,
      initialDueCount: 0,
      card: null,
      reveal: null,
      loading: false,
      revealing: false,
      grading: false,
      error: "",
      sessionHistory: [],
      audioLoading: false,
      audioUrl: "",
      audioError: "",
    },
  };

  /* ==========================================================================
     DOM References & Core UI Services
     ========================================================================== */

  const byId = (id) => (!headless && typeof document !== "undefined" ? document.getElementById(id) : null);

  const shellEl = byId("app-shell");
  const mainEl = byId("main-content");
  const mobileTitleEl = byId("mobile-view-title");
  const apiStatusLabelEl = byId("api-status-label");
  const apiStatusDotEl = byId("api-status-dot");
  const mobileStatusDotEl = byId("mobile-status-dot");
  const navBadgeDueEl = byId("nav-badge-due");
  const navBadgeErrorsEl = byId("nav-badge-errors");
  const mobileBadgeDueEl = byId("mobile-badge-due");
  const demoToggleEl = byId("demo-mode-toggle");
  const demoVariantBarEl = byId("demo-variant-bar");
  const demoBannerEl = byId("demo-banner");
  const demoBannerTitleEl = byId("demo-banner-title");
  const demoBannerDescEl = byId("demo-banner-desc");
  const themeToggleBtn = byId("theme-toggle-btn");
  const themeToggleLabel = byId("theme-toggle-label");
  const themeToggleIcon = byId("theme-toggle-icon");
  const mobileThemeIcon = byId("mobile-theme-icon");
  const themeColorMeta = byId("theme-color-meta");
  const cmdShortcutHint = byId("cmd-shortcut-hint");

  const toast = overrides.toast || (
    !headless
      ? createToastManager(byId("toast-region"))
      : { show: () => {} }
  );

  let modalActionSeq = 0;
  let inspectCardSeq = 0;
  let errorsRequestSeq = 0;
  let errorsListApplySeq = 0;
  let lastCompleteErrorsApplySeq = 0;
  let focusErrorRequestSeq = 0;
  let pinnedRevalidateSeq = 0;
  let pinnedApplySeq = 0;
  let pinnedFocusedError = null;
  const deletedErrorIds = new Set();

  let deckStatsApplySeq = 0;
  const deckFullRefreshReqSeq = {};
  const deckFullRefreshAppliedReqSeq = {};
  const deckDueRefreshSeq = {};
  const deckDueAppliedSeq = {};

  const rawModal = overrides.modal || (
    !headless
      ? createModalManager({
          backdrop: byId("modal-backdrop"),
          panel: byId("modal-panel"),
          titleEl: byId("modal-title"),
          bodyEl: byId("modal-body"),
          closeBtn: byId("modal-close-btn"),
        })
      : {
          _open: false,
          open() {
            this._open = true;
          },
          close() {
            this._open = false;
          },
          isOpen() {
            return this._open;
          },
        }
  );

  const modal = {
    open(opts) {
      modalActionSeq += 1;
      return rawModal.open(opts);
    },
    close(opts) {
      modalActionSeq += 1;
      return rawModal.close(opts);
    },
    isOpen() {
      return rawModal.isOpen();
    },
  };

  function scrollSelectorIntoView(selector) {
    if (overrides.scrollSelectorIntoView) {
      overrides.scrollSelectorIntoView(selector);
      return;
    }
    if (headless || typeof document === "undefined") return;
    const scroll = () => {
      const target = document.querySelector(selector);
      if (target && typeof target.scrollIntoView === "function") {
        target.scrollIntoView({ block: "center", behavior: "smooth" });
      }
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(scroll);
    else scroll();
  }

/* ==========================================================================
   Theme Management (Dark default, persisted in localStorage)
   ========================================================================== */

function applyTheme(theme) {
  const normalized = theme === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = normalized;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, normalized);
  } catch {
    // Ignore storage restriction
  }
  if (themeColorMeta) {
    themeColorMeta.setAttribute("content", normalized === "light" ? "#f5f6f8" : "#0b0c0f");
  }
  const nextIcon = normalized === "light" ? "moon" : "sun";
  if (themeToggleLabel) {
    themeToggleLabel.textContent = normalized === "light" ? "Tema oscuro" : "Tema claro";
  }
  if (themeToggleIcon) themeToggleIcon.replaceChildren(createIcon(nextIcon, 16));
  if (mobileThemeIcon) mobileThemeIcon.replaceChildren(createIcon(nextIcon, 16));
}

function initTheme() {
  let saved = "dark";
  try {
    saved = localStorage.getItem(THEME_STORAGE_KEY) || "dark";
  } catch {
    saved = "dark";
  }
  applyTheme(saved);
}

function toggleTheme() {
  const current = document.documentElement.dataset.theme === "light" ? "light" : "dark";
  applyTheme(current === "light" ? "dark" : "light");
}

/* ==========================================================================
   Status, Badges & Shell Chrome
   ========================================================================== */

function updateChrome() {
  if (overrides.updateChrome) {
    overrides.updateChrome(state);
    return;
  }
  if (headless || !shellEl) return;

  const isFocus = state.view === "study";
  shellEl.classList.toggle("focus-active", isFocus);
  document.body.classList.toggle("focus-mode-body", isFocus);

  if (mobileTitleEl) {
    mobileTitleEl.textContent = VIEW_TITLES[state.view] || "Cabina";
  }

  document.querySelectorAll("[data-view]").forEach((btn) => {
    const active = btn.dataset.view === state.view;
    if (active) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  });

  // Status indicator
  const statusMap = {
    connecting: { dot: "", label: "Conectando…" },
    ok: { dot: "ok", label: "API local activa" },
    demo: {
      dot: "demo",
      label: state.demoVariant === "worst" ? "Peor caso (solo vista)" : "Datos demo (solo vista)",
    },
    error: { dot: "error", label: "API sin conexión" },
  };
  const st = statusMap[state.apiStatus] || statusMap.connecting;
  if (apiStatusLabelEl) apiStatusLabelEl.textContent = st.label;
  if (apiStatusDotEl) apiStatusDotEl.dataset.status = st.dot;
  if (mobileStatusDotEl) mobileStatusDotEl.dataset.status = st.dot;

  // Demo controls & banner
  if (demoToggleEl) demoToggleEl.checked = state.demoMode;
  if (demoVariantBarEl) demoVariantBarEl.hidden = !state.demoMode;
  if (demoBannerEl) demoBannerEl.hidden = !state.demoMode;
  if (state.demoMode && demoBannerTitleEl && demoBannerDescEl) {
    demoBannerTitleEl.textContent =
      state.demoVariant === "worst" ? "Modo Peor caso (break-ui)" : "Modo Datos demo";
    demoBannerDescEl.textContent =
      state.demoVariant === "worst"
        ? "Datos extremos en memoria (IDs > 2^53, nombres largos, 0/1/10,000 tarjetas) — nunca escribe en la API."
        : "Vista de demostración en memoria — ninguna acción escribe en la API.";
  }
  document.querySelectorAll("[data-demo-variant]").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(btn.dataset.demoVariant === state.demoVariant));
  });

  // Navigation badges
  const totalDue = state.decks.reduce((acc, d) => acc + (state.deckStats[d.id]?.due ?? 0), 0);
  if (navBadgeDueEl) {
    navBadgeDueEl.hidden = totalDue <= 0;
    navBadgeDueEl.textContent = formatCompactCount(totalDue);
  }
  if (mobileBadgeDueEl) {
    mobileBadgeDueEl.hidden = totalDue <= 0;
  }

  const draftErrors = state.errors.filter((e) => e.status === "draft").length;
  if (navBadgeErrorsEl) {
    navBadgeErrorsEl.hidden = draftErrors <= 0;
    navBadgeErrorsEl.textContent = formatCompactCount(draftErrors);
  }
}

function renderIfView(...views) {
  if (views.includes(state.view)) {
    render();
  } else {
    updateChrome();
  }
}

function hasUnsavedMainFormInput() {
  if (overrides.hasUnsavedMainFormInput) return overrides.hasUnsavedMainFormInput();
  if (headless || !mainEl) return false;
  const active = document.activeElement;
  if (active && mainEl.contains(active) && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) {
    return true;
  }
  for (const el of mainEl.querySelectorAll("textarea, input[type='text'], input[type='url']")) {
    if (el.value && el.value.trim().length > 0) return true;
  }
  return false;
}

function render() {
  updateChrome();
  if (overrides.render) {
    overrides.render({ state, actions });
    return;
  }
  if (headless || !mainEl) return;
  const ctx = { state, actions };
  let content;
  switch (state.view) {
    case "study":
      content = renderStudyView(ctx);
      break;
    case "create":
      content = renderCreateView(ctx);
      break;
    case "errors":
      content = renderErrorsView(ctx);
      break;
    case "analytics":
      content = renderAnalyticsView(ctx);
      break;
    default:
      content = renderDashboardView(ctx);
      break;
  }
  mainEl.replaceChildren(content);
}

/* ==========================================================================
   Demo / Worst-Case In-Memory Helpers (NEVER write to API)
   ========================================================================== */

let demoSeq = 9000;
function nextDemoId() {
  demoSeq += 1;
  return state.demoVariant === "worst"
    ? `900719925474100${demoSeq}`
    : String(demoSeq);
}

function computeDemoDeckStats(data) {
  const stats = {};
  for (const deck of data.decks) {
    const cards = data.cards.filter((c) => c.deck_id === deck.id);
    const dueCards = cards.filter((c) => c.due_date <= state.todayKey);
    const dueIds = new Set(dueCards.map((c) => c.id));
    if (deck._syntheticTotalCards !== undefined) {
      stats[deck.id] = {
        total: deck._syntheticTotalCards,
        due: deck._syntheticDueCards,
        mastered: deck._syntheticMasteredCards,
        cards,
        dueIds,
        cardsCapped: false,
        dueCapped: false,
        beyondCapCardIds: new Set(),
        lastFullRefreshApplySeq: 0,
        hasFullStats: true,
      };
    } else {
      const mastery = computeDeckMastery(cards);
      stats[deck.id] = {
        total: cards.length,
        due: dueCards.length,
        mastered: mastery.mastered,
        cards,
        dueIds,
        cardsCapped: false,
        dueCapped: false,
        beyondCapCardIds: new Set(),
        lastFullRefreshApplySeq: 0,
        hasFullStats: true,
      };
    }
  }
  return stats;
}

function resetLinkbackTracking() {
  inspectCardSeq += 1;
  errorsRequestSeq += 1;
  errorsListApplySeq += 1;
  lastCompleteErrorsApplySeq = 0;
  focusErrorRequestSeq += 1;
  pinnedRevalidateSeq += 1;
  pinnedApplySeq += 1;
  pinnedFocusedError = null;
  deletedErrorIds.clear();
  state.focusedErrorId = "";
  state.highlightedErrorId = "";
}

function loadDemoDataset(variant = "demo") {
  dataModeEpoch += 1;
  studyRequestSeq += 1;
  resetLinkbackTracking();
  modal.close({ immediate: true });
  clearStudyAudio();

  state.demoMode = true;
  state.demoVariant = variant;
  state.apiStatus = "demo";
  state.loadingInitial = false;
  state.loadError = "";
  state.demoData = variant === "worst" ? buildWorstCaseDataset() : buildDemoDataset();

  state.decks = state.demoData.decks;
  state.deckStats = computeDemoDeckStats(state.demoData);
  state.selectedDeckId = state.decks[0]?.id || "";
  state.templates = state.demoData.templates;
  state.templatesLoading = false;
  state.templatesError = "";
  state.sources = state.demoData.sources;
  state.sourcesLoading = false;
  state.sourcesError = "";
  state.errors = state.demoData.errors;
  state.errorsLoading = false;
  state.errorsError = "";
  state.heatmap = {
    dateKeys: initialDateKeys,
    counts: { ...state.demoData.heatmapCounts },
    loading: false,
    error: "",
  };
  state.analytics = {
    ...state.analytics,
    data: state.demoData.analytics,
    loading: false,
    error: "",
  };

  syncUrlDemoParam(variant);
  if (state.view === "study" && state.decks[0]) {
    actions.startStudy(state.decks[0].id);
  } else {
    render();
  }
}

function syncUrlDemoParam(mode) {
  if (headless || typeof window === "undefined") return;
  try {
    const url = new URL(window.location.href);
    if (!mode) url.searchParams.delete("data");
    else url.searchParams.set("data", mode);
    window.history.replaceState({}, "", url.toString());
  } catch {
    // Ignore history API restrictions
  }
}

/* ==========================================================================
   Real API Loaders & Link-Back Race-Safety Helpers
   ========================================================================== */

let heatmapSeq = 0;
let dataModeEpoch = 0;
let studyRequestSeq = 0;

function ensureDeckStatsEntry(deckId) {
  if (!state.deckStats[deckId]) {
    state.deckStats[deckId] = {
      total: 0,
      due: 0,
      mastered: 0,
      cards: [],
      dueIds: new Set(),
      cardsCapped: true,
      dueCapped: false,
      beyondCapCardIds: new Set(),
      lastFullRefreshApplySeq: 0,
      hasFullStats: false,
    };
  }
  const st = state.deckStats[deckId];
  if (!(st.dueIds instanceof Set)) st.dueIds = new Set();
  if (!(st.beyondCapCardIds instanceof Set)) st.beyondCapCardIds = new Set();
  return st;
}

function findCardInDeckStats(cardId) {
  const targetId = String(cardId);
  let best = null;
  for (const [deckId, stats] of Object.entries(state.deckStats)) {
    const cards = Array.isArray(stats?.cards) ? stats.cards : [];
    const index = cards.findIndex((c) => c.id === targetId);
    if (index < 0) continue;
    const applySeq = stats?.lastFullRefreshApplySeq || 0;
    const isBeyondCap = Boolean(stats?.beyondCapCardIds?.has(targetId));
    if (
      !best ||
      applySeq > best.applySeq ||
      (applySeq === best.applySeq && best.isBeyondCap && !isBeyondCap)
    ) {
      best = {
        deckId,
        card: cards[index],
        index,
        isBeyondCap,
        applySeq,
      };
    }
  }
  return best;
}

function markLocalDueMutation(deckId) {
  const nextSeq = (deckDueRefreshSeq[deckId] = (deckDueRefreshSeq[deckId] || 0) + 1);
  deckDueAppliedSeq[deckId] = nextSeq;
}

async function refreshDeckDueCount(deckId) {
  if (state.demoMode) return;
  const openedEpoch = dataModeEpoch;
  const seq = (deckDueRefreshSeq[deckId] = (deckDueRefreshSeq[deckId] || 0) + 1);
  const dueRes = await apiClient.listDueCards(deckId);
  if (state.demoMode || openedEpoch !== dataModeEpoch) return;
  // #124.3 & #125.2: Abort if a newer due refresh OR newer full deck refresh already applied for this deck
  if ((deckDueAppliedSeq[deckId] || 0) > seq) return;
  if (!dueRes.ok) return;
  const stats = state.deckStats[deckId];
  if (!stats) return;
  deckDueAppliedSeq[deckId] = seq;
  const dueData = Array.isArray(dueRes.data) ? dueRes.data : [];
  stats.due = dueData.length;
  stats.dueIds = new Set(dueData.map((c) => c.id));
  stats.dueCapped = isListCapped(dueRes);
  updateChrome();
}

function removeCardFromDueAcrossDecks(cardId, removedLoc = null) {
  const targetId = String(cardId);
  const refreshedDecks = new Set();
  // #118 Scenario B, #114.3 & #127.3: Scan all loaded decks for dueIds containing targetId
  for (const [dId, st] of Object.entries(state.deckStats)) {
    if (!st) continue;
    const inDueIds = st.dueIds instanceof Set && st.dueIds.has(targetId);
    if (inDueIds) {
      st.dueIds.delete(targetId);
      if (st.dueCapped) {
        refreshedDecks.add(dId);
        refreshDeckDueCount(dId);
      } else {
        if (st.due > 0) st.due -= 1;
        // #127.3: Advance due seq so an older in-flight full refresh cannot undo this local correction
        markLocalDueMutation(dId);
      }
    }
  }
  if (removedLoc && !refreshedDecks.has(removedLoc.deckId)) {
    const st = state.deckStats[removedLoc.deckId];
    const wasDue = Boolean(removedLoc.card?.due_date && removedLoc.card.due_date <= state.todayKey);
    if (st && wasDue && st.dueCapped) {
      refreshDeckDueCount(removedLoc.deckId);
    }
  }
}

function upsertCardInDeckStats(card, { skipDueAdjustment = false, markBeyondCap = true } = {}) {
  const isDue = Boolean(card.due_date && card.due_date <= state.todayKey);

  // #116.3: Handle cross-deck move between loaded decks (remove any stale copy in other decks)
  for (const [dId, oldStats] of Object.entries(state.deckStats)) {
    if (dId === card.deck_id || !oldStats || !Array.isArray(oldStats.cards)) continue;
    const prevIdx = oldStats.cards.findIndex((c) => c.id === card.id);
    if (prevIdx < 0) continue;
    const prevCard = oldStats.cards[prevIdx];
    oldStats.cards = [...oldStats.cards.slice(0, prevIdx), ...oldStats.cards.slice(prevIdx + 1)];
    if (oldStats.total > 0) oldStats.total -= 1;
    oldStats.mastered = computeDeckMastery(oldStats.cards).mastered;
    oldStats.beyondCapCardIds?.delete(card.id);

    const wasDueInOld =
      oldStats.dueIds?.has(card.id) ||
      Boolean(prevCard?.due_date && prevCard.due_date <= state.todayKey);
    oldStats.dueIds?.delete(card.id);
    if (wasDueInOld) {
      if (oldStats.dueCapped) {
        refreshDeckDueCount(dId);
      } else {
        if (oldStats.due > 0) oldStats.due -= 1;
        markLocalDueMutation(dId);
      }
    }
  }

  const stats = ensureDeckStatsEntry(card.deck_id);
  const idx = stats.cards.findIndex((c) => c.id === card.id);

  if (idx >= 0) {
    const prevCard = stats.cards[idx];
    stats.cards = [...stats.cards.slice(0, idx), card, ...stats.cards.slice(idx + 1)];
    stats.mastered = computeDeckMastery(stats.cards).mastered;
    if (!skipDueAdjustment) {
      const wasDue =
        stats.dueIds.has(card.id) ||
        Boolean(prevCard?.due_date && prevCard.due_date <= state.todayKey);
      if (wasDue && !isDue) {
        stats.dueIds.delete(card.id);
        if (stats.dueCapped) {
          refreshDeckDueCount(card.deck_id);
        } else {
          if (stats.due > 0) stats.due -= 1;
          markLocalDueMutation(card.deck_id);
        }
      } else if (!wasDue && isDue) {
        if (stats.dueCapped) {
          refreshDeckDueCount(card.deck_id);
        } else {
          stats.dueIds.add(card.id);
          stats.due += 1;
          markLocalDueMutation(card.deck_id);
        }
      }
    }
  } else {
    // Uncached card (e.g., beyond 1,000-card list cap or moved from another deck)
    stats.cards = [...stats.cards, card];
    stats.total = Math.max(stats.total + 1, stats.cards.length);
    stats.mastered = computeDeckMastery(stats.cards).mastered;
    if (markBeyondCap) {
      stats.beyondCapCardIds.add(card.id);
    }
    if (!skipDueAdjustment) {
      // #118 Scenario A: Card was in dueIds but has been reviewed elsewhere (!isDue)
      if (stats.dueIds.has(card.id)) {
        if (!isDue) {
          stats.dueIds.delete(card.id);
          if (stats.dueCapped) {
            refreshDeckDueCount(card.deck_id);
          } else {
            if (stats.due > 0) stats.due -= 1;
            markLocalDueMutation(card.deck_id);
          }
        }
      } else if (isDue) {
        if (stats.dueCapped) {
          refreshDeckDueCount(card.deck_id);
        } else {
          stats.dueIds.add(card.id);
          stats.due += 1;
          markLocalDueMutation(card.deck_id);
        }
      }
    }
  }

  updateChrome();
}

function upsertErrorInState(errorItem) {
  if (!errorItem || !errorItem.id) return false;
  if (deletedErrorIds.has(errorItem.id)) return false; // #114.1
  if (pinnedFocusedError?.id === errorItem.id || state.focusedErrorId === errorItem.id) {
    pinnedRevalidateSeq += 1; // #126: invalidate any in-flight revalidation for this focused/pinned error
  }
  const idx = state.errors.findIndex((e) => e.id === errorItem.id);
  if (idx >= 0) {
    state.errors = [
      ...state.errors.slice(0, idx),
      errorItem,
      ...state.errors.slice(idx + 1),
    ];
  } else {
    state.errors = [errorItem, ...state.errors];
  }
  // #122.2: Sync mobile column immediately on focused error status transition
  if (state.focusedErrorId === errorItem.id && errorItem.status) {
    state.errorsMobileCol = errorItem.status;
  }
  return true;
}

function clearFocusIf(errorId) {
  if (state.focusedErrorId === errorId) state.focusedErrorId = "";
  if (state.highlightedErrorId === errorId) state.highlightedErrorId = "";
  if (pinnedFocusedError?.id === errorId) pinnedFocusedError = null;
}

async function revalidatePinnedError(errorId) {
  if (state.demoMode) return;
  const targetId = String(errorId);
  if (deletedErrorIds.has(targetId)) return;
  const openedEpoch = dataModeEpoch;
  const revSeq = ++pinnedRevalidateSeq;
  const applySeqAtStart = errorsListApplySeq;
  const pinnedApplySeqAtStart = pinnedApplySeq;

  const res = await apiClient.getError(targetId);
  if (state.demoMode || openedEpoch !== dataModeEpoch) return; // #114.2
  // #112.1 & #126: Invalidated by a newer board list application, newer revalidation, or newer local mutation
  if (
    revSeq !== pinnedRevalidateSeq ||
    errorsListApplySeq !== applySeqAtStart ||
    pinnedApplySeq !== pinnedApplySeqAtStart
  ) {
    return;
  }
  if (deletedErrorIds.has(targetId)) return; // #114.1
  // #112.1: Never replace pinnedFocusedError if user focused a different error B
  if (state.focusedErrorId && state.focusedErrorId !== targetId) return;
  if (pinnedFocusedError && pinnedFocusedError.id !== targetId) return;

  if (res.status === 404) {
    deletedErrorIds.add(targetId);
    state.errors = state.errors.filter((e) => e.id !== targetId);
    clearFocusIf(targetId);
    renderIfView("errors");
    return;
  }
  if (!res.ok || !res.data) return;

  pinnedApplySeq += 1; // #116.1
  pinnedFocusedError = res.data;
  upsertErrorInState(res.data);
  renderIfView("errors");
}

function applyErrorsList(items, { capped = false } = {}) {
  const freshList = (Array.isArray(items) ? items : []).filter((e) => !deletedErrorIds.has(e.id));
  errorsListApplySeq += 1; // #96
  pinnedRevalidateSeq += 1; // #112.1: invalidate pending revalidatePinnedError lookups
  if (!capped) {
    lastCompleteErrorsApplySeq = errorsListApplySeq; // #120.1
    // #127.1: Complete reload omitting previously known error IDs proves deletion on server;
    // record them in deletedErrorIds so delayed mutations (e.g. discardError) cannot resurrect them.
    const freshIds = new Set(freshList.map((e) => e.id));
    for (const prev of state.errors) {
      if (prev?.id && !freshIds.has(prev.id)) {
        deletedErrorIds.add(prev.id);
      }
    }
    if (pinnedFocusedError?.id && !freshIds.has(pinnedFocusedError.id)) {
      deletedErrorIds.add(pinnedFocusedError.id);
    }
    if (state.focusedErrorId && !freshIds.has(state.focusedErrorId)) {
      deletedErrorIds.add(state.focusedErrorId);
    }
  }

  let nextErrors = freshList;
  let needsRevalidateId = "";

  // #125.3: Protect an actively focused row across capped reloads even if not yet pinned
  const effectivePinned =
    pinnedFocusedError ||
    (state.focusedErrorId
      ? state.errors.find((e) => e.id === state.focusedErrorId) || null
      : null);

  if (effectivePinned) {
    const pinnedId = effectivePinned.id;
    if (deletedErrorIds.has(pinnedId)) {
      clearFocusIf(pinnedId);
    } else {
      const inFresh = freshList.find((e) => e.id === pinnedId);
      if (inFresh) {
        pinnedFocusedError = inFresh;
        pinnedApplySeq += 1;
      } else if (!capped) {
        // Complete reload omitted the pinned error -> deleted on server
        deletedErrorIds.add(pinnedId);
        clearFocusIf(pinnedId);
      } else {
        // #94 & #125.3: Capped reload omitted focused error -> preserve & revalidate
        pinnedFocusedError = effectivePinned;
        nextErrors = [pinnedFocusedError, ...freshList];
        needsRevalidateId = pinnedId;
      }
    }
  }

  state.errors = nextErrors;
  state.errorsError = "";

  if (state.focusedErrorId) {
    const focused = state.errors.find((e) => e.id === state.focusedErrorId);
    if (focused && focused.status) {
      state.errorsMobileCol = focused.status;
    }
  }

  if (needsRevalidateId) {
    revalidatePinnedError(needsRevalidateId);
  }
}

async function refreshDeckStats(decks) {
  if (state.demoMode) return;
  const openedEpoch = dataModeEpoch;
  const deckList = Array.isArray(decks) ? decks : [];
  const validDeckIds = new Set(deckList.map((d) => d.id));

  await Promise.all(
    deckList.map(async (deck) => {
      const reqSeq = (deckFullRefreshReqSeq[deck.id] = (deckFullRefreshReqSeq[deck.id] || 0) + 1);
      const dueReqSeq = (deckDueRefreshSeq[deck.id] = (deckDueRefreshSeq[deck.id] || 0) + 1);
      const [dueRes, cardsRes] = await Promise.all([
        apiClient.listDueCards(deck.id),
        apiClient.listCards(deck.id),
      ]);
      if (state.demoMode || openedEpoch !== dataModeEpoch) return;
      if ((deckFullRefreshAppliedReqSeq[deck.id] || 0) > reqSeq) return;
      deckFullRefreshAppliedReqSeq[deck.id] = reqSeq;

      const prev = ensureDeckStatsEntry(deck.id);

      let cards = prev.cards;
      let total = prev.total;
      let mastered = prev.mastered;
      let cardsCapped = prev.cardsCapped !== undefined ? prev.cardsCapped : true;
      let beyondCapCardIds = new Set(prev.beyondCapCardIds);
      let lastFullRefreshApplySeq = prev.lastFullRefreshApplySeq || 0;

      if (cardsRes.ok) {
        cards = Array.isArray(cardsRes.data) ? cardsRes.data : [];
        total = cards.length;
        mastered = computeDeckMastery(cards).mastered;
        cardsCapped = isListCapped(cardsRes);
        beyondCapCardIds = new Set();
        deckStatsApplySeq += 1;
        lastFullRefreshApplySeq = deckStatsApplySeq;
      }
      // #120.2: A failed card-list request must NEVER produce cardsCapped === false.

      let due = prev.due;
      let dueIds = new Set(prev.dueIds);
      let dueCapped = Boolean(prev.dueCapped);

      // #124.3 & #125.2: Preserve fresher due state if a newer refreshDeckDueCount already applied
      if (dueRes.ok && (deckDueAppliedSeq[deck.id] || 0) <= dueReqSeq) {
        const dueData = Array.isArray(dueRes.data) ? dueRes.data : [];
        due = dueData.length;
        dueIds = new Set(dueData.map((c) => c.id));
        dueCapped = isListCapped(dueRes);
        deckDueAppliedSeq[deck.id] = dueReqSeq;
      }

      state.deckStats[deck.id] = {
        total,
        due,
        mastered,
        cards,
        dueIds,
        cardsCapped,
        dueCapped,
        beyondCapCardIds,
        lastFullRefreshApplySeq,
        hasFullStats: Boolean(prev.hasFullStats || (cardsRes.ok && dueRes.ok)),
      };
    })
  );

  if (state.demoMode || openedEpoch !== dataModeEpoch) return;
  const liveDeckIds = new Set(state.decks.map((d) => d.id));
  for (const id of Object.keys(state.deckStats)) {
    if (!liveDeckIds.has(id) && !validDeckIds.has(id)) {
      delete state.deckStats[id];
    }
  }
}

async function refreshHeatmap() {
  if (state.demoMode) return;
  const seq = ++heatmapSeq;
  state.heatmap.loading = true;
  state.heatmap.error = "";
  renderIfView("dashboard", "analytics");

  const res = await fetchRealHeatmap(state.heatmap.dateKeys);
  if (seq !== heatmapSeq || state.demoMode) return;
  state.heatmap.loading = false;
  if (res.ok) {
    state.heatmap.counts = res.counts;
    state.heatmap.error = "";
  } else {
    state.heatmap.error = res.error;
  }
  renderIfView("dashboard", "analytics");
}

async function loadTemplates() {
  if (state.demoMode) return;
  state.templatesLoading = true;
  state.templatesError = "";
  if (state.view === "create" && state.createTab === "templates") render();
  else updateChrome();
  const res = await apiClient.listTemplates();
  if (state.demoMode) return;
  state.templatesLoading = false;
  if (res.ok) {
    state.templates = Array.isArray(res.data) ? res.data : [];
  } else {
    state.templatesError = res.error;
  }
  if (state.view === "create" && state.createTab === "templates") render();
  else updateChrome();
}

async function loadSources() {
  if (state.demoMode) return;
  state.sourcesLoading = true;
  state.sourcesError = "";
  if (state.view === "create" && state.createTab === "sources" && !hasUnsavedMainFormInput()) render();
  else updateChrome();
  const res = await apiClient.listSources();
  if (state.demoMode) return;
  state.sourcesLoading = false;
  if (res.ok) {
    state.sources = res.data;
  } else {
    state.sourcesError = res.error;
  }
  if (state.view === "create" && state.createTab === "sources" && !hasUnsavedMainFormInput()) render();
  else updateChrome();
}

async function loadErrors() {
  if (state.demoMode) return;
  const openedEpoch = dataModeEpoch;
  const reqSeq = ++errorsRequestSeq;
  state.errorsLoading = state.errors.length === 0;
  state.errorsError = "";
  renderIfView("errors");
  const res = await apiClient.listErrors();
  if (state.demoMode || openedEpoch !== dataModeEpoch || reqSeq !== errorsRequestSeq) return;
  state.errorsLoading = false;
  if (res.ok) {
    applyErrorsList(res.data, { capped: isListCapped(res) });
  } else {
    state.errorsError = res.error;
  }
  renderIfView("errors");
}

async function loadAnalytics() {
  if (state.demoMode) {
    renderIfView("analytics");
    return;
  }
  state.analytics.loading = true;
  state.analytics.error = "";
  renderIfView("analytics");
  const res = await apiClient.learningSummary({
    start: state.analytics.start,
    end: state.analytics.end,
  });
  if (state.demoMode) return;
  state.analytics.loading = false;
  if (res.ok) {
    state.analytics.data = res.data;
  } else {
    state.analytics.error = res.error;
  }
  renderIfView("analytics");
}

async function refreshAll() {
  if (state.demoMode) {
    loadDemoDataset(state.demoVariant);
    return;
  }

  const refreshEpoch = dataModeEpoch;
  const errReqSeq = ++errorsRequestSeq;
  state.loadError = "";
  const [healthRes, decksRes, errorsRes, templatesRes, sourcesRes] = await Promise.all([
    apiClient.health(),
    apiClient.listDecks(),
    apiClient.listErrors(),
    apiClient.listTemplates(),
    apiClient.listSources(),
  ]);

  if (state.demoMode || refreshEpoch !== dataModeEpoch) return;
  state.loadingInitial = false;
  state.templatesLoading = false;
  state.sourcesLoading = false;
  state.errorsLoading = false;

  if (!healthRes.ok && !decksRes.ok) {
    state.apiStatus = "error";
    state.loadError = decksRes.error || healthRes.error;
    state.heatmap.loading = false;
    state.study.loading = false;
    if (!(state.view === "create" && hasUnsavedMainFormInput())) render();
    else updateChrome();
    return;
  }

  state.apiStatus = healthRes.ok ? "ok" : "error";
  if (decksRes.ok) {
    state.decks = decksRes.data;
    if (!state.selectedDeckId || !state.decks.some((d) => d.id === state.selectedDeckId)) {
      state.selectedDeckId = state.decks[0]?.id || "";
    }
    await refreshDeckStats(state.decks);
    if (state.demoMode || refreshEpoch !== dataModeEpoch) return;
  } else {
    state.loadError = decksRes.error;
  }

  if (errorsRes.ok && errReqSeq === errorsRequestSeq) {
    applyErrorsList(errorsRes.data, { capped: isListCapped(errorsRes) });
  }
  if (templatesRes.ok) state.templates = Array.isArray(templatesRes.data) ? templatesRes.data : [];
  if (sourcesRes.ok) state.sources = sourcesRes.data;

  if (state.view === "study") {
    if (state.selectedDeckId) {
      await actions.startStudy(state.selectedDeckId);
    } else {
      state.study.loading = false;
      render();
    }
  } else if (state.view === "create" && hasUnsavedMainFormInput()) {
    updateChrome();
  } else {
    render();
  }
  refreshHeatmap();
  if (state.view === "analytics") loadAnalytics();
}

/* ==========================================================================
   Study Flow (Recall-First)
   ========================================================================== */

function clearStudyAudio() {
  if (state.study.audioUrl) {
    URL.revokeObjectURL(state.study.audioUrl);
    state.study.audioUrl = "";
  }
  state.study.audioError = "";
  state.study.audioLoading = false;
}

async function loadNextStudyCard() {
  studyRequestSeq += 1;
  const seq = studyRequestSeq;
  clearStudyAudio();
  const study = state.study;
  study.reveal = null;
  study.revealing = false;
  study.grading = false;
  study.error = "";

  if (!study.deckId) {
    study.card = null;
    study.loading = false;
    render();
    return;
  }

  if (state.demoMode) {
    const dueCards = state.demoData.cards.filter((c) => {
      if (c.deck_id !== study.deckId) return false;
      if (c.due_date > state.todayKey) return false;
      if (study.filterKind && c.kind !== study.filterKind) return false;
      if (study.remediationOnly && !c.error_id) return false;
      return true;
    });
    const next = dueCards[0] || null;
    study.card = next
      ? {
          card_id: next.id,
          deck_id: next.deck_id,
          front: next.front,
          kind: next.kind,
          source_label: next.source_label,
          error_id: next.error_id,
          due_date: next.due_date,
          repetitions: next.repetitions,
          interval_days: next.interval_days,
          ease_factor: next.ease_factor,
        }
      : null;
    study.loading = false;
    render();
    return;
  }

  study.loading = true;
  render();
  const res = await apiClient.studyNext(study.deckId, {
    kind: study.filterKind,
    remediationOnly: study.remediationOnly,
  });
  if (seq !== studyRequestSeq || state.study !== study || state.demoMode) return;
  study.loading = false;
  if (res.status === 204) {
    study.card = null;
  } else if (res.ok) {
    study.card = res.data;
  } else {
    study.card = null;
    study.error = res.error;
  }
  render();
}

/* ==========================================================================
   Command Palette (Instant — 0ms, Keyboard-First)
   ========================================================================== */

const cmdBackdrop = byId("command-palette-backdrop");
const cmdInput = byId("cmd-input");
const cmdResults = byId("cmd-results");

let cmdItems = [];
let cmdActiveIdx = 0;
let cmdPrevFocus = null;

function buildCommandList() {
  const list = [
    { group: "Vistas", icon: "cockpit", label: "Ir a Cabina (Inicio)", meta: "Vista", run: () => actions.navigate("dashboard") },
    { group: "Vistas", icon: "focus", label: "Abrir Modo foco", meta: "Estudiar", run: () => actions.startStudy(state.selectedDeckId || state.decks[0]?.id || "") },
    { group: "Vistas", icon: "sparkles", label: "Generar tarjetas desde texto", meta: "Crear", run: () => actions.navigate("create", { tab: "generate" }) },
    { group: "Vistas", icon: "create", label: "Crear tarjeta manual", meta: "Crear", run: () => actions.navigate("create", { tab: "manual" }) },
    { group: "Vistas", icon: "layers", label: "Galería de plantillas STAR / Networking", meta: "Plantillas", run: () => actions.navigate("create", { tab: "templates" }) },
    { group: "Vistas", icon: "external", label: "Gestionar fuentes de estudio", meta: "Fuentes", run: () => actions.navigate("create", { tab: "sources" }) },
    { group: "Vistas", icon: "errors", label: "Tablero de errores (3 columnas)", meta: "Errores", run: () => actions.navigate("errors") },
    { group: "Vistas", icon: "analytics", label: "Ver Analítica de aprendizaje", meta: "Analítica", run: () => actions.navigate("analytics") },
  ];

  state.decks.forEach((deck) => {
    const due = state.deckStats[deck.id]?.due ?? 0;
    list.push({
      group: "Mazos",
      icon: "focus",
      label: `Estudiar: ${deck.name}`,
      meta: due > 0 ? `${formatCompactCount(due)} hoy` : "Al día",
      run: () => actions.startStudy(deck.id),
    });
  });

  list.push(
    { group: "Acciones rápidas", icon: "create", label: "Nuevo mazo", meta: "Crear", run: () => actions.openNewDeckModal() },
    { group: "Acciones rápidas", icon: "sparkles", label: "Registrar o sugerir error de entrevista", meta: "Errores", run: () => actions.openCaptureErrorModal() },
    { group: "Acciones rápidas", icon: "sun", label: "Cambiar tema oscuro / claro", meta: "Apariencia", run: toggleTheme },
    {
      group: "Acciones rápidas",
      icon: "flask",
      label: state.demoMode ? "Salir de Datos demo (volver a API real)" : "Activar Datos demo (solo lectura)",
      meta: "Datos",
      run: () => actions.setDemoMode(!state.demoMode),
    }
  );

  return list;
}

function renderCommandResults() {
  const q = cmdInput.value.trim().toLowerCase();
  const all = buildCommandList();
  cmdItems = q
    ? all.filter((item) => `${item.label} ${item.group} ${item.meta}`.toLowerCase().includes(q))
    : all;
  cmdActiveIdx = Math.min(cmdActiveIdx, Math.max(0, cmdItems.length - 1));

  cmdResults.replaceChildren();
  if (cmdItems.length === 0) {
    cmdResults.append(h("div", { className: "cmd-empty", textContent: "Sin resultados para esa búsqueda." }));
    return;
  }

  let currentGroup = "";
  cmdItems.forEach((item, idx) => {
    if (item.group !== currentGroup) {
      currentGroup = item.group;
      cmdResults.append(h("div", { className: "cmd-group-label", textContent: currentGroup }));
    }
    const row = h(
      "button",
      {
        type: "button",
        role: "option",
        className: "cmd-item",
        "aria-selected": String(idx === cmdActiveIdx),
        onMouseenter: () => {
          cmdActiveIdx = idx;
          updateCmdSelection();
        },
        onClick: () => executeCommand(idx),
      },
      h("span", { className: "cmd-item-main" }, createIcon(item.icon, 15), h("span", { className: "cmd-item-label", textContent: item.label })),
      h("span", { className: "cmd-item-meta tabular", textContent: item.meta })
    );
    cmdResults.append(row);
  });
}

function updateCmdSelection() {
  const buttons = cmdResults.querySelectorAll(".cmd-item");
  buttons.forEach((btn, idx) => {
    const selected = idx === cmdActiveIdx;
    btn.setAttribute("aria-selected", String(selected));
    if (selected) btn.scrollIntoView({ block: "nearest" });
  });
}

function openCommandPalette() {
  if (!cmdBackdrop.hidden) return;
  cmdPrevFocus = document.activeElement;
  cmdBackdrop.hidden = false;
  cmdInput.value = "";
  cmdActiveIdx = 0;
  renderCommandResults();
  cmdInput.focus();
}

function closeCommandPalette() {
  if (cmdBackdrop.hidden) return;
  cmdBackdrop.hidden = true;
  if (cmdPrevFocus && typeof cmdPrevFocus.focus === "function") {
    cmdPrevFocus.focus();
  }
  cmdPrevFocus = null;
}

function executeCommand(idx) {
  const item = cmdItems[idx];
  closeCommandPalette();
  if (item) item.run();
}

if (!headless && cmdInput && cmdBackdrop) {
  cmdInput.addEventListener("input", () => {
    cmdActiveIdx = 0;
    renderCommandResults();
  });

  cmdInput.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (cmdItems.length) {
        cmdActiveIdx = (cmdActiveIdx + 1) % cmdItems.length;
        updateCmdSelection();
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (cmdItems.length) {
        cmdActiveIdx = (cmdActiveIdx - 1 + cmdItems.length) % cmdItems.length;
        updateCmdSelection();
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      executeCommand(cmdActiveIdx);
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeCommandPalette();
    }
  });

  cmdBackdrop.addEventListener("click", (e) => {
    if (e.target === cmdBackdrop) closeCommandPalette();
  });
}

/* ==========================================================================
   Application Actions
   ========================================================================== */

const actions = {
  refreshAll,
  refreshHeatmap,
  loadTemplates,
  loadSources,
  loadErrors,
  loadAnalytics,
  loadNextStudyCard,
  openCommandPalette,

  navigate(view, opts = {}) {
    modalActionSeq += 1;
    if (state.view === "study" && view !== "study") {
      clearStudyAudio();
    }
    state.view = view;
    if (opts.tab) state.createTab = opts.tab;
    render();
    if (view === "analytics" && !state.analytics.data && !state.demoMode) {
      loadAnalytics();
    } else if (view === "create" && state.createTab === "templates" && state.templates.length === 0) {
      loadTemplates();
    } else if (view === "create" && state.createTab === "sources" && state.sources.length === 0) {
      loadSources();
    } else if (view === "errors" && state.errors.length === 0 && !state.demoMode) {
      loadErrors();
    }
  },

  async focusError(errorId) {
    const targetId = String(errorId || "").trim();
    if (!targetId) return;

    modal.close({ immediate: true });
    if (state.view === "study") {
      clearStudyAudio();
    }
    state.view = "errors";

    if (state.demoMode) {
      const found = state.errors.find((e) => e.id === targetId);
      if (!found) {
        toast.show(`No se encontró ERR-${targetId}.`, { tone: "error" });
        render();
        return;
      }
      state.focusedErrorId = found.id;
      state.highlightedErrorId = found.id;
      state.errorsMobileCol = found.status || "draft";
      render();
      scrollSelectorIntoView(`[data-error-id="${found.id}"]`);
      return;
    }

    const openedEpoch = dataModeEpoch;
    const cached = state.errors.find((e) => e.id === targetId);

    // #92: Cached-error focus MUST NEVER bump errorsRequestSeq or invalidate an in-flight loadErrors()
    if (cached) {
      focusErrorRequestSeq += 1;
      pinnedRevalidateSeq += 1; // #112.1: cancel any pending revalidation for a previous error
      // #125.3: Pin the focused cached error so an in-flight or subsequent capped reload cannot drop it
      pinnedApplySeq += 1;
      pinnedFocusedError = cached;
      state.focusedErrorId = cached.id;
      state.highlightedErrorId = cached.id;
      state.errorsMobileCol = cached.status || "draft";
      render();
      scrollSelectorIntoView(`[data-error-id="${cached.id}"]`);
      return;
    }

    if (deletedErrorIds.has(targetId)) {
      toast.show(`ERR-${targetId} fue eliminado.`, { tone: "error" });
      render();
      return;
    }

    const fSeq = ++focusErrorRequestSeq;
    pinnedRevalidateSeq += 1; // #112.1: switching focus cancels older revalidation
    if (pinnedFocusedError && pinnedFocusedError.id !== targetId) {
      pinnedFocusedError = null;
    }
    state.focusedErrorId = targetId;
    state.highlightedErrorId = targetId;
    const applySeqAtFetch = errorsListApplySeq;
    const pinnedApplySeqAtFetch = pinnedApplySeq;
    render();

    const res = await apiClient.getError(targetId);
    // #114.2 & #116.1
    if (state.demoMode || openedEpoch !== dataModeEpoch) return;
    if (fSeq !== focusErrorRequestSeq) return;
    if (deletedErrorIds.has(targetId)) {
      clearFocusIf(targetId);
      renderIfView("errors");
      return;
    }

    if (!res.ok || !res.data) {
      if (res.status === 404) {
        deletedErrorIds.add(targetId);
      }
      clearFocusIf(targetId);
      toast.show(res.error || `No se encontró ERR-${targetId}.`, { tone: "error" });
      renderIfView("errors");
      return;
    }

    // #116.1: Do not overwrite a newer revalidatePinnedError result applied to pinnedFocusedError
    if (pinnedApplySeq > pinnedApplySeqAtFetch && pinnedFocusedError?.id === targetId) {
      state.errorsError = "";
      state.focusedErrorId = targetId;
      state.highlightedErrorId = targetId;
      if (pinnedFocusedError.status) state.errorsMobileCol = pinnedFocusedError.status;
      renderIfView("errors");
      scrollSelectorIntoView(`[data-error-id="${targetId}"]`);
      return;
    }

    let errorData = res.data;
    let needsPostPinRevalidate = false;

    // #96 & #120.1: Any board list application completed while GET /errors/{id} was in flight
    if (errorsListApplySeq > applySeqAtFetch) {
      const inList = state.errors.find((e) => e.id === targetId);
      if (inList) {
        // #96: Fresh board list already has newer data for targetId; never overwrite with stale getError
        state.errorsError = "";
        pinnedApplySeq += 1;
        pinnedFocusedError = inList;
        state.focusedErrorId = inList.id;
        state.highlightedErrorId = inList.id;
        state.errorsMobileCol = inList.status || "draft";
        renderIfView("errors");
        scrollSelectorIntoView(`[data-error-id="${inList.id}"]`);
        return;
      }

      // #120.1: A complete (uncapped) reload ran after applySeqAtFetch and omitted targetId -> deletion evidence
      if (lastCompleteErrorsApplySeq > applySeqAtFetch) {
        deletedErrorIds.add(targetId);
        clearFocusIf(targetId);
        toast.show(`ERR-${targetId} ya no existe.`, { tone: "error" });
        renderIfView("errors");
        return;
      }

      // Only capped reload(s) ran while getError was in flight: re-fetch fresh instead of pinning stale text (#96)
      const applySeq2 = errorsListApplySeq;
      const pinnedApplySeq2 = pinnedApplySeq;
      const freshRes = await apiClient.getError(targetId);
      if (state.demoMode || openedEpoch !== dataModeEpoch) return;
      if (fSeq !== focusErrorRequestSeq) return;
      if (deletedErrorIds.has(targetId)) {
        clearFocusIf(targetId);
        renderIfView("errors");
        return;
      }
      if (!freshRes.ok || !freshRes.data) {
        if (freshRes.status === 404) deletedErrorIds.add(targetId);
        clearFocusIf(targetId);
        toast.show(freshRes.error || `No se encontró ERR-${targetId}.`, { tone: "error" });
        renderIfView("errors");
        return;
      }
      if (pinnedApplySeq > pinnedApplySeq2 && pinnedFocusedError?.id === targetId) {
        state.errorsError = "";
        state.focusedErrorId = targetId;
        state.highlightedErrorId = targetId;
        if (pinnedFocusedError.status) state.errorsMobileCol = pinnedFocusedError.status;
        renderIfView("errors");
        return;
      }
      if (errorsListApplySeq > applySeq2) {
        const inList2 = state.errors.find((e) => e.id === targetId);
        if (inList2) {
          state.errorsError = "";
          pinnedApplySeq += 1;
          pinnedFocusedError = inList2;
          state.focusedErrorId = inList2.id;
          state.highlightedErrorId = inList2.id;
          state.errorsMobileCol = inList2.status || "draft";
          renderIfView("errors");
          scrollSelectorIntoView(`[data-error-id="${inList2.id}"]`);
          return;
        }
        if (lastCompleteErrorsApplySeq > applySeq2) {
          deletedErrorIds.add(targetId);
          clearFocusIf(targetId);
          toast.show(`ERR-${targetId} ya no existe.`, { tone: "error" });
          renderIfView("errors");
          return;
        }
        // #125.3: Only capped reload(s) landed during lookup #2 -> pin & upsert freshRes.data
        // instead of leaving focusedErrorId pointing to a missing row, then revalidate.
        needsPostPinRevalidate = true;
      }
      errorData = freshRes.data;
    }

    // #90.3: Clear stale errorsError on successful GET /errors/{id}
    state.errorsError = "";
    pinnedApplySeq += 1;
    pinnedFocusedError = errorData;
    upsertErrorInState(errorData);
    state.focusedErrorId = errorData.id;
    state.highlightedErrorId = errorData.id;
    state.errorsMobileCol = errorData.status || "draft";
    renderIfView("errors");
    scrollSelectorIntoView(`[data-error-id="${errorData.id}"]`);
    if (needsPostPinRevalidate) {
      revalidatePinnedError(errorData.id);
    }
  },

  async inspectLinkedCard(cardId) {
    const targetCardId = String(cardId || "").trim();
    if (!targetCardId) return;

    if (state.demoMode) {
      const loc = findCardInDeckStats(targetCardId);
      if (!loc) {
        toast.show("La tarjeta vinculada ya no existe.", { tone: "error" });
        return;
      }
      actions.openDeckInspector(loc.deckId, { focusedCardId: targetCardId });
      return;
    }

    // #90.1, #114.2, #124.1: Capture guards before any async lookup
    const openedEpoch = dataModeEpoch;
    const seq = ++inspectCardSeq;
    const startModalSeq = modalActionSeq;
    const startView = state.view;
    const applySeqBeforeFetch = deckStatsApplySeq;

    // #112.2: Only use fast cached path if card is NOT a previously inspected beyond-cap card
    const cachedLoc = findCardInDeckStats(targetCardId);
    if (cachedLoc && !cachedLoc.isBeyondCap) {
      actions.openDeckInspector(cachedLoc.deckId, { focusedCardId: targetCardId });
      return;
    }

    const cardRes = await apiClient.getCard(targetCardId);

    // #114.2 & #124.1: Check guards BEFORE writing anything into state.deckStats!
    if (
      state.demoMode ||
      openedEpoch !== dataModeEpoch ||
      seq !== inspectCardSeq ||
      modalActionSeq !== startModalSeq ||
      state.view !== startView
    ) {
      return;
    }

    if (cardRes.status === 404) {
      // #112.2, #114.3, #118 Scenario B: Remove deleted beyond-cap card and reconcile dueIds/due across decks
      const prevLoc = findCardInDeckStats(targetCardId);
      if (prevLoc) {
        const prevStats = state.deckStats[prevLoc.deckId];
        if (prevStats) {
          prevStats.cards = prevStats.cards.filter((c) => c.id !== targetCardId);
          if (prevStats.total > 0) prevStats.total -= 1;
          prevStats.mastered = computeDeckMastery(prevStats.cards).mastered;
          prevStats.beyondCapCardIds?.delete(targetCardId);
        }
      }
      removeCardFromDueAcrossDecks(targetCardId, prevLoc);
      updateChrome();
      toast.show(cardRes.error || "La tarjeta vinculada ya no existe.", { tone: "error" });
      return;
    }

    if (!cardRes.ok || !cardRes.data) {
      toast.show(cardRes.error || "No se pudo cargar la tarjeta vinculada.", { tone: "error" });
      return;
    }

    const card = cardRes.data;

    // #122.1 & #124.2: Check whether a newer deck refresh already placed this card in ANOTHER loaded deck
    // (NEVER skip this check when card.deck_id is capped!)
    const currentLoc = findCardInDeckStats(card.id);
    if (currentLoc && currentLoc.deckId !== card.deck_id) {
      const otherDeckStats = state.deckStats[currentLoc.deckId];
      if ((otherDeckStats?.lastFullRefreshApplySeq || 0) > applySeqBeforeFetch) {
        actions.openDeckInspector(currentLoc.deckId, { focusedCardId: card.id });
        return;
      }
    }

    // #124.1 & #120.2: Check if card.deck_id received a newer full refresh while getCard was in flight
    const existingTargetStats = state.deckStats[card.deck_id];
    const targetRefreshedWhileInFlight =
      Boolean(existingTargetStats) &&
      (existingTargetStats.lastFullRefreshApplySeq || 0) > applySeqBeforeFetch;

    if (targetRefreshedWhileInFlight) {
      const inFresh = existingTargetStats.cards.some((c) => c.id === card.id);
      if (inFresh) {
        // Newer refresh already has fresher card & due state; do not overwrite (#124.1)
        actions.openDeckInspector(card.deck_id, { focusedCardId: card.id });
        return;
      }
      if (existingTargetStats.cardsCapped === false) {
        // #120.2: Uncapped newer list omitted card.id (and no other loaded deck has it) -> deleted in another session
        removeCardFromDueAcrossDecks(card.id, null);
        updateChrome();
        toast.show("La tarjeta vinculada ya no existe.", { tone: "error" });
        return;
      }
    }

    // #90.2 & #126: Deck pagination cap — fetch GET /decks/{deck_id} and full card/due stats
    // without registering the deck in state.decks / state.deckStats until both list requests
    // complete and all view/modal/epoch guards still match.
    let skipDueAdjustment = targetRefreshedWhileInFlight;
    let fetchedDeck = null;
    if (!state.decks.some((d) => d.id === card.deck_id)) {
      const deckRes = await apiClient.getDeck(card.deck_id);
      if (
        state.demoMode ||
        openedEpoch !== dataModeEpoch ||
        seq !== inspectCardSeq ||
        modalActionSeq !== startModalSeq ||
        state.view !== startView
      ) {
        return;
      }
      if (!deckRes.ok || !deckRes.data) {
        toast.show(deckRes.error || "No se pudo cargar el mazo de la tarjeta.", { tone: "error" });
        return;
      }
      fetchedDeck = deckRes.data;
    }

    const statsBeforeDeckLoad = state.deckStats[card.deck_id];
    const needsDeckStatsLoad =
      !statsBeforeDeckLoad || statsBeforeDeckLoad.hasFullStats === false;

    if (needsDeckStatsLoad) {
      const applySeqBeforeDeckLoad = statsBeforeDeckLoad?.lastFullRefreshApplySeq || 0;
      const dueReqSeq = (deckDueRefreshSeq[card.deck_id] = (deckDueRefreshSeq[card.deck_id] || 0) + 1);
      const [dueRes, cardsRes] = await Promise.all([
        apiClient.listDueCards(card.deck_id),
        apiClient.listCards(card.deck_id),
      ]);
      if (
        state.demoMode ||
        openedEpoch !== dataModeEpoch ||
        seq !== inspectCardSeq ||
        modalActionSeq !== startModalSeq ||
        state.view !== startView
      ) {
        return;
      }

      // #125.1: If a fresher full refresh applied for this deck while our card-list was in flight,
      // do NOT overwrite state.deckStats[card.deck_id] with the older link-back snapshot.
      const freshStats = state.deckStats[card.deck_id];
      if (freshStats && (freshStats.lastFullRefreshApplySeq || 0) > applySeqBeforeDeckLoad) {
        if (fetchedDeck && !state.decks.some((d) => d.id === fetchedDeck.id)) {
          state.decks = [...state.decks, fetchedDeck];
        }
        if (freshStats.cards.some((c) => c.id === card.id)) {
          actions.openDeckInspector(card.deck_id, { focusedCardId: card.id });
          return;
        }
        if (freshStats.cardsCapped === false) {
          const movedLoc = findCardInDeckStats(card.id);
          if (movedLoc && movedLoc.deckId !== card.deck_id) {
            actions.openDeckInspector(movedLoc.deckId, { focusedCardId: card.id });
            return;
          }
          removeCardFromDueAcrossDecks(card.id, null);
          updateChrome();
          toast.show("La tarjeta vinculada ya no existe.", { tone: "error" });
          return;
        }
        skipDueAdjustment = true;
      } else {
        // #127.4: Require BOTH card list and due list to succeed before registering a beyond-cap deck
        // or publishing stats; otherwise abort without leaving a partial deck entry or 1-card inspector.
        if (!cardsRes.ok || !dueRes.ok) {
          toast.show(
            (!cardsRes.ok ? cardsRes.error : dueRes.error) ||
              "No se pudieron cargar las tarjetas del mazo.",
            { tone: "error" }
          );
          return;
        }

        if (fetchedDeck && !state.decks.some((d) => d.id === fetchedDeck.id)) {
          state.decks = [...state.decks, fetchedDeck];
        }

        const fetchedCards = Array.isArray(cardsRes.data) ? cardsRes.data : [];
        const cardsCapped = isListCapped(cardsRes);
        const canApplyDue = (deckDueAppliedSeq[card.deck_id] || 0) <= dueReqSeq;
        const existingDueStats = state.deckStats[card.deck_id];
        let due = existingDueStats ? existingDueStats.due : 0;
        let dueIds = existingDueStats ? new Set(existingDueStats.dueIds) : new Set();
        let dueCapped = existingDueStats ? Boolean(existingDueStats.dueCapped) : false;

        if (canApplyDue) {
          const dueData = Array.isArray(dueRes.data) ? dueRes.data : [];
          due = dueData.length;
          dueIds = new Set(dueData.map((c) => c.id));
          dueCapped = isListCapped(dueRes);
          deckDueAppliedSeq[card.deck_id] = dueReqSeq;
        }
        deckStatsApplySeq += 1;

        state.deckStats[card.deck_id] = {
          total: fetchedCards.length,
          due,
          mastered: computeDeckMastery(fetchedCards).mastered,
          cards: fetchedCards,
          dueIds,
          cardsCapped,
          dueCapped,
          beyondCapCardIds: new Set(),
          lastFullRefreshApplySeq: deckStatsApplySeq,
          hasFullStats: true,
        };

        // #120.2 & #122.1: If uncapped fresh list omitted card.id, check other decks before treating as deleted
        const inFresh = fetchedCards.some((c) => c.id === card.id);
        if (cardsCapped === false && !inFresh) {
          const movedLoc = findCardInDeckStats(card.id);
          if (movedLoc && movedLoc.deckId !== card.deck_id) {
            actions.openDeckInspector(movedLoc.deckId, { focusedCardId: card.id });
            return;
          }
          removeCardFromDueAcrossDecks(card.id, null);
          updateChrome();
          toast.show("La tarjeta vinculada ya no existe.", { tone: "error" });
          return;
        }

        if (inFresh) {
          updateChrome();
          actions.openDeckInspector(card.deck_id, { focusedCardId: card.id });
          return;
        }
        if (canApplyDue || (deckDueAppliedSeq[card.deck_id] || 0) > dueReqSeq) {
          skipDueAdjustment = true;
        }
      }
    } else if (fetchedDeck) {
      if (!state.decks.some((d) => d.id === fetchedDeck.id)) {
        state.decks = [...state.decks, fetchedDeck];
      }
      // #125.1: Deck stats were populated by a fresher full refresh while getDeck was in flight
      const freshStats = state.deckStats[card.deck_id];
      if (freshStats && (freshStats.lastFullRefreshApplySeq || 0) > applySeqBeforeFetch) {
        if (freshStats.cards.some((c) => c.id === card.id)) {
          actions.openDeckInspector(card.deck_id, { focusedCardId: card.id });
          return;
        }
        if (freshStats.cardsCapped === false) {
          const movedLoc = findCardInDeckStats(card.id);
          if (movedLoc && movedLoc.deckId !== card.deck_id) {
            actions.openDeckInspector(movedLoc.deckId, { focusedCardId: card.id });
            return;
          }
          removeCardFromDueAcrossDecks(card.id, null);
          updateChrome();
          toast.show("La tarjeta vinculada ya no existe.", { tone: "error" });
          return;
        }
        skipDueAdjustment = true;
      }
    }

    // Re-check cross-deck move after any deck fetch (#122.1 & #124.2)
    const locAfterDeckFetch = findCardInDeckStats(card.id);
    if (locAfterDeckFetch && locAfterDeckFetch.deckId !== card.deck_id) {
      const otherStats = state.deckStats[locAfterDeckFetch.deckId];
      if ((otherStats?.lastFullRefreshApplySeq || 0) > applySeqBeforeFetch) {
        actions.openDeckInspector(locAfterDeckFetch.deckId, { focusedCardId: card.id });
        return;
      }
    }

    // Upsert beyond-cap card into deckStats (#90.2, #112.2, #116.3, #118 Scenario A)
    upsertCardInDeckStats(card, {
      skipDueAdjustment,
      markBeyondCap: true,
    });

    // #90.1: Final modal/view guard before opening Deck Inspector
    if (
      state.demoMode ||
      openedEpoch !== dataModeEpoch ||
      seq !== inspectCardSeq ||
      modalActionSeq !== startModalSeq ||
      state.view !== startView
    ) {
      return;
    }

    actions.openDeckInspector(card.deck_id, { focusedCardId: card.id });
  },

  setCreateTab(tab) {
    state.createTab = tab;
    render();
    if (tab === "templates" && state.templates.length === 0 && !state.demoMode) loadTemplates();
    if (tab === "sources" && state.sources.length === 0 && !state.demoMode) loadSources();
  },

  setTemplateCategory(cat) {
    state.templateCategory = cat;
    render();
  },

  setSelectedDeckId(deckId) {
    state.selectedDeckId = deckId;
    render();
  },

  setSourceFilter(filter) {
    state.sourceFilter = filter;
    render();
  },

  setErrorsMobileCol(col) {
    state.errorsMobileCol = col;
    render();
  },

  setDemoMode(enabled, variant = state.demoVariant) {
    if (enabled) {
      loadDemoDataset(variant);
      toast.show(
        variant === "worst"
          ? "Modo Peor caso activo (solo lectura, no escribe en API)."
          : "Modo Datos demo activo (solo lectura, no escribe en API)."
      );
    } else {
      dataModeEpoch += 1;
      studyRequestSeq += 1;
      resetLinkbackTracking();
      modal.close({ immediate: true });
      clearStudyAudio();
      state.demoMode = false;
      state.demoData = null;
      state.loadingInitial = true;
      state.apiStatus = "connecting";
      state.decks = [];
      state.deckStats = {};
      state.selectedDeckId = "";
      state.lastGeneratedCards = [];
      state.templates = [];
      state.templatesLoading = true;
      state.templatesError = "";
      state.sources = [];
      state.sourcesLoading = true;
      state.sourcesError = "";
      state.errors = [];
      state.errorsLoading = true;
      state.errorsError = "";
      state.heatmap = {
        dateKeys: initialDateKeys,
        counts: Object.fromEntries(initialDateKeys.map((k) => [k, 0])),
        loading: true,
        error: "",
      };
      state.analytics = {
        ...state.analytics,
        data: null,
        loading: true,
        error: "",
      };
      state.study = {
        deckId: "",
        filterKind: "",
        remediationOnly: false,
        initialDueCount: 0,
        card: null,
        reveal: null,
        loading: state.view === "study",
        revealing: false,
        grading: false,
        error: "",
        sessionHistory: [],
        audioLoading: false,
        audioUrl: "",
        audioError: "",
      };
      syncUrlDemoParam("");
      render();
      refreshAll();
    }
  },

  setDemoVariant(variant) {
    state.demoVariant = variant;
    if (state.demoMode) {
      loadDemoDataset(variant);
    }
  },

  async startStudy(deckId, { keepFilters = false } = {}) {
    modalActionSeq += 1;
    const resolvedDeckId = deckId || state.decks[0]?.id || "";
    state.view = "study";
    state.selectedDeckId = resolvedDeckId;
    state.study = {
      deckId: resolvedDeckId,
      filterKind: keepFilters ? state.study.filterKind : "",
      remediationOnly: keepFilters ? state.study.remediationOnly : false,
      initialDueCount: state.deckStats[resolvedDeckId]?.due ?? 0,
      card: null,
      reveal: null,
      loading: true,
      revealing: false,
      grading: false,
      error: "",
      sessionHistory: [],
      audioLoading: false,
      audioUrl: "",
      audioError: "",
    };
    render();
    await loadNextStudyCard();
  },

  async setStudyFilter({ kind, remediationOnly }) {
    if (kind !== undefined) state.study.filterKind = kind;
    if (remediationOnly !== undefined) state.study.remediationOnly = remediationOnly;
    await loadNextStudyCard();
  },

  async revealStudyCard() {
    const study = state.study;
    if (!study.card || study.reveal || study.revealing || study.loading || study.grading) return;

    if (state.demoMode) {
      const full = state.demoData.cards.find((c) => c.id === study.card.card_id);
      if (full) {
        study.reveal = {
          card_id: full.id,
          deck_id: full.deck_id,
          back: full.back,
          accepted_answers: full.accepted_answers || [],
          explanation: full.explanation || null,
        };
      }
      render();
      return;
    }

    const seq = studyRequestSeq;
    const cardId = study.card.card_id;
    study.revealing = true;
    render();
    const res = await api.studyReveal(cardId);
    if (
      seq !== studyRequestSeq ||
      state.study !== study ||
      state.demoMode ||
      study.card?.card_id !== cardId
    ) {
      return;
    }
    study.revealing = false;
    if (res.ok && res.data?.card_id === cardId) {
      study.reveal = res.data;
    } else if (!res.ok) {
      toast.show(res.error, { tone: "error" });
    }
    render();
  },

  async loadListeningAudio() {
    const study = state.study;
    if (!study.card || study.audioLoading || study.loading) return;
    if (state.demoMode) {
      study.audioError = "Audio Polly deshabilitado en Datos demo. Revela la tarjeta para ver la transcripción.";
      render();
      return;
    }
    const seq = studyRequestSeq;
    const cardId = study.card.card_id;
    study.audioLoading = true;
    study.audioError = "";
    render();
    const res = await api.studyAudio(cardId);
    if (
      seq !== studyRequestSeq ||
      state.study !== study ||
      state.demoMode ||
      study.card?.card_id !== cardId
    ) {
      return;
    }
    study.audioLoading = false;
    if (res.ok && res.blob) {
      if (study.audioUrl) URL.revokeObjectURL(study.audioUrl);
      study.audioUrl = URL.createObjectURL(res.blob);
    } else if (res.status === 503) {
      study.audioError =
        "Audio Polly no disponible (deshabilitado por defecto en este servidor). Revela la tarjeta para estudiar con la transcripción.";
    } else {
      study.audioError = res.error;
    }
    render();
  },

  async gradeStudyCard(quality) {
    const study = state.study;
    if (
      !study.card ||
      !study.reveal ||
      study.reveal.card_id !== study.card.card_id ||
      study.grading ||
      study.loading ||
      study.revealing
    ) {
      return;
    }
    const cardSnapshot = study.card;

    if (state.demoMode) {
      const full = state.demoData.cards.find((c) => c.id === cardSnapshot.card_id);
      const nextDays = quality < 3 ? 1 : quality === 3 ? 2 : quality === 4 ? 6 : 10;
      if (full) {
        full.repetitions = quality < 3 ? 0 : (full.repetitions || 0) + 1;
        full.interval_days = nextDays;
        full.due_date = addDaysToKey(state.todayKey, nextDays);
      }
      study.sessionHistory.push({
        cardId: cardSnapshot.card_id,
        front: cardSnapshot.front,
        quality,
        intervalDays: nextDays,
      });
      state.sessionCompletedToday += 1;
      state.heatmap.counts[state.todayKey] = (state.heatmap.counts[state.todayKey] || 0) + 1;
      state.deckStats = computeDemoDeckStats(state.demoData);
      toast.show(`Calificada ${quality}/5 · próxima en ${pluralize(nextDays, "día", "días")} (demo local)`, {
        tone: quality >= 3 ? "success" : "neutral",
      });
      await loadNextStudyCard();
      return;
    }

    const seq = studyRequestSeq;
    const openedEpoch = dataModeEpoch;
    study.grading = true;
    render();
    const res = await api.studyGrade(cardSnapshot.card_id, quality);
    if (
      seq !== studyRequestSeq ||
      openedEpoch !== dataModeEpoch ||
      state.study !== study ||
      state.demoMode
    ) {
      return;
    }
    study.grading = false;
    if (!res.ok) {
      toast.show(res.error, { tone: "error" });
      render();
      return;
    }

    const review = res.data;
    study.sessionHistory.push({
      cardId: cardSnapshot.card_id,
      front: cardSnapshot.front,
      quality,
      intervalDays: review.interval_days,
    });
    state.sessionCompletedToday += 1;
    state.heatmap.counts[state.todayKey] = (state.heatmap.counts[state.todayKey] || 0) + 1;
    if (state.deckStats[study.deckId] && state.deckStats[study.deckId].due > 0) {
      state.deckStats[study.deckId].due -= 1;
    }

    toast.show(
      `Guardado (${quality}/5) · próximo repaso en ${pluralize(review.interval_days, "día", "días")}`,
      { tone: quality >= 3 ? "success" : "neutral", duration: 2400 }
    );

    await loadNextStudyCard();
    refreshDeckStats(state.decks).then(updateChrome);
  },

  // Deck modals & CRUD
  openNewDeckModal() {
    const openedEpoch = dataModeEpoch;
    modal.open({
      title: "Nuevo mazo",
      content: buildDeckModalContent({
        onCancel: modal.close,
        onSubmit: async (payload) => {
          if (openedEpoch !== dataModeEpoch) return;
          if (state.demoMode) {
            const created = { id: nextDemoId(), ...payload };
            state.demoData.decks.push(created);
            state.decks = state.demoData.decks;
            state.deckStats = computeDemoDeckStats(state.demoData);
            state.selectedDeckId = created.id;
            modal.close();
            toast.show("Mazo creado en memoria (Datos demo).", { tone: "success" });
            render();
            return;
          }
          const res = await api.createDeck(payload);
          if (openedEpoch !== dataModeEpoch) return;
          if (!res.ok) {
            toast.show(res.error, { tone: "error" });
            return;
          }
          state.selectedDeckId = res.data.id;
          modal.close();
          toast.show(`Mazo "${res.data.name}" creado.`, { tone: "success" });
          await refreshAll();
        },
      }),
    });
  },

  openEditDeckModal(deck) {
    const openedEpoch = dataModeEpoch;
    modal.open({
      title: "Editar mazo",
      content: buildDeckModalContent({
        deck,
        onCancel: modal.close,
        onSubmit: async (payload) => {
          if (openedEpoch !== dataModeEpoch) return;
          if (state.demoMode) {
            deck.name = payload.name;
            deck.description = payload.description;
            modal.close();
            toast.show("Mazo actualizado en memoria (Datos demo).", { tone: "success" });
            render();
            return;
          }
          const res = await api.updateDeck(deck.id, payload);
          if (openedEpoch !== dataModeEpoch) return;
          if (!res.ok) {
            toast.show(res.error, { tone: "error" });
            return;
          }
          modal.close();
          toast.show("Mazo actualizado.", { tone: "success" });
          await refreshAll();
        },
      }),
    });
  },

  openDeckInspector(deckId, { focusedCardId = "" } = {}) {
    const openedEpoch = dataModeEpoch;
    const deck = state.decks.find((d) => d.id === deckId);
    if (!deck) return;
    const stats = state.deckStats[deckId] || { total: 0, due: 0, mastered: 0, cards: [] };

    modal.open({
      title: deck.name,
      wide: true,
      content: buildDeckInspectorContent({
        deck,
        cards: stats.cards || [],
        stats,
        focusedCardId,
        onFocusError: (errorId) => {
          if (openedEpoch !== dataModeEpoch) return;
          actions.focusError(errorId);
        },
        onStudy: (id) => {
          if (openedEpoch !== dataModeEpoch) return;
          actions.startStudy(id);
        },
        onClose: modal.close,
        onEditDeck: (d) => {
          if (openedEpoch !== dataModeEpoch) return;
          actions.openEditDeckModal(d);
        },
        onDeleteDeck: (d) => {
          if (openedEpoch !== dataModeEpoch) return;
          modal.open({
            title: "Eliminar mazo",
            content: h(
              "div",
              { className: "form-grid" },
              h("p", {
                style: "margin:0;color:var(--fg-secondary);",
                textContent: `¿Eliminar "${d.name}" y todas sus tarjetas asociadas? Esta acción no se puede deshacer.`,
              }),
              h(
                "div",
                { className: "form-actions" },
                h("button", { type: "button", className: "btn btn-ghost", onClick: modal.close }, "Cancelar"),
                h(
                  "button",
                  {
                    type: "button",
                    className: "btn btn-danger",
                    onClick: async () => {
                      if (openedEpoch !== dataModeEpoch) return;
                      if (state.demoMode) {
                        state.demoData.decks = state.demoData.decks.filter((x) => x.id !== d.id);
                        state.demoData.cards = state.demoData.cards.filter((c) => c.deck_id !== d.id);
                        state.decks = state.demoData.decks;
                        state.deckStats = computeDemoDeckStats(state.demoData);
                        modal.close();
                        toast.show("Mazo eliminado en memoria (Datos demo).");
                        render();
                        return;
                      }
                      const res = await api.deleteDeck(d.id);
                      if (openedEpoch !== dataModeEpoch) return;
                      if (!res.ok) {
                        toast.show(res.error, { tone: "error" });
                        return;
                      }
                      modal.close();
                      toast.show("Mazo eliminado.", { tone: "success" });
                      await refreshAll();
                    },
                  },
                  "Eliminar definitivamente"
                )
              )
            ),
          });
        },
        onEditCard: (card) => {
          if (openedEpoch !== dataModeEpoch) return;
          actions.openEditCardModal(deckId, card);
        },
        onDeleteCard: async (cardId) => {
          if (openedEpoch !== dataModeEpoch) return;
          if (state.demoMode) {
            state.demoData.cards = state.demoData.cards.filter((c) => c.id !== cardId);
            state.deckStats = computeDemoDeckStats(state.demoData);
            toast.show("Tarjeta eliminada en memoria (Datos demo).");
            actions.openDeckInspector(deckId);
            render();
            return;
          }
          const res = await apiClient.deleteCard(cardId);
          if (state.demoMode || openedEpoch !== dataModeEpoch) return;
          if (!res.ok) {
            toast.show(res.error, { tone: "error" });
            return;
          }
          toast.show("Tarjeta eliminada.", { tone: "success" });
          await refreshDeckStats(state.decks);
          if (state.demoMode || openedEpoch !== dataModeEpoch) return;
          actions.openDeckInspector(deckId);
          render();
        },
      }),
    });
    if (focusedCardId) {
      scrollSelectorIntoView(`[data-card-id="${focusedCardId}"]`);
    }
  },

  openEditCardModal(returnDeckId, card) {
    const openedEpoch = dataModeEpoch;
    modal.open({
      title: `Editar tarjeta #${card.id}`,
      content: buildEditCardModalContent({
        card,
        decks: state.decks,
        onCancel: () => {
          if (openedEpoch !== dataModeEpoch) return;
          actions.openDeckInspector(returnDeckId);
        },
        onSubmit: async (payload) => {
          if (openedEpoch !== dataModeEpoch) return;
          if (state.demoMode) {
            const target = state.demoData.cards.find((c) => c.id === card.id);
            if (target) Object.assign(target, payload);
            state.deckStats = computeDemoDeckStats(state.demoData);
            toast.show("Tarjeta actualizada en memoria (Datos demo).", { tone: "success" });
            actions.openDeckInspector(payload.deck_id || returnDeckId);
            render();
            return;
          }
          const res = await apiClient.updateCard(card.id, payload);
          if (state.demoMode || openedEpoch !== dataModeEpoch) return;
          if (!res.ok) {
            toast.show(res.error, { tone: "error" });
            return;
          }
          toast.show("Tarjeta actualizada.", { tone: "success" });
          await refreshDeckStats(state.decks);
          if (state.demoMode || openedEpoch !== dataModeEpoch) return;
          actions.openDeckInspector(res.data.deck_id || returnDeckId);
          render();
        },
      }),
    });
  },

  // Create cards & templates
  async generateCards(payload) {
    if (state.demoMode) {
      const created = [
        {
          id: nextDemoId(),
          deck_id: payload.deck_id,
          front: "Explain how you would debug this scenario in technical English.",
          back: `Demo generated card from: ${payload.text.slice(0, 120)}`,
          kind: "interview_phrase",
          source_label: "demo-generator",
          accepted_answers: [],
          explanation: "Generado solo en memoria (Datos demo).",
          error_id: null,
          repetitions: 0,
          interval_days: 0,
          ease_factor: 2.5,
          due_date: state.todayKey,
        },
      ];
      state.demoData.cards.unshift(...created);
      state.deckStats = computeDemoDeckStats(state.demoData);
      state.lastGeneratedCards = created;
      toast.show("1 tarjeta generada en memoria (Datos demo).", { tone: "success" });
      render();
      return true;
    }

    const openedEpoch = dataModeEpoch;
    const res = await apiClient.generateCards(payload);
    if (state.demoMode || openedEpoch !== dataModeEpoch) return false;
    if (!res.ok) {
      toast.show(res.error, { tone: "error" });
      return false;
    }
    if (Array.isArray(res.data) && res.data.some((card) => !card.id)) {
      toast.show("Se generaron propuestas sin guardar. Usa Tarjeta manual para crear una tarjeta.");
      return false;
    }
    const created = Array.isArray(res.data) ? res.data : [];
    state.lastGeneratedCards = created;
    toast.show(`${pluralize(created.length, "tarjeta generada", "tarjetas generadas")} y listas hoy.`, {
      tone: "success",
    });
    await refreshDeckStats(state.decks);
    if (state.demoMode || openedEpoch !== dataModeEpoch) return false;
    render();
    return true;
  },

  async createCard(payload) {
    if (state.demoMode) {
      const created = {
        id: nextDemoId(),
        ...payload,
        error_id: null,
        repetitions: 0,
        interval_days: 0,
        ease_factor: 2.5,
        due_date: state.todayKey,
      };
      state.demoData.cards.unshift(created);
      state.deckStats = computeDemoDeckStats(state.demoData);
      toast.show("Tarjeta guardada en memoria (Datos demo).", { tone: "success" });
      render();
      return true;
    }

    const openedEpoch = dataModeEpoch;
    const res = await apiClient.createCard(payload);
    if (state.demoMode || openedEpoch !== dataModeEpoch) return false;
    if (!res.ok) {
      toast.show(res.error, { tone: "error" });
      return false;
    }
    toast.show("Tarjeta creada y programada para hoy.", { tone: "success" });
    await refreshDeckStats(state.decks);
    if (state.demoMode || openedEpoch !== dataModeEpoch) return false;
    render();
    return true;
  },

  async addTemplateToDeck(templateId, deckId) {
    if (!deckId) {
      toast.show("Selecciona o crea un mazo primero.", { tone: "error" });
      return;
    }
    if (state.demoMode) {
      const tpl = state.templates.find((t) => t.id === templateId);
      if (tpl) {
        state.demoData.cards.unshift({
          id: nextDemoId(),
          deck_id: deckId,
          front: tpl.front,
          back: tpl.back,
          kind: tpl.kind,
          source_label: `template:${tpl.id}`,
          accepted_answers: [],
          explanation: tpl.explanation,
          error_id: null,
          repetitions: 0,
          interval_days: 0,
          ease_factor: 2.5,
          due_date: state.todayKey,
        });
        state.deckStats = computeDemoDeckStats(state.demoData);
        state.addedTemplateIds.add(templateId);
        toast.show("Plantilla añadida en memoria (Datos demo).", { tone: "success" });
        render();
      }
      return;
    }

    const openedEpoch = dataModeEpoch;
    const res = await apiClient.createCardFromTemplate(templateId, deckId);
    if (state.demoMode || openedEpoch !== dataModeEpoch) return;
    if (!res.ok) {
      toast.show(res.error, { tone: "error" });
      return;
    }
    state.addedTemplateIds.add(templateId);
    toast.show("Plantilla añadida al mazo.", { tone: "success" });
    await refreshDeckStats(state.decks);
    if (state.demoMode || openedEpoch !== dataModeEpoch) return;
    render();
  },

  // Sources
  async createSource(payload) {
    if (state.demoMode) {
      state.demoData.sources.unshift({
        id: nextDemoId(),
        label: payload.label,
        url: payload.url,
        normalized_url: payload.url,
        excerpt: payload.excerpt,
        status: "draft",
      });
      state.sources = state.demoData.sources;
      toast.show("Fuente guardada en memoria (Datos demo).", { tone: "success" });
      render();
      return true;
    }

    const res = await api.createSource(payload);
    if (!res.ok) {
      toast.show(res.error, { tone: "error" });
      return false;
    }
    toast.show("Fuente guardada como borrador.", { tone: "success" });
    await loadSources();
    return true;
  },

  openApproveSourceModal(source) {
    const openedEpoch = dataModeEpoch;
    modal.open({
      title: "Aprobar fuente a tarjeta",
      content: buildApproveSourceModalContent({
        source,
        decks: state.decks,
        selectedDeckId: state.selectedDeckId,
        onCancel: modal.close,
        onApprove: async (payload) => {
          if (openedEpoch !== dataModeEpoch) return;
          if (state.demoMode) {
            source.status = "approved";
            state.demoData.cards.unshift({
              id: nextDemoId(),
              ...payload,
              source_label: source.label,
              accepted_answers: [],
              error_id: null,
              repetitions: 0,
              interval_days: 0,
              ease_factor: 2.5,
              due_date: state.todayKey,
            });
            state.deckStats = computeDemoDeckStats(state.demoData);
            modal.close();
            toast.show("Fuente aprobada en memoria (Datos demo).", { tone: "success" });
            render();
            return;
          }
          const res = await api.approveSource(source.id, payload);
          if (openedEpoch !== dataModeEpoch) return;
          if (!res.ok) {
            toast.show(res.error, { tone: "error" });
            if (res.status === 409) await loadSources();
            return;
          }
          modal.close();
          toast.show("Fuente aprobada y tarjeta creada.", { tone: "success" });
          await Promise.all([loadSources(), refreshDeckStats(state.decks)]);
          render();
        },
      }),
    });
  },

  openEditSourceModal(source) {
    const openedEpoch = dataModeEpoch;
    modal.open({
      title: `Editar fuente #${source.id}`,
      content: buildEditSourceModalContent({
        source,
        onCancel: modal.close,
        onSubmit: async (payload) => {
          if (openedEpoch !== dataModeEpoch) return;
          if (state.demoMode) {
            source.label = payload.label;
            source.url = payload.url;
            source.normalized_url = payload.url;
            source.excerpt = payload.excerpt;
            modal.close();
            toast.show("Fuente actualizada en memoria (Datos demo).", { tone: "success" });
            render();
            return;
          }
          const res = await api.updateSource(source.id, payload);
          if (openedEpoch !== dataModeEpoch) return;
          if (!res.ok) {
            toast.show(res.error, { tone: "error" });
            if (res.status === 409) await loadSources();
            return;
          }
          modal.close();
          toast.show("Fuente actualizada.", { tone: "success" });
          await loadSources();
        },
      }),
    });
  },

  async discardSource(sourceId) {
    if (state.demoMode) {
      const s = state.demoData.sources.find((x) => x.id === sourceId);
      if (s) s.status = "discarded";
      toast.show("Fuente descartada en memoria (Datos demo).");
      render();
      return;
    }
    const res = await api.discardSource(sourceId);
    if (!res.ok) {
      toast.show(res.error, { tone: "error" });
      if (res.status === 409) await loadSources();
      return;
    }
    toast.show("Fuente descartada.");
    await loadSources();
  },

  async deleteSource(sourceId) {
    if (state.demoMode) {
      state.demoData.sources = state.demoData.sources.filter((x) => x.id !== sourceId);
      state.sources = state.demoData.sources;
      toast.show("Fuente eliminada en memoria (Datos demo).");
      render();
      return;
    }
    const res = await api.deleteSource(sourceId);
    if (!res.ok) {
      toast.show(res.error, { tone: "error" });
      return;
    }
    toast.show("Fuente eliminada.");
    await loadSources();
  },

  // Errors Kanban
  openCaptureErrorModal(prefill = {}) {
    const openedEpoch = dataModeEpoch;
    modal.open({
      title: "Registrar error de entrevista",
      content: buildCaptureErrorModalContent({
        prefill,
        onCancel: modal.close,
        onSuggest: async (payload) => {
          if (openedEpoch !== dataModeEpoch) return;
          if (state.demoMode) {
            state.demoData.errors.unshift({
              id: nextDemoId(),
              attempted: payload.prompt ? `Prompt: ${payload.prompt}\nAnswer: ${payload.answer}` : payload.answer,
              corrected: payload.corrected || `Refined: ${payload.answer}`,
              rationale:
                payload.category === "star"
                  ? "[STAR remediation] Borrador local en Datos demo."
                  : "[Technical remediation] Borrador local en Datos demo.",
              status: "draft",
              card_id: null,
            });
            state.errors = state.demoData.errors;
            modal.close();
            toast.show("Borrador de error creado en memoria (Datos demo).", { tone: "success" });
            render();
            return;
          }
          const res = await api.suggestError(payload);
          if (openedEpoch !== dataModeEpoch) return;
          if (!res.ok) {
            toast.show(res.error, { tone: "error" });
            return;
          }
          modal.close();
          toast.show("Sugerencia creada en la columna Pendiente.", { tone: "success" });
          await loadErrors();
        },
        onManual: async (payload) => {
          if (openedEpoch !== dataModeEpoch) return;
          if (state.demoMode) {
            state.demoData.errors.unshift({
              id: nextDemoId(),
              ...payload,
              status: "draft",
              card_id: null,
            });
            state.errors = state.demoData.errors;
            modal.close();
            toast.show("Error guardado en memoria (Datos demo).", { tone: "success" });
            render();
            return;
          }
          const res = await api.createError(payload);
          if (openedEpoch !== dataModeEpoch) return;
          if (!res.ok) {
            toast.show(res.error, { tone: "error" });
            return;
          }
          modal.close();
          toast.show("Error añadido a Pendiente.", { tone: "success" });
          await loadErrors();
        },
      }),
    });
  },

  openApproveErrorModal(errorItem) {
    const openedEpoch = dataModeEpoch;
    modal.open({
      title: `Aprobar ERR-${errorItem.id}`,
      content: buildApproveErrorModalContent({
        errorItem,
        decks: state.decks,
        selectedDeckId: state.selectedDeckId,
        onCancel: modal.close,
        onApprove: async (payload) => {
          if (openedEpoch !== dataModeEpoch) return;
          if (state.demoMode) {
            const newCardId = nextDemoId();
            errorItem.status = "approved";
            errorItem.card_id = newCardId;
            state.demoData.cards.unshift({
              id: newCardId,
              ...payload,
              source_label: `error:${errorItem.id}`,
              accepted_answers: [],
              error_id: errorItem.id,
              repetitions: 0,
              interval_days: 0,
              ease_factor: 2.5,
              due_date: state.todayKey,
            });
            state.deckStats = computeDemoDeckStats(state.demoData);
            modal.close();
            toast.show("Error aprobado y tarjeta creada en memoria (Datos demo).", { tone: "success" });
            render();
            return;
          }
          const completeSeqAtStart = lastCompleteErrorsApplySeq;
          const res = await apiClient.approveError(errorItem.id, payload);
          if (state.demoMode || openedEpoch !== dataModeEpoch) return;
          if (
            deletedErrorIds.has(errorItem.id) ||
            (lastCompleteErrorsApplySeq > completeSeqAtStart &&
              !state.errors.some((e) => e.id === errorItem.id))
          ) {
            deletedErrorIds.add(errorItem.id);
            modal.close();
            return;
          }
          if (!res.ok) {
            toast.show(res.error, { tone: "error" });
            if (res.status === 409) await loadErrors();
            return;
          }
          // #114.1, #122.2, #126: Upsert approved error, invalidate pending revalidation, and sync errorsMobileCol immediately
          if (res.data?.error && !deletedErrorIds.has(res.data.error.id)) {
            upsertErrorInState(res.data.error);
            if (
              pinnedFocusedError?.id === res.data.error.id ||
              state.focusedErrorId === res.data.error.id
            ) {
              pinnedFocusedError = res.data.error;
              pinnedApplySeq += 1;
              pinnedRevalidateSeq += 1;
            }
          }
          modal.close();
          toast.show(`Error aprobado → Tarjeta #${res.data.card.id} creada.`, { tone: "success" });
          render();
          await Promise.all([loadErrors(), refreshDeckStats(state.decks)]);
          if (state.demoMode || openedEpoch !== dataModeEpoch) return;
          render();
        },
      }),
    });
  },

  openEditErrorModal(errorItem) {
    const openedEpoch = dataModeEpoch;
    modal.open({
      title: `Editar ERR-${errorItem.id}`,
      content: buildEditErrorModalContent({
        errorItem,
        onCancel: modal.close,
        onSubmit: async (payload) => {
          if (openedEpoch !== dataModeEpoch) return;
          if (state.demoMode) {
            errorItem.attempted = payload.attempted;
            errorItem.corrected = payload.corrected;
            errorItem.rationale = payload.rationale;
            modal.close();
            toast.show("Error actualizado en memoria (Datos demo).", { tone: "success" });
            render();
            return;
          }
          const completeSeqAtStart = lastCompleteErrorsApplySeq;
          const res = await apiClient.updateError(errorItem.id, payload);
          if (state.demoMode || openedEpoch !== dataModeEpoch) return;
          if (
            deletedErrorIds.has(errorItem.id) ||
            (lastCompleteErrorsApplySeq > completeSeqAtStart &&
              !state.errors.some((e) => e.id === errorItem.id))
          ) {
            deletedErrorIds.add(errorItem.id);
            modal.close();
            return;
          }
          if (!res.ok) {
            toast.show(res.error, { tone: "error" });
            if (res.status === 409) await loadErrors();
            return;
          }
          if (res.data && !deletedErrorIds.has(res.data.id)) {
            upsertErrorInState(res.data);
            if (
              pinnedFocusedError?.id === res.data.id ||
              state.focusedErrorId === res.data.id
            ) {
              pinnedFocusedError = res.data;
              pinnedApplySeq += 1;
              pinnedRevalidateSeq += 1;
            }
          }
          modal.close();
          toast.show("Error actualizado.", { tone: "success" });
          renderIfView("errors");
          await loadErrors();
        },
      }),
    });
  },

  async discardError(errorId) {
    if (state.demoMode) {
      const err = state.demoData.errors.find((e) => e.id === errorId);
      if (err) {
        err.status = "discarded";
        if (state.focusedErrorId === err.id) state.errorsMobileCol = "discarded";
      }
      toast.show("Error movido a Descartado (Datos demo).");
      render();
      return;
    }
    const openedEpoch = dataModeEpoch;
    const completeSeqAtStart = lastCompleteErrorsApplySeq;
    const res = await apiClient.discardError(errorId);
    // #114.2, #114.1 & #127.1: Abort on mode switch or if error was deleted while discard was in flight
    if (state.demoMode || openedEpoch !== dataModeEpoch) return;
    if (
      deletedErrorIds.has(errorId) ||
      (lastCompleteErrorsApplySeq > completeSeqAtStart &&
        !state.errors.some((e) => e.id === errorId))
    ) {
      deletedErrorIds.add(errorId);
      return;
    }
    if (!res.ok) {
      toast.show(res.error, { tone: "error" });
      if (res.status === 409) await loadErrors();
      return;
    }
    if (res.data && !deletedErrorIds.has(res.data.id)) {
      upsertErrorInState(res.data);
      if (
        pinnedFocusedError?.id === res.data.id ||
        state.focusedErrorId === res.data.id
      ) {
        pinnedFocusedError = res.data;
        pinnedApplySeq += 1;
        pinnedRevalidateSeq += 1;
      }
    }
    toast.show("Error descartado.");
    renderIfView("errors");
    await loadErrors();
  },

  openDeleteErrorModal(err) {
    const openedEpoch = dataModeEpoch;
    const deleteCardCheckbox = h("input", { type: "checkbox" });
    modal.open({
      title: `Eliminar ERR-${err.id}`,
      content: h(
        "div",
        { className: "form-grid" },
        h("p", {
          style: "margin:0;color:var(--fg-secondary);",
          textContent: "¿Quieres eliminar este registro de error de forma permanente?",
        }),
        err.card_id
          ? h(
              "label",
              { className: "checkbox-row" },
              deleteCardCheckbox,
              h("span", { textContent: `También eliminar la tarjeta asociada (#${err.card_id})` })
            )
          : null,
        h(
          "div",
          { className: "form-actions" },
          h("button", { type: "button", className: "btn btn-ghost", onClick: modal.close }, "Cancelar"),
          h(
            "button",
            {
              type: "button",
              className: "btn btn-danger",
              onClick: async () => {
                if (openedEpoch !== dataModeEpoch) return;
                const delCard = Boolean(deleteCardCheckbox.checked);
                if (state.demoMode) {
                  state.demoData.errors = state.demoData.errors.filter((e) => e.id !== err.id);
                  if (delCard && err.card_id) {
                    state.demoData.cards = state.demoData.cards.filter((c) => c.id !== err.card_id);
                  }
                  state.errors = state.demoData.errors;
                  state.deckStats = computeDemoDeckStats(state.demoData);
                  clearFocusIf(err.id);
                  modal.close();
                  toast.show("Error eliminado en memoria (Datos demo).");
                  render();
                  return;
                }
                const res = await apiClient.deleteError(err.id, delCard);
                if (state.demoMode || openedEpoch !== dataModeEpoch) return;
                if (!res.ok) {
                  toast.show(res.error, { tone: "error" });
                  return;
                }
                // #94, #114.1, #126: Record deletion immediately so late mutations/reloads/revalidations never resurrect it
                deletedErrorIds.add(err.id);
                if (pinnedFocusedError?.id === err.id || state.focusedErrorId === err.id) {
                  pinnedApplySeq += 1;
                  pinnedRevalidateSeq += 1;
                }
                state.errors = state.errors.filter((e) => e.id !== err.id);
                clearFocusIf(err.id);
                modal.close();
                toast.show("Error eliminado.", { tone: "success" });
                render();
                await Promise.all([loadErrors(), refreshDeckStats(state.decks)]);
                if (state.demoMode || openedEpoch !== dataModeEpoch) return;
                render();
              },
            },
            "Eliminar"
          )
        )
      ),
    });
  },

  async exportErrors() {
    if (state.demoMode) {
      const payload = {
        exported_at: new Date().toISOString(),
        demo_mode: true,
        count: state.errors.length,
        items: state.errors,
      };
      downloadJson(payload, `techcards-errors-demo-${state.todayKey}.json`);
      toast.show("Exportación demo descargada.");
      return;
    }
    const res = await api.exportErrors();
    if (!res.ok) {
      toast.show(res.error, { tone: "error" });
      return;
    }
    downloadJson(res.data, `techcards-errors-${state.todayKey}.json`);
    toast.show(`Exportados ${pluralize(res.data.count, "error", "errores")} en JSON.`, {
      tone: "success",
    });
  },

  // Analytics filters
  applyAnalyticsPreset(preset) {
    state.analytics.preset = preset;
    if (preset === "all") {
      state.analytics.start = "";
      state.analytics.end = "";
    } else if (preset === "7d") {
      state.analytics.start = addDaysToKey(state.todayKey, -6);
      state.analytics.end = state.todayKey;
    } else if (preset === "30d") {
      state.analytics.start = addDaysToKey(state.todayKey, -29);
      state.analytics.end = state.todayKey;
    } else if (preset === "84d") {
      state.analytics.start = addDaysToKey(state.todayKey, -83);
      state.analytics.end = state.todayKey;
    }
    loadAnalytics();
  },

  applyAnalyticsRange(start, end) {
    state.analytics.preset = "custom";
    state.analytics.start = start;
    state.analytics.end = end;
    loadAnalytics();
  },
};

function downloadJson(data, filename) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

  /* ==========================================================================
     Global Event Listeners & Keyboard Shortcuts
     ========================================================================== */

  function bindGlobalListeners() {
    if (headless || typeof document === "undefined") return;

    document.querySelectorAll("[data-view]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const view = btn.dataset.view;
        if (view === "study") {
          actions.startStudy(state.selectedDeckId || state.decks[0]?.id || "");
        } else {
          actions.navigate(view);
        }
      });
    });

    document.getElementById("sidebar-cmd-btn")?.addEventListener("click", openCommandPalette);
    document.getElementById("mobile-cmd-btn")?.addEventListener("click", openCommandPalette);
    themeToggleBtn?.addEventListener("click", toggleTheme);
    document.getElementById("mobile-theme-btn")?.addEventListener("click", toggleTheme);
    document.getElementById("mobile-demo-btn")?.addEventListener("click", () => {
      actions.setDemoMode(!state.demoMode);
    });
    document.getElementById("exit-demo-btn")?.addEventListener("click", () => {
      actions.setDemoMode(false);
    });
    demoToggleEl?.addEventListener("change", (e) => {
      actions.setDemoMode(e.target.checked);
    });
    document.querySelectorAll("[data-demo-variant]").forEach((btn) => {
      btn.addEventListener("click", () => actions.setDemoVariant(btn.dataset.demoVariant));
    });

    document.addEventListener("keydown", (e) => {
      // Ctrl/Cmd + K opens Command Palette everywhere
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (cmdBackdrop && cmdBackdrop.hidden) openCommandPalette();
        else if (cmdBackdrop) closeCommandPalette();
        return;
      }

      // Ignore shortcuts when palette or modal is open, or user is typing in a field
      if ((cmdBackdrop && !cmdBackdrop.hidden) || modal.isOpen()) return;
      const tag = document.activeElement?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || document.activeElement?.isContentEditable) {
        return;
      }

      if (state.view === "study") {
        if (e.key === "Escape") {
          e.preventDefault();
          actions.navigate("dashboard");
          return;
        }
        if (
          e.code === "Space" &&
          state.study.card &&
          !state.study.reveal &&
          !state.study.loading &&
          !state.study.revealing &&
          !state.study.grading
        ) {
          e.preventDefault();
          actions.revealStudyCard();
          return;
        }
        if (
          /^[0-5]$/.test(e.key) &&
          state.study.card &&
          state.study.reveal &&
          state.study.reveal.card_id === state.study.card.card_id &&
          !state.study.grading &&
          !state.study.loading &&
          !state.study.revealing
        ) {
          e.preventDefault();
          actions.gradeStudyCard(Number(e.key));
        }
      }
    });
  }

  /* ==========================================================================
     Bootstrap
     ========================================================================== */

  function init() {
    bindGlobalListeners();
    if (!headless && typeof document !== "undefined") {
      hydrateIcons();
      if (cmdShortcutHint) {
        cmdShortcutHint.textContent = isMac ? "⌘K" : "Ctrl K";
      }
      initTheme();

      const params = new URLSearchParams(window.location.search);
      const dataParam = params.get("data");
      if (dataParam === "demo" || dataParam === "worst") {
        loadDemoDataset(dataParam);
        return;
      }
    }

    render();
    refreshAll();
  }

  return {
    state,
    actions,
    init,
    refreshDeckStats,
    refreshDeckDueCount,
    applyErrorsList,
    revalidatePinnedError,
    upsertErrorInState,
    upsertCardInDeckStats,
    getDebugState: () => ({
      dataModeEpoch,
      modalActionSeq,
      inspectCardSeq,
      errorsRequestSeq,
      errorsListApplySeq,
      lastCompleteErrorsApplySeq,
      focusErrorRequestSeq,
      pinnedRevalidateSeq,
      pinnedApplySeq,
      pinnedFocusedError,
      deletedErrorIds: new Set(deletedErrorIds),
      deckStatsApplySeq,
      deckDueRefreshSeq: { ...deckDueRefreshSeq },
    }),
  };
}

if (typeof document !== "undefined" && !globalThis.__TECHCARDS_NO_AUTO_INIT__) {
  const app = createAppController();
  app.init();
}
