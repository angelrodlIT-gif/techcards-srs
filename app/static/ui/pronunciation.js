/**
 * Race-safe Pronunciation & Shadowing Practice Controller for TechCards SRS.
 *
 * Manages per-card reference audio (Polly opt-in), explicit recording consent,
 * MediaRecorder capture lifecycle, conditional ETag/If-Match upload & delete
 * concurrency, cross-tab persistent withdrawal/deletion markers, automatic and
 * manual microphone-denied fallback, and transcript/recording comparison.
 */

export const PRONUNCIATION_ELIGIBLE_KINDS = new Set([
  "pronunciation",
  "vocabulary",
  "sentence",
  "interview_phrase",
  "listening",
]);

export const MAX_PRONUNCIATION_BACK_CHARS = 1000;
export const MAX_RECORDING_BYTES = 512 * 1024;
export const SHARED_STORAGE_KEY = "techcards:pronunciation:shared:v1";

export function isPronunciationEligible(card, reveal = null) {
  if (!card || !PRONUNCIATION_ELIGIBLE_KINDS.has(card.kind)) return false;
  const back =
    reveal && typeof reveal.back === "string"
      ? reveal.back
      : typeof card.back === "string"
        ? card.back
        : null;
  if (back !== null) {
    return back.length >= 1 && back.length <= MAX_PRONUNCIATION_BACK_CHARS;
  }
  return true;
}

async function defaultHashBlob(blob) {
  if (!blob) return "";
  const buf =
    typeof blob.arrayBuffer === "function"
      ? await blob.arrayBuffer()
      : new TextEncoder().encode(String(blob)).buffer;
  const bytes = new Uint8Array(buf);
  if (globalThis.crypto?.subtle?.digest) {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  // Deterministic fallback hash when WebCrypto subtle is unavailable.
  let h1 = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    h1 ^= bytes[i];
    h1 = Math.imul(h1, 0x01000193);
  }
  return `${bytes.length}:${(h1 >>> 0).toString(16).padStart(8, "0")}`;
}

function getDefaultStorage() {
  try {
    if (typeof localStorage !== "undefined") return localStorage;
  } catch {
    // Ignore restricted storage environments.
  }
  return null;
}

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      map.set(k, String(v));
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function readSharedStore(storage) {
  if (!storage) return {};
  try {
    const raw = storage.getItem(SHARED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeSharedStore(storage, data) {
  if (!storage) return;
  try {
    storage.setItem(SHARED_STORAGE_KEY, JSON.stringify(data));
  } catch {
    // Ignore quota or storage restriction errors.
  }
}

function getSharedCardEntry(storage, cardId) {
  const all = readSharedStore(storage);
  const entry = all[cardId];
  if (!entry || typeof entry !== "object") {
    return { withdrawn: [], withdrawnArchive: [], deletedEtags: [], deleteEpoch: 0 };
  }
  return {
    withdrawn: Array.isArray(entry.withdrawn) ? entry.withdrawn : [],
    withdrawnArchive: Array.isArray(entry.withdrawnArchive) ? entry.withdrawnArchive : [],
    deletedEtags: Array.isArray(entry.deletedEtags) ? entry.deletedEtags : [],
    deleteEpoch: Number.isFinite(entry.deleteEpoch) ? entry.deleteEpoch : 0,
  };
}

function mutateSharedCardEntry(storage, cardId, mutator) {
  const all = readSharedStore(storage);
  const current =
    all[cardId] && typeof all[cardId] === "object"
      ? {
          withdrawn: Array.isArray(all[cardId].withdrawn) ? [...all[cardId].withdrawn] : [],
          withdrawnArchive: Array.isArray(all[cardId].withdrawnArchive)
            ? [...all[cardId].withdrawnArchive]
            : [],
          deletedEtags: Array.isArray(all[cardId].deletedEtags)
            ? [...all[cardId].deletedEtags]
            : [],
          deleteEpoch: Number.isFinite(all[cardId].deleteEpoch) ? all[cardId].deleteEpoch : 0,
        }
      : { withdrawn: [], withdrawnArchive: [], deletedEtags: [], deleteEpoch: 0 };
  const next = mutator(current) || current;
  all[cardId] = next;
  writeSharedStore(storage, all);
  return next;
}

function matchesWithdrawnMarker(marker, etag, clipHash) {
  if (!marker) return false;
  if (marker.etag && etag && marker.etag === etag) return true;
  // Never match the prior consented take A that existed before this withdrawn upload started.
  if (marker.baseEtag && etag && etag === marker.baseEtag) return false;
  if (marker.clipHash && clipHash && marker.clipHash === clipHash) return true;
  return false;
}

function stopMediaStream(stream) {
  if (!stream || typeof stream.getTracks !== "function") return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore track stop errors.
    }
  }
}

function chooseSupportedMimeType(MediaRecorderCtor) {
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/ogg;codecs=opus",
    "audio/ogg",
    "audio/mp4",
  ];
  if (typeof MediaRecorderCtor?.isTypeSupported !== "function") return "audio/webm";
  for (const type of candidates) {
    if (MediaRecorderCtor.isTypeSupported(type)) return type;
  }
  return "audio/webm";
}

function createCardRecord(cardId) {
  return {
    cardId,

    // Reference audio (Polly opt-in)
    refAudioLoading: false,
    refAudioUrl: "",
    refAudioError: "",
    refAudioSeq: 0,
    refAudioController: null,

    // Consent & microphone mode
    consent: false,
    microphoneAvailable: true,
    manualFallback: false,
    micFallbackReason: "",

    // Capture state (orthogonal to savedState)
    // "idle" | "requesting_mic" | "recording" | "stopping" | "hashing" | "uploading"
    captureState: "idle",
    captureError: "",
    activeCaptureToken: 0,
    activeCapture: null,

    // Saved server clip state (orthogonal to captureState)
    // "unknown" | "loading" | "none" | "saved" | "error" | "cleanup_pending" | "cleanup_failed"
    savedState: "unknown",
    savedAudioUrl: "",
    displayedEtag: null,
    serverClipHash: null,
    serverEmptyEtag: null,
    restoreError: "",
    deleting: false,
    deleteError: "",

    // Concurrency & mutation tracking
    mutationSeq: 0,
    restoreSeq: 0,
    inFlightPosts: new Set(),
    inFlightDeletes: 0,
    hadOverlap: false,
    consentedEtags: new Set(),

    // Withdrawn cleanup watcher
    cleanupInFlight: false,
    cleanupTimer: null,
    cleanupAttempt: 0,
    cleanupError: "",

    // Compare state
    spokenTranscript: "",
    learnerNotes: "",
    comparing: false,
    compareError: "",
    compareResult: null,
    compareSeq: 0,
    compareController: null,
  };
}

export function createPronunciationController(deps = {}) {
  const api = deps.api;
  const mediaDevices =
    "mediaDevices" in deps
      ? deps.mediaDevices
      : typeof navigator !== "undefined"
        ? navigator.mediaDevices
        : null;
  const MediaRecorderCtor =
    "MediaRecorder" in deps
      ? deps.MediaRecorder
      : typeof globalThis.MediaRecorder !== "undefined"
        ? globalThis.MediaRecorder
        : null;
  const createObjectURL =
    deps.createObjectURL || ((blob) => globalThis.URL.createObjectURL(blob));
  const revokeObjectURL =
    deps.revokeObjectURL || ((url) => globalThis.URL.revokeObjectURL(url));
  const storage = "storage" in deps ? deps.storage : getDefaultStorage() || createMemoryStorage();
  const hashBlob = deps.hashBlob || defaultHashBlob;
  const scheduleTimeout =
    deps.setTimeout || ((fn, ms) => globalThis.setTimeout(fn, ms));
  const cancelTimeout =
    deps.clearTimeout || ((id) => globalThis.clearTimeout(id));
  const onChange = deps.onChange || (() => {});
  const onNotify = deps.onNotify || (() => {});

  const cleanupDelayMs = deps.cleanupDelayMs ?? 150;
  const maxCleanupRetries = deps.maxCleanupRetries ?? 6;
  const requiredCleanChecks = deps.requiredCleanChecks ?? 2;
  const now = deps.now || (() => Date.now());
  const withdrawnTombstoneTtlMs = deps.withdrawnTombstoneTtlMs ?? 3600 * 1000;

  const realRecords = new Map();
  const demoRecords = new Map();

  let activeCardId = null;
  let activeDemoMode = false;
  let uploadSeq = 0;
  let markerSeq = 0;

  function getStoreMap(isDemo = activeDemoMode) {
    return isDemo ? demoRecords : realRecords;
  }

  function getRecord(cardId, isDemo = activeDemoMode) {
    if (!cardId) return null;
    const key = String(cardId);
    const map = getStoreMap(isDemo);
    let rec = map.get(key);
    if (!rec) {
      rec = createCardRecord(key);
      map.set(key, rec);
    }
    return rec;
  }

  function emitChange(cardId = activeCardId, isDemo = activeDemoMode) {
    if (cardId !== null && String(cardId) !== String(activeCardId)) return;
    if (isDemo !== activeDemoMode) return;
    onChange();
  }

  function revokeSavedUrl(record) {
    if (record.savedAudioUrl) {
      try {
        revokeObjectURL(record.savedAudioUrl);
      } catch {
        // Ignore URL revoke errors.
      }
      record.savedAudioUrl = "";
    }
  }

  function revokeRefUrl(record) {
    if (record.refAudioUrl) {
      try {
        revokeObjectURL(record.refAudioUrl);
      } catch {
        // Ignore URL revoke errors.
      }
      record.refAudioUrl = "";
    }
  }

  function invalidateCompare(record, { clearRecordedOnly = false } = {}) {
    record.compareSeq += 1;
    if (record.compareController) {
      try {
        record.compareController.abort();
      } catch {
        // Ignore abort errors.
      }
      record.compareController = null;
    }
    record.comparing = false;
    if (
      !clearRecordedOnly ||
      record.compareResult?.recording_status === "recorded"
    ) {
      record.compareResult = null;
    }
  }

  function teardownActiveCapture(record, { resetCaptureState = true } = {}) {
    record.activeCaptureToken += 1;
    const cap = record.activeCapture;
    record.activeCapture = null;
    if (cap) {
      cap.aborted = true;
      if (cap.recorder && cap.recorder.state && cap.recorder.state !== "inactive") {
        try {
          cap.recorder.stop();
        } catch {
          // Ignore recorder stop errors.
        }
      }
      stopMediaStream(cap.stream);
    }
    if (
      resetCaptureState &&
      record.captureState !== "uploading" &&
      record.captureState !== "idle"
    ) {
      record.captureState = "idle";
    }
  }

  function addWithdrawnMarker(cardId, { clipHash, etag = null, baseEtag = null }) {
    const id = `wm-${++markerSeq}-${now()}`;
    mutateSharedCardEntry(storage, String(cardId), (entry) => {
      entry.withdrawn.push({
        id,
        clipHash: clipHash || "",
        etag: etag || null,
        baseEtag: baseEtag || null,
        cleanChecks: 0,
        createdAt: now(),
      });
      return entry;
    });
    return id;
  }

  function updateWithdrawnMarker(cardId, markerId, patch) {
    mutateSharedCardEntry(storage, String(cardId), (entry) => {
      entry.withdrawn = entry.withdrawn.map((m) =>
        m.id === markerId ? { ...m, ...patch } : m
      );
      return entry;
    });
  }

  function removeWithdrawnMarker(cardId, markerId) {
    mutateSharedCardEntry(storage, String(cardId), (entry) => {
      entry.withdrawn = entry.withdrawn.filter((m) => m.id !== markerId);
      return entry;
    });
  }

  function advanceCleanChecksAndArchive(cardId) {
    const currentNow = now();
    mutateSharedCardEntry(storage, String(cardId), (entry) => {
      const stillActive = [];
      const archived = entry.withdrawnArchive.filter(
        (m) => (m.expiresAt ?? Infinity) > currentNow
      );
      for (const m of entry.withdrawn) {
        const nextChecks = (m.cleanChecks || 0) + 1;
        if (nextChecks < requiredCleanChecks) {
          stillActive.push({ ...m, cleanChecks: nextChecks });
        } else if (m.clipHash || m.etag) {
          // Retain a bounded-TTL tombstone so a late-committing withdrawn upload
          // is still recognized and deleted on any reopen or fresh tab.
          const duplicate = archived.some(
            (a) =>
              (m.clipHash && a.clipHash === m.clipHash && a.baseEtag === m.baseEtag) ||
              (m.etag && a.etag === m.etag)
          );
          if (!duplicate) {
            archived.push({
              id: m.id,
              clipHash: m.clipHash || "",
              etag: m.etag || null,
              baseEtag: m.baseEtag || null,
              createdAt: m.createdAt || currentNow,
              expiresAt: currentNow + withdrawnTombstoneTtlMs,
            });
          }
        }
      }
      entry.withdrawn = stillActive;
      entry.withdrawnArchive = archived.length > 64 ? archived.slice(-64) : archived;
      return entry;
    });
  }

  function findMatchingWithdrawn(sharedEntry, etag, clipHash) {
    const active = sharedEntry.withdrawn.find((m) =>
      matchesWithdrawnMarker(m, etag, clipHash)
    );
    if (active) return { marker: active, fromArchive: false };
    const currentNow = now();
    const archived = sharedEntry.withdrawnArchive.find(
      (m) => (m.expiresAt ?? Infinity) > currentNow && matchesWithdrawnMarker(m, etag, clipHash)
    );
    if (archived) return { marker: archived, fromArchive: true };
    return null;
  }

  function ensureActiveWithdrawnMarker(cardId, match, etag) {
    if (!match) return null;
    if (!match.fromArchive) {
      updateWithdrawnMarker(cardId, match.marker.id, { etag });
      return match.marker.id;
    }
    const id = `wm-${++markerSeq}-${now()}`;
    mutateSharedCardEntry(storage, String(cardId), (entry) => {
      entry.withdrawnArchive = entry.withdrawnArchive.filter((m) => m.id !== match.marker.id);
      entry.withdrawn.push({
        id,
        clipHash: match.marker.clipHash || "",
        etag: etag || null,
        baseEtag: match.marker.baseEtag || null,
        cleanChecks: 0,
        createdAt: match.marker.createdAt || now(),
      });
      return entry;
    });
    return id;
  }

  function settleWithdrawnRejection(record, cardId, uploadTask) {
    if (uploadTask.markerId) {
      removeWithdrawnMarker(cardId, uploadTask.markerId);
      uploadTask.markerId = null;
    }
    if (getWithdrawnMarkers(cardId).length === 0) {
      clearCleanupTimer(record);
      if (
        record.savedState === "cleanup_pending" ||
        record.savedState === "cleanup_failed"
      ) {
        record.cleanupAttempt = 0;
        record.cleanupError = "";
        record.savedState = "none";
        emitChange(cardId, false);
        restoreSavedRecording(cardId, { background: true });
      }
    }
  }

  function getWithdrawnMarkers(cardId) {
    return getSharedCardEntry(storage, String(cardId)).withdrawn;
  }

  function recordDeletedEtag(cardId, etag) {
    mutateSharedCardEntry(storage, String(cardId), (entry) => {
      entry.deleteEpoch += 1;
      if (etag && !entry.deletedEtags.includes(etag)) {
        entry.deletedEtags.push(etag);
        if (entry.deletedEtags.length > 32) {
          entry.deletedEtags = entry.deletedEtags.slice(-32);
        }
      }
      return entry;
    });
  }

  function clearCleanupTimer(record) {
    if (record.cleanupTimer !== null) {
      cancelTimeout(record.cleanupTimer);
      record.cleanupTimer = null;
    }
  }

  function scheduleWithdrawnCleanup(cardId, delay = cleanupDelayMs) {
    const record = getRecord(cardId, false);
    if (!record) return;
    const markers = getWithdrawnMarkers(cardId);
    if (markers.length === 0) {
      clearCleanupTimer(record);
      return;
    }
    if (record.cleanupInFlight || record.cleanupTimer !== null) return;
    record.cleanupTimer = scheduleTimeout(() => {
      record.cleanupTimer = null;
      runWithdrawnCleanup(cardId);
    }, delay);
  }

  async function runWithdrawnCleanup(cardId) {
    const record = getRecord(cardId, false);
    if (!record || record.cleanupInFlight) return;
    const markers = getWithdrawnMarkers(cardId);
    if (markers.length === 0) {
      if (
        record.savedState === "cleanup_pending" ||
        record.savedState === "cleanup_failed"
      ) {
        record.cleanupAttempt = 0;
        record.cleanupError = "";
        record.savedState = "none";
        emitChange(cardId, false);
      }
      return;
    }

    record.cleanupInFlight = true;
    let shouldReschedule = false;
    let rescheduleDelay = cleanupDelayMs;

    try {
      // Phase 1: Any marker with a known server ETag can be conditionally deleted directly.
      const knownEtagMarker = markers.find((m) => Boolean(m.etag));
      if (knownEtagMarker) {
        const targetEtag = knownEtagMarker.etag;
        const delRes = await api.deletePronunciationRecording(cardId, {
          ifMatch: targetEtag,
        });
        if (delRes.ok && delRes.status === 204) {
          record.mutationSeq += 1;
          removeWithdrawnMarker(cardId, knownEtagMarker.id);
          recordDeletedEtag(cardId, targetEtag);
          if (delRes.etag) record.serverEmptyEtag = delRes.etag;
          record.cleanupAttempt = 0;
          record.cleanupError = "";
          invalidateCompare(record, { clearRecordedOnly: true });
          const remaining = getWithdrawnMarkers(cardId);
          // Only clear displayed clip if it was the withdrawn take or in cleanup state;
          // never hide a newer consented take C saved in another tab.
          if (
            record.displayedEtag === targetEtag ||
            record.savedState === "cleanup_pending" ||
            record.savedState === "cleanup_failed"
          ) {
            revokeSavedUrl(record);
            record.displayedEtag = null;
            record.serverClipHash = null;
            record.savedState = remaining.length > 0 ? "cleanup_pending" : "none";
          }
          emitChange(cardId, false);
          if (remaining.length > 0) {
            shouldReschedule = true;
            rescheduleDelay = 0;
          } else {
            // Reconcile with server so a newer take C saved in another tab while this
            // 204 was in flight is discovered and displayed with playback & Delete.
            restoreSavedRecording(cardId, { background: true });
          }
          return;
        }
        if (delRes.status === 412) {
          // Server state changed (already deleted or replaced by another take).
          // Clear marker.etag so Phase 2 GET verifies what is actually on server.
          updateWithdrawnMarker(cardId, knownEtagMarker.id, { etag: null });
          shouldReschedule = true;
          rescheduleDelay = 0;
          return;
        }
        // Transient error (503 / network 0): keep marker and retry/fail safely.
        record.cleanupAttempt += 1;
        record.cleanupError =
          delRes.error || "No se pudo confirmar la eliminación de la grabación retirada.";
        if (record.cleanupAttempt <= maxCleanupRetries) {
          if (record.savedState !== "saved") record.savedState = "cleanup_pending";
          shouldReschedule = true;
          rescheduleDelay = cleanupDelayMs;
        } else {
          if (record.savedState !== "saved") record.savedState = "cleanup_failed";
          emitChange(cardId, false);
        }
        return;
      }

      // Phase 2: Uncertain markers (AbortError / status 0) — verify via GET first, never blind DELETE.
      const mutSeqBefore = record.mutationSeq;
      const getRes = await api.getPronunciationRecording(cardId);

      if (getRes.aborted) {
        shouldReschedule = getWithdrawnMarkers(cardId).length > 0;
        return;
      }

      // Transient GET failure (503 / 0): NEVER issue blind DELETE and NEVER drop markers!
      if (!getRes.ok && getRes.status !== 404) {
        record.cleanupAttempt += 1;
        record.cleanupError =
          getRes.error || "No se pudo verificar el estado de la grabación retirada.";
        if (record.cleanupAttempt <= maxCleanupRetries) {
          if (record.savedState !== "saved") record.savedState = "cleanup_pending";
          shouldReschedule = true;
          rescheduleDelay = cleanupDelayMs;
        } else {
          if (record.savedState !== "saved") record.savedState = "cleanup_failed";
          emitChange(cardId, false);
        }
        return;
      }

      // If a concurrent mutation happened during cleanup GET, return early and reschedule!
      if (record.mutationSeq !== mutSeqBefore) {
        shouldReschedule = getWithdrawnMarkers(cardId).length > 0;
        rescheduleDelay = cleanupDelayMs;
        return;
      }

      if (getRes.status === 404) {
        if (getRes.etag) record.serverEmptyEtag = getRes.etag;
        record.cleanupAttempt = 0;
        record.cleanupError = "";
        const hasWithdrawnInFlight = Array.from(record.inFlightPosts).some((t) => t.withdrawn);
        if (!hasWithdrawnInFlight) {
          advanceCleanChecksAndArchive(cardId);
        }
        const remaining = getWithdrawnMarkers(cardId);
        if (remaining.length === 0) {
          if (
            record.savedState === "cleanup_pending" ||
            record.savedState === "cleanup_failed"
          ) {
            revokeSavedUrl(record);
            record.displayedEtag = null;
            record.serverClipHash = null;
            record.savedState = "none";
            emitChange(cardId, false);
          }
        } else {
          shouldReschedule = true;
          rescheduleDelay = cleanupDelayMs;
        }
        return;
      }

      // GET returned 200 with a clip: hash and compare against withdrawn markers & tombstones.
      const serverHash = await hashBlob(getRes.blob);
      if (record.mutationSeq !== mutSeqBefore) {
        shouldReschedule = getWithdrawnMarkers(cardId).length > 0;
        rescheduleDelay = cleanupDelayMs;
        return;
      }

      const freshShared = getSharedCardEntry(storage, String(cardId));
      const matched = findMatchingWithdrawn(freshShared, getRes.etag, serverHash);
      if (matched) {
        // Confirmed withdrawn take is on server -> record its ETag and delete conditionally!
        ensureActiveWithdrawnMarker(cardId, matched, getRes.etag);
        if (record.displayedEtag === getRes.etag) {
          revokeSavedUrl(record);
          record.displayedEtag = null;
          record.serverClipHash = null;
        }
        if (record.savedState !== "saved") {
          record.savedState = "cleanup_pending";
        }
        emitChange(cardId, false);
        shouldReschedule = true;
        rescheduleDelay = 0;
        return;
      }

      // Server clip does NOT match any withdrawn marker (it is prior take A or newer take C).
      // Never delete A or C!
      record.cleanupAttempt = 0;
      record.cleanupError = "";
      const hasWithdrawnInFlight = Array.from(record.inFlightPosts).some((t) => t.withdrawn);
      if (!hasWithdrawnInFlight) {
        advanceCleanChecksAndArchive(cardId);
      }

      const remaining = getWithdrawnMarkers(cardId);
      // Unchanged clip check: never revoke/recreate URL or trigger re-render if identical!
      const isUnchangedDisplayed =
        record.savedState === "saved" &&
        Boolean(record.savedAudioUrl) &&
        record.serverClipHash === serverHash &&
        record.displayedEtag === getRes.etag;

      if (!isUnchangedDisplayed) {
        const sharedAfter = getSharedCardEntry(storage, String(cardId));
        if (!sharedAfter.deletedEtags.includes(getRes.etag)) {
          revokeSavedUrl(record);
          record.savedAudioUrl = createObjectURL(getRes.blob);
          record.displayedEtag = getRes.etag;
          record.serverClipHash = serverHash;
          record.savedState = "saved";
          emitChange(cardId, false);
        }
      }

      if (remaining.length > 0) {
        shouldReschedule = true;
        rescheduleDelay = cleanupDelayMs;
      }
    } finally {
      record.cleanupInFlight = false;
      if (shouldReschedule && getWithdrawnMarkers(cardId).length > 0) {
        scheduleWithdrawnCleanup(cardId, rescheduleDelay);
      }
    }
  }

  async function restoreSavedRecording(cardId, { background = false, retryDepth = 0 } = {}) {
    const record = getRecord(cardId, false);
    if (!record) return;

    const seq = ++record.restoreSeq;
    const mutSeqBefore = record.mutationSeq;
    const epochBefore = getSharedCardEntry(storage, String(cardId)).deleteEpoch;

    if (!background && (record.savedState === "unknown" || record.savedState === "error")) {
      record.savedState = "loading";
      record.restoreError = "";
      emitChange(cardId, false);
    }

    const res = await api.getPronunciationRecording(cardId);
    if (res.aborted) return;

    // Ignore stale restore if a newer restore or mutation superseded it.
    if (seq !== record.restoreSeq || record.mutationSeq !== mutSeqBefore) {
      return;
    }

    if (res.status === 404) {
      if (res.etag) record.serverEmptyEtag = res.etag;
      const pendingMarkers = getWithdrawnMarkers(cardId);
      const nextState =
        pendingMarkers.length > 0
          ? record.savedState === "cleanup_failed"
            ? "cleanup_failed"
            : "cleanup_pending"
          : "none";
      const changed =
        record.savedState !== nextState ||
        Boolean(record.savedAudioUrl) ||
        record.displayedEtag !== null ||
        record.restoreError !== "";
      revokeSavedUrl(record);
      record.displayedEtag = null;
      record.serverClipHash = null;
      record.restoreError = "";
      record.savedState = nextState;
      if (changed) emitChange(cardId, false);
      if (pendingMarkers.length > 0) {
        scheduleWithdrawnCleanup(cardId, 0);
      }
      return;
    }

    if (!res.ok) {
      if (record.savedState !== "saved") {
        record.savedState = "error";
        record.restoreError = res.error || "No se pudo cargar la grabación guardada.";
        emitChange(cardId, false);
      }
      return;
    }

    // 200 OK with blob: hash and re-verify against shared storage AFTER async GET & hash.
    const serverHash = await hashBlob(res.blob);
    if (seq !== record.restoreSeq || record.mutationSeq !== mutSeqBefore) {
      return;
    }

    const sharedAfter = getSharedCardEntry(storage, String(cardId));
    if (
      sharedAfter.deleteEpoch !== epochBefore ||
      (res.etag && sharedAfter.deletedEtags.includes(res.etag))
    ) {
      // Pre-delete stale GET response across tabs! Never expose; re-verify instead.
      if (record.displayedEtag && sharedAfter.deletedEtags.includes(record.displayedEtag)) {
        revokeSavedUrl(record);
        record.displayedEtag = null;
        record.serverClipHash = null;
        record.savedState = "none";
        emitChange(cardId, false);
      }
      if (retryDepth < 1) {
        restoreSavedRecording(cardId, { background: true, retryDepth: retryDepth + 1 });
      }
      return;
    }

    const matchedWithdrawn = findMatchingWithdrawn(sharedAfter, res.etag, serverHash);
    if (matchedWithdrawn) {
      // Withdrawn take detected on restore -> never expose as playable; clean up!
      ensureActiveWithdrawnMarker(cardId, matchedWithdrawn, res.etag);
      if (record.displayedEtag === res.etag) {
        revokeSavedUrl(record);
        record.displayedEtag = null;
        record.serverClipHash = null;
      }
      if (record.savedState !== "saved") {
        record.savedState = "cleanup_pending";
      }
      emitChange(cardId, false);
      scheduleWithdrawnCleanup(cardId, 0);
      return;
    }

    // Unchanged clip: do not revoke/recreate blob URL or trigger re-render.
    if (
      record.savedState === "saved" &&
      record.savedAudioUrl &&
      record.serverClipHash === serverHash &&
      record.displayedEtag === res.etag
    ) {
      return;
    }

    revokeSavedUrl(record);
    record.savedAudioUrl = createObjectURL(res.blob);
    record.displayedEtag = res.etag;
    record.serverClipHash = serverHash;
    record.restoreError = "";
    record.savedState = "saved";
    emitChange(cardId, false);
  }

  function enterMicFallback(cardId, reason) {
    const record = getRecord(cardId);
    if (!record) return;
    record.microphoneAvailable = false;
    record.micFallbackReason =
      reason || "Micrófono no disponible o permiso denegado. Usa el modo de transcripción.";
    // Invalidate any in-flight Compare so stale recorded-mode feedback never renders in fallback mode.
    invalidateCompare(record, { clearRecordedOnly: false });
    emitChange(cardId);
  }

  async function executeUploadTask(record, uploadTask) {
    const cardId = record.cardId;
    try {
      // Never issue an unconditional POST without an authoritative If-Match ETag.
      if (!uploadTask.ifMatch) {
        if (record.savedState === "saved" && record.displayedEtag) {
          if (uploadTask.withdrawn) {
            settleWithdrawnRejection(record, cardId, uploadTask);
            return;
          }
          record.captureError =
            "Se detectó otra grabación más reciente en el servidor. Revísala antes de reemplazarla.";
          emitChange(cardId, false);
          return;
        }
        if (record.savedState === "none" && record.serverEmptyEtag) {
          uploadTask.ifMatch = record.serverEmptyEtag;
          uploadTask.captureBase = {
            state: "none",
            etag: record.serverEmptyEtag,
            clipHash: null,
          };
        } else {
          const preGetSeq = record.mutationSeq;
          const preGetEpoch = getSharedCardEntry(storage, String(cardId)).deleteEpoch;
          const preGetRes = await api.getPronunciationRecording(cardId, {
            signal: uploadTask.abortController.signal,
          });
          if (uploadTask.withdrawn || !record.consent || preGetRes.aborted) {
            if (uploadTask.withdrawn) {
              settleWithdrawnRejection(record, cardId, uploadTask);
            }
            return;
          }
          if (
            record.mutationSeq !== preGetSeq ||
            getSharedCardEntry(storage, String(cardId)).deleteEpoch !== preGetEpoch
          ) {
            return;
          }
          if (preGetRes.status === 404 && preGetRes.etag) {
            record.serverEmptyEtag = preGetRes.etag;
            uploadTask.ifMatch = preGetRes.etag;
            uploadTask.captureBase = {
              state: "none",
              etag: preGetRes.etag,
              clipHash: null,
            };
          } else if (preGetRes.ok && preGetRes.blob) {
            const serverHash = await hashBlob(preGetRes.blob);
            if (
              uploadTask.withdrawn ||
              !record.consent ||
              record.mutationSeq !== preGetSeq ||
              getSharedCardEntry(storage, String(cardId)).deleteEpoch !== preGetEpoch
            ) {
              if (uploadTask.withdrawn) {
                settleWithdrawnRejection(record, cardId, uploadTask);
              }
              return;
            }
            const sharedNow = getSharedCardEntry(storage, String(cardId));
            const matchedWithdrawn = findMatchingWithdrawn(sharedNow, preGetRes.etag, serverHash);
            if (matchedWithdrawn) {
              ensureActiveWithdrawnMarker(cardId, matchedWithdrawn, preGetRes.etag);
              if (record.savedState !== "saved") {
                record.savedState = "cleanup_pending";
              }
              scheduleWithdrawnCleanup(cardId, 0);
              record.captureError =
                "Se está limpiando una grabación retirada. Intenta guardar de nuevo en un momento.";
              emitChange(cardId, false);
              return;
            }
            // Unseen clip C on server -> reconcile and abort instead of overwriting!
            if (!preGetRes.etag || !sharedNow.deletedEtags.includes(preGetRes.etag)) {
              revokeSavedUrl(record);
              record.savedAudioUrl = createObjectURL(preGetRes.blob);
              record.displayedEtag = preGetRes.etag;
              record.serverClipHash = serverHash;
              record.savedState = "saved";
            }
            record.captureError =
              "Se detectó otra grabación más reciente en el servidor. Revísala antes de reemplazarla.";
            emitChange(cardId, false);
            return;
          } else {
            record.captureError =
              preGetRes.error ||
              "No se pudo verificar el estado actual de la grabación. Intenta de nuevo.";
            emitChange(cardId, false);
            return;
          }
        }
      }

      const res = await api.uploadPronunciationRecording(cardId, uploadTask.blob, {
        mediaType: uploadTask.mediaType,
        ifMatch: uploadTask.ifMatch,
        signal: uploadTask.abortController.signal,
      });

      // Handle withdrawn upload completion or abort.
      if (uploadTask.withdrawn) {
        if (res.ok && res.status === 201) {
          if (uploadTask.markerId) {
            updateWithdrawnMarker(cardId, uploadTask.markerId, { etag: res.etag });
          } else {
            uploadTask.markerId = addWithdrawnMarker(cardId, {
              clipHash: uploadTask.clipHash,
              etag: res.etag,
              baseEtag: uploadTask.captureBase.etag,
            });
          }
          if (record.savedState !== "saved") {
            record.savedState = "cleanup_pending";
          }
          emitChange(cardId, false);
          scheduleWithdrawnCleanup(cardId, 0);
        } else if (res.aborted || res.status === 0 || res.status >= 500) {
          // Uncertain commit (AbortError, network status 0, or 5xx): keep marker and verify/clean up!
          if (!uploadTask.markerId) {
            uploadTask.markerId = addWithdrawnMarker(cardId, {
              clipHash: uploadTask.clipHash,
              etag: null,
              baseEtag: uploadTask.captureBase.etag,
            });
          }
          if (record.savedState !== "saved") {
            record.savedState = "cleanup_pending";
          }
          emitChange(cardId, false);
          scheduleWithdrawnCleanup(cardId, 0);
        } else if (res.status >= 400 && res.status < 500) {
          // Definite server rejection -> withdrawn clip was never stored.
          settleWithdrawnRejection(record, cardId, uploadTask);
        }
        return;
      }

      // Handle 412 Precondition Failed (optimistic concurrency conflict).
      if (res.status === 412) {
        const seqBeforeGet = record.mutationSeq;
        const epochBeforeGet = getSharedCardEntry(storage, String(cardId)).deleteEpoch;
        const getRes = await api.getPronunciationRecording(cardId, {
          signal: uploadTask.abortController.signal,
        });

        // Re-check withdrawal after conflict GET (never send a second POST if withdrawn!).
        if (uploadTask.withdrawn || !record.consent || getRes.aborted) {
          return;
        }
        // Guard against concurrent DELETE / mutation during conflict GET.
        if (
          record.mutationSeq !== seqBeforeGet ||
          getSharedCardEntry(storage, String(cardId)).deleteEpoch !== epochBeforeGet
        ) {
          return;
        }

        if (getRes.status === 404) {
          if (getRes.etag) record.serverEmptyEtag = getRes.etag;
          // Another tab deleted the recording: NEVER silently adopt the empty-state ETag to recreate it.
          revokeSavedUrl(record);
          record.displayedEtag = null;
          record.serverClipHash = null;
          record.savedState = "none";
          record.captureError =
            "La grabación cambió o fue eliminada en otra pestaña. Vuelve a grabar si deseas subir un nuevo intento.";
          emitChange(cardId, false);
          return;
        }

        if (!getRes.ok) {
          record.captureError = getRes.error || "Conflicto al guardar la grabación.";
          emitChange(cardId, false);
          return;
        }

        const serverHash = await hashBlob(getRes.blob);
        if (
          uploadTask.withdrawn ||
          !record.consent ||
          record.mutationSeq !== seqBeforeGet ||
          getSharedCardEntry(storage, String(cardId)).deleteEpoch !== epochBeforeGet
        ) {
          return;
        }

        // Check if server clip is a withdrawn take; never promote unknown/withdrawn ETags.
        const sharedNow = getSharedCardEntry(storage, String(cardId));
        const matchedWithdrawn = findMatchingWithdrawn(sharedNow, getRes.etag, serverHash);
        if (matchedWithdrawn) {
          ensureActiveWithdrawnMarker(cardId, matchedWithdrawn, getRes.etag);
          scheduleWithdrawnCleanup(cardId, 0);
          record.captureError =
            "Se está limpiando una grabación retirada. Intenta guardar de nuevo en un momento.";
          emitChange(cardId, false);
          return;
        }

        // Compare ONLY against immutable capture-start captureBase (never pageshow-updated state).
        const sameAsCaptureBase =
          uploadTask.captureBase.state === "saved" &&
          uploadTask.captureBase.clipHash !== null &&
          serverHash === uploadTask.captureBase.clipHash &&
          sharedNow.withdrawn.length === 0;

        if (!sameAsCaptureBase) {
          // Unseen clip from another tab: NEVER adopt its ETag to overwrite it!
          // Reconcile displayed audio + displayedEtag together so Delete stays bound to the displayed take.
          revokeSavedUrl(record);
          record.savedAudioUrl = createObjectURL(getRes.blob);
          record.displayedEtag = getRes.etag;
          record.serverClipHash = serverHash;
          record.savedState = "saved";
          record.captureError =
            "Se detectó otra grabación más reciente en el servidor. Revísala antes de reemplazarla.";
          emitChange(cardId, false);
          return;
        }

        // Safe single retry when server still holds the exact same clip seen at capture start.
        const retryRes = await api.uploadPronunciationRecording(cardId, uploadTask.blob, {
          mediaType: uploadTask.mediaType,
          ifMatch: getRes.etag,
          signal: uploadTask.abortController.signal,
        });

        if (uploadTask.withdrawn) {
          if (retryRes.ok && retryRes.status === 201) {
            if (uploadTask.markerId) {
              updateWithdrawnMarker(cardId, uploadTask.markerId, { etag: retryRes.etag });
            } else {
              uploadTask.markerId = addWithdrawnMarker(cardId, {
                clipHash: uploadTask.clipHash,
                etag: retryRes.etag,
                baseEtag: uploadTask.captureBase.etag,
              });
            }
            scheduleWithdrawnCleanup(cardId, 0);
          } else if (retryRes.aborted || retryRes.status === 0 || retryRes.status >= 500) {
            scheduleWithdrawnCleanup(cardId, 0);
          } else if (retryRes.status >= 400 && retryRes.status < 500) {
            settleWithdrawnRejection(record, cardId, uploadTask);
          }
          return;
        }

        if (retryRes.ok && retryRes.status === 201) {
          record.mutationSeq += 1;
          if (retryRes.etag) record.consentedEtags.add(retryRes.etag);
          revokeSavedUrl(record);
          record.savedAudioUrl = createObjectURL(uploadTask.blob);
          record.displayedEtag = retryRes.etag;
          record.serverClipHash = uploadTask.clipHash;
          record.savedState = "saved";
          record.captureError = "";
          record.deleteError = "";
          record.restoreError = "";
          emitChange(cardId, false);
          return;
        }

        record.captureError = retryRes.error || "No se pudo guardar la grabación.";
        emitChange(cardId, false);
        return;
      }

      // Standard 201 success (non-withdrawn).
      if (res.ok && res.status === 201) {
        record.mutationSeq += 1;
        if (res.etag) record.consentedEtags.add(res.etag);
        revokeSavedUrl(record);
        record.savedAudioUrl = createObjectURL(uploadTask.blob);
        record.displayedEtag = res.etag;
        record.serverClipHash = uploadTask.clipHash;
        record.savedState = "saved";
        record.captureError = "";
        record.deleteError = "";
        record.restoreError = "";
        emitChange(cardId, false);
        return;
      }

      // Non-withdrawn upload failure (e.g. 503, 409, 413, 415, 0):
      // Preserve existing saved take A instead of resetting to "none"!
      record.captureError = res.error || "No se pudo guardar la grabación.";
      if (record.savedState === "unknown" || record.savedState === "loading") {
        restoreSavedRecording(cardId, { background: false });
      }
      emitChange(cardId, false);
    } finally {
      record.inFlightPosts.delete(uploadTask);
      if (record.inFlightPosts.size === 0 && record.captureState === "uploading") {
        record.captureState = "idle";
      }
      if (record.hadOverlap && record.inFlightPosts.size === 0 && record.inFlightDeletes === 0) {
        record.hadOverlap = false;
        restoreSavedRecording(cardId, { background: true });
      }
      emitChange(cardId, false);
    }
  }

  async function handleCapturedBlob(cardId, capture, blob, isDemo) {
    const record = getRecord(cardId, isDemo);
    if (!record) return;
    if (capture.aborted || capture.token !== record.activeCaptureToken || !record.consent) {
      return;
    }

    if (!blob || blob.size === 0) {
      record.activeCapture = null;
      record.captureState = "idle";
      record.captureError = "La grabación está vacía. Intenta hablar más cerca del micrófono.";
      emitChange(cardId, isDemo);
      return;
    }

    if (blob.size > MAX_RECORDING_BYTES) {
      record.activeCapture = null;
      record.captureState = "idle";
      record.captureError = "La grabación supera el límite de 512 KiB. Graba un intento más corto.";
      emitChange(cardId, isDemo);
      return;
    }

    record.captureState = "hashing";
    emitChange(cardId, isDemo);

    const clipHash = await hashBlob(blob);
    // Re-check after async hashing (DELETE or consent withdrawal may have invalidated capture).
    if (capture.aborted || capture.token !== record.activeCaptureToken || !record.consent) {
      return;
    }

    if (isDemo) {
      record.activeCapture = null;
      record.captureState = "idle";
      revokeSavedUrl(record);
      record.savedAudioUrl = createObjectURL(blob);
      record.serverClipHash = clipHash;
      record.displayedEtag = `"demo-${Date.now()}"`;
      record.savedState = "saved";
      record.captureError = "";
      emitChange(cardId, true);
      return;
    }

    const uploadTask = {
      id: `up-${++uploadSeq}`,
      cardId: String(cardId),
      blob,
      mediaType: capture.mediaType,
      clipHash,
      captureBase: { ...capture.captureBase },
      ifMatch: capture.captureBase.etag || undefined,
      abortController: new AbortController(),
      withdrawn: false,
      markerId: null,
    };

    record.activeCapture = null;
    record.captureState = "uploading";
    record.captureError = "";
    record.mutationSeq += 1;
    record.inFlightPosts.add(uploadTask);
    if (record.inFlightDeletes > 0) {
      record.hadOverlap = true;
    }
    emitChange(cardId, false);

    await executeUploadTask(record, uploadTask);
  }

  function openCard(cardId, { isDemo = false } = {}) {
    const nextId = cardId ? String(cardId) : null;
    if (activeCardId && (activeCardId !== nextId || activeDemoMode !== Boolean(isDemo))) {
      const prev = getRecord(activeCardId, activeDemoMode);
      if (prev) {
        teardownActiveCapture(prev);
        if (prev.refAudioController) {
          try {
            prev.refAudioController.abort();
          } catch {
            // Ignore abort errors.
          }
          prev.refAudioController = null;
          prev.refAudioLoading = false;
        }
      }
    }

    activeCardId = nextId;
    activeDemoMode = Boolean(isDemo);
    if (!nextId) return null;

    const record = getRecord(nextId, activeDemoMode);
    if (!activeDemoMode) {
      const pending = getWithdrawnMarkers(nextId);
      if (pending.length > 0) {
        if (record.savedState !== "saved" && record.savedState !== "cleanup_failed") {
          record.savedState = "cleanup_pending";
        }
        scheduleWithdrawnCleanup(nextId, 0);
      }
      restoreSavedRecording(nextId, { background: record.savedState === "saved" });
    }
    return record;
  }

  function deactivateCard() {
    if (activeCardId) {
      const prev = getRecord(activeCardId, activeDemoMode);
      if (prev) {
        teardownActiveCapture(prev);
      }
    }
    activeCardId = null;
  }

  function setDemoMode(enabled) {
    // Preserve real per-card records and withdrawn-cleanup state across Demo mode switches!
    const nextDemo = Boolean(enabled);
    if (activeCardId) {
      const prev = getRecord(activeCardId, activeDemoMode);
      if (prev) teardownActiveCapture(prev);
    }
    activeDemoMode = nextDemo;
    activeCardId = null;
  }

  function reconcileOnPageShow() {
    if (!activeCardId || activeDemoMode) return;
    const record = getRecord(activeCardId, false);
    if (!record) return;
    if (getWithdrawnMarkers(activeCardId).length > 0) {
      scheduleWithdrawnCleanup(activeCardId, 0);
    }
    restoreSavedRecording(activeCardId, { background: record.savedState === "saved" });
  }

  function getState(cardId = activeCardId, isDemo = activeDemoMode) {
    if (!cardId) return null;
    return getRecord(cardId, isDemo);
  }

  async function loadReferenceAudio(cardId = activeCardId) {
    const record = getRecord(cardId);
    if (!record || record.refAudioLoading) return;
    if (activeDemoMode) {
      record.refAudioError =
        "Audio de referencia Polly deshabilitado en Datos demo. Usa el texto de referencia para shadowing.";
      emitChange(cardId, true);
      return;
    }
    if (record.refAudioController) {
      try {
        record.refAudioController.abort();
      } catch {
        // Ignore abort errors.
      }
    }
    const seq = ++record.refAudioSeq;
    const controller = new AbortController();
    record.refAudioController = controller;
    record.refAudioLoading = true;
    record.refAudioError = "";
    emitChange(cardId, false);

    const res = await api.pronunciationAudio(cardId, { signal: controller.signal });
    if (seq !== record.refAudioSeq || res.aborted) return;
    record.refAudioController = null;
    record.refAudioLoading = false;

    if (res.ok && res.blob) {
      revokeRefUrl(record);
      record.refAudioUrl = createObjectURL(res.blob);
    } else if (res.status === 503) {
      record.refAudioError =
        "Audio Polly no disponible (deshabilitado por defecto en este servidor). Practica leyendo la referencia en voz alta.";
    } else {
      record.refAudioError = res.error || "No se pudo sintetizar el audio de referencia.";
    }
    emitChange(cardId, false);
  }

  function setRecordingConsent(consent, cardId = activeCardId) {
    const record = getRecord(cardId);
    if (!record) return;
    const next = Boolean(consent);
    record.consent = next;
    if (!next) {
      // Immediately tear down any active capture (including stopping / hashing).
      teardownActiveCapture(record);
      record.captureError = "";
      // Abort and mark all in-flight uploads (including conflict-retry GETs) as withdrawn.
      if (!activeDemoMode) {
        for (const task of record.inFlightPosts) {
          task.withdrawn = true;
          if (!task.markerId) {
            task.markerId = addWithdrawnMarker(cardId, {
              clipHash: task.clipHash,
              etag: null,
              baseEtag: task.captureBase.etag,
            });
          }
          try {
            task.abortController.abort();
          } catch {
            // Ignore abort errors.
          }
        }
        if (getWithdrawnMarkers(cardId).length > 0) {
          if (record.savedState !== "saved") {
            record.savedState = "cleanup_pending";
          }
          scheduleWithdrawnCleanup(cardId, 0);
        }
      }
    }
    emitChange(cardId);
  }

  function setManualFallback(enabled, cardId = activeCardId) {
    const record = getRecord(cardId);
    if (!record) return;
    record.manualFallback = Boolean(enabled);
    if (record.manualFallback) {
      teardownActiveCapture(record);
      record.microphoneAvailable = false;
      record.micFallbackReason = "Modo sin micrófono activado manualmente (solo transcripción).";
      invalidateCompare(record, { clearRecordedOnly: true });
    } else {
      record.microphoneAvailable = true;
      record.micFallbackReason = "";
    }
    emitChange(cardId);
  }

  async function startRecording(cardId = activeCardId) {
    const record = getRecord(cardId);
    if (!record) return false;
    if (!record.consent) {
      record.captureError = "Activa el consentimiento de grabación antes de grabar.";
      emitChange(cardId);
      return false;
    }
    if (record.manualFallback) {
      return false;
    }
    if (!mediaDevices?.getUserMedia || !MediaRecorderCtor) {
      enterMicFallback(
        cardId,
        "Este navegador no admite grabación local de micrófono. Continúa con transcripción."
      );
      return false;
    }

    teardownActiveCapture(record, { resetCaptureState: false });
    const isDemo = activeDemoMode;
    const token = ++record.activeCaptureToken;
    // Snapshot captureBase at capture start (immutable for this take's 412 conflict checks).
    const captureBase = {
      state:
        record.savedState === "saved"
          ? "saved"
          : record.savedState === "none"
            ? "none"
            : "unknown",
      etag:
        record.savedState === "saved"
          ? record.displayedEtag
          : record.savedState === "none"
            ? record.serverEmptyEtag
            : null,
      clipHash: record.savedState === "saved" ? record.serverClipHash : null,
    };

    const mimeType = chooseSupportedMimeType(MediaRecorderCtor);
    const capture = {
      token,
      aborted: false,
      stream: null,
      recorder: null,
      chunks: [],
      mediaType: mimeType.split(";", 1)[0].trim().toLowerCase(),
      captureBase,
    };

    record.activeCapture = capture;
    record.captureState = "requesting_mic";
    record.captureError = "";
    emitChange(cardId, isDemo);

    let stream;
    try {
      stream = await mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      if (capture.aborted || capture.token !== record.activeCaptureToken) {
        return false;
      }
      record.activeCapture = null;
      record.captureState = "idle";
      const reason =
        err?.name === "NotAllowedError"
          ? "Permiso de micrófono denegado. Cambiamos automáticamente a modo de transcripción y repetición en voz alta."
          : "No se pudo acceder al micrófono. Cambiamos automáticamente a modo de transcripción y repetición en voz alta.";
      enterMicFallback(cardId, reason);
      return false;
    }

    if (capture.aborted || capture.token !== record.activeCaptureToken || !record.consent) {
      stopMediaStream(stream);
      return false;
    }

    capture.stream = stream;
    let recorder;
    try {
      try {
        recorder = new MediaRecorderCtor(stream, { mimeType });
      } catch {
        recorder = new MediaRecorderCtor(stream);
      }
      capture.recorder = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev?.data && ev.data.size > 0) {
          capture.chunks.push(ev.data);
        }
      };

      recorder.onstop = () => {
        stopMediaStream(stream);
        if (capture.aborted || capture.token !== record.activeCaptureToken || !record.consent) {
          return;
        }
        const blob = new Blob(capture.chunks, { type: capture.mediaType });
        handleCapturedBlob(cardId, capture, blob, isDemo);
      };

      recorder.start();
    } catch {
      capture.aborted = true;
      stopMediaStream(stream);
      if (record.activeCapture === capture) {
        record.activeCapture = null;
      }
      record.captureState = "idle";
      enterMicFallback(
        cardId,
        "No se pudo iniciar la grabación en este navegador. Cambiamos automáticamente a modo de transcripción y repetición en voz alta."
      );
      return false;
    }

    record.microphoneAvailable = true;
    record.micFallbackReason = "";
    record.captureState = "recording";
    emitChange(cardId, isDemo);
    return true;
  }

  function stopRecording(cardId = activeCardId) {
    const record = getRecord(cardId);
    if (!record || !record.activeCapture || record.captureState !== "recording") return;
    record.captureState = "stopping";
    emitChange(cardId);
    try {
      record.activeCapture.recorder?.stop();
    } catch {
      teardownActiveCapture(record);
      emitChange(cardId);
    }
  }

  function cancelRecording(cardId = activeCardId) {
    const record = getRecord(cardId);
    if (!record) return;
    teardownActiveCapture(record);
    record.captureError = "";
    emitChange(cardId);
  }

  async function deleteRecording(cardId = activeCardId) {
    const record = getRecord(cardId);
    if (!record) return false;
    const isDemo = activeDemoMode;

    // Immediately abort any active capture (including stopping / hashing) so it cannot upload after delete.
    teardownActiveCapture(record);

    if (isDemo) {
      revokeSavedUrl(record);
      record.displayedEtag = null;
      record.serverClipHash = null;
      record.savedState = "none";
      record.deleteError = "";
      invalidateCompare(record, { clearRecordedOnly: true });
      emitChange(cardId, true);
      return true;
    }

    const targetEtag = record.displayedEtag;
    record.mutationSeq += 1;
    record.inFlightDeletes += 1;
    if (record.inFlightPosts.size > 0) {
      record.hadOverlap = true;
    }
    record.deleting = true;
    record.deleteError = "";
    emitChange(cardId, false);

    try {
      const res = await api.deletePronunciationRecording(cardId, {
        ifMatch: targetEtag || undefined,
      });

      if (res.ok && res.status === 204) {
        record.mutationSeq += 1;
        recordDeletedEtag(cardId, targetEtag);
        if (res.etag) record.serverEmptyEtag = res.etag;
        // Immediately clear playable state/URL even if a replacement POST is still pending.
        revokeSavedUrl(record);
        record.displayedEtag = null;
        record.serverClipHash = null;
        record.savedState = "none";
        record.restoreError = "";
        record.deleteError = "";
        invalidateCompare(record, { clearRecordedOnly: true });
        emitChange(cardId, false);
        return true;
      }

      if (res.status === 412) {
        record.deleteError =
          "La grabación cambió en otra pestaña; sincronizando con el servidor.";
        emitChange(cardId, false);
        restoreSavedRecording(cardId, { background: false });
        return false;
      }

      // If a replacement POST succeeded while this DELETE failed, preserve the new active take!
      if (record.displayedEtag !== targetEtag && record.savedState === "saved") {
        emitChange(cardId, false);
        return false;
      }

      record.deleteError = res.error || "No se pudo eliminar la grabación.";
      emitChange(cardId, false);
      return false;
    } finally {
      record.inFlightDeletes = Math.max(0, record.inFlightDeletes - 1);
      record.deleting = false;
      if (record.hadOverlap && record.inFlightPosts.size === 0 && record.inFlightDeletes === 0) {
        record.hadOverlap = false;
        restoreSavedRecording(cardId, { background: true });
      }
      emitChange(cardId, false);
    }
  }

  function retryRestore(cardId = activeCardId) {
    if (!cardId || activeDemoMode) return;
    const record = getRecord(cardId, false);
    if (!record) return;
    record.restoreError = "";
    restoreSavedRecording(cardId, { background: false });
  }

  function retryWithdrawnCleanup(cardId = activeCardId) {
    if (!cardId || activeDemoMode) return;
    const record = getRecord(cardId, false);
    if (!record) return;
    record.cleanupAttempt = 0;
    record.cleanupError = "";
    if (record.savedState === "cleanup_failed") {
      record.savedState = "cleanup_pending";
    }
    emitChange(cardId, false);
    scheduleWithdrawnCleanup(cardId, 0);
  }

  function setSpokenTranscript(text, cardId = activeCardId) {
    const record = getRecord(cardId);
    if (!record) return;
    record.spokenTranscript = String(text ?? "");
  }

  function setLearnerNotes(text, cardId = activeCardId) {
    const record = getRecord(cardId);
    if (!record) return;
    record.learnerNotes = String(text ?? "");
  }

  async function compare(cardId = activeCardId, { referenceText = "", cardKind = "pronunciation", explanation = null } = {}) {
    const record = getRecord(cardId);
    if (!record) return null;
    // Block Compare while requesting microphone permission so fallback cannot race it.
    if (record.captureState === "requesting_mic") {
      return null;
    }

    const isDemo = activeDemoMode;
    const micAvailable = record.microphoneAvailable && !record.manualFallback;
    const spoken = record.spokenTranscript.trim() || null;
    const notes = record.learnerNotes.trim() || null;

    if (isDemo) {
      const hasRec = record.savedState === "saved";
      if (micAvailable && !hasRec && !spoken) {
        record.compareError = "Graba un intento o escribe una transcripción para comparar.";
        emitChange(cardId, true);
        return null;
      }
      const refWords = Array.from(
        new Set((referenceText.toLowerCase().match(/[\w']+/g) || []))
      );
      const spokenWords = Array.from(
        new Set(((spoken || "").toLowerCase().match(/[\w']+/g) || []))
      );
      const status = !micAvailable
        ? "microphone_denied_fallback"
        : hasRec
          ? "recorded"
          : "transcript_only";
      record.compareError = "";
      record.compareResult = {
        card_id: String(cardId),
        kind: cardKind,
        reference_text: referenceText,
        card_explanation: explanation,
        has_recording: hasRec,
        recording_status: status,
        matched_terms: refWords.filter((w) => spokenWords.includes(w)),
        missing_terms: spokenWords.length ? refWords.filter((w) => !spokenWords.includes(w)) : [],
        extra_terms: spokenWords.filter((w) => !refWords.includes(w)),
        intelligibility_focus:
          "Listen for clear content words and natural phrase breaks.",
        pronunciation_notes: [
          "Stress the words that carry meaning. Pause between clauses.",
          ...(explanation ? [explanation] : []),
          ...(notes ? [notes] : []),
        ],
        workflow_steps: ["Listen", "Shadow", "Record or repeat aloud", "Compare and self-grade"],
        evaluation_disclaimer:
          "Term matching uses your transcript. Audio is for self-review.",
      };
      emitChange(cardId, true);
      return record.compareResult;
    }

    if (record.compareController) {
      try {
        record.compareController.abort();
      } catch {
        // Ignore abort errors.
      }
    }
    const seq = ++record.compareSeq;
    const controller = new AbortController();
    record.compareController = controller;
    record.comparing = true;
    record.compareError = "";
    emitChange(cardId, false);

    const res = await api.comparePronunciation(
      cardId,
      {
        microphone_available: micAvailable,
        spoken_transcript: spoken,
        learner_notes: notes,
      },
      { signal: controller.signal }
    );

    if (seq !== record.compareSeq || res.aborted) {
      return null;
    }
    record.compareController = null;
    record.comparing = false;

    if (res.ok && res.data) {
      record.compareResult = res.data;
      record.compareError = "";
    } else {
      record.compareError = res.error || "No se pudo comparar la pronunciación.";
    }
    emitChange(cardId, false);
    return record.compareResult;
  }

  function dispose() {
    for (const map of [realRecords, demoRecords]) {
      for (const rec of map.values()) {
        clearCleanupTimer(rec);
        teardownActiveCapture(rec);
        revokeSavedUrl(rec);
        revokeRefUrl(rec);
        for (const task of rec.inFlightPosts) {
          try {
            task.abortController.abort();
          } catch {
            // Ignore abort errors.
          }
        }
      }
    }
  }

  return {
    openCard,
    deactivateCard,
    setDemoMode,
    reconcileOnPageShow,
    getState,
    loadReferenceAudio,
    setRecordingConsent,
    setManualFallback,
    startRecording,
    stopRecording,
    cancelRecording,
    deleteRecording,
    retryRestore,
    retryWithdrawnCleanup,
    setSpokenTranscript,
    setLearnerNotes,
    compare,
    dispose,
    // Exposed for deterministic testing & diagnostics
    _getWithdrawnMarkers: getWithdrawnMarkers,
    _getSharedCardEntry: (cardId) => getSharedCardEntry(storage, String(cardId)),
    _runWithdrawnCleanup: runWithdrawnCleanup,
  };
}
