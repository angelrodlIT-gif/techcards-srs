/**
 * Pronunciation & Shadowing Practice Controller (Issue #22 + race-safety #136-#160).
 *
 * Pure ES module with dependency injection so it runs identically in the browser
 * and in deterministic Node unit tests (`tests/test_pronunciation_ui.mjs`).
 */

export const PRONUNCIATION_ELIGIBLE_KINDS = new Set([
  "pronunciation",
  "vocabulary",
  "sentence",
  "interview_phrase",
  "listening",
]);

export const MAX_PRONUNCIATION_CHARS = 1000;

const STORAGE_PREFIX = "techcards:pronunciation:v1:";
const MAX_TOMBSTONES = 24;
const MAX_WITHDRAWN_MARKERS = 32;
const DEFAULT_CLEANUP_DELAY_MS = 1500;
const DEFAULT_MAX_BACKGROUND_404_POLLS = 12;
const DEFAULT_MAX_ACTIVE_404_POLLS = 40;

export function isPronunciationEligible(card, reveal = null) {
  if (!card || !PRONUNCIATION_ELIGIBLE_KINDS.has(card.kind)) return false;
  const back = reveal?.back ?? card.back;
  if (typeof back === "string") {
    return back.length >= 1 && back.length <= MAX_PRONUNCIATION_CHARS;
  }
  return true;
}

export async function hashBlob(blob) {
  let bytes;
  if (blob instanceof Uint8Array) {
    bytes = blob;
  } else if (blob && typeof blob.arrayBuffer === "function") {
    bytes = new Uint8Array(await blob.arrayBuffer());
  } else if (typeof blob === "string") {
    bytes = new TextEncoder().encode(blob);
  } else {
    bytes = new Uint8Array(0);
  }

  if (globalThis.crypto?.subtle?.digest) {
    try {
      const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    } catch {
      // Fallback below
    }
  }

  // Deterministic 64-bit FNV-1a fallback when SubtleCrypto is unavailable.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < bytes.length; i += 1) {
    h1 ^= bytes[i];
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= bytes[i] ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}:${bytes.length}`;
}

function makeDefaultStorage() {
  try {
    if (globalThis.localStorage) return globalThis.localStorage;
  } catch {
    // Ignore restricted storage
  }
  const mem = new Map();
  return {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
}

function tokenizeTerms(text) {
  const matches = String(text || "").toLowerCase().match(/[\w']+/g) || [];
  return Array.from(new Set(matches));
}

function buildDemoCompareResult(card, payload, hasRecording) {
  const referenceText = card?.back || "";
  const refTerms = tokenizeTerms(referenceText);
  const spokenTerms = tokenizeTerms(payload.spoken_transcript || "");
  const refSet = new Set(refTerms);
  const spokenSet = new Set(spokenTerms);
  const notes = ["Stress the words that carry meaning. Pause between clauses."];
  if (card?.explanation) notes.push(card.explanation);
  if (payload.learner_notes) notes.push(payload.learner_notes);

  let status = "microphone_denied_fallback";
  if (payload.microphone_available) {
    status = hasRecording ? "recorded" : "transcript_only";
  }

  return {
    card_id: card?.id || card?.card_id || "",
    deck_id: card?.deck_id ?? null,
    kind: card?.kind || "pronunciation",
    reference_text: referenceText,
    card_explanation: card?.explanation || null,
    has_recording: hasRecording,
    recording_status: status,
    matched_terms: refTerms.filter((w) => spokenSet.has(w)),
    missing_terms: spokenTerms.length ? refTerms.filter((w) => !spokenSet.has(w)) : [],
    extra_terms: spokenTerms.filter((w) => !refSet.has(w)),
    intelligibility_focus: "Listen for clear content words and natural phrase breaks.",
    pronunciation_notes: notes,
    workflow_steps: ["Listen", "Shadow", "Record or repeat aloud", "Compare and self-grade"],
    evaluation_disclaimer: "Term matching uses your transcript. Audio is for self-review.",
  };
}

export function createPronunciationController(deps = {}) {
  const api = deps.api;
  const mediaDevices =
    deps.mediaDevices !== undefined ? deps.mediaDevices : globalThis.navigator?.mediaDevices;
  const MediaRecorderCtor =
    deps.MediaRecorder !== undefined ? deps.MediaRecorder : globalThis.MediaRecorder;
  const URLImpl = deps.URL || globalThis.URL;
  const storage = deps.storage || makeDefaultStorage();
  const setTimeoutFn = deps.setTimeoutFn || ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearTimeoutFn = deps.clearTimeoutFn || ((id) => globalThis.clearTimeout(id));
  const onStateChange = deps.onStateChange || (() => {});
  const isDemoMode = deps.isDemoMode || (() => false);
  const getDemoCard = deps.getDemoCard || (() => null);
  const cleanupDelayMs = deps.cleanupDelayMs ?? DEFAULT_CLEANUP_DELAY_MS;
  const maxActive404Polls = deps.maxActive404Polls ?? DEFAULT_MAX_ACTIVE_404_POLLS;
  const maxBackground404Polls = deps.maxBackground404Polls ?? DEFAULT_MAX_BACKGROUND_404_POLLS;

  const cardStates = new Map();
  const demoStates = new Map();
  let activeCardId = "";
  let takeSeq = 0;

  function nextTakeId() {
    takeSeq += 1;
    if (globalThis.crypto?.randomUUID) {
      return `take-${globalThis.crypto.randomUUID()}`;
    }
    const rand = Math.random().toString(36).slice(2, 10);
    return `take-${Date.now()}-${takeSeq}-${rand}`;
  }

  /* ------------------------------------------------------------------------
     Shared Cross-Tab Storage (Withdrawn Markers & Deletion Tombstones)
     ------------------------------------------------------------------------ */

  function readStorageArray(key) {
    try {
      const raw = storage.getItem(`${STORAGE_PREFIX}${key}`);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function writeStorageArray(key, arr) {
    try {
      if (!arr || arr.length === 0) {
        storage.removeItem(`${STORAGE_PREFIX}${key}`);
      } else {
        storage.setItem(`${STORAGE_PREFIX}${key}`, JSON.stringify(arr));
      }
    } catch {
      // Ignore storage quota/restriction errors
    }
  }

  function getWithdrawnMarkers(cardId) {
    return readStorageArray(`withdrawn:${cardId}`);
  }

  function upsertWithdrawnMarker(cardId, marker) {
    const list = getWithdrawnMarkers(cardId);
    const idx = list.findIndex((m) => m.id === marker.id);
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...marker };
    } else {
      list.push(marker);
    }
    if (list.length > MAX_WITHDRAWN_MARKERS) {
      list.splice(0, list.length - MAX_WITHDRAWN_MARKERS);
    }
    writeStorageArray(`withdrawn:${cardId}`, list);
  }

  function removeWithdrawnMarker(cardId, markerId) {
    const list = getWithdrawnMarkers(cardId).filter((m) => m.id !== markerId);
    writeStorageArray(`withdrawn:${cardId}`, list);
  }

  function matchWithdrawnMarker(cardId, etag, uploadTakeId) {
    const list = getWithdrawnMarkers(cardId);
    for (const marker of list) {
      if (etag && marker.etag && marker.etag === etag) {
        return marker;
      }
      if (uploadTakeId && marker.id && marker.id === uploadTakeId) {
        return marker;
      }
    }
    return null;
  }

  function getDeletionTombstones(cardId) {
    return readStorageArray(`deleted:${cardId}`);
  }

  function addDeletionTombstone(cardId, etag) {
    if (!etag) return;
    const list = getDeletionTombstones(cardId).filter((t) => t.etag !== etag);
    list.push({ etag, deletedAt: Date.now() });
    if (list.length > MAX_TOMBSTONES) {
      list.splice(0, list.length - MAX_TOMBSTONES);
    }
    writeStorageArray(`deleted:${cardId}`, list);
  }

  function isTombstoned(cardId, etag) {
    if (!etag) return false;
    return getDeletionTombstones(cardId).some((t) => t.etag === etag);
  }

  /* ------------------------------------------------------------------------
     Per-Card Record Factory
     ------------------------------------------------------------------------ */

  function createRecord(cardId) {
    return {
      cardId: String(cardId),
      isOpen: false,
      pollyOptIn: false,
      refAudioLoading: false,
      refAudioUrl: "",
      refAudioError: "",
      refAudioSeq: 0,
      shadowingActive: false,
      shadowingStep: 0,
      recordingConsent: false,
      micAvailable: true,
      micFallbackReason: "",
      recordingPhase: "idle", // idle | requesting_mic | recording | stopping | uploading | saved | error
      recordingError: "",
      conflictNotice: "",
      restoreState: "idle", // idle | loading | done | error
      displayedClip: null, // { url, blob, mediaType, etag, uploadTakeId, hash, sizeBytes }
      displayedEtag: "",
      serverEmptyEtag: "",
      lastKnownGoodClip: null, // { blob, mediaType, etag, uploadTakeId, hash, sizeBytes }
      mutationSeq: 0,
      lastUploadCompletedSeq: 0,
      lastDeleteSeq: 0,
      activeCaptureToken: 0,
      activeCapture: null,
      activeUpload: null,
      cleanupTimer: null,
      cleanupInFlight: false,
      cleanup404Streak: 0,
      compareSeq: 0,
      compareLoading: false,
      compareResult: null,
      compareError: "",
      spokenTranscript: "",
      learnerNotes: "",
    };
  }

  function getRecord(cardId, { forceReal = false } = {}) {
    const id = String(cardId);
    const map = !forceReal && isDemoMode() ? demoStates : cardStates;
    let rec = map.get(id);
    if (!rec) {
      rec = createRecord(id);
      map.set(id, rec);
    }
    return rec;
  }

  function revokeUrlSafely(url) {
    if (!url) return;
    try {
      URLImpl.revokeObjectURL(url);
    } catch {
      // Ignore
    }
  }

  function setDisplayedClip(rec, clipInfo) {
    if (rec.displayedClip?.url) {
      revokeUrlSafely(rec.displayedClip.url);
    }
    if (!clipInfo) {
      rec.displayedClip = null;
      rec.displayedEtag = "";
      return;
    }
    const url = URLImpl.createObjectURL(clipInfo.blob);
    rec.displayedClip = {
      url,
      blob: clipInfo.blob,
      mediaType: clipInfo.mediaType || clipInfo.blob?.type || "audio/webm",
      etag: clipInfo.etag || "",
      uploadTakeId: clipInfo.uploadTakeId || "",
      hash: clipInfo.hash || "",
      sizeBytes: clipInfo.sizeBytes ?? clipInfo.blob?.size ?? 0,
    };
    rec.displayedEtag = clipInfo.etag || "";
  }

  function invalidateRecordedCompare(rec) {
    rec.compareSeq += 1;
    rec.compareLoading = false;
    if (rec.compareResult?.recording_status === "recorded") {
      rec.compareResult = null;
    }
  }

  function stopTracksSafely(stream) {
    try {
      stream?.getTracks?.().forEach((t) => t.stop?.());
    } catch {
      // Ignore
    }
  }

  function teardownCapture(rec) {
    const capture = rec.activeCapture;
    if (!capture) return;
    rec.activeCaptureToken += 1;
    capture.aborted = true;
    rec.activeCapture = null;
    stopTracksSafely(capture.stream);
    try {
      if (capture.mediaRecorder && capture.mediaRecorder.state !== "inactive") {
        capture.mediaRecorder.stop();
      }
    } catch {
      // Ignore
    }
  }

  function notify() {
    onStateChange();
  }

  /* ------------------------------------------------------------------------
     Withdrawn-Take Verification & Conditional Cleanup
     ------------------------------------------------------------------------ */

  function clearCleanupTimer(rec) {
    if (rec.cleanupTimer !== null) {
      clearTimeoutFn(rec.cleanupTimer);
      rec.cleanupTimer = null;
    }
  }

  function scheduleWithdrawnCleanup(rec, delay = cleanupDelayMs) {
    if (getWithdrawnMarkers(rec.cardId).length === 0) {
      clearCleanupTimer(rec);
      return;
    }
    if (rec.cleanupTimer !== null) return;
    rec.cleanupTimer = setTimeoutFn(() => {
      rec.cleanupTimer = null;
      runWithdrawnCleanup(rec);
    }, delay);
  }

  async function runWithdrawnCleanup(rec) {
    const markers = getWithdrawnMarkers(rec.cardId);
    if (markers.length === 0) {
      clearCleanupTimer(rec);
      return;
    }
    if (rec.cleanupInFlight) {
      scheduleWithdrawnCleanup(rec);
      return;
    }

    rec.cleanupInFlight = true;
    const reqDeleteSeq = rec.lastDeleteSeq;
    const reqUploadSeq = rec.lastUploadCompletedSeq;
    let shouldReconcileAfterCleanup = false;
    try {
      const res = await api.getPronunciationRecording(rec.cardId);

      // Never blindly delete on 503 or network error (#146, #148).
      if (res.status === 503 || res.status === 0 || res.aborted || res.status >= 500) {
        rec.cleanup404Streak = 0;
        scheduleWithdrawnCleanup(rec);
        return;
      }

      // Guard against concurrent mutations, but ALWAYS reschedule if markers remain (#156).
      if (rec.lastDeleteSeq !== reqDeleteSeq || rec.lastUploadCompletedSeq !== reqUploadSeq) {
        if (getWithdrawnMarkers(rec.cardId).length > 0) {
          scheduleWithdrawnCleanup(rec);
        }
        return;
      }

      if (res.status === 404) {
        // Clear lastKnownGoodClip on 404 even while another upload may be pending (#160).
        rec.lastKnownGoodClip = null;
        rec.serverEmptyEtag = res.etag || "";
        if (rec.displayedClip && rec.lastUploadCompletedSeq === reqUploadSeq) {
          setDisplayedClip(rec, null);
          if (!rec.activeUpload && !rec.activeCapture) {
            rec.recordingPhase = "idle";
          }
          invalidateRecordedCompare(rec);
          notify();
        }
        rec.cleanup404Streak += 1;
        const limit = rec.cardId === activeCardId ? maxActive404Polls : maxBackground404Polls;
        // Stop active polling after the bounded window, but keep withdrawal markers persisted
        // so a late-committing upload is never exposed as playable on future reconcile/open.
        if (rec.cleanup404Streak < limit && getWithdrawnMarkers(rec.cardId).length > 0) {
          scheduleWithdrawnCleanup(rec);
        } else {
          clearCleanupTimer(rec);
        }
        return;
      }

      if (res.ok && res.blob) {
        rec.cleanup404Streak = 0;
        const matched = matchWithdrawnMarker(rec.cardId, res.etag, res.uploadTakeId);
        if (matched) {
          const delRes = await api.deletePronunciationRecording(rec.cardId, {
            ifMatch: res.etag || "",
            cancelUploadId: matched.id,
          });
          if (delRes.status === 204) {
            addDeletionTombstone(rec.cardId, res.etag);
            removeWithdrawnMarker(rec.cardId, matched.id);
            if (rec.displayedClip && (!res.etag || rec.displayedClip.etag === res.etag)) {
              setDisplayedClip(rec, null);
              if (!rec.activeUpload && !rec.activeCapture) {
                rec.recordingPhase = "idle";
              }
            }
            if (rec.lastKnownGoodClip && (!res.etag || rec.lastKnownGoodClip.etag === res.etag)) {
              rec.lastKnownGoodClip = null;
            }
            invalidateRecordedCompare(rec);
            notify();
          } else if (delRes.status === 412) {
            // Another tab replaced or deleted the withdrawn clip; re-verify cleanly.
            scheduleWithdrawnCleanup(rec);
            return;
          } else {
            // Transient DELETE failure (e.g., 503): keep marker and retry (#142, #146).
            scheduleWithdrawnCleanup(rec);
            return;
          }
          if (getWithdrawnMarkers(rec.cardId).length > 0) {
            scheduleWithdrawnCleanup(rec);
          } else if (rec.isOpen && !rec.activeUpload && !rec.activeCapture) {
            // Refresh the slot so any newer take C saved by another tab while DELETE 204
            // was in flight is discovered and displayed with its Delete control.
            shouldReconcileAfterCleanup = true;
          }
        } else {
          // Current server clip is NOT the withdrawn take (e.g., existing take A or newer take C).
          // NEVER delete take A or take C (#144, #148).
          const hasUncertainMarker = getWithdrawnMarkers(rec.cardId).some((m) => !m.etag);
          if (hasUncertainMarker) {
            rec.cleanup404Streak += 1;
            const limit = rec.cardId === activeCardId ? maxActive404Polls : maxBackground404Polls;
            if (rec.cleanup404Streak < limit) {
              scheduleWithdrawnCleanup(rec);
            }
          }
        }
      }
    } finally {
      rec.cleanupInFlight = false;
    }

    if (shouldReconcileAfterCleanup && rec.isOpen && !rec.activeUpload && !rec.activeCapture) {
      await reconcileCard(rec.cardId, { reason: "cleanup-204" });
    }
  }

  /* ------------------------------------------------------------------------
     Reconcile / Restore Server Clip State (Open, Pageshow, Retry, Conflict)
     ------------------------------------------------------------------------ */

  async function reconcileCard(cardId, { reason = "open" } = {}) {
    if (isDemoMode()) return;
    const rec = getRecord(cardId, { forceReal: true });
    if (reason === "open" || reason === "retry") {
      rec.restoreState = "loading";
      rec.recordingError = "";
      notify();
    }

    const reqDeleteSeq = rec.lastDeleteSeq;
    const reqUploadSeq = rec.lastUploadCompletedSeq;
    const res = await api.getPronunciationRecording(rec.cardId);

    // Stale-response guard applies to ALL restores including pageshow (#150, #160).
    if (rec.lastDeleteSeq !== reqDeleteSeq || rec.lastUploadCompletedSeq !== reqUploadSeq) {
      if (getWithdrawnMarkers(rec.cardId).length > 0) {
        scheduleWithdrawnCleanup(rec);
      }
      return;
    }

    if (res.status === 404) {
      // Always clear lastKnownGoodClip on 404, even if a replacement upload is in flight (#160).
      rec.lastKnownGoodClip = null;
      rec.serverEmptyEtag = res.etag || "";
      rec.restoreState = "done";
      if (rec.displayedClip) {
        setDisplayedClip(rec, null);
        invalidateRecordedCompare(rec);
      }
      if (!rec.activeUpload && !rec.activeCapture) {
        rec.recordingPhase = "idle";
      }
      if (getWithdrawnMarkers(rec.cardId).length > 0) {
        scheduleWithdrawnCleanup(rec);
      }
      notify();
      return;
    }

    if (!res.ok) {
      if (reason === "open" || reason === "retry" || rec.restoreState !== "done") {
        rec.restoreState = "error";
        rec.recordingError = res.error;
        notify();
      }
      return;
    }

    // Background/pageshow poll finding an unchanged clip MUST NOT revoke URL or re-render (#148).
    if (
      rec.displayedClip &&
      res.etag &&
      rec.displayedClip.etag === res.etag &&
      !isTombstoned(rec.cardId, res.etag) &&
      !matchWithdrawnMarker(rec.cardId, res.etag, res.uploadTakeId || rec.displayedClip.uploadTakeId)
    ) {
      if (rec.restoreState !== "done") {
        rec.restoreState = "done";
      }
      return;
    }

    if (isTombstoned(rec.cardId, res.etag)) {
      rec.restoreState = "done";
      if (rec.displayedClip && rec.displayedClip.etag === res.etag) {
        setDisplayedClip(rec, null);
        if (!rec.activeUpload && !rec.activeCapture) rec.recordingPhase = "idle";
        notify();
      }
      return;
    }

    const matchedWithdrawn = matchWithdrawnMarker(rec.cardId, res.etag, res.uploadTakeId);
    if (matchedWithdrawn) {
      // Never expose a withdrawn take as saved; immediately trigger conditional cleanup (#142, #150, #152, #156).
      rec.restoreState = "done";
      if (rec.displayedClip && rec.displayedClip.etag === res.etag) {
        setDisplayedClip(rec, null);
      }
      if (!rec.activeUpload && !rec.activeCapture) {
        rec.recordingPhase = rec.displayedClip ? "saved" : "idle";
      }
      notify();
      await runWithdrawnCleanup(rec);
      return;
    }

    const hash = await hashBlob(res.blob);

    // Re-check sequence & shared storage right after async hash (#150, #156, #160).
    if (rec.lastDeleteSeq !== reqDeleteSeq || rec.lastUploadCompletedSeq !== reqUploadSeq) {
      if (getWithdrawnMarkers(rec.cardId).length > 0) {
        scheduleWithdrawnCleanup(rec);
      }
      return;
    }

    if (isTombstoned(rec.cardId, res.etag)) {
      rec.restoreState = "done";
      if (rec.displayedClip && rec.displayedClip.etag === res.etag) {
        setDisplayedClip(rec, null);
        if (!rec.activeUpload && !rec.activeCapture) rec.recordingPhase = "idle";
        notify();
      }
      return;
    }

    if (matchWithdrawnMarker(rec.cardId, res.etag, res.uploadTakeId)) {
      rec.restoreState = "done";
      if (rec.displayedClip && rec.displayedClip.etag === res.etag) {
        setDisplayedClip(rec, null);
      }
      if (!rec.activeUpload && !rec.activeCapture) {
        rec.recordingPhase = rec.displayedClip ? "saved" : "idle";
      }
      notify();
      await runWithdrawnCleanup(rec);
      return;
    }

    // Also avoid promoting an unknown ETag if an untagged withdrawal marker is pending (#150).
    const pendingMarkers = getWithdrawnMarkers(rec.cardId);
    if (
      pendingMarkers.length > 0 &&
      res.etag &&
      res.etag !== rec.displayedEtag &&
      res.etag !== rec.lastKnownGoodClip?.etag &&
      pendingMarkers.some((m) => !m.id && !m.etag)
    ) {
      scheduleWithdrawnCleanup(rec);
      return;
    }

    rec.restoreState = "done";
    rec.serverEmptyEtag = "";
    rec.lastKnownGoodClip = {
      blob: res.blob,
      mediaType: res.mediaType || res.blob?.type || "audio/webm",
      etag: res.etag || "",
      uploadTakeId: res.uploadTakeId || "",
      hash,
      sizeBytes: res.blob?.size ?? 0,
    };

    // If a capture or upload is not overwriting display, publish the restored clip.
    // Note: if an upload IS pending, we preserve its captureBaseEtag (#156) without mutating it.
    if (!rec.activeUpload) {
      setDisplayedClip(rec, rec.lastKnownGoodClip);
      if (!rec.activeCapture) {
        rec.recordingPhase = "saved";
      }
    }
    notify();
  }

  /* ------------------------------------------------------------------------
     Public Actions
     ------------------------------------------------------------------------ */

  function openCard(cardId) {
    const id = String(cardId || "");
    if (activeCardId && activeCardId !== id) {
      getRecord(activeCardId).isOpen = false;
    }
    if (!id) {
      activeCardId = "";
      return;
    }
    activeCardId = id;
    const rec = getRecord(id);
    rec.isOpen = true;
    if (!isDemoMode()) {
      reconcileCard(id, { reason: "open" });
      if (getWithdrawnMarkers(id).length > 0) {
        scheduleWithdrawnCleanup(rec);
      }
    }
  }

  function leaveCard() {
    if (activeCardId) {
      const rec = getRecord(activeCardId);
      rec.isOpen = false;
      teardownCapture(rec);
      if (rec.refAudioUrl) {
        revokeUrlSafely(rec.refAudioUrl);
        rec.refAudioUrl = "";
      }
      rec.refAudioLoading = false;
    }
    activeCardId = "";
  }

  function handlePageShow() {
    if (!activeCardId || isDemoMode()) return;
    reconcileCard(activeCardId, { reason: "pageshow" });
  }

  function setPollyOptIn(cardId, enabled) {
    const rec = getRecord(cardId);
    rec.pollyOptIn = Boolean(enabled);
    if (!rec.pollyOptIn) {
      rec.refAudioError = "";
    }
    notify();
  }

  async function loadReferenceAudio(cardId) {
    const rec = getRecord(cardId);
    if (!rec.pollyOptIn) {
      rec.refAudioError = "Activa el consentimiento de AWS Polly (opt-in) antes de sintetizar audio.";
      notify();
      return;
    }
    if (isDemoMode()) {
      rec.refAudioError =
        "Modo Datos demo: la síntesis de AWS Polly está deshabilitada. Usa el texto de referencia para shadowing.";
      rec.shadowingActive = true;
      notify();
      return;
    }
    const seq = ++rec.refAudioSeq;
    rec.refAudioLoading = true;
    rec.refAudioError = "";
    notify();

    const res = await api.pronunciationAudio(rec.cardId);
    if (seq !== rec.refAudioSeq) return;
    rec.refAudioLoading = false;
    if (res.ok && res.blob) {
      if (rec.refAudioUrl) revokeUrlSafely(rec.refAudioUrl);
      rec.refAudioUrl = URLImpl.createObjectURL(res.blob);
      rec.shadowingStep = Math.max(rec.shadowingStep, 1);
    } else if (res.status === 503) {
      rec.refAudioError =
        "Audio Polly no disponible en este servidor (503). Practica shadowing con el texto de referencia.";
    } else {
      rec.refAudioError = res.error;
    }
    notify();
  }

  function toggleShadowing(cardId, active) {
    const rec = getRecord(cardId);
    rec.shadowingActive = active !== undefined ? Boolean(active) : !rec.shadowingActive;
    if (rec.shadowingActive && rec.shadowingStep < 1) {
      rec.shadowingStep = 1;
    }
    notify();
  }

  function setSpokenTranscript(cardId, text) {
    const rec = getRecord(cardId);
    rec.spokenTranscript = String(text ?? "");
  }

  function setLearnerNotes(cardId, text) {
    const rec = getRecord(cardId);
    rec.learnerNotes = String(text ?? "");
  }

  function setMicrophoneFallback(cardId, reason = "Modo sin micrófono activado manualmente.") {
    const rec = getRecord(cardId);
    teardownCapture(rec);
    rec.micAvailable = false;
    rec.micFallbackReason = reason;
    // Invalidate any in-flight Compare request so recorded-mode results cannot render in fallback mode (#136).
    invalidateRecordedCompare(rec);
    if (rec.recordingPhase === "requesting_mic" || rec.recordingPhase === "recording" || rec.recordingPhase === "stopping") {
      rec.recordingPhase = rec.displayedClip ? "saved" : "idle";
    }
    notify();
  }

  function retryMicrophone(cardId) {
    const rec = getRecord(cardId);
    rec.micAvailable = true;
    rec.micFallbackReason = "";
    notify();
  }

  function setRecordingConsent(cardId, consented) {
    const rec = getRecord(cardId);
    const next = Boolean(consented);
    if (next) {
      rec.recordingConsent = true;
      rec.recordingError = "";
      notify();
      return;
    }

    // Withdrawing consent at ANY point prevents upload and initiates safe conditional cleanup (#140, #142, #144, #150).
    rec.recordingConsent = false;
    rec.mutationSeq += 1;
    teardownCapture(rec);

    if (rec.activeUpload && !isDemoMode()) {
      const upload = rec.activeUpload;
      upload.withdrawn = true;
      upsertWithdrawnMarker(rec.cardId, {
        id: upload.takeId,
        etag: null,
        baseEtag: upload.captureBaseEtag,
        createdAt: Date.now(),
      });
      upload.abortController.abort();
      if (typeof api.cancelPronunciationUpload === "function") {
        Promise.resolve(api.cancelPronunciationUpload(rec.cardId, upload.takeId)).catch(() => {});
      }
      scheduleWithdrawnCleanup(rec);
    }

    rec.recordingPhase = rec.displayedClip ? "saved" : "idle";
    notify();
  }

  async function startRecording(cardId) {
    const rec = getRecord(cardId);
    if (!rec.recordingConsent) {
      rec.recordingError = "Debes otorgar consentimiento explícito antes de grabar.";
      notify();
      return;
    }
    if (rec.activeUpload) {
      rec.recordingError = "Espera a que termine la subida actual antes de grabar de nuevo.";
      notify();
      return;
    }

    // Cancel any previous capture so its late onstop or getUserMedia rejection is ignored (#142).
    teardownCapture(rec);

    // Freeze captureBaseEtag at capture start (#156).
    const captureToken = ++rec.activeCaptureToken;
    const captureBaseEtag = rec.displayedEtag || rec.serverEmptyEtag || "";
    const capture = {
      token: captureToken,
      takeId: nextTakeId(),
      captureBaseEtag,
      mediaRecorder: null,
      stream: null,
      chunks: [],
      aborted: false,
      stopping: false,
    };
    rec.activeCapture = capture;
    rec.recordingPhase = "requesting_mic";
    rec.recordingError = "";
    rec.conflictNotice = "";
    notify();

    if (isDemoMode()) {
      rec.recordingPhase = "recording";
      rec.shadowingStep = Math.max(rec.shadowingStep, 2);
      notify();
      return;
    }

    if (!mediaDevices || typeof mediaDevices.getUserMedia !== "function" || !MediaRecorderCtor) {
      rec.activeCapture = null;
      setMicrophoneFallback(
        cardId,
        "El navegador no soporta grabación de micrófono; usando modo de transcripción/repetición en voz alta."
      );
      return;
    }

    let stream;
    try {
      stream = await mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      if (captureToken !== rec.activeCaptureToken || capture.aborted || rec.activeCapture !== capture) {
        return;
      }
      rec.activeCapture = null;
      setMicrophoneFallback(
        cardId,
        err?.message || "Permiso de micrófono denegado; usando modo de transcripción/repetición en voz alta."
      );
      return;
    }

    if (
      captureToken !== rec.activeCaptureToken ||
      capture.aborted ||
      !rec.recordingConsent ||
      rec.activeCapture !== capture
    ) {
      stopTracksSafely(stream);
      return;
    }

    capture.stream = stream;
    const preferredTypes = ["audio/webm", "audio/ogg", "audio/mp4"];
    const mimeType =
      typeof MediaRecorderCtor.isTypeSupported === "function"
        ? preferredTypes.find((t) => MediaRecorderCtor.isTypeSupported(t)) || "audio/webm"
        : "audio/webm";

    let recorder;
    try {
      recorder = new MediaRecorderCtor(stream, { mimeType });
    } catch {
      recorder = new MediaRecorderCtor(stream);
    }
    capture.mediaRecorder = recorder;

    recorder.ondataavailable = (ev) => {
      if (ev?.data && ev.data.size > 0) {
        capture.chunks.push(ev.data);
      }
    };

    recorder.onerror = () => {
      stopTracksSafely(stream);
      if (rec.activeCapture === capture) {
        rec.activeCapture = null;
        rec.recordingPhase = rec.displayedClip ? "saved" : "error";
        rec.recordingError = "Error durante la grabación de audio.";
        notify();
      }
    };

    recorder.onstop = async () => {
      stopTracksSafely(stream);
      if (capture.aborted || !rec.recordingConsent || rec.activeCapture !== capture) {
        return;
      }
      const mediaType = (recorder.mimeType || mimeType || "audio/webm").split(";")[0].trim().toLowerCase();
      const blob = new Blob(capture.chunks, { type: mediaType });
      if (!blob.size) {
        rec.activeCapture = null;
        rec.recordingPhase = rec.displayedClip ? "saved" : "idle";
        rec.recordingError = "La grabación está vacía. Intenta hablar de nuevo.";
        notify();
        return;
      }

      const preHashDeleteSeq = rec.lastDeleteSeq;
      const preHashMutationSeq = rec.mutationSeq;
      const hash = await hashBlob(blob);

      // Re-check after async hash so DELETE or consent withdrawal cancels upload (#140, #142, #146).
      if (
        capture.aborted ||
        !rec.recordingConsent ||
        rec.activeCapture !== capture ||
        rec.lastDeleteSeq !== preHashDeleteSeq ||
        rec.mutationSeq !== preHashMutationSeq
      ) {
        return;
      }

      rec.activeCapture = null;
      await uploadCapture(rec, {
        takeId: capture.takeId,
        captureBaseEtag: capture.captureBaseEtag,
        blob,
        mediaType,
        hash,
      });
    };

    recorder.start();
    rec.recordingPhase = "recording";
    rec.shadowingStep = Math.max(rec.shadowingStep, 2);
    notify();
  }

  function stopRecording(cardId) {
    const rec = getRecord(cardId);
    const capture = rec.activeCapture;
    if (!capture || capture.stopping || capture.aborted) return;

    if (isDemoMode()) {
      rec.activeCapture = null;
      const demoBlob = new Blob(["demo-audio"], { type: "audio/webm" });
      setDisplayedClip(rec, {
        blob: demoBlob,
        mediaType: "audio/webm",
        etag: `"demo:${capture.takeId}"`,
        hash: capture.takeId,
        sizeBytes: demoBlob.size,
      });
      rec.recordingPhase = "saved";
      notify();
      return;
    }

    capture.stopping = true;
    rec.recordingPhase = "stopping";
    notify();
    try {
      capture.mediaRecorder?.stop();
    } catch {
      teardownCapture(rec);
      rec.recordingPhase = rec.displayedClip ? "saved" : "error";
      rec.recordingError = "No se pudo detener la grabación.";
      notify();
    }
  }

  function cancelRecording(cardId) {
    const rec = getRecord(cardId);
    teardownCapture(rec);
    rec.recordingPhase = rec.displayedClip ? "saved" : "idle";
    notify();
  }

  async function uploadCapture(rec, { takeId, captureBaseEtag, blob, mediaType, hash }) {
    const abortController = new AbortController();
    const upload = {
      takeId,
      captureBaseEtag,
      blob,
      mediaType,
      hash,
      abortController,
      withdrawn: false,
    };
    rec.activeUpload = upload;
    rec.recordingPhase = "uploading";
    rec.recordingError = "";
    notify();

    const conditional = captureBaseEtag
      ? { ifMatch: captureBaseEtag }
      : { ifNoneMatch: "*" };

    const res = await api.uploadPronunciationRecording(rec.cardId, blob, {
      mediaType,
      uploadTakeId: takeId,
      ...conditional,
      signal: abortController.signal,
    });

    if (rec.activeUpload === upload) {
      rec.activeUpload = null;
    }

    // Withdrawn upload handling (#142, #144, #146, #148, #150, #154, #160).
    if (upload.withdrawn || !rec.recordingConsent) {
      if (res.status === 201) {
        // Late commit: NEVER display as saved; record exact ETag and run conditional cleanup.
        upsertWithdrawnMarker(rec.cardId, {
          id: upload.takeId,
          etag: res.etag || null,
          baseEtag: upload.captureBaseEtag,
          createdAt: Date.now(),
        });
        rec.recordingPhase = rec.displayedClip ? "saved" : "idle";
        notify();
        await runWithdrawnCleanup(rec);
        return;
      }

      if (res.status >= 400 && res.status < 500) {
        // Definite rejection (including 410/412 even if body read was aborted — #160).
        removeWithdrawnMarker(rec.cardId, upload.takeId);
        if (getWithdrawnMarkers(rec.cardId).length === 0) {
          clearCleanupTimer(rec);
        }
        rec.recordingPhase = rec.displayedClip ? "saved" : "idle";
        notify();
        return;
      }

      // Uncertain outcome (AbortError status -1, network error status 0, or 5xx — #142, #154):
      // Keep marker persisted and verify/clean up safely.
      upsertWithdrawnMarker(rec.cardId, {
        id: upload.takeId,
        etag: null,
        baseEtag: upload.captureBaseEtag,
        createdAt: Date.now(),
      });
      rec.recordingPhase = rec.displayedClip ? "saved" : "idle";
      scheduleWithdrawnCleanup(rec);
      notify();
      return;
    }

    // Non-withdrawn 201 Created.
    if (res.status === 201) {
      rec.mutationSeq += 1;
      rec.lastUploadCompletedSeq = rec.mutationSeq;

      const confirmedTakeId = res.uploadTakeId || takeId;
      // Check shared tombstones / withdrawn markers before making delayed 201 playable (#158).
      if (
        isTombstoned(rec.cardId, res.etag) ||
        matchWithdrawnMarker(rec.cardId, res.etag, confirmedTakeId)
      ) {
        rec.recordingPhase = rec.displayedClip ? "saved" : "idle";
        notify();
        await reconcileCard(rec.cardId, { reason: "post-tombstone" });
        return;
      }

      const clipInfo = {
        blob,
        mediaType,
        etag: res.etag || "",
        uploadTakeId: confirmedTakeId,
        hash,
        sizeBytes: blob.size,
      };
      setDisplayedClip(rec, clipInfo);
      rec.serverEmptyEtag = "";
      rec.lastKnownGoodClip = clipInfo;
      rec.restoreState = "done";
      rec.recordingPhase = "saved";
      rec.recordingError = "";
      rec.conflictNotice = "";
      notify();
      return;
    }

    // 412 / 409 Conflict: NEVER auto-retry POST over changed/deleted/unseen server state (#152, #154, #158).
    if (res.status === 412 || res.status === 409) {
      rec.conflictNotice =
        "La grabación cambió en otra pestaña o sesión. Se sincronizó el estado actual; vuelve a grabar si deseas reemplazarla.";
      rec.recordingError = res.error;
      rec.recordingPhase = rec.displayedClip ? "saved" : "idle";
      notify();
      await reconcileCard(rec.cardId, { reason: "conflict" });
      return;
    }

    // Transient failure (e.g. 503 or status 0): preserve lastKnownGoodClip if NOT cleared by 404/DELETE (#144, #160).
    rec.recordingError = res.error;
    if (rec.lastKnownGoodClip) {
      if (!rec.displayedClip || rec.displayedClip.etag !== rec.lastKnownGoodClip.etag) {
        setDisplayedClip(rec, rec.lastKnownGoodClip);
      }
      rec.recordingPhase = "saved";
    } else {
      setDisplayedClip(rec, null);
      rec.recordingPhase = "error";
    }
    notify();
  }

  async function deleteRecording(cardId) {
    const rec = getRecord(cardId);
    rec.mutationSeq += 1;
    rec.lastDeleteSeq = rec.mutationSeq;
    // Immediately abort any active or stopping capture so its onstop cannot upload (#142, #146).
    teardownCapture(rec);

    if (isDemoMode()) {
      setDisplayedClip(rec, null);
      rec.lastKnownGoodClip = null;
      rec.recordingPhase = "idle";
      invalidateRecordedCompare(rec);
      notify();
      return;
    }

    // Always target the displayed ETag, NEVER a background conflict ETag (#152).
    const targetEtag = rec.displayedEtag || "";
    rec.recordingError = "";
    const res = await api.deletePronunciationRecording(rec.cardId, { ifMatch: targetEtag });

    if (res.status === 204) {
      addDeletionTombstone(rec.cardId, targetEtag);
      // Guard against a newer restored ETag (pageshow) or newer 201 upload (#138, #146, #158).
      if (!rec.displayedClip || !targetEtag || rec.displayedClip.etag === targetEtag) {
        setDisplayedClip(rec, null);
        invalidateRecordedCompare(rec);
        rec.recordingPhase = rec.activeUpload ? "uploading" : "idle";
      }
      if (!rec.lastKnownGoodClip || !targetEtag || rec.lastKnownGoodClip.etag === targetEtag) {
        rec.lastKnownGoodClip = null;
      }
      rec.restoreState = "done";
      rec.conflictNotice = "";
      notify();
      return;
    }

    if (res.status === 412) {
      rec.conflictNotice = "La grabación ya había cambiado en el servidor. Sincronizando…";
      notify();
      await reconcileCard(rec.cardId, { reason: "delete-412" });
      return;
    }

    // Transient DELETE failure (503): if a newer replacement POST already succeeded, keep it (#138).
    if (rec.displayedClip && targetEtag && rec.displayedClip.etag !== targetEtag) {
      rec.recordingError = "";
      notify();
      return;
    }

    rec.recordingError = res.error;
    notify();
  }

  async function compare(cardId) {
    const rec = getRecord(cardId);
    const seq = ++rec.compareSeq;
    rec.compareLoading = true;
    rec.compareError = "";
    const payload = {
      microphone_available: Boolean(rec.micAvailable),
      spoken_transcript: rec.spokenTranscript.trim() || null,
      learner_notes: rec.learnerNotes.trim() || null,
    };
    notify();

    if (isDemoMode()) {
      const card = getDemoCard(rec.cardId);
      const hasRec = Boolean(rec.displayedClip);
      if (payload.microphone_available && !hasRec && !payload.spoken_transcript) {
        rec.compareLoading = false;
        rec.compareError = "Graba un intento o escribe una transcripción para comparar.";
        notify();
        return;
      }
      rec.compareLoading = false;
      rec.compareResult = buildDemoCompareResult(card, payload, hasRec);
      rec.shadowingStep = 3;
      notify();
      return;
    }

    const res = await api.comparePronunciation(rec.cardId, payload);
    // Drop stale compare results (e.g., if mic-denied fallback triggered while in flight — #136).
    if (seq !== rec.compareSeq) return;
    rec.compareLoading = false;
    if (res.ok && res.data) {
      rec.compareResult = res.data;
      rec.shadowingStep = 3;
    } else {
      rec.compareError = res.error;
    }
    notify();
  }

  function getViewState(cardId) {
    if (!cardId) return null;
    const rec = getRecord(cardId);
    return {
      cardId: rec.cardId,
      pollyOptIn: rec.pollyOptIn,
      refAudioLoading: rec.refAudioLoading,
      refAudioUrl: rec.refAudioUrl,
      refAudioError: rec.refAudioError,
      shadowingActive: rec.shadowingActive,
      shadowingStep: rec.shadowingStep,
      recordingConsent: rec.recordingConsent,
      micAvailable: rec.micAvailable,
      micFallbackReason: rec.micFallbackReason,
      recordingPhase: rec.recordingPhase,
      recordingError: rec.recordingError,
      conflictNotice: rec.conflictNotice,
      restoreState: rec.restoreState,
      displayedClip: rec.displayedClip,
      displayedEtag: rec.displayedEtag,
      hasSavedRecording: Boolean(rec.displayedClip),
      compareLoading: rec.compareLoading,
      compareResult: rec.compareResult,
      compareError: rec.compareError,
      spokenTranscript: rec.spokenTranscript,
      learnerNotes: rec.learnerNotes,
    };
  }

  function dispose() {
    for (const rec of cardStates.values()) {
      clearCleanupTimer(rec);
      teardownCapture(rec);
      if (rec.displayedClip?.url) revokeUrlSafely(rec.displayedClip.url);
      if (rec.refAudioUrl) revokeUrlSafely(rec.refAudioUrl);
    }
    for (const rec of demoStates.values()) {
      teardownCapture(rec);
      if (rec.displayedClip?.url) revokeUrlSafely(rec.displayedClip.url);
      if (rec.refAudioUrl) revokeUrlSafely(rec.refAudioUrl);
    }
  }

  return {
    openCard,
    leaveCard,
    handlePageShow,
    reconcileCard,
    setPollyOptIn,
    loadReferenceAudio,
    toggleShadowing,
    setRecordingConsent,
    startRecording,
    stopRecording,
    cancelRecording,
    deleteRecording,
    setMicrophoneFallback,
    retryMicrophone,
    setSpokenTranscript,
    setLearnerNotes,
    compare,
    getViewState,
    dispose,
    // Exposed for deterministic testing
    _getRecord: (cardId) => getRecord(cardId, { forceReal: true }),
    _runWithdrawnCleanup: (cardId) => runWithdrawnCleanup(getRecord(cardId, { forceReal: true })),
    _getWithdrawnMarkers: getWithdrawnMarkers,
    _getDeletionTombstones: getDeletionTombstones,
  };
}
