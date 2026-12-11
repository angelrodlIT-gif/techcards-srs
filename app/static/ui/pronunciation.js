/**
 * Pronunciation & Shadowing Practice controller for TechCards SRS (/ui/).
 *
 * Designed for deterministic testability (Node + browser) and race-safety:
 * - Per-take unique take_id + ETag / If-Match optimistic concurrency
 * - Server-side withdrawal tombstones + shared cross-tab storage markers
 * - Capture token guards for getUserMedia / MediaRecorder stop / error races
 * - Unconditional Compare invalidation on auto-fallback, DELETE 204, cancel 204, and 404
 * - Preservation of real per-card cleanup state across Demo mode switches
 */

export const PRONUNCIATION_ELIGIBLE_KINDS = new Set([
  "pronunciation",
  "vocabulary",
  "sentence",
  "interview_phrase",
  "listening",
]);

export const MAX_PRONUNCIATION_CHARS = 1000;
export const SHARED_STORAGE_KEY = "techcards:pronunciation:shared:v1";
const MAX_SHARED_ENTRIES = 32;
const TOMBSTONE_TTL_MS = 10 * 60 * 1000;
// Server-side recording TTL (app/pronunciation.py:TTL). Only used as an upper bound when a
// response omits X-Pronunciation-Expires-In: a clip can never outlive this from receipt.
const RECORDING_TTL_SECONDS = 3600;
const EXPIRED_RECORDING_MESSAGE =
  "La grabación expiró (se guarda como máximo 1 hora) y se eliminó de este navegador.";
const DEFINITE_REJECTION_STATUSES = new Set([403, 404, 409, 412, 413, 415, 422]);

export function isPronunciationEligible(card) {
  if (!card || !PRONUNCIATION_ELIGIBLE_KINDS.has(card.kind)) return false;
  if (typeof card.back === "string" && card.back.length > MAX_PRONUNCIATION_CHARS) return false;
  return true;
}

export function isDefiniteRejectionStatus(status) {
  return DEFINITE_REJECTION_STATUSES.has(Number(status));
}

/**
 * Computes deterministic intelligibility comparison for Demo mode, matching
 * backend `app/pronunciation.py:comparison` without any unsupported numeric score.
 */
export function computeDemoComparison(card, payload, hasRecording) {
  const micAvailable = payload?.microphone_available !== false;
  const transcript = (payload?.spoken_transcript || "").trim();
  const learnerNotes = (payload?.learner_notes || "").trim();

  if (micAvailable && !hasRecording && !transcript) {
    return {
      ok: false,
      status: 409,
      data: null,
      error: "Graba un intento o escribe una transcripción para comparar (409).",
    };
  }

  const tokenize = (text) => {
    const matches = (text || "").toLowerCase().match(/[\p{L}\p{N}_']+/gu) || [];
    return Array.from(new Set(matches));
  };

  const refTerms = tokenize(card?.back || "");
  const spokenTerms = tokenize(transcript);
  const refSet = new Set(refTerms);
  const spokenSet = new Set(spokenTerms);

  const notes = ["Stress the words that carry meaning. Pause between clauses."];
  if (card?.explanation) notes.push(card.explanation);
  if (learnerNotes) notes.push(learnerNotes);

  let recordingStatus = "microphone_denied_fallback";
  if (micAvailable) {
    recordingStatus = hasRecording ? "recorded" : "transcript_only";
  }

  return {
    ok: true,
    status: 200,
    error: "",
    data: {
      card_id: card?.card_id ?? card?.id ?? "",
      deck_id: card?.deck_id ?? null,
      kind: card?.kind || "pronunciation",
      reference_text: card?.back || "",
      card_explanation: card?.explanation || null,
      has_recording: Boolean(hasRecording),
      recording_status: recordingStatus,
      matched_terms: refTerms.filter((w) => spokenSet.has(w)),
      missing_terms: spokenTerms.length ? refTerms.filter((w) => !spokenSet.has(w)) : [],
      extra_terms: spokenTerms.filter((w) => !refSet.has(w)),
      intelligibility_focus: "Listen for clear content words and natural phrase breaks.",
      pronunciation_notes: notes,
      workflow_steps: ["Listen", "Shadow", "Record or repeat aloud", "Compare and self-grade"],
      evaluation_disclaimer: "Term matching uses your transcript. Audio is for self-review.",
    },
  };
}

/**
 * Shared cross-tab storage adapter for withdrawn takes and deleted ETag/takeId tombstones.
 */
export function createPronunciationSharedStore(storageOverride = null, nowFn = () => Date.now()) {
  const memoryFallback = new Map();
  const resolveStorage = () => {
    if (storageOverride) return storageOverride;
    try {
      if (typeof globalThis.localStorage !== "undefined") return globalThis.localStorage;
    } catch {
      // Ignore restricted storage
    }
    try {
      if (typeof globalThis.sessionStorage !== "undefined") return globalThis.sessionStorage;
    } catch {
      // Ignore restricted storage
    }
    return {
      getItem: (k) => (memoryFallback.has(k) ? memoryFallback.get(k) : null),
      setItem: (k, v) => memoryFallback.set(k, String(v)),
      removeItem: (k) => memoryFallback.delete(k),
    };
  };

  function readAll() {
    try {
      const raw = resolveStorage().getItem(SHARED_STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function pruneMap(mapObj, now, keepPredicate = null) {
    if (!mapObj || typeof mapObj !== "object") return {};
    const entries = Object.entries(mapObj).filter(([, val]) => {
      if (keepPredicate && keepPredicate(val)) return true;
      const ts = typeof val === "number" ? val : val?.cleanedAt || val?.withdrawnAt || 0;
      return now - ts <= TOMBSTONE_TTL_MS;
    });
    if (entries.length > MAX_SHARED_ENTRIES) {
      entries.sort((a, b) => {
        const ta = typeof a[1] === "number" ? a[1] : a[1]?.withdrawnAt || 0;
        const tb = typeof b[1] === "number" ? b[1] : b[1]?.withdrawnAt || 0;
        return ta - tb;
      });
      entries.splice(0, entries.length - MAX_SHARED_ENTRIES);
    }
    return Object.fromEntries(entries);
  }

  function writeAll(data) {
    try {
      resolveStorage().setItem(SHARED_STORAGE_KEY, JSON.stringify(data));
    } catch {
      // Ignore quota / private browsing errors
    }
  }

  function ensureCard(all, cardId, now) {
    const key = String(cardId);
    const existing = all[key] || {};
    const entry = {
      withdrawn: pruneMap(existing.withdrawn, now, (v) => v && !v.cleanedAt),
      deletedEtags: pruneMap(existing.deletedEtags, now),
      deletedTakeIds: pruneMap(existing.deletedTakeIds, now),
    };
    all[key] = entry;
    return entry;
  }

  return {
    markWithdrawn(cardId, { takeId, etag = "", hash = "" }) {
      if (!takeId) return;
      const now = nowFn();
      const all = readAll();
      const card = ensureCard(all, cardId, now);
      const prev = card.withdrawn[takeId] || {};
      card.withdrawn[takeId] = {
        takeId,
        etag: etag || prev.etag || "",
        hash: hash || prev.hash || "",
        withdrawnAt: prev.withdrawnAt || now,
        cleanedAt: prev.cleanedAt || 0,
      };
      writeAll(all);
    },

    markWithdrawnCleaned(cardId, takeId, { etag = "" } = {}) {
      if (!takeId) return;
      const now = nowFn();
      const all = readAll();
      const card = ensureCard(all, cardId, now);
      const prev = card.withdrawn[takeId] || { takeId, withdrawnAt: now };
      card.withdrawn[takeId] = {
        ...prev,
        etag: etag || prev.etag || "",
        cleanedAt: now,
      };
      card.deletedTakeIds[takeId] = now;
      if (etag || prev.etag) {
        card.deletedEtags[etag || prev.etag] = now;
      }
      writeAll(all);
    },

    markDeleted(cardId, { etag = "", takeId = "" }) {
      if (!etag && !takeId) return;
      const now = nowFn();
      const all = readAll();
      const card = ensureCard(all, cardId, now);
      if (etag) card.deletedEtags[etag] = now;
      if (takeId) card.deletedTakeIds[takeId] = now;
      writeAll(all);
    },

    getPendingWithdrawn(cardId) {
      const now = nowFn();
      const all = readAll();
      const card = ensureCard(all, cardId, now);
      return Object.values(card.withdrawn).filter((item) => item && !item.cleanedAt);
    },

    isTakePendingWithdrawn(cardId, takeId) {
      if (!takeId) return false;
      const now = nowFn();
      const all = readAll();
      const card = ensureCard(all, cardId, now);
      const item = card.withdrawn[takeId];
      return Boolean(item && !item.cleanedAt);
    },

    isWithdrawn(cardId, { takeId = "", etag = "" } = {}) {
      const now = nowFn();
      const all = readAll();
      const card = ensureCard(all, cardId, now);
      if (takeId && card.withdrawn[takeId]) return true;
      if (etag) {
        for (const item of Object.values(card.withdrawn)) {
          if (item && item.etag && item.etag === etag) return true;
        }
      }
      return false;
    },

    isDeleted(cardId, { takeId = "", etag = "" } = {}) {
      const now = nowFn();
      const all = readAll();
      const card = ensureCard(all, cardId, now);
      if (takeId && (card.deletedTakeIds[takeId] || card.withdrawn[takeId])) return true;
      if (etag && card.deletedEtags[etag]) return true;
      if (etag) {
        for (const item of Object.values(card.withdrawn)) {
          if (item && item.etag && item.etag === etag) return true;
        }
      }
      return false;
    },
  };
}

async function defaultHashBlob(blob) {
  if (!blob) return "";
  try {
    const buffer =
      typeof blob.arrayBuffer === "function"
        ? await blob.arrayBuffer()
        : new Uint8Array(0).buffer;
    const bytes = new Uint8Array(buffer);
    if (globalThis.crypto?.subtle?.digest) {
      const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    }
    // Lightweight deterministic fallback hash if WebCrypto is unavailable
    let h1 = 0x811c9dc5;
    for (let i = 0; i < bytes.length; i += 1) {
      h1 ^= bytes[i];
      h1 = Math.imul(h1, 0x01000193);
    }
    return `fnv-${bytes.length}-${(h1 >>> 0).toString(16)}`;
  } catch {
    return `size-${blob.size || 0}`;
  }
}

function defaultCreateTakeId() {
  if (globalThis.crypto?.randomUUID) {
    return `take-${globalThis.crypto.randomUUID()}`;
  }
  return `take-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function stopMediaStream(stream) {
  if (!stream || typeof stream.getTracks !== "function") return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore track stop errors
    }
  }
}

export function createPronunciationController(options = {}) {
  const {
    apiClient,
    storage = null,
    sharedStore = createPronunciationSharedStore(storage),
    getUserMedia = (constraints) => {
      if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
        return Promise.reject(Object.assign(new Error("Microphone unavailable"), { name: "NotFoundError" }));
      }
      return navigator.mediaDevices.getUserMedia(constraints);
    },
    MediaRecorderCtor = typeof globalThis.MediaRecorder !== "undefined" ? globalThis.MediaRecorder : null,
    createObjectUrl = (blob) => URL.createObjectURL(blob),
    revokeObjectUrl = (url) => URL.revokeObjectURL(url),
    hashBlob = defaultHashBlob,
    createTakeId = defaultCreateTakeId,
    scheduleTimer = (fn, ms) => {
      const id = setTimeout(fn, ms);
      // Node only: an hour-long expiry timer must not keep a test process alive.
      id?.unref?.();
      return id;
    },
    cancelTimer = (id) => clearTimeout(id),
    now = () => Date.now(),
    cleanupRetryDelayMs = 3000,
    onChange = null,
  } = options;

  const listeners = new Set();
  if (typeof onChange === "function") listeners.add(onChange);

  // Per-card persistent records (NEVER cleared on navigation or Demo mode switches!)
  const realCardRecords = new Map();
  const demoCardClips = new Map(); // Separate ephemeral demo-only clips

  let demoMode = false;
  let activeCard = null; // { cardId, deckId, kind, front, back, explanation }
  let cardEpoch = 0;
  let consentGranted = false;
  let uploadSeqCounter = 0;
  let deleteSeqCounter = 0;

  const capture = {
    state: "idle", // "idle" | "requesting_mic" | "recording" | "stopping" | "microphone_denied_fallback"
    token: 0,
    stream: null,
    recorder: null,
    chunks: [],
    takeId: "",
    captureBase: { etag: "", hadClip: false },
    error: "",
  };

  const referenceAudio = {
    loading: false,
    url: "",
    error: "",
    seq: 0,
    controller: null,
  };

  const compareState = {
    spokenTranscript: "",
    learnerNotes: "",
    loading: false,
    result: null,
    error: "",
    requestSeq: 0,
    controller: null,
  };

  function notify() {
    const snap = getState();
    for (const fn of listeners) {
      try {
        fn(snap);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  function getOrCreateRecord(cardId) {
    const key = String(cardId);
    let rec = realCardRecords.get(key);
    if (!rec) {
      rec = {
        cardId: key,
        recordingStatus: "none",
        recordingError: "",
        displayedClip: null,
        displayedEtag: "",
        slotEtag: "",
        lastKnownGoodClip: null,
        mutationSeq: 0,
        lastUploadCompletedSeq: 0,
        lastDeleteCompletedSeq: 0,
        restoreSeq: 0,
        lastSettledRestoreSeq: 0,
        hashEpoch: 0,
        activeUploads: new Map(),
        activeDeletes: new Set(),
        cleanupTimer: null,
        expiryTimer: null,
        cleanupInFlight: false,
        cleanupRetryCount: 0,
      };
      realCardRecords.set(key, rec);
    }
    return rec;
  }

  function isCardActive(cardId) {
    return Boolean(!demoMode && activeCard && String(activeCard.cardId) === String(cardId));
  }

  function clearReferenceAudio() {
    referenceAudio.seq += 1;
    if (referenceAudio.controller) {
      try {
        referenceAudio.controller.abort();
      } catch {
        // Ignore abort errors
      }
      referenceAudio.controller = null;
    }
    if (referenceAudio.url) {
      try {
        revokeObjectUrl(referenceAudio.url);
      } catch {
        // Ignore revoke errors
      }
      referenceAudio.url = "";
    }
    referenceAudio.loading = false;
    referenceAudio.error = "";
  }

  function invalidateRecordedCompare({ notifyChange = false } = {}) {
    compareState.requestSeq += 1;
    if (compareState.controller) {
      try {
        compareState.controller.abort();
      } catch {
        // Ignore abort errors
      }
      compareState.controller = null;
    }
    const hadLoading = compareState.loading;
    compareState.loading = false;
    let clearedResult = false;
    if (
      compareState.result &&
      (compareState.result.recording_status === "recorded" || compareState.result.has_recording)
    ) {
      compareState.result = null;
      compareState.error = "";
      clearedResult = true;
    }
    if (notifyChange && (hadLoading || clearedResult)) {
      notify();
    }
  }

  function teardownCapture({ nextState = "idle", error = "" } = {}) {
    capture.token += 1;
    const rec = capture.recorder;
    const stream = capture.stream;
    capture.recorder = null;
    capture.stream = null;
    capture.chunks = [];
    capture.takeId = "";
    capture.captureBase = { etag: "", hadClip: false };
    capture.state = nextState;
    capture.error = error;

    if (rec && rec.state && rec.state !== "inactive") {
      try {
        rec.stop();
      } catch {
        // Ignore recorder stop errors during teardown
      }
    }
    stopMediaStream(stream);
  }

  function setDisplayedClip(record, clip, { notifyChange = true } = {}) {
    if (!clip) return false;
    const current = record.displayedClip;
    if (
      current &&
      ((clip.etag && current.etag && current.etag === clip.etag) ||
        (clip.takeId && current.takeId && current.takeId === clip.takeId && clip.hash && current.hash === clip.hash))
    ) {
      // Exact same clip already displayed: do NOT revoke URL or re-render!
      return false;
    }
    if (current?.url) {
      try {
        revokeObjectUrl(current.url);
      } catch {
        // Ignore revoke errors
      }
    }
    const url = createObjectUrl(clip.blob);
    record.displayedClip = {
      blob: clip.blob,
      url,
      mediaType: clip.mediaType || clip.blob?.type || "audio/webm",
      sizeBytes: clip.sizeBytes ?? clip.blob?.size ?? 0,
      etag: clip.etag || "",
      takeId: clip.takeId || "",
      hash: clip.hash || "",
      expiresAt: clip.expiresAt || 0,
    };
    record.displayedEtag = record.displayedClip.etag;
    if (record.displayedClip.etag) {
      record.slotEtag = record.displayedClip.etag;
    }
    record.lastKnownGoodClip = {
      blob: clip.blob,
      mediaType: record.displayedClip.mediaType,
      sizeBytes: record.displayedClip.sizeBytes,
      etag: record.displayedClip.etag,
      takeId: record.displayedClip.takeId,
      hash: record.displayedClip.hash,
      expiresAt: record.displayedClip.expiresAt,
    };
    syncExpiryTimer(record);
    if (notifyChange && isCardActive(record.cardId)) {
      notify();
    }
    return true;
  }

  function clearDisplayedClip(record, { clearLastKnownGood = false, notifyChange = true } = {}) {
    const hadClip = Boolean(record.displayedClip);
    if (record.displayedClip?.url) {
      try {
        revokeObjectUrl(record.displayedClip.url);
      } catch {
        // Ignore revoke errors
      }
    }
    record.displayedClip = null;
    record.displayedEtag = "";
    if (clearLastKnownGood) {
      record.lastKnownGoodClip = null;
    }
    syncExpiryTimer(record);
    if (notifyChange && hadClip && isCardActive(record.cardId)) {
      notify();
    }
    return hadClip;
  }

  // Absolute client-clock deadline for a clip, from the server's remaining lifetime.
  function expiresAtFrom(expiresIn) {
    const seconds =
      typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn >= 0
        ? expiresIn
        : RECORDING_TTL_SECONDS;
    return now() + seconds * 1000;
  }

  function earliestExpiry(record) {
    let at = 0;
    for (const clip of [record.displayedClip, record.lastKnownGoodClip]) {
      if (clip?.expiresAt && (!at || clip.expiresAt < at)) at = clip.expiresAt;
    }
    return at;
  }

  // Foreground timer for the earliest clip deadline. Timers can be throttled or paused
  // (background tab, sleep), so getState/pageshow/visibility/navigation re-check too.
  function syncExpiryTimer(record) {
    if (record.expiryTimer !== null) {
      cancelTimer(record.expiryTimer);
      record.expiryTimer = null;
    }
    const at = earliestExpiry(record);
    if (!at) return;
    record.expiryTimer = scheduleTimer(() => {
      record.expiryTimer = null;
      if (expireClipsIfDue(record)) {
        if (isCardActive(record.cardId)) {
          notify();
          void restoreRecording(record.cardId, { reason: "reconcile" });
        }
      } else {
        syncExpiryTimer(record);
      }
    }, Math.max(0, at - now()));
  }

  // Drops clips the server has already expired so their blob URL never stays playable.
  function expireClipsIfDue(record) {
    const t = now();
    const lkg = record.lastKnownGoodClip;
    if (lkg?.expiresAt && t >= lkg.expiresAt) {
      record.lastKnownGoodClip = null;
    }
    const clip = record.displayedClip;
    if (!clip?.expiresAt || t < clip.expiresAt) {
      return false;
    }
    forgetSlotEtag(record, clip.etag);
    clearDisplayedClip(record, { clearLastKnownGood: true, notifyChange: false });
    if (isCardActive(record.cardId)) {
      invalidateRecordedCompare({ notifyChange: false });
    }
    if (record.activeUploads.size === 0 && record.activeDeletes.size === 0) {
      record.recordingStatus =
        sharedStore.getPendingWithdrawn(record.cardId).length > 0 ? "cleanup_pending" : "none";
      record.recordingError = EXPIRED_RECORDING_MESSAGE;
    }
    return true;
  }

  // An ETag naming a take that is now known to be deleted or withdrawn no longer
  // describes server state this tab has observed, so it must not keep Delete enabled.
  function forgetSlotEtag(record, etag) {
    if (etag && record.slotEtag === etag) {
      record.slotEtag = "";
    }
  }

  // Another controller/tab may have deleted or withdrawn the take this record displays.
  // Drop it (and its blob URL) as soon as the shared tombstone is visible here.
  function reconcileSharedTombstones(record) {
    const cardId = record.cardId;
    let changed = false;
    const lkg = record.lastKnownGoodClip;
    if (
      lkg &&
      (sharedStore.isDeleted(cardId, { takeId: lkg.takeId, etag: lkg.etag }) ||
        sharedStore.isWithdrawn(cardId, { takeId: lkg.takeId, etag: lkg.etag }))
    ) {
      record.lastKnownGoodClip = null;
    }
    const clip = record.displayedClip;
    if (
      clip &&
      (sharedStore.isDeleted(cardId, { takeId: clip.takeId, etag: clip.etag }) ||
        sharedStore.isWithdrawn(cardId, { takeId: clip.takeId, etag: clip.etag }))
    ) {
      forgetSlotEtag(record, clip.etag);
      clearDisplayedClip(record, { clearLastKnownGood: true, notifyChange: false });
      if (isCardActive(cardId)) {
        invalidateRecordedCompare({ notifyChange: false });
      }
      if (record.activeUploads.size === 0 && record.activeDeletes.size === 0) {
        record.recordingStatus =
          sharedStore.getPendingWithdrawn(cardId).length > 0 ? "cleanup_pending" : "none";
        record.recordingError = "";
      }
      changed = true;
    }
    return changed;
  }

  function handleSharedStoreChange() {
    if (!activeCard || demoMode) return;
    const record = getOrCreateRecord(activeCard.cardId);
    const expired = expireClipsIfDue(record);
    if (reconcileSharedTombstones(record) || expired) {
      notify();
      void restoreRecording(activeCard.cardId, { reason: "reconcile" });
    }
  }

  function scheduleCleanupRetry(record) {
    if (record.cleanupTimer !== null) return;
    if (sharedStore.getPendingWithdrawn(record.cardId).length === 0) return;
    record.cleanupTimer = scheduleTimer(() => {
      record.cleanupTimer = null;
      void runWithdrawnCleanup(record.cardId);
    }, cleanupRetryDelayMs);
  }

  function clearCleanupTimer(record) {
    if (record.cleanupTimer !== null) {
      cancelTimer(record.cleanupTimer);
      record.cleanupTimer = null;
    }
  }

  async function runWithdrawnCleanup(cardId) {
    const record = getOrCreateRecord(cardId);
    if (record.cleanupInFlight) {
      scheduleCleanupRetry(record);
      return;
    }
    const pending = sharedStore.getPendingWithdrawn(cardId);
    if (pending.length === 0) {
      clearCleanupTimer(record);
      return;
    }

    record.cleanupInFlight = true;
    clearCleanupTimer(record);
    const prevStatus = record.recordingStatus;
    const prevError = record.recordingError;
    const prevEtag = record.displayedEtag;
    let anyDeletedOrCleared = false;
    let anyFailed = false;
    let lastError = "";

    try {
      for (const item of pending) {
        const res = await apiClient.deletePronunciationRecording(cardId, {
          takeId: item.takeId,
        });
        if (res.ok && res.status === 204) {
          sharedStore.markWithdrawnCleaned(cardId, item.takeId, { etag: item.etag });
          anyDeletedOrCleared = true;
          if (isCardActive(cardId)) {
            invalidateRecordedCompare({ notifyChange: false });
          }
          if (
            record.displayedClip &&
            ((item.takeId && record.displayedClip.takeId === item.takeId) ||
              (item.etag && record.displayedClip.etag === item.etag))
          ) {
            forgetSlotEtag(record, record.displayedClip.etag);
            clearDisplayedClip(record, { clearLastKnownGood: true, notifyChange: false });
          }
          // The cleanup response ETag describes whatever the server holds now (possibly
          // another tab's take C, which this tab never loaded). It must never authorize a
          // user Delete, so slotEtag only comes from this tab's own GET, upload or delete.
        } else if (res.status === 404) {
          sharedStore.markWithdrawnCleaned(cardId, item.takeId, { etag: item.etag });
          anyDeletedOrCleared = true;
          if (isCardActive(cardId)) {
            invalidateRecordedCompare({ notifyChange: false });
          }
        } else {
          anyFailed = true;
          lastError = res.error || "No se pudo limpiar la grabación retirada.";
        }
      }
    } finally {
      record.cleanupInFlight = false;
    }

    const remaining = sharedStore.getPendingWithdrawn(cardId);
    if (remaining.length > 0 || anyFailed) {
      record.cleanupRetryCount += 1;
      if (!record.displayedClip && record.activeUploads.size === 0) {
        record.recordingStatus = anyFailed ? "cleanup_failed" : "cleanup_pending";
        record.recordingError = lastError;
      }
      scheduleCleanupRetry(record);
    } else {
      record.cleanupRetryCount = 0;
      clearCleanupTimer(record);
      if (record.recordingStatus === "cleanup_failed" || record.recordingStatus === "cleanup_pending") {
        record.recordingStatus = record.displayedClip ? "saved" : "none";
        record.recordingError = "";
      }
    }

    if (isCardActive(cardId)) {
      const stateChanged =
        anyDeletedOrCleared ||
        record.recordingStatus !== prevStatus ||
        record.recordingError !== prevError ||
        record.displayedEtag !== prevEtag;
      if (stateChanged) {
        notify();
      }
      // Always reconcile/refresh the open card after cleanup DELETE 204 completes,
      // even if earlier withdrawal markers remain, so another tab's newer take C appears.
      if (anyDeletedOrCleared) {
        void restoreRecording(cardId, { reason: "cleanup_reconcile" });
      }
    }
  }

  async function restoreRecording(cardId, { reason = "open", signal = undefined } = {}) {
    const record = getOrCreateRecord(cardId);
    const myRestoreSeq = ++record.restoreSeq;
    const startMutationSeq = record.mutationSeq;
    const isSilentPoll = reason === "cleanup_reconcile";

    if (
      reason === "open" &&
      !record.displayedClip &&
      record.activeUploads.size === 0 &&
      record.activeDeletes.size === 0
    ) {
      record.recordingStatus =
        sharedStore.getPendingWithdrawn(cardId).length > 0 ? "cleanup_pending" : "loading";
      record.recordingError = "";
      if (isCardActive(cardId)) notify();
    }

    const res = await apiClient.getPronunciationRecording(cardId, { signal });

    // Always keep cleanup retry timer alive if pending withdrawals exist, even on early return.
    const ensureCleanupScheduled = () => {
      if (sharedStore.getPendingWithdrawn(cardId).length > 0) {
        scheduleCleanupRetry(record);
      }
    };

    if (res.aborted && res.status === -1) {
      ensureCleanupScheduled();
      return { status: -1, aborted: true };
    }

    if (res.status === 404) {
      // A newer restore already settled (e.g. pageshow loaded take C): this older 404
      // describes a superseded server state and must not clear the newer clip.
      if (reason !== "conflict" && record.lastSettledRestoreSeq > myRestoreSeq) {
        ensureCleanupScheduled();
        return { status: 404, superseded: true };
      }
      record.lastSettledRestoreSeq = Math.max(record.lastSettledRestoreSeq, myRestoreSeq);
      // Unconditionally clear lastKnownGoodClip AND any previously displayed evicted clip
      // even while a replacement upload is in flight, so a subsequent 503 upload failure
      // never resurrects evicted/deleted audio.
      const hadEvictedClip =
        record.mutationSeq === startMutationSeq
          ? clearDisplayedClip(record, { clearLastKnownGood: true, notifyChange: false })
          : false;
      record.lastKnownGoodClip = null;
      if (res.etag) record.slotEtag = res.etag;
      if (isCardActive(cardId)) {
        invalidateRecordedCompare({ notifyChange: false });
      }

      if (record.mutationSeq !== startMutationSeq) {
        ensureCleanupScheduled();
        if (isCardActive(cardId)) notify();
        return { status: 404, stale: true };
      }

      if (record.activeUploads.size === 0 && record.activeDeletes.size === 0) {
        const hasPending = sharedStore.getPendingWithdrawn(cardId).length > 0;
        const nextStatus = hasPending
          ? record.recordingStatus === "cleanup_failed"
            ? "cleanup_failed"
            : "cleanup_pending"
          : "none";
        const changed = hadEvictedClip || record.recordingStatus !== nextStatus || record.recordingError !== "";
        record.recordingStatus = nextStatus;
        if (!hasPending) record.recordingError = "";
        ensureCleanupScheduled();
        if (changed && isCardActive(cardId)) notify();
      } else {
        ensureCleanupScheduled();
        if (hadEvictedClip && isCardActive(cardId)) notify();
      }
      return { status: 404 };
    }

    if (res.ok && res.status === 200 && res.blob) {
      const hash = await hashBlob(res.blob);

      // Re-check shared storage tombstones AFTER async hashing so stale pre-delete/withdrawn
      // responses in another tab never become playable.
      if (sharedStore.isWithdrawn(cardId, { takeId: res.takeId, etag: res.etag })) {
        if (res.takeId && sharedStore.isTakePendingWithdrawn(cardId, res.takeId)) {
          void runWithdrawnCleanup(cardId);
        }
        ensureCleanupScheduled();
        return { status: 200, suppressedWithdrawn: true };
      }
      if (sharedStore.isDeleted(cardId, { takeId: res.takeId, etag: res.etag })) {
        ensureCleanupScheduled();
        return { status: 200, suppressedDeleted: true };
      }

      // Stale-response guard applies to ALL restores, including pageshow!
      if (record.mutationSeq !== startMutationSeq) {
        ensureCleanupScheduled();
        return { status: 200, stale: true };
      }

      // Ignore out-of-order older restore if a newer restore already settled.
      if (myRestoreSeq < record.restoreSeq && reason !== "conflict") {
        ensureCleanupScheduled();
        return { status: 200, superseded: true };
      }
      record.lastSettledRestoreSeq = Math.max(record.lastSettledRestoreSeq, myRestoreSeq);

      const clipPayload = {
        blob: res.blob,
        mediaType: res.blob.type || "audio/webm",
        sizeBytes: res.blob.size || 0,
        etag: res.etag || "",
        takeId: res.takeId || "",
        hash,
        expiresAt: expiresAtFrom(res.expiresIn),
      };

      if (record.activeUploads.size > 0 && reason !== "conflict") {
        // Replacement upload is in flight: preserve A in lastKnownGoodClip so if upload fails with 503,
        // A is restored instead of landing in "none".
        record.lastKnownGoodClip = clipPayload;
        syncExpiryTimer(record);
        if (clipPayload.etag && !record.displayedClip) {
          record.slotEtag = clipPayload.etag;
        }
        ensureCleanupScheduled();
        return { status: 200, preservedLastKnownGood: true };
      }

      const clipChanged = setDisplayedClip(record, clipPayload, { notifyChange: false });
      const statusChanged =
        record.recordingStatus !== "saved" ||
        (reason !== "conflict" && record.recordingError !== "");
      record.recordingStatus = "saved";
      if (reason !== "conflict") {
        record.recordingError = "";
      }
      ensureCleanupScheduled();
      if ((clipChanged || statusChanged || !isSilentPoll) && (clipChanged || statusChanged) && isCardActive(cardId)) {
        notify();
      }
      return { status: 200, etag: clipPayload.etag };
    }

    // Transient / 503 / network error on GET
    ensureCleanupScheduled();
    if (record.mutationSeq !== startMutationSeq) {
      return { status: res.status, stale: true };
    }
    if (record.activeUploads.size === 0 && record.activeDeletes.size === 0) {
      if (!record.displayedClip) {
        record.recordingStatus = "error";
        record.recordingError = res.error || "No se pudo cargar la grabación guardada.";
        if (isCardActive(cardId)) notify();
      } else if (record.recordingStatus === "deleting" || record.recordingStatus === "loading") {
        record.recordingStatus = "saved";
        if (isCardActive(cardId)) notify();
      }
    }
    return { status: res.status, error: res.error };
  }

  async function hashAndUpload(record, blob, takeId, captureBase) {
    const cardId = record.cardId;
    const myHashEpoch = record.hashEpoch;
    const uploadId = ++uploadSeqCounter;
    const mediaType = (blob?.type || "audio/webm").split(";")[0].trim().toLowerCase() || "audio/webm";

    const uploadCtx = {
      uploadId,
      takeId,
      cardId,
      blob,
      mediaType,
      hash: "",
      captureBase: {
        etag: captureBase?.etag || "",
        hadClip: Boolean(captureBase?.hadClip),
      },
      startedSeq: ++record.mutationSeq,
      controller: new AbortController(),
      withdrawn: false,
      deletedDuringUpload: false,
      overlappedDelete: record.activeDeletes.size > 0,
      phase: "hashing",
    };

    record.activeUploads.set(uploadId, uploadCtx);
    record.recordingStatus = "uploading";
    record.recordingError = "";
    if (isCardActive(cardId)) notify();

    const hash = await hashBlob(blob);

    // Check if consent was withdrawn or Delete ran while hashing was paused.
    if (
      uploadCtx.withdrawn ||
      !consentGranted ||
      myHashEpoch !== record.hashEpoch ||
      uploadCtx.deletedDuringUpload
    ) {
      record.activeUploads.delete(uploadId);
      if (uploadCtx.withdrawn || !consentGranted) {
        sharedStore.markWithdrawnCleaned(cardId, takeId);
      }
      if (record.activeUploads.size === 0 && record.activeDeletes.size === 0) {
        if (record.displayedClip) {
          record.recordingStatus = "saved";
        } else if (sharedStore.getPendingWithdrawn(cardId).length > 0) {
          record.recordingStatus = "cleanup_pending";
        } else {
          record.recordingStatus = "none";
        }
      }
      if (isCardActive(cardId)) notify();
      return;
    }

    uploadCtx.hash = hash;
    uploadCtx.phase = "uploading";

    const ifMatch = uploadCtx.captureBase.etag || "";
    const ifNoneMatch = !ifMatch ? "*" : "";

    const res = await apiClient.uploadPronunciationRecording(cardId, blob, {
      takeId,
      ifMatch,
      ifNoneMatch,
      signal: uploadCtx.controller.signal,
    });

    // Case 1: Consent was withdrawn while POST was in flight.
    if (uploadCtx.withdrawn) {
      record.activeUploads.delete(uploadId);
      if (isDefiniteRejectionStatus(res.status)) {
        // Definite rejection (including 412 with aborted body read): take never committed!
        sharedStore.markWithdrawnCleaned(cardId, takeId);
        if (record.activeUploads.size === 0 && record.activeDeletes.size === 0) {
          if (record.displayedClip) {
            record.recordingStatus = "saved";
          } else if (sharedStore.getPendingWithdrawn(cardId).length === 0) {
            record.recordingStatus = "none";
            record.recordingError = "";
          }
        }
        if (isCardActive(cardId)) notify();
        return;
      }
      // Uncertain (AbortError -1, network error 0, 503) or late 201: keep marker & clean up safely.
      sharedStore.markWithdrawn(cardId, {
        takeId,
        etag: res.etag || "",
        hash,
      });
      if (!record.displayedClip && record.activeUploads.size === 0) {
        record.recordingStatus = "cleanup_pending";
      }
      if (isCardActive(cardId)) notify();
      void runWithdrawnCleanup(cardId);
      return;
    }

    // Case 2: Upload succeeded (201)
    if (res.ok && (res.status === 201 || res.status === 200)) {
      const finalEtag = res.etag || res.data?.etag || "";
      const finalTakeId = res.takeId || res.data?.take_id || takeId;
      record.activeUploads.delete(uploadId);
      record.mutationSeq += 1;
      record.lastUploadCompletedSeq = record.mutationSeq;

      // Check shared deletion/withdrawal tombstones before making delayed 201 playable!
      if (sharedStore.isDeleted(cardId, { takeId: finalTakeId, etag: finalEtag })) {
        if (record.activeUploads.size === 0 && !record.displayedClip) {
          record.recordingStatus = "none";
        }
        if (isCardActive(cardId)) notify();
        void restoreRecording(cardId, { reason: "reconcile" });
        return;
      }

      // If DELETE overlapped with this POST, reconcile against authoritative server state.
      if (uploadCtx.overlappedDelete || uploadCtx.deletedDuringUpload || record.activeDeletes.size > 0) {
        if (isCardActive(cardId)) notify();
        void restoreRecording(cardId, { reason: "reconcile" });
        return;
      }

      setDisplayedClip(
        record,
        {
          blob,
          mediaType,
          sizeBytes: blob.size || 0,
          etag: finalEtag,
          takeId: finalTakeId,
          hash,
          expiresAt: expiresAtFrom(res.expiresIn ?? res.data?.expires_in_seconds),
        },
        { notifyChange: false }
      );
      record.recordingStatus = "saved";
      record.recordingError = "";
      if (isCardActive(cardId)) notify();
      return;
    }

    // Case 3: 412 Precondition Failed — server state changed since captureBase.
    // Never silently retry POST over another tab's take or delete.
    // Keep upload tracked across conflict GET so consent withdrawal aborts it cleanly.
    if (res.status === 412) {
      uploadCtx.phase = "conflict_get";
      uploadCtx.controller = new AbortController();
      const conflictError =
        "La grabación cambió en otra pestaña. Revisa la toma actual antes de volver a grabar.";
      record.recordingError = conflictError;
      if (isCardActive(cardId)) notify();

      try {
        await restoreRecording(cardId, {
          reason: "conflict",
          signal: uploadCtx.controller.signal,
        });
      } finally {
        record.activeUploads.delete(uploadId);
      }

      if (uploadCtx.withdrawn) {
        sharedStore.markWithdrawnCleaned(cardId, takeId);
        if (isCardActive(cardId)) notify();
        return;
      }

      record.recordingError = conflictError;
      if (record.displayedClip) {
        record.recordingStatus = "saved";
      } else if (record.recordingStatus === "uploading") {
        record.recordingStatus = "none";
      }
      if (isCardActive(cardId)) notify();
      return;
    }

    // Case 4: Other upload failure (503, 409, 413, 415, 0, etc.)
    record.activeUploads.delete(uploadId);
    // Never resurrect a previously known take the server has already expired.
    expireClipsIfDue(record);
    record.recordingError = res.error || "No se pudo guardar la grabación.";
    if (record.displayedClip) {
      record.recordingStatus = "saved";
      if (isCardActive(cardId)) notify();
    } else if (record.lastKnownGoodClip) {
      // Restore previously known saved take A (unless cleared by a 404).
      setDisplayedClip(record, record.lastKnownGoodClip, { notifyChange: false });
      record.recordingStatus = "saved";
      if (isCardActive(cardId)) notify();
    } else {
      record.recordingStatus = res.status === 404 ? "none" : "error";
      if (isCardActive(cardId)) notify();
    }
  }

  function openCard(card) {
    cardEpoch += 1;
    clearReferenceAudio();
    teardownCapture({ nextState: "idle", error: "" });
    invalidateRecordedCompare({ notifyChange: false });
    compareState.spokenTranscript = "";
    compareState.learnerNotes = "";
    compareState.result = null;
    compareState.error = "";

    if (!card || !isPronunciationEligible(card)) {
      activeCard = null;
      notify();
      return;
    }

    const cardId = String(card.card_id ?? card.id);
    activeCard = {
      cardId,
      deckId: card.deck_id ?? null,
      kind: card.kind,
      front: card.front || "",
      back: card.back || "",
      explanation: card.explanation || null,
    };

    if (demoMode) {
      notify();
      return;
    }

    const record = getOrCreateRecord(cardId);
    expireClipsIfDue(record);
    const pending = sharedStore.getPendingWithdrawn(cardId);
    notify();

    if (pending.length > 0) {
      void runWithdrawnCleanup(cardId);
    }
    void restoreRecording(cardId, { reason: "open" });
  }

  function closeCard() {
    cardEpoch += 1;
    clearReferenceAudio();
    teardownCapture({ nextState: "idle", error: "" });
    invalidateRecordedCompare({ notifyChange: false });
    activeCard = null;
    notify();
  }

  function setDemoMode(enabled) {
    const next = Boolean(enabled);
    if (demoMode === next) return;
    cardEpoch += 1;
    clearReferenceAudio();
    teardownCapture({ nextState: "idle", error: "" });
    invalidateRecordedCompare({ notifyChange: false });
    demoMode = next;
    // IMPORTANT: Never clear realCardRecords or sharedStore across Demo mode switches!
    notify();
  }

  function withdrawRecordUploads(record) {
    record.hashEpoch += 1;
    record.mutationSeq += 1;

    for (const uploadCtx of record.activeUploads.values()) {
      uploadCtx.withdrawn = true;
      if (uploadCtx.phase === "hashing") {
        sharedStore.markWithdrawnCleaned(record.cardId, uploadCtx.takeId);
        continue;
      }
      sharedStore.markWithdrawn(record.cardId, {
        takeId: uploadCtx.takeId,
        hash: uploadCtx.hash,
      });
      try {
        uploadCtx.controller.abort();
      } catch {
        // Ignore abort errors
      }
      // Immediate targeted cancellation DELETE (registers server tombstone & deletes if committed)
      void (async () => {
        const delRes = await apiClient.deletePronunciationRecording(record.cardId, {
          takeId: uploadCtx.takeId,
        });
        if (delRes.ok && delRes.status === 204) {
          sharedStore.markWithdrawnCleaned(record.cardId, uploadCtx.takeId);
          if (isCardActive(record.cardId)) {
            invalidateRecordedCompare({ notifyChange: false });
          }
          if (record.displayedClip && record.displayedClip.takeId === uploadCtx.takeId) {
            forgetSlotEtag(record, record.displayedClip.etag);
            clearDisplayedClip(record, { clearLastKnownGood: true, notifyChange: false });
          }
          if (isCardActive(record.cardId)) {
            notify();
            void restoreRecording(record.cardId, { reason: "cleanup_reconcile" });
          }
        } else if (delRes.status === 404) {
          sharedStore.markWithdrawnCleaned(record.cardId, uploadCtx.takeId);
          if (isCardActive(record.cardId)) {
            invalidateRecordedCompare({ notifyChange: false });
            notify();
          }
        } else {
          scheduleCleanupRetry(record);
        }
      })();
    }
  }

  function setConsent(granted) {
    const next = Boolean(granted);
    if (consentGranted === next) return;
    consentGranted = next;

    if (!next) {
      // Immediately abort any active capture including requesting_mic, recording, and stopping!
      if (
        capture.state === "requesting_mic" ||
        capture.state === "recording" ||
        capture.state === "stopping"
      ) {
        teardownCapture({ nextState: "idle", error: "" });
      }

      // Consent is global: withdraw every real card's in-flight take, not only the open
      // card's, and regardless of Demo mode (an upload started before navigating or
      // switching to Demo must still be cancelled and cleaned up).
      for (const record of realCardRecords.values()) {
        withdrawRecordUploads(record);
      }
    }

    notify();
  }

  function setSpokenTranscript(text) {
    compareState.spokenTranscript = String(text ?? "");
  }

  function setLearnerNotes(text) {
    compareState.learnerNotes = String(text ?? "");
  }

  function toggleFallbackMode(enabled) {
    const wantFallback = Boolean(enabled);
    if (wantFallback) {
      teardownCapture({ nextState: "microphone_denied_fallback", error: "" });
      invalidateRecordedCompare({ notifyChange: false });
    } else if (capture.state === "microphone_denied_fallback") {
      capture.state = "idle";
      capture.error = "";
    }
    notify();
  }

  async function loadReferenceAudio() {
    if (!activeCard || referenceAudio.loading) return;
    if (demoMode) {
      referenceAudio.error =
        "Audio Polly deshabilitado en Datos demo. Usa la respuesta revelada para shadowing.";
      notify();
      return;
    }
    const myEpoch = cardEpoch;
    const mySeq = ++referenceAudio.seq;
    if (referenceAudio.controller) {
      try {
        referenceAudio.controller.abort();
      } catch {
        // Ignore
      }
    }
    const controller = new AbortController();
    referenceAudio.controller = controller;
    referenceAudio.loading = true;
    referenceAudio.error = "";
    notify();

    const res = await apiClient.pronunciationAudio(activeCard.cardId, {
      signal: controller.signal,
    });
    if (myEpoch !== cardEpoch || mySeq !== referenceAudio.seq || demoMode) return;
    referenceAudio.loading = false;
    referenceAudio.controller = null;

    if (res.ok && res.blob) {
      if (referenceAudio.url) {
        try {
          revokeObjectUrl(referenceAudio.url);
        } catch {
          // Ignore
        }
      }
      referenceAudio.url = createObjectUrl(res.blob);
    } else if (res.status === 503) {
      referenceAudio.error =
        "Audio Polly no disponible (deshabilitado por defecto). Usa el texto de referencia para practicar.";
    } else if (!res.aborted) {
      referenceAudio.error = res.error || "No se pudo cargar el audio de referencia.";
    }
    notify();
  }

  async function startRecording() {
    if (!activeCard) return;
    if (!consentGranted) {
      capture.error = "Activa el consentimiento de grabación antes de usar el micrófono.";
      notify();
      return;
    }
    if (
      capture.state === "requesting_mic" ||
      capture.state === "recording" ||
      capture.state === "stopping"
    ) {
      return;
    }

    const cardId = activeCard.cardId;
    const record = demoMode ? null : getOrCreateRecord(cardId);

    // Freeze captureBase at capture start (NEVER updated by pageshow while upload is pending!)
    const captureBase = record
      ? {
          etag: record.displayedClip ? record.displayedEtag : record.slotEtag,
          hadClip: Boolean(record.displayedClip),
        }
      : { etag: "", hadClip: false };

    const takeId = createTakeId();
    const myToken = ++capture.token;
    capture.state = "requesting_mic";
    capture.takeId = takeId;
    capture.captureBase = captureBase;
    capture.chunks = [];
    capture.error = "";
    notify();

    let stream;
    try {
      stream = await getUserMedia({ audio: true });
    } catch (err) {
      if (myToken !== capture.token) return;
      capture.state = "microphone_denied_fallback";
      capture.error =
        err?.name === "NotAllowedError" || err?.name === "PermissionDeniedError"
          ? "Permiso de micrófono denegado. Continúa con la comparación por transcripción."
          : "No se encontró micrófono disponible. Continúa con la comparación por transcripción.";
      invalidateRecordedCompare({ notifyChange: false });
      notify();
      return;
    }

    if (myToken !== capture.token || !consentGranted || !activeCard || activeCard.cardId !== cardId) {
      stopMediaStream(stream);
      return;
    }

    // Wrap MediaRecorder construction in try/catch so any init failure stops tracks and enters fallback!
    let recorder = null;
    if (typeof MediaRecorderCtor === "function") {
      try {
        recorder = new MediaRecorderCtor(stream, { mimeType: "audio/webm" });
      } catch {
        try {
          recorder = new MediaRecorderCtor(stream);
        } catch {
          recorder = null;
        }
      }
    }

    if (!recorder) {
      stopMediaStream(stream);
      capture.stream = null;
      capture.recorder = null;
      capture.state = "microphone_denied_fallback";
      capture.error =
        "Este navegador no soporta MediaRecorder para audio. Continúa con la comparación por transcripción.";
      invalidateRecordedCompare({ notifyChange: false });
      notify();
      return;
    }

    capture.stream = stream;
    capture.recorder = recorder;
    capture.chunks = [];

    recorder.ondataavailable = (ev) => {
      if (myToken !== capture.token) return;
      if (ev?.data && ev.data.size > 0) {
        capture.chunks.push(ev.data);
      }
    };

    recorder.onerror = () => {
      if (myToken !== capture.token) return;
      teardownCapture({
        nextState: "microphone_denied_fallback",
        error: "Error durante la grabación de audio. Continúa con la comparación por transcripción.",
      });
      invalidateRecordedCompare({ notifyChange: false });
      notify();
    };

    recorder.onstop = () => {
      if (myToken !== capture.token) {
        stopMediaStream(stream);
        return;
      }
      const chunks = capture.chunks.slice();
      const mimeType = recorder.mimeType || chunks[0]?.type || "audio/webm";
      const capturedTakeId = capture.takeId;
      const capturedBase = { ...capture.captureBase };

      stopMediaStream(stream);
      capture.stream = null;
      capture.recorder = null;
      capture.chunks = [];
      capture.takeId = "";
      capture.captureBase = { etag: "", hadClip: false };
      capture.state = "idle";

      if (!consentGranted || !activeCard || activeCard.cardId !== cardId) {
        notify();
        return;
      }

      const blob = new Blob(chunks, { type: mimeType });
      if (!blob.size) {
        capture.error = "La grabación está vacía. Intenta hablar un poco más cerca del micrófono.";
        notify();
        return;
      }

      if (demoMode) {
        const prev = demoCardClips.get(cardId);
        if (prev?.url) {
          try {
            revokeObjectUrl(prev.url);
          } catch {
            // Ignore
          }
        }
        demoCardClips.set(cardId, {
          blob,
          url: createObjectUrl(blob),
          mediaType: mimeType,
          sizeBytes: blob.size,
          etag: `"demo:${capturedTakeId}"`,
          takeId: capturedTakeId,
        });
        notify();
        return;
      }

      const targetRecord = getOrCreateRecord(cardId);
      void hashAndUpload(targetRecord, blob, capturedTakeId, capturedBase);
    };

    try {
      recorder.start();
    } catch {
      stopMediaStream(stream);
      capture.stream = null;
      capture.recorder = null;
      capture.state = "microphone_denied_fallback";
      capture.error =
        "No se pudo iniciar la grabación de audio. Continúa con la comparación por transcripción.";
      invalidateRecordedCompare({ notifyChange: false });
      notify();
      return;
    }

    capture.state = "recording";
    notify();
  }

  function stopRecording() {
    if (capture.state !== "recording" || !capture.recorder) return;
    capture.state = "stopping";
    notify();
    try {
      capture.recorder.stop();
    } catch {
      teardownCapture({
        nextState: "idle",
        error: "No se pudo detener la grabación correctamente.",
      });
      notify();
    }
  }

  function cancelRecording() {
    if (
      capture.state !== "requesting_mic" &&
      capture.state !== "recording" &&
      capture.state !== "stopping"
    ) {
      return;
    }
    teardownCapture({ nextState: "idle", error: "" });
    notify();
  }

  async function deleteRecording() {
    if (!activeCard) return;
    const cardId = activeCard.cardId;

    // Immediately abort any active or stopping capture!
    if (
      capture.state === "requesting_mic" ||
      capture.state === "recording" ||
      capture.state === "stopping"
    ) {
      teardownCapture({ nextState: "idle", error: "" });
    }

    if (demoMode) {
      const prev = demoCardClips.get(cardId);
      if (prev?.url) {
        try {
          revokeObjectUrl(prev.url);
        } catch {
          // Ignore
        }
      }
      demoCardClips.delete(cardId);
      invalidateRecordedCompare({ notifyChange: false });
      notify();
      return;
    }

    const record = getOrCreateRecord(cardId);
    // Invalidate any paused blob hashing!
    record.hashEpoch += 1;

    // Always target the server state this tab has actually observed. Without a known
    // ETag (e.g. the restore GET failed with 503) an unguarded DELETE could erase a take
    // another tab saved that this tab never saw, so refresh instead of deleting.
    const targetEtag = record.displayedEtag || record.slotEtag || "";
    const targetTakeId = record.displayedClip?.takeId || "";
    if (!targetEtag) {
      record.recordingError =
        "No se pudo confirmar qué grabación eliminar. Recarga la grabación e inténtalo de nuevo.";
      if (isCardActive(cardId)) notify();
      void restoreRecording(cardId, { reason: "reconcile" });
      return;
    }
    const overlappedUpload = record.activeUploads.size > 0;
    for (const uploadCtx of record.activeUploads.values()) {
      uploadCtx.deletedDuringUpload = true;
      uploadCtx.overlappedDelete = true;
    }

    const deleteId = ++deleteSeqCounter;
    const startedSeq = ++record.mutationSeq;
    const deleteCtx = {
      deleteId,
      startedSeq,
      targetEtag,
      targetTakeId,
      overlappedUpload,
    };
    record.activeDeletes.add(deleteCtx);
    record.recordingStatus = "deleting";
    record.recordingError = "";
    if (isCardActive(cardId)) notify();

    const res = await apiClient.deletePronunciationRecording(cardId, {
      ifMatch: targetEtag,
    });

    record.activeDeletes.delete(deleteCtx);

    if (res.ok && res.status === 204) {
      record.mutationSeq += 1;
      record.lastDeleteCompletedSeq = record.mutationSeq;
      if (targetEtag || targetTakeId) {
        sharedStore.markDeleted(cardId, { etag: targetEtag, takeId: targetTakeId });
      }
      if (isCardActive(cardId)) {
        invalidateRecordedCompare({ notifyChange: false });
      }

      // Guard against a newer clip restored (e.g. via pageshow) while DELETE was in flight!
      const newerClipDisplayed = Boolean(
        record.displayedClip && targetEtag && record.displayedEtag !== targetEtag
      );
      if (!newerClipDisplayed) {
        clearDisplayedClip(record, { clearLastKnownGood: true, notifyChange: false });
        if (res.etag) record.slotEtag = res.etag;
        record.recordingStatus = record.activeUploads.size > 0 ? "uploading" : "none";
        record.recordingError = "";
      }
      if (isCardActive(cardId)) notify();

      if (deleteCtx.overlappedUpload || record.lastUploadCompletedSeq > deleteCtx.startedSeq) {
        void restoreRecording(cardId, { reason: "reconcile" });
      }
      return;
    }

    if (res.status === 412) {
      // The server no longer holds the take this tab targeted (another tab saved C or
      // deleted A). That take is stale: drop it and its ETag, leave the deleting phase,
      // and refresh. If the refresh fails, restoreRecording lands in "error" with Retry.
      if (record.displayedEtag === targetEtag || !record.displayedClip) {
        clearDisplayedClip(record, { clearLastKnownGood: true, notifyChange: false });
      }
      forgetSlotEtag(record, targetEtag);
      if (isCardActive(cardId)) {
        invalidateRecordedCompare({ notifyChange: false });
      }
      if (record.activeDeletes.size === 0) {
        if (record.displayedClip) {
          record.recordingStatus = "saved";
        } else {
          record.recordingStatus = record.activeUploads.size > 0 ? "uploading" : "loading";
        }
      }
      record.recordingError =
        "La grabación cambió en otra pestaña antes de eliminarla. Revisa la toma actual.";
      if (isCardActive(cardId)) notify();
      void restoreRecording(cardId, { reason: "reconcile" });
      return;
    }

    // Delete failed (e.g. 503): if an upload overlapped or completed while Delete failed,
    // reconcile against server so UI never stays on stale take A when server holds B!
    record.recordingError = res.error || "No se pudo eliminar la grabación.";
    if (deleteCtx.overlappedUpload || record.lastUploadCompletedSeq > deleteCtx.startedSeq) {
      if (record.activeDeletes.size === 0) {
        if (record.displayedClip) {
          record.recordingStatus = "saved";
        } else {
          record.recordingStatus = record.activeUploads.size > 0 ? "uploading" : "error";
        }
      }
      if (isCardActive(cardId)) notify();
      void restoreRecording(cardId, { reason: "reconcile" });
      return;
    }
    record.recordingStatus = record.displayedClip ? "saved" : "error";
    if (isCardActive(cardId)) notify();
  }

  function retryRecordingLoad() {
    if (!activeCard || demoMode) return;
    void restoreRecording(activeCard.cardId, { reason: "open" });
  }

  function retryCleanup() {
    if (!activeCard || demoMode) return;
    void runWithdrawnCleanup(activeCard.cardId);
  }

  function handlePageShow() {
    if (!activeCard || demoMode) return;
    const cardId = activeCard.cardId;
    if (expireClipsIfDue(getOrCreateRecord(cardId))) {
      notify();
    }
    if (sharedStore.getPendingWithdrawn(cardId).length > 0) {
      void runWithdrawnCleanup(cardId);
    }
    void restoreRecording(cardId, { reason: "pageshow" });
  }

  async function compare({ spokenTranscript, learnerNotes } = {}) {
    if (!activeCard) return null;
    if (capture.state === "requesting_mic") return null;

    if (spokenTranscript !== undefined) compareState.spokenTranscript = String(spokenTranscript);
    if (learnerNotes !== undefined) compareState.learnerNotes = String(learnerNotes);

    const card = activeCard;
    const micAvailable = capture.state !== "microphone_denied_fallback";
    const payload = {
      microphone_available: micAvailable,
      spoken_transcript: compareState.spokenTranscript.trim() || null,
      learner_notes: compareState.learnerNotes.trim() || null,
    };

    if (demoMode) {
      const hasRec = demoCardClips.has(card.cardId);
      const demoRes = computeDemoComparison(card, payload, hasRec);
      if (demoRes.ok) {
        compareState.result = demoRes.data;
        compareState.error = "";
      } else {
        compareState.error = demoRes.error;
      }
      notify();
      return demoRes;
    }

    const myEpoch = cardEpoch;
    const mySeq = ++compareState.requestSeq;
    if (compareState.controller) {
      try {
        compareState.controller.abort();
      } catch {
        // Ignore
      }
    }
    const controller = new AbortController();
    compareState.controller = controller;
    compareState.loading = true;
    compareState.error = "";
    notify();

    const res = await apiClient.comparePronunciation(card.cardId, payload, {
      signal: controller.signal,
    });

    if (myEpoch !== cardEpoch || mySeq !== compareState.requestSeq || demoMode) {
      return null;
    }

    compareState.loading = false;
    compareState.controller = null;

    if (res.ok && res.data) {
      compareState.result = res.data;
      compareState.error = "";
    } else if (!res.aborted) {
      compareState.error = res.error || "No se pudo comparar la pronunciación.";
    }
    notify();
    return res;
  }

  function getState() {
    if (!activeCard) {
      return {
        eligible: false,
        cardId: "",
        demoMode,
        consentGranted,
        captureState: capture.state,
        captureError: capture.error,
        recordingStatus: "none",
        recordingError: "",
        recordingUrl: "",
        recordingEtag: "",
        recordingTakeId: "",
        hasRecording: false,
        canDeleteRecording: false,
        hasPendingCleanup: false,
        referenceAudio: {
          loading: referenceAudio.loading,
          url: referenceAudio.url,
          error: referenceAudio.error,
        },
        compare: {
          spokenTranscript: compareState.spokenTranscript,
          learnerNotes: compareState.learnerNotes,
          loading: compareState.loading,
          result: compareState.result,
          error: compareState.error,
        },
      };
    }

    if (demoMode) {
      const demoClip = demoCardClips.get(activeCard.cardId) || null;
      return {
        eligible: true,
        cardId: activeCard.cardId,
        demoMode: true,
        consentGranted,
        captureState: capture.state,
        captureError: capture.error,
        recordingStatus: demoClip ? "saved" : "none",
        recordingError: "",
        recordingUrl: demoClip?.url || "",
        recordingEtag: demoClip?.etag || "",
        recordingTakeId: demoClip?.takeId || "",
        hasRecording: Boolean(demoClip),
        canDeleteRecording: Boolean(demoClip),
        hasPendingCleanup: false,
        referenceAudio: {
          loading: referenceAudio.loading,
          url: referenceAudio.url,
          error: referenceAudio.error,
        },
        compare: {
          spokenTranscript: compareState.spokenTranscript,
          learnerNotes: compareState.learnerNotes,
          loading: compareState.loading,
          result: compareState.result,
          error: compareState.error,
        },
      };
    }

    const record = getOrCreateRecord(activeCard.cardId);
    expireClipsIfDue(record);
    reconcileSharedTombstones(record);
    const hasPendingCleanup = sharedStore.getPendingWithdrawn(activeCard.cardId).length > 0;
    return {
      eligible: true,
      cardId: activeCard.cardId,
      demoMode: false,
      consentGranted,
      captureState: capture.state,
      captureError: capture.error,
      recordingStatus: record.recordingStatus,
      recordingError: record.recordingError,
      recordingUrl: record.displayedClip?.url || "",
      recordingEtag: record.displayedEtag || "",
      recordingTakeId: record.displayedClip?.takeId || "",
      hasRecording: Boolean(record.displayedClip),
      canDeleteRecording: Boolean(record.displayedEtag || record.slotEtag),
      hasPendingCleanup,
      referenceAudio: {
        loading: referenceAudio.loading,
        url: referenceAudio.url,
        error: referenceAudio.error,
      },
      compare: {
        spokenTranscript: compareState.spokenTranscript,
        learnerNotes: compareState.learnerNotes,
        loading: compareState.loading,
        result: compareState.result,
        error: compareState.error,
      },
    };
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function destroy() {
    clearReferenceAudio();
    teardownCapture({ nextState: "idle", error: "" });
    invalidateRecordedCompare({ notifyChange: false });
    for (const rec of realCardRecords.values()) {
      clearCleanupTimer(rec);
      clearDisplayedClip(rec, { clearLastKnownGood: true, notifyChange: false });
      if (rec.expiryTimer !== null) {
        cancelTimer(rec.expiryTimer);
        rec.expiryTimer = null;
      }
      for (const u of rec.activeUploads.values()) {
        try {
          u.controller.abort();
        } catch {
          // Ignore
        }
      }
      rec.activeUploads.clear();
    }
    for (const clip of demoCardClips.values()) {
      if (clip?.url) {
        try {
          revokeObjectUrl(clip.url);
        } catch {
          // Ignore
        }
      }
    }
    demoCardClips.clear();
    listeners.clear();
  }

  return {
    getState,
    subscribe,
    openCard,
    closeCard,
    setDemoMode,
    setConsent,
    setSpokenTranscript,
    setLearnerNotes,
    toggleFallbackMode,
    loadReferenceAudio,
    startRecording,
    stopRecording,
    cancelRecording,
    deleteRecording,
    retryRecordingLoad,
    retryCleanup,
    compare,
    handlePageShow,
    handleSharedStoreChange,
    destroy,
    // Exposed for deterministic test inspection
    _getRecord: (cardId) => realCardRecords.get(String(cardId)) || null,
    _sharedStore: sharedStore,
  };
}
