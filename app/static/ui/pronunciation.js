/**
 * Pronunciation & Shadowing Practice Controller for TechCards SRS.
 *
 * Manages per-card server recording state, local MediaRecorder capture,
 * explicit recording consent, microphone-denied fallback, reference audio,
 * transcript/notes comparison, Demo mode isolation, and race-safe
 * reconciliation across navigation, bfcache, overlapping POST/DELETE, and
 * withdrawn-upload cleanup.
 */

export const PRONUNCIATION_ELIGIBLE_KINDS = new Set([
  "pronunciation",
  "vocabulary",
  "sentence",
  "interview_phrase",
  "listening",
]);

export function isPronunciationEligible(card) {
  return Boolean(card && PRONUNCIATION_ELIGIBLE_KINDS.has(card.kind));
}

export function syncPronunciationForView(
  controller,
  { prevView, nextView, studyCard = null, studyLoading = false, demoMode = false } = {}
) {
  if (!controller) return false;
  if (prevView === "study" && nextView !== "study") {
    controller.leaveStudy();
    return false;
  }
  if (nextView === "study" && studyCard && !studyLoading) {
    const expectedId = String(studyCard.card_id ?? studyCard.id ?? "");
    const current = controller.getState();
    if (current.cardId !== expectedId || current.demoMode !== Boolean(demoMode)) {
      controller.openCard(studyCard, { demoMode });
      return true;
    }
  }
  return false;
}

const DEFAULT_INITIAL_VERIFY_DELAYS_MS = [150, 500, 1500];
const DEFAULT_WATCHER_INTERVAL_MS = 3000;

/**
 * Computes a deterministic content digest for a Blob so cleanup verification
 * can distinguish a withdrawn take from an existing saved take without
 * relying on mutable object URLs.
 */
export async function computeBlobHash(blob) {
  if (!blob) return "";
  let bytes;
  if (typeof blob.arrayBuffer === "function") {
    bytes = new Uint8Array(await blob.arrayBuffer());
  } else if (blob instanceof Uint8Array) {
    bytes = blob;
  } else {
    bytes = new TextEncoder().encode(String(blob));
  }
  if (globalThis.crypto?.subtle?.digest) {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  // Fallback deterministic FNV-1a 64-bit-like dual-32-bit hash for non-secure contexts.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= b + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `fnv-${bytes.length}-${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

function tokenizeWords(text) {
  const matches = String(text || "")
    .toLowerCase()
    .match(/[\p{L}\p{N}_']+/gu);
  if (!matches) return [];
  return Array.from(new Set(matches));
}

/**
 * Builds an honest local comparison in Demo mode matching backend app/pronunciation.py
 * (intelligibility focus and pronunciation notes, never invented numeric scores).
 */
export function buildDemoComparison(card, payload, hasRecording) {
  const referenceText = card?.back || "";
  const spoken = tokenizeWords(payload.spoken_transcript || "");
  const reference = tokenizeWords(referenceText);
  const spokenSet = new Set(spoken);
  const refSet = new Set(reference);

  const notes = ["Stress the words that carry meaning. Pause between clauses."];
  if (card?.explanation) notes.push(card.explanation);
  if (payload.learner_notes?.trim()) notes.push(payload.learner_notes.trim());

  let recordingStatus = "microphone_denied_fallback";
  if (payload.microphone_available) {
    recordingStatus = hasRecording ? "recorded" : "transcript_only";
  }

  return {
    card_id: card?.id || card?.card_id || "",
    deck_id: card?.deck_id || null,
    kind: card?.kind || "pronunciation",
    reference_text: referenceText,
    card_explanation: card?.explanation || null,
    has_recording: Boolean(hasRecording),
    recording_status: recordingStatus,
    matched_terms: reference.filter((w) => spokenSet.has(w)),
    missing_terms: spoken.length ? reference.filter((w) => !spokenSet.has(w)) : [],
    extra_terms: spoken.filter((w) => !refSet.has(w)),
    intelligibility_focus: "Listen for clear content words and natural phrase breaks.",
    pronunciation_notes: notes,
    workflow_steps: ["Listen", "Shadow", "Record or repeat aloud", "Compare and self-grade"],
    evaluation_disclaimer: "Term matching uses your transcript. Audio is for self-review.",
  };
}

function pickSupportedMimeType(MediaRecorderCtor) {
  if (!MediaRecorderCtor || typeof MediaRecorderCtor.isTypeSupported !== "function") {
    return "audio/webm";
  }
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/ogg", "audio/mp4"];
  for (const mime of candidates) {
    if (MediaRecorderCtor.isTypeSupported(mime)) return mime;
  }
  return "audio/webm";
}

function stopMediaStream(stream) {
  if (!stream || typeof stream.getTracks !== "function") return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore track stop errors during teardown.
    }
  }
}

export function createPronunciationController({
  api,
  onChange = () => {},
  getDemoCard = () => null,
  mediaDevices = globalThis.navigator?.mediaDevices || null,
  MediaRecorderCtor = globalThis.MediaRecorder || null,
  createObjectURL = (blob) => URL.createObjectURL(blob),
  revokeObjectURL = (url) => URL.revokeObjectURL(url),
  hashBlob = computeBlobHash,
  setTimeoutFn = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeoutFn = (id) => globalThis.clearTimeout(id),
  initialVerifyDelaysMs = DEFAULT_INITIAL_VERIFY_DELAYS_MS,
  watcherIntervalMs = DEFAULT_WATCHER_INTERVAL_MS,
} = {}) {
  // Real-mode per-card records persist across navigation, bfcache, and Demo-mode switches.
  const cardRecords = new Map();
  // Demo-mode records are completely isolated and never touch real records or the API.
  const demoRecords = new Map();

  let uploadSeq = 0;
  let deleteSeq = 0;

  const viewState = {
    cardId: null,
    card: null,
    demoMode: false,
    consentGranted: false,
    microphoneAvailable: true,
    fallbackReason: "",
    referenceAudio: {
      loading: false,
      url: "",
      error: "",
      seq: 0,
    },
    captureStatus: "idle", // "idle" | "requesting_mic" | "recording" | "stopping" | "hashing"
    captureError: "",
    activeCaptureId: 0,
    mediaStream: null,
    mediaRecorder: null,
    recordedChunks: [],
    spokenTranscript: "",
    learnerNotes: "",
    compareLoading: false,
    compareResult: null,
    compareError: "",
    compareSeq: 0,
  };

  function notify() {
    onChange();
  }

  function createEmptyRecord(cardId) {
    return {
      cardId: String(cardId),
      serverStatus: "unknown", // "unknown" | "loading" | "none" | "saved" | "load_error" | "cleanup_pending" | "cleanup_failed"
      serverBlob: null,
      serverUrl: "",
      serverEtag: "",
      serverClipHash: "",
      serverMediaType: "",
      serverSizeBytes: 0,
      serverError: "",
      activeUploads: new Map(), // id -> UploadEntry
      activeDeletes: new Set(), // id
      needsReconcile: false,
      restoreSeq: 0,
      lastMutationSeq: 0,
      consentedEtags: new Set(),
      withdrawnEtags: new Set(),
      withdrawnPending: new Map(), // uploadId -> { id, hash, baselineEtag, etag }
      cleanupStatus: "none", // "none" | "pending" | "failed"
      cleanupError: "",
      cleanupInFlight: false,
      cleanupRequeue: false,
      cleanupAttemptIndex: 0,
      cleanupWatcherTimer: null,
      postDeleteRetryCount: 0,
      postDeleteRetryTimer: null,
    };
  }

  function getRecord(cardId, demoMode = viewState.demoMode) {
    const key = String(cardId);
    const store = demoMode ? demoRecords : cardRecords;
    let rec = store.get(key);
    if (!rec) {
      rec = createEmptyRecord(key);
      store.set(key, rec);
    }
    return rec;
  }

  function revokeServerUrl(record) {
    if (record.serverUrl) {
      try {
        revokeObjectURL(record.serverUrl);
      } catch {
        // Ignore revoke errors.
      }
      record.serverUrl = "";
    }
  }

  function revokeReferenceAudio() {
    viewState.referenceAudio.seq += 1;
    viewState.referenceAudio.loading = false;
    viewState.referenceAudio.error = "";
    if (viewState.referenceAudio.url) {
      try {
        revokeObjectURL(viewState.referenceAudio.url);
      } catch {
        // Ignore revoke errors.
      }
      viewState.referenceAudio.url = "";
    }
  }

  function setRecordSavedBlob(record, blob, { etag = "", hash = "", mediaType = "", sizeBytes = 0 } = {}) {
    if (etag) {
      record.consentedEtags.add(etag);
      record.withdrawnEtags.delete(etag);
    }
    // Never revoke/recreate the blob URL if the exact same clip is already displayed.
    if (
      record.serverStatus === "saved" &&
      record.serverUrl &&
      hash &&
      record.serverClipHash &&
      hash === record.serverClipHash
    ) {
      if (etag) record.serverEtag = etag;
      if (mediaType) record.serverMediaType = mediaType;
      if (sizeBytes) record.serverSizeBytes = sizeBytes;
      return false;
    }
    revokeServerUrl(record);
    record.serverBlob = blob;
    record.serverUrl = blob ? createObjectURL(blob) : "";
    record.serverEtag = etag || "";
    record.serverClipHash = hash || "";
    record.serverMediaType = mediaType || blob?.type || "audio/webm";
    record.serverSizeBytes = sizeBytes || blob?.size || 0;
    record.serverStatus = "saved";
    record.serverError = "";
    return true;
  }

  function clearRecordSavedBlob(record, nextStatus = "none") {
    revokeServerUrl(record);
    record.serverBlob = null;
    record.serverEtag = "";
    record.serverClipHash = "";
    record.serverMediaType = "";
    record.serverSizeBytes = 0;
    record.serverStatus = nextStatus;
  }

  function clearCleanupTimer(record) {
    if (record.cleanupWatcherTimer !== null) {
      clearTimeoutFn(record.cleanupWatcherTimer);
      record.cleanupWatcherTimer = null;
    }
  }

  function clearPostDeleteTimer(record) {
    if (record.postDeleteRetryTimer !== null) {
      clearTimeoutFn(record.postDeleteRetryTimer);
      record.postDeleteRetryTimer = null;
    }
  }

  function schedulePostDeleteRetry(cardId) {
    const record = getRecord(cardId, false);
    if (record.postDeleteRetryTimer !== null) return;
    if (record.postDeleteRetryCount >= initialVerifyDelaysMs.length) return;
    const delay = initialVerifyDelaysMs[record.postDeleteRetryCount];
    record.postDeleteRetryCount += 1;
    record.postDeleteRetryTimer = setTimeoutFn(() => {
      record.postDeleteRetryTimer = null;
      restoreRecording(cardId, { force: true });
    }, delay);
  }

  function isWithdrawnServerTake(record, serverEtag, serverHash) {
    if (serverEtag && record.withdrawnEtags.has(serverEtag)) {
      return true;
    }
    if (serverEtag && record.consentedEtags.has(serverEtag)) {
      return false;
    }
    for (const entry of record.withdrawnPending.values()) {
      if (entry.etag && serverEtag) {
        if (entry.etag === serverEtag) return true;
        continue;
      }
      if (entry.hash && serverHash && entry.hash === serverHash) {
        // An ETag matching the take already saved before this upload started is NOT withdrawn.
        if (serverEtag && entry.baselineEtag && serverEtag === entry.baselineEtag) {
          continue;
        }
        return true;
      }
    }
    return false;
  }

  function invalidateRecordedCompare(cardId) {
    if (viewState.cardId !== String(cardId)) return;
    viewState.compareSeq += 1;
    viewState.compareLoading = false;
    if (viewState.compareResult?.recording_status === "recorded") {
      viewState.compareResult = null;
    }
  }

  function isViewingRealCard(cardId) {
    return !viewState.demoMode && viewState.cardId === String(cardId);
  }

  function cancelActiveCapture({ silent = false } = {}) {
    viewState.activeCaptureId += 1;
    const recorder = viewState.mediaRecorder;
    const stream = viewState.mediaStream;
    viewState.mediaRecorder = null;
    viewState.mediaStream = null;
    viewState.recordedChunks = [];
    if (recorder && recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {
        // Ignore stop errors if recorder already stopped.
      }
    }
    stopMediaStream(stream);
    if (
      viewState.captureStatus === "requesting_mic" ||
      viewState.captureStatus === "recording" ||
      viewState.captureStatus === "stopping" ||
      viewState.captureStatus === "hashing"
    ) {
      viewState.captureStatus = "idle";
    }
    viewState.captureError = "";
    if (!silent) notify();
  }

  function scheduleCleanupWatcher(cardId) {
    const record = getRecord(cardId, false);
    if (record.withdrawnPending.size === 0 && record.cleanupStatus !== "failed") {
      clearCleanupTimer(record);
      return;
    }
    if (record.cleanupWatcherTimer !== null) return;
    const delay =
      record.cleanupAttemptIndex < initialVerifyDelaysMs.length
        ? initialVerifyDelaysMs[record.cleanupAttemptIndex]
        : watcherIntervalMs;
    record.cleanupAttemptIndex += 1;
    record.cleanupWatcherTimer = setTimeoutFn(() => {
      record.cleanupWatcherTimer = null;
      runWithdrawnCleanup(cardId);
    }, delay);
  }

  async function reconcileAfterCleanupDelete(cardId) {
    const record = getRecord(cardId, false);
    const seq = ++record.restoreSeq;
    const mutationAtStart = record.lastMutationSeq;
    const res = await api.getPronunciationRecording(cardId);
    if (seq !== record.restoreSeq || record.lastMutationSeq !== mutationAtStart) {
      return;
    }
    if (res.status === 404) {
      clearPostDeleteTimer(record);
      record.postDeleteRetryCount = 0;
      clearRecordSavedBlob(record, "none");
      record.serverError = "";
      if (isViewingRealCard(cardId)) notify();
      return;
    }
    if (res.ok && res.blob) {
      const serverHash = await hashBlob(res.blob);
      if (seq !== record.restoreSeq || record.lastMutationSeq !== mutationAtStart) {
        return;
      }
      if (isWithdrawnServerTake(record, res.etag, serverHash)) {
        // Another withdrawn copy appeared; clean it up immediately.
        record.cleanupRequeue = true;
        return;
      }
      // Another tab saved a fresh consented take C after DELETE executed on the server.
      clearPostDeleteTimer(record);
      record.postDeleteRetryCount = 0;
      const changed = setRecordSavedBlob(record, res.blob, {
        etag: res.etag,
        hash: serverHash,
        mediaType: res.mediaType,
        sizeBytes: res.blob.size,
      });
      record.cleanupStatus = "none";
      record.cleanupError = "";
      if (changed && isViewingRealCard(cardId)) notify();
      return;
    }
    // Transient failure during post-delete verification: enter recoverable retry state
    // (Retry control + bounded retry timer) so another tab's take C is never hidden indefinitely.
    record.serverStatus = "load_error";
    record.serverError = res.error || "No se pudo verificar si existe otra grabación guardada.";
    if (isViewingRealCard(cardId)) notify();
    if (record.withdrawnPending.size > 0 || record.cleanupStatus === "failed") {
      scheduleCleanupWatcher(cardId);
    } else {
      record.postDeleteRetryCount = 0;
      schedulePostDeleteRetry(cardId);
    }
  }

  async function runWithdrawnCleanup(cardId, { manualRetry = false } = {}) {
    const record = getRecord(cardId, false);
    if (record.cleanupInFlight) {
      record.cleanupRequeue = true;
      return;
    }
    clearCleanupTimer(record);
    record.cleanupInFlight = true;
    if (manualRetry && record.serverStatus !== "saved") {
      record.cleanupStatus = "pending";
      record.serverStatus = "cleanup_pending";
      record.cleanupError = "";
      if (isViewingRealCard(cardId)) notify();
    }

    try {
      const mutationAtStart = record.lastMutationSeq;
      const getRes = await api.getPronunciationRecording(cardId);
      if (record.lastMutationSeq !== mutationAtStart) {
        if (record.withdrawnPending.size > 0 || record.cleanupStatus === "failed") {
          scheduleCleanupWatcher(cardId);
        }
        return;
      }

      if (getRes.status === 404) {
        let shouldNotify = false;
        if (record.serverStatus !== "none") {
          clearRecordSavedBlob(record, "none");
          shouldNotify = true;
        }
        if (record.cleanupStatus !== "none" || record.cleanupError) {
          record.cleanupStatus = "none";
          record.cleanupError = "";
          shouldNotify = true;
        }
        if (shouldNotify && isViewingRealCard(cardId)) notify();
        if (record.withdrawnPending.size > 0) {
          scheduleCleanupWatcher(cardId);
        }
        return;
      }

      if (getRes.ok && getRes.blob) {
        const serverHash = await hashBlob(getRes.blob);
        if (record.lastMutationSeq !== mutationAtStart) {
          if (record.withdrawnPending.size > 0 || record.cleanupStatus === "failed") {
            scheduleCleanupWatcher(cardId);
          }
          return;
        }
        if (isWithdrawnServerTake(record, getRes.etag, serverHash)) {
          // Server holds a withdrawn take: never expose it; conditionally DELETE by ETag.
          if (record.serverStatus === "saved") {
            clearRecordSavedBlob(record, "cleanup_pending");
            if (isViewingRealCard(cardId)) notify();
          }
          record.lastMutationSeq += 1;
          const delRes = await api.deletePronunciationRecording(cardId, {
            ifMatch: getRes.etag || undefined,
          });
          if (delRes.ok) {
            record.lastMutationSeq += 1;
            // Invalidate any in-flight or displayed "recorded" Compare result.
            invalidateRecordedCompare(cardId);
            if (getRes.etag) {
              record.withdrawnEtags.delete(getRes.etag);
            }
            // Clear matching pending withdrawn uploads.
            for (const [id, entry] of record.withdrawnPending.entries()) {
              if (
                (entry.etag && getRes.etag && entry.etag === getRes.etag) ||
                (!entry.etag && entry.hash === serverHash)
              ) {
                record.withdrawnPending.delete(id);
              }
            }
            clearRecordSavedBlob(record, "none");
            record.cleanupStatus = "none";
            record.cleanupError = "";
            if (isViewingRealCard(cardId)) notify();
            // Re-verify via GET so another tab's take C saved before delayed 204 is not hidden.
            await reconcileAfterCleanupDelete(cardId);
            if (record.withdrawnPending.size > 0) {
              scheduleCleanupWatcher(cardId);
            }
          } else if (delRes.status === 412 || delRes.status === 409) {
            // Server state changed before conditional DELETE; re-inspect immediately.
            record.cleanupRequeue = true;
          } else {
            // Transient failure (e.g. 503): never expose withdrawn take; keep retrying.
            clearRecordSavedBlob(record, "cleanup_failed");
            record.cleanupStatus = "failed";
            record.cleanupError = delRes.error || "No se pudo eliminar la grabación retirada.";
            if (isViewingRealCard(cardId)) notify();
            scheduleCleanupWatcher(cardId);
          }
          return;
        }

        // Server holds a non-withdrawn take (e.g., previously saved take A or newer take C).
        // Do NOT delete it, and do NOT revoke/recreate URL or notify if the displayed clip is unchanged.
        const prevServerStatus = record.serverStatus;
        record.cleanupStatus = "none";
        record.cleanupError = "";
        const changed = setRecordSavedBlob(record, getRes.blob, {
          etag: getRes.etag,
          hash: serverHash,
          mediaType: getRes.mediaType,
          sizeBytes: getRes.blob.size,
        });
        if (
          (changed || prevServerStatus === "cleanup_failed" || prevServerStatus === "cleanup_pending") &&
          isViewingRealCard(cardId)
        ) {
          notify();
        }
        if (record.withdrawnPending.size > 0) {
          scheduleCleanupWatcher(cardId);
        }
        return;
      }

      // Verification GET failed (e.g. 503 / network error):
      // NEVER send a blind DELETE, and NEVER stop the watcher prematurely!
      record.cleanupStatus = "failed";
      if (record.serverStatus !== "saved") {
        record.cleanupError = getRes.error || "No se pudo verificar la grabación en el servidor.";
        record.serverStatus = "cleanup_failed";
        if (isViewingRealCard(cardId)) notify();
      }
      scheduleCleanupWatcher(cardId);
    } finally {
      record.cleanupInFlight = false;
      if (record.cleanupRequeue) {
        record.cleanupRequeue = false;
        runWithdrawnCleanup(cardId);
      }
    }
  }

  async function restoreRecording(cardId, { force = false } = {}) {
    const record = getRecord(cardId, false);
    if (!force && (record.withdrawnPending.size > 0 || record.cleanupStatus === "failed")) {
      return runWithdrawnCleanup(cardId);
    }
    const seq = ++record.restoreSeq;
    const mutationAtStart = record.lastMutationSeq;
    if (record.serverStatus === "unknown" || record.serverStatus === "load_error") {
      record.serverStatus = "loading";
      record.serverError = "";
      if (isViewingRealCard(cardId)) notify();
    }

    const res = await api.getPronunciationRecording(cardId);
    if (seq !== record.restoreSeq) return;
    // If a mutation completed after this GET started, this GET is stale.
    if (record.lastMutationSeq !== mutationAtStart) {
      return;
    }

    if (res.status === 404) {
      clearPostDeleteTimer(record);
      record.postDeleteRetryCount = 0;
      // Do not clobber cleanup_failed if a withdrawn take is still pending verification.
      if (record.cleanupStatus !== "failed") {
        const hadSaved = record.serverStatus === "saved" || record.serverStatus === "loading" || record.serverStatus === "load_error" || record.serverStatus === "unknown";
        clearRecordSavedBlob(record, "none");
        record.serverError = "";
        if (hadSaved && isViewingRealCard(cardId)) notify();
      }
      return;
    }

    if (res.ok && res.blob) {
      const serverHash = await hashBlob(res.blob);
      if (seq !== record.restoreSeq || record.lastMutationSeq !== mutationAtStart) {
        return;
      }
      if (isWithdrawnServerTake(record, res.etag, serverHash)) {
        // Never expose a withdrawn take on restore; trigger conditional cleanup immediately.
        await runWithdrawnCleanup(cardId);
        return;
      }
      clearPostDeleteTimer(record);
      record.postDeleteRetryCount = 0;
      const changed = setRecordSavedBlob(record, res.blob, {
        etag: res.etag,
        hash: serverHash,
        mediaType: res.mediaType,
        sizeBytes: res.blob.size,
      });
      if (changed && isViewingRealCard(cardId)) notify();
      return;
    }

    // Transient GET failure (e.g. 503): expose retry AND delete recovery unless already saved.
    if (record.serverStatus !== "saved") {
      record.serverStatus = "load_error";
      record.serverError = res.error || "No se pudo consultar la grabación guardada.";
      if (isViewingRealCard(cardId)) notify();
      if (record.postDeleteRetryCount > 0) {
        schedulePostDeleteRetry(cardId);
      }
    }
  }

  async function reconcileWithServer(cardId) {
    const record = getRecord(cardId, false);
    if (record.withdrawnPending.size > 0 || record.cleanupStatus === "failed") {
      return runWithdrawnCleanup(cardId);
    }
    return restoreRecording(cardId, { force: true });
  }

  async function uploadRecording(cardId, blob, hash, mediaType, { retried412 = false } = {}) {
    if (viewState.demoMode) {
      const demoRec = getRecord(cardId, true);
      setRecordSavedBlob(demoRec, blob, {
        etag: `"demo-${Date.now()}"`,
        hash,
        mediaType,
        sizeBytes: blob.size,
      });
      viewState.captureStatus = "idle";
      viewState.captureError = "";
      notify();
      return;
    }

    const record = getRecord(cardId, false);
    const controller = new AbortController();
    const id = ++uploadSeq;
    const overlapped = record.activeDeletes.size > 0;
    if (overlapped) {
      record.needsReconcile = true;
    }

    const baselineEtag = record.serverStatus === "saved" && record.serverEtag ? record.serverEtag : "";
    const upload = {
      id,
      blob,
      hash,
      mediaType,
      baselineEtag,
      controller,
      withdrawn: false,
      overlapped,
    };

    record.activeUploads.set(id, upload);
    record.lastMutationSeq += 1;
    if (isViewingRealCard(cardId)) {
      viewState.captureStatus = "idle";
      viewState.captureError = "";
      notify();
    }

    // Always send a precondition so captures started while restore GET is pending
    // can never issue an unconditional POST that overwrites a newer consented take.
    const ifMatch = baselineEtag;
    const ifNoneMatch = ifMatch ? "" : "*";

    const res = await api.uploadPronunciationRecording(cardId, blob, {
      mediaType,
      ifMatch,
      ifNoneMatch,
      signal: controller.signal,
    });

    record.activeUploads.delete(id);
    record.lastMutationSeq += 1;

    // Case 1: Consent was withdrawn while this upload was in flight.
    if (upload.withdrawn) {
      const definitivelyRejected =
        !res.ok && !res.aborted && res.status >= 400 && res.status < 500;
      if (definitivelyRejected) {
        record.withdrawnPending.delete(id);
        if (record.withdrawnPending.size === 0 && record.cleanupStatus !== "failed") {
          clearCleanupTimer(record);
          record.cleanupStatus = "none";
          if (record.serverStatus === "cleanup_pending") {
            record.serverStatus = "unknown";
            await restoreRecording(cardId, { force: true });
          } else if (isViewingRealCard(cardId)) {
            notify();
          }
        }
        return;
      }
      // 201, AbortError, or 5xx/network error: take may be stored on server; run verified cleanup.
      const committedEtag = res.ok && res.etag ? res.etag : "";
      if (committedEtag) {
        record.withdrawnEtags.add(committedEtag);
        record.consentedEtags.delete(committedEtag);
      }
      record.withdrawnPending.set(id, {
        id,
        hash,
        baselineEtag: upload.baselineEtag,
        etag: committedEtag,
      });
      record.cleanupAttemptIndex = 0;
      await runWithdrawnCleanup(cardId);
      return;
    }

    // Case 2: Consented upload succeeded (201).
    if (res.ok) {
      if (res.etag) {
        record.consentedEtags.add(res.etag);
        record.withdrawnEtags.delete(res.etag);
      }
      if (record.needsReconcile) {
        // Clear any stale prior clip immediately so an ambiguous 201 never leaves the wrong take playable.
        clearRecordSavedBlob(record, "loading");
        record.serverError = "";
        if (record.activeUploads.size === 0 && record.activeDeletes.size === 0) {
          record.needsReconcile = false;
          if (isViewingRealCard(cardId)) notify();
          await reconcileWithServer(cardId);
        } else if (isViewingRealCard(cardId)) {
          notify();
        }
        return;
      }
      setRecordSavedBlob(record, blob, {
        etag: res.etag,
        hash,
        mediaType,
        sizeBytes: res.data?.size_bytes ?? blob.size,
      });
      if (isViewingRealCard(cardId)) notify();
      return;
    }

    // Case 3: Precondition/revision conflict (412/409) on consented upload — sync ETag and retry once.
    if (
      (res.status === 412 || res.status === 409) &&
      !retried412 &&
      viewState.consentGranted &&
      isViewingRealCard(cardId)
    ) {
      const syncRes = await api.getPronunciationRecording(cardId);
      if (!viewState.consentGranted || !isViewingRealCard(cardId)) return;
      if (syncRes.ok && syncRes.blob) {
        const syncHash = await hashBlob(syncRes.blob);
        if (!viewState.consentGranted || !isViewingRealCard(cardId)) return;
        setRecordSavedBlob(record, syncRes.blob, {
          etag: syncRes.etag,
          hash: syncHash,
          mediaType: syncRes.mediaType,
          sizeBytes: syncRes.blob.size,
        });
        return uploadRecording(cardId, blob, hash, mediaType, { retried412: true });
      }
      if (syncRes.status === 404) {
        clearRecordSavedBlob(record, "none");
        return uploadRecording(cardId, blob, hash, mediaType, { retried412: true });
      }
    }

    // Case 4: Consented upload failed (e.g. 503, 413, 415, 409, network error).
    if (isViewingRealCard(cardId)) {
      viewState.captureError = res.error || "No se pudo guardar la grabación.";
    }
    if (record.needsReconcile && record.activeUploads.size === 0 && record.activeDeletes.size === 0) {
      record.needsReconcile = false;
      await reconcileWithServer(cardId);
      return;
    }
    // Preserve saved take A if already known; otherwise re-fetch from server so take A is never hidden.
    if (record.serverStatus !== "saved") {
      await restoreRecording(cardId, { force: true });
    }
    if (isViewingRealCard(cardId)) notify();
  }

  return {
    getState() {
      const cardId = viewState.cardId;
      const eligible = isPronunciationEligible(viewState.card);
      const record = cardId ? getRecord(cardId, viewState.demoMode) : null;
      const serverStatus = record ? record.serverStatus : "none";
      const normalizedStatus = serverStatus === "unknown" ? "none" : serverStatus;
      const deleting = Boolean(record && record.activeDeletes.size > 0);
      const uploading = Boolean(record && record.activeUploads.size > 0);
      const captureStatus =
        viewState.captureStatus !== "idle"
          ? viewState.captureStatus
          : uploading
            ? "uploading"
            : "idle";
      const hasServerRecording = normalizedStatus === "saved";

      return {
        cardId,
        eligible,
        demoMode: viewState.demoMode,
        consentGranted: viewState.consentGranted,
        microphoneAvailable: viewState.microphoneAvailable,
        fallbackReason: viewState.fallbackReason,
        canRecord: Boolean(eligible && viewState.consentGranted && viewState.microphoneAvailable),
        referenceAudioLoading: viewState.referenceAudio.loading,
        referenceAudioUrl: viewState.referenceAudio.url,
        referenceAudioError: viewState.referenceAudio.error,
        captureStatus,
        captureError: viewState.captureError,
        recordingStatus: normalizedStatus,
        recordingUrl: hasServerRecording ? record.serverUrl : "",
        recordingError: record ? record.serverError || record.cleanupError : "",
        recordingSizeBytes: hasServerRecording ? record.serverSizeBytes : 0,
        recordingMediaType: hasServerRecording ? record.serverMediaType : "",
        hasServerRecording,
        deleting,
        uploading,
        canRetryLoad: normalizedStatus === "load_error",
        canRetryCleanup: Boolean(
          record && (normalizedStatus === "cleanup_failed" || record.cleanupStatus === "failed")
        ),
        canDeleteRecording: Boolean(
          record &&
            !deleting &&
            (normalizedStatus === "saved" ||
              normalizedStatus === "load_error" ||
              normalizedStatus === "cleanup_failed")
        ),
        spokenTranscript: viewState.spokenTranscript,
        learnerNotes: viewState.learnerNotes,
        compareLoading: viewState.compareLoading,
        compareResult: viewState.compareResult,
        compareError: viewState.compareError,
        compareDisabled: Boolean(
          !eligible || viewState.compareLoading || captureStatus === "requesting_mic"
        ),
      };
    },

    openCard(card, { demoMode = viewState.demoMode } = {}) {
      const nextCardId = card ? String(card.card_id ?? card.id ?? "") : null;
      const sameCard = nextCardId === viewState.cardId && Boolean(demoMode) === viewState.demoMode;

      cancelActiveCapture({ silent: true });
      revokeReferenceAudio();

      viewState.cardId = nextCardId || null;
      viewState.card = card || null;
      viewState.demoMode = Boolean(demoMode);

      if (!sameCard) {
        viewState.compareSeq += 1;
        viewState.compareLoading = false;
        viewState.compareResult = null;
        viewState.compareError = "";
        viewState.spokenTranscript = "";
        viewState.learnerNotes = "";
        viewState.captureError = "";
      }

      if (nextCardId && isPronunciationEligible(card)) {
        const record = getRecord(nextCardId, viewState.demoMode);
        if (!viewState.demoMode) {
          if (record.withdrawnPending.size > 0 || record.cleanupStatus === "failed") {
            runWithdrawnCleanup(nextCardId);
          } else {
            restoreRecording(nextCardId);
          }
        }
      }

      notify();
    },

    leaveStudy() {
      cancelActiveCapture({ silent: true });
      revokeReferenceAudio();
      viewState.cardId = null;
      viewState.card = null;
      viewState.compareSeq += 1;
      viewState.compareLoading = false;
      viewState.compareResult = null;
      viewState.compareError = "";
      viewState.captureError = "";
      notify();
    },

    setDemoMode(enabled) {
      const next = Boolean(enabled);
      if (next === viewState.demoMode) return;
      cancelActiveCapture({ silent: true });
      revokeReferenceAudio();
      viewState.demoMode = next;
      viewState.compareSeq += 1;
      viewState.compareLoading = false;
      viewState.compareResult = null;
      viewState.compareError = "";
      viewState.captureError = "";

      // Always reset Demo records on mode switch, but NEVER clear real cardRecords!
      for (const rec of demoRecords.values()) {
        revokeServerUrl(rec);
      }
      demoRecords.clear();
      notify();
    },

    handlePageShow() {
      if (!viewState.cardId || viewState.demoMode || !isPronunciationEligible(viewState.card)) {
        return;
      }
      const record = getRecord(viewState.cardId, false);
      if (record.withdrawnPending.size > 0 || record.cleanupStatus === "failed") {
        runWithdrawnCleanup(viewState.cardId);
      } else {
        restoreRecording(viewState.cardId, { force: true });
      }
    },

    async loadReferenceAudio() {
      if (!viewState.cardId || !isPronunciationEligible(viewState.card)) return;
      if (viewState.referenceAudio.loading) return;
      if (viewState.demoMode) {
        viewState.referenceAudio.error =
          "Audio de referencia Polly deshabilitado en Datos demo. Usa la respuesta de referencia para shadowing.";
        notify();
        return;
      }
      const cardId = viewState.cardId;
      const seq = ++viewState.referenceAudio.seq;
      viewState.referenceAudio.loading = true;
      viewState.referenceAudio.error = "";
      notify();

      const res = await api.pronunciationAudio(cardId);
      if (seq !== viewState.referenceAudio.seq || viewState.cardId !== cardId || viewState.demoMode) {
        return;
      }
      viewState.referenceAudio.loading = false;
      if (res.ok && res.blob) {
        if (viewState.referenceAudio.url) revokeObjectURL(viewState.referenceAudio.url);
        viewState.referenceAudio.url = createObjectURL(res.blob);
      } else if (res.status === 503) {
        viewState.referenceAudio.error =
          "Audio Polly no disponible en este servidor. Revela la tarjeta para practicar con el texto de referencia.";
      } else {
        viewState.referenceAudio.error = res.error || "No se pudo cargar el audio de referencia.";
      }
      notify();
    },

    setConsent(granted) {
      const next = Boolean(granted);
      viewState.consentGranted = next;
      if (!next) {
        // Immediately tear down any active/pending/stopping/hashing local capture.
        cancelActiveCapture({ silent: true });

        // Abort and mark withdrawn ALL in-flight uploads across ALL cards, not just the active card.
        for (const record of cardRecords.values()) {
          let abortedAny = false;
          for (const upload of record.activeUploads.values()) {
            upload.withdrawn = true;
            record.withdrawnPending.set(upload.id, {
              id: upload.id,
              hash: upload.hash,
              baselineEtag: upload.baselineEtag || "",
              etag: "",
            });
            abortedAny = true;
            try {
              upload.controller.abort();
            } catch {
              // Ignore abort errors.
            }
          }
          if (abortedAny) {
            record.cleanupAttemptIndex = 0;
            if (record.serverStatus !== "saved") {
              record.cleanupStatus = "pending";
              record.serverStatus = "cleanup_pending";
            }
          }
        }
      }
      notify();
    },

    setMicrophoneAvailable(available) {
      const next = Boolean(available);
      viewState.microphoneAvailable = next;
      if (!next) {
        viewState.fallbackReason = "Modo sin micrófono activado manualmente.";
        cancelActiveCapture({ silent: true });
        viewState.compareSeq += 1;
        viewState.compareLoading = false;
        if (viewState.compareResult?.recording_status === "recorded") {
          viewState.compareResult = null;
        }
      } else {
        viewState.fallbackReason = "";
      }
      notify();
    },

    async startRecording() {
      if (!viewState.cardId || !isPronunciationEligible(viewState.card)) return;
      if (!viewState.consentGranted) {
        viewState.captureError = "Activa el consentimiento de grabación antes de grabar.";
        notify();
        return;
      }
      if (viewState.captureStatus !== "idle") return;
      if (!viewState.demoMode && getRecord(viewState.cardId, false).activeUploads.size > 0) return;

      const cardId = viewState.cardId;
      const captureId = ++viewState.activeCaptureId;
      viewState.captureStatus = "requesting_mic";
      viewState.captureError = "";
      notify();

      if (!mediaDevices || typeof mediaDevices.getUserMedia !== "function" || !MediaRecorderCtor) {
        if (captureId !== viewState.activeCaptureId) return;
        viewState.microphoneAvailable = false;
        viewState.fallbackReason =
          "Este navegador no admite grabación de micrófono. Usa el modo alternativo con transcripción y notas.";
        viewState.captureStatus = "idle";
        // Invalidate any in-flight Compare request on automatic fallback.
        viewState.compareSeq += 1;
        viewState.compareLoading = false;
        if (viewState.compareResult?.recording_status === "recorded") {
          viewState.compareResult = null;
        }
        notify();
        return;
      }

      let stream;
      try {
        stream = await mediaDevices.getUserMedia({ audio: true });
      } catch (err) {
        if (captureId !== viewState.activeCaptureId) return;
        viewState.microphoneAvailable = false;
        viewState.fallbackReason =
          err?.name === "NotAllowedError" || err?.name === "PermissionDeniedError"
            ? "Permiso de micrófono denegado. Puedes continuar en modo alternativo con transcripción y notas."
            : "No se pudo acceder al micrófono. Puedes continuar en modo alternativo con transcripción y notas.";
        viewState.captureStatus = "idle";
        // Invalidate any in-flight Compare request on automatic fallback.
        viewState.compareSeq += 1;
        viewState.compareLoading = false;
        if (viewState.compareResult?.recording_status === "recorded") {
          viewState.compareResult = null;
        }
        notify();
        return;
      }

      if (captureId !== viewState.activeCaptureId || !viewState.consentGranted || viewState.cardId !== cardId) {
        stopMediaStream(stream);
        return;
      }

      const mimeType = pickSupportedMimeType(MediaRecorderCtor);
      let recorder;
      try {
        recorder = new MediaRecorderCtor(stream, mimeType ? { mimeType } : undefined);
      } catch {
        recorder = new MediaRecorderCtor(stream);
      }

      const chunks = [];
      viewState.mediaStream = stream;
      viewState.mediaRecorder = recorder;
      viewState.recordedChunks = chunks;
      viewState.captureStatus = "recording";
      viewState.microphoneAvailable = true;
      viewState.fallbackReason = "";

      recorder.ondataavailable = (event) => {
        if (captureId !== viewState.activeCaptureId) return;
        if (event?.data && event.data.size > 0) {
          chunks.push(event.data);
        }
      };

      recorder.onerror = () => {
        if (captureId !== viewState.activeCaptureId) return;
        stopMediaStream(stream);
        viewState.mediaStream = null;
        viewState.mediaRecorder = null;
        viewState.recordedChunks = [];
        viewState.captureStatus = "idle";
        viewState.captureError = "Ocurrió un error al grabar audio.";
        notify();
      };

      recorder.onstop = async () => {
        // Ignore stale stop callbacks from canceled or superseded captures.
        if (captureId !== viewState.activeCaptureId) {
          stopMediaStream(stream);
          return;
        }
        stopMediaStream(stream);
        viewState.mediaStream = null;
        viewState.mediaRecorder = null;
        viewState.recordedChunks = [];

        if (!viewState.consentGranted || viewState.cardId !== cardId) {
          viewState.captureStatus = "idle";
          notify();
          return;
        }

        const resolvedMime = (recorder.mimeType || mimeType || "audio/webm").split(";")[0].trim() || "audio/webm";
        const blob = new Blob(chunks, { type: resolvedMime });
        if (blob.size === 0) {
          viewState.captureStatus = "idle";
          viewState.captureError = "No se capturó audio. Intenta grabar de nuevo.";
          notify();
          return;
        }

        viewState.captureStatus = "hashing";
        notify();

        let hash;
        try {
          hash = await hashBlob(blob);
        } catch {
          if (captureId !== viewState.activeCaptureId) return;
          viewState.captureStatus = "idle";
          viewState.captureError = "No se pudo procesar el audio grabado.";
          notify();
          return;
        }

        // Re-check after async hashing (e.g. Delete or consent withdrawal during hash).
        if (captureId !== viewState.activeCaptureId || !viewState.consentGranted || viewState.cardId !== cardId) {
          return;
        }

        await uploadRecording(cardId, blob, hash, resolvedMime);
      };

      recorder.start();
      notify();
    },

    stopRecording() {
      if (viewState.captureStatus !== "recording" || !viewState.mediaRecorder) return;
      viewState.captureStatus = "stopping";
      notify();
      try {
        viewState.mediaRecorder.stop();
      } catch {
        cancelActiveCapture();
      }
    },

    cancelRecording() {
      cancelActiveCapture();
    },

    async deleteRecording() {
      if (!viewState.cardId) return;
      const cardId = viewState.cardId;

      // Immediately abort any active, stopping, or hashing local capture so it cannot upload.
      cancelActiveCapture({ silent: true });

      if (viewState.demoMode) {
        const demoRec = getRecord(cardId, true);
        clearRecordSavedBlob(demoRec, "none");
        demoRec.serverError = "";
        invalidateRecordedCompare(cardId);
        notify();
        return;
      }

      const record = getRecord(cardId, false);
      const delId = ++deleteSeq;
      record.activeDeletes.add(delId);
      record.lastMutationSeq += 1;
      if (record.activeUploads.size > 0) {
        record.needsReconcile = true;
        for (const upload of record.activeUploads.values()) {
          upload.overlapped = true;
        }
      }
      record.serverError = "";
      notify();

      const res = await api.deletePronunciationRecording(cardId);
      record.activeDeletes.delete(delId);
      record.lastMutationSeq += 1;

      if (res.ok) {
        // Immediately clear playable state & URL even if a replacement POST is still pending.
        clearRecordSavedBlob(record, "none");
        record.serverError = "";
        record.cleanupStatus = "none";
        record.cleanupError = "";
        invalidateRecordedCompare(cardId);
        if (isViewingRealCard(cardId)) notify();

        if (record.needsReconcile && record.activeUploads.size === 0 && record.activeDeletes.size === 0) {
          record.needsReconcile = false;
          await reconcileWithServer(cardId);
        }
        return;
      }

      // DELETE failed (e.g. 503): record error and reconcile if overlapped with an upload.
      record.serverError = res.error || "No se pudo eliminar la grabación.";
      if (record.needsReconcile && record.activeUploads.size === 0 && record.activeDeletes.size === 0) {
        record.needsReconcile = false;
        await reconcileWithServer(cardId);
        return;
      }
      if (isViewingRealCard(cardId)) notify();
    },

    retryLoadRecording() {
      if (!viewState.cardId || viewState.demoMode) return;
      const record = getRecord(viewState.cardId, false);
      clearPostDeleteTimer(record);
      record.postDeleteRetryCount = 0;
      return restoreRecording(viewState.cardId, { force: true });
    },

    retryCleanup() {
      if (!viewState.cardId || viewState.demoMode) return;
      return runWithdrawnCleanup(viewState.cardId, { manualRetry: true });
    },

    setSpokenTranscript(value) {
      viewState.spokenTranscript = String(value ?? "");
    },

    setLearnerNotes(value) {
      viewState.learnerNotes = String(value ?? "");
    },

    async compare() {
      if (!viewState.cardId || !isPronunciationEligible(viewState.card)) return;
      if (viewState.compareLoading || viewState.captureStatus === "requesting_mic") return;

      const cardId = viewState.cardId;
      const demoMode = viewState.demoMode;
      const seq = ++viewState.compareSeq;
      const payload = {
        microphone_available: viewState.microphoneAvailable,
        spoken_transcript: viewState.spokenTranscript.trim() || null,
        learner_notes: viewState.learnerNotes.trim() || null,
      };

      viewState.compareLoading = true;
      viewState.compareError = "";
      notify();

      if (demoMode) {
        const demoCard = getDemoCard(cardId) || viewState.card;
        const demoRec = getRecord(cardId, true);
        const hasRec = demoRec.serverStatus === "saved";
        if (payload.microphone_available && !hasRec && !payload.spoken_transcript) {
          viewState.compareLoading = false;
          viewState.compareError = "Graba un intento o escribe tu transcripción para comparar.";
          notify();
          return;
        }
        viewState.compareLoading = false;
        viewState.compareResult = buildDemoComparison(demoCard, payload, hasRec);
        notify();
        return;
      }

      const res = await api.comparePronunciation(cardId, payload);
      if (seq !== viewState.compareSeq || viewState.cardId !== cardId || viewState.demoMode) {
        return;
      }
      viewState.compareLoading = false;
      const record = getRecord(cardId, false);
      if (res.ok && res.data) {
        if (res.data.recording_status === "recorded" && record.serverStatus !== "saved") {
          // Server read a clip that is being deleted or cleaned up; never show stale recorded feedback.
          viewState.compareResult = null;
          viewState.compareError = "";
        } else {
          viewState.compareResult = res.data;
          viewState.compareError = "";
        }
      } else {
        viewState.compareError = res.error || "No se pudo comparar el intento.";
      }
      notify();
    },

    destroy() {
      cancelActiveCapture({ silent: true });
      revokeReferenceAudio();
      for (const rec of cardRecords.values()) {
        clearCleanupTimer(rec);
        clearPostDeleteTimer(rec);
        revokeServerUrl(rec);
        for (const upload of rec.activeUploads.values()) {
          try {
            upload.controller.abort();
          } catch {
            // Ignore abort errors.
          }
        }
      }
      for (const rec of demoRecords.values()) {
        revokeServerUrl(rec);
      }
      cardRecords.clear();
      demoRecords.clear();
    },

    // Internal debug hook for deterministic tests.
    _debugGetRecord(cardId, demo = false) {
      return (demo ? demoRecords : cardRecords).get(String(cardId)) || null;
    },
  };
}
