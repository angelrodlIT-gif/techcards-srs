/**
 * Pronunciation & Shadowing Practice Controller for TechCards SRS.
 *
 * Manages per-card reference audio, explicit recording consent, MediaRecorder
 * capture, pre-upload SHA-256 hashing, server clip restore/delete/compare,
 * microphone-denied fallback, bfcache/navigation reconciliation, and safe
 * signature-verified cleanup of withdrawn uploads.
 */

export const PRONUNCIATION_ELIGIBLE_KINDS = new Set([
  "pronunciation",
  "vocabulary",
  "sentence",
  "interview_phrase",
  "listening",
]);

export const MAX_RECORDING_BYTES = 512 * 1024;
export const MAX_PRONUNCIATION_CHARS = 500;

export const SUPPORTED_RECORDING_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/ogg",
  "audio/mp4",
  "audio/wav",
  "audio/mpeg",
];

const DEFINITIVE_UPLOAD_REJECTION_STATUSES = new Set([400, 403, 404, 409, 413, 415, 422]);
const DEFAULT_DEFERRED_CHECK_DELAYS_MS = [120, 350, 900, 1800];
const DEFAULT_UNCERTAIN_POLL_INTERVAL_MS = 3000;

export function isPronunciationEligible(card) {
  if (!card || !card.kind) return false;
  return PRONUNCIATION_ELIGIBLE_KINDS.has(card.kind);
}

export function normalizeMediaType(rawType) {
  const base = String(rawType || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  return base || "audio/webm";
}

export function pickRecorderMimeType(MediaRecorderCtor) {
  if (!MediaRecorderCtor || typeof MediaRecorderCtor.isTypeSupported !== "function") {
    return "audio/webm";
  }
  for (const candidate of SUPPORTED_RECORDING_MIME_TYPES) {
    try {
      if (MediaRecorderCtor.isTypeSupported(candidate)) return candidate;
    } catch {
      // Ignore unsupported probe errors
    }
  }
  return "audio/webm";
}

function bytesToHex(bytes) {
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export async function computeBlobSha256(blob, cryptoObj = globalThis.crypto) {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  if (cryptoObj?.subtle && typeof cryptoObj.subtle.digest === "function") {
    const digest = await cryptoObj.subtle.digest("SHA-256", buf);
    return bytesToHex(new Uint8Array(digest));
  }
  // Deterministic fallback if SubtleCrypto is unavailable in a restricted context.
  return `raw:${bytes.length}:${bytesToHex(bytes)}`;
}

function tokenizeTerms(text) {
  const matches = String(text || "")
    .toLowerCase()
    .match(/[\p{L}\p{N}_']+/gu);
  if (!matches) return [];
  return [...new Set(matches)];
}

/**
 * Local in-memory comparison for Demo mode (mirrors app/pronunciation.py without
 * touching the server API).
 */
export function buildDemoComparison(card, payload, hasRecording) {
  const referenceText = card?.back || card?.front || "";
  const spokenText = (payload?.spoken_transcript || "").trim();
  const learnerNotes = (payload?.learner_notes || "").trim();
  const micAvailable = payload?.microphone_available !== false;

  if (micAvailable && !hasRecording && !spokenText) {
    return {
      ok: false,
      status: 409,
      data: null,
      error: "Graba un intento o escribe una transcripción para comparar.",
    };
  }

  const refTerms = tokenizeTerms(referenceText);
  const spokenTerms = tokenizeTerms(spokenText);
  const spokenSet = new Set(spokenTerms);
  const refSet = new Set(refTerms);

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
      card_id: card.card_id || card.id,
      deck_id: card.deck_id || null,
      kind: card.kind,
      reference_text: referenceText,
      card_explanation: card.explanation || null,
      has_recording: Boolean(hasRecording),
      recording_status: recordingStatus,
      matched_terms: refTerms.filter((w) => spokenSet.has(w)),
      missing_terms: spokenTerms.length > 0 ? refTerms.filter((w) => !spokenSet.has(w)) : [],
      extra_terms: spokenTerms.filter((w) => !refSet.has(w)),
      intelligibility_focus: "Listen for clear content words and natural phrase breaks.",
      pronunciation_notes: notes,
      workflow_steps: ["Listen", "Shadow", "Record or repeat aloud", "Compare and self-grade"],
      evaluation_disclaimer: "Term matching uses your transcript. Audio is for self-review.",
    },
  };
}

function createCardRecord(cardId) {
  return {
    cardId: String(cardId),
    consentGranted: false,
    shadowingActive: false,

    // Reference audio (Polly opt-in)
    refAudioLoading: false,
    refAudioUrl: "",
    refAudioError: "",
    refAudioSeq: 0,

    // Local capture lifecycle:
    // "idle" | "requesting_mic" | "recording" | "stopping" | "hashing" | "uploading"
    capturePhase: "idle",
    captureToken: 0,
    captureError: "",
    activeStream: null,
    activeRecorder: null,
    activeChunks: [],
    activeMimeType: "audio/webm",
    activeUploadAbort: null,
    activeUploadId: null,

    // Server clip state:
    // "idle" | "loading" | "none" | "saved" | "error"
    serverClipStatus: "idle",
    serverClipUrl: "",
    serverClipHash: null,
    serverClipSize: null,
    serverClipMediaType: "",
    serverClipError: "",
    hasConfirmedServerClip: false,

    // Concurrency & ordering tracking
    restoreSeq: 0,
    mutationEpoch: 0,
    lastDeleteCompletedEpoch: 0,
    lastUploadCompletedEpoch: 0,
    nextUploadId: 1,
    nextDeleteId: 1,
    pendingUploads: new Map(), // uploadId -> UploadOp
    pendingDeletes: new Map(), // deleteId -> DeleteOp
    needsReconcile: false,

    // Withdrawn-upload verification & cleanup state (persists across Demo mode & reopens)
    withdrawnTakes: new Map(), // uploadId -> WithdrawnOp
    withdrawnHashes: new Set(), // hashes of withdrawn takes that must NEVER be shown as saved
    cleanupStatus: "none", // "none" | "verifying" | "failed"
    cleanupError: "",

    // Microphone fallback & comparison state
    microphoneAvailable: true,
    microphoneDenied: false,
    transcript: "",
    learnerNotes: "",
    compareLoading: false,
    compareSeq: 0,
    compareAbort: null,
    compareResult: null,
    compareError: "",
  };
}

export function createPronunciationController(options = {}) {
  const {
    api,
    onChange = () => {},
    getDemoCard = () => null,
    mediaDevices = typeof navigator !== "undefined" ? navigator.mediaDevices : null,
    MediaRecorderCtor = typeof globalThis !== "undefined" ? globalThis.MediaRecorder : null,
    cryptoObj = typeof globalThis !== "undefined" ? globalThis.crypto : null,
    createObjectURL = (blob) => URL.createObjectURL(blob),
    revokeObjectURL = (url) => URL.revokeObjectURL(url),
    setTimeoutFn = (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeoutFn = (id) => globalThis.clearTimeout(id),
    deferredCheckDelaysMs = DEFAULT_DEFERRED_CHECK_DELAYS_MS,
    uncertainPollIntervalMs = DEFAULT_UNCERTAIN_POLL_INTERVAL_MS,
  } = options;

  // Real-mode per-card records persist across navigation, bfcache, and Demo mode toggles.
  const realRecords = new Map();
  // Demo-mode records are ephemeral and strictly in-memory.
  const demoRecords = new Map();

  let demoMode = false;
  let activeCard = null;

  function notify() {
    onChange();
  }

  function getStore(isDemo = demoMode) {
    return isDemo ? demoRecords : realRecords;
  }

  function getOrCreateRecord(cardId, isDemo = demoMode) {
    const key = String(cardId);
    const store = getStore(isDemo);
    let rec = store.get(key);
    if (!rec) {
      rec = createCardRecord(key);
      store.set(key, rec);
    }
    return rec;
  }

  function getActiveRecord() {
    if (!activeCard || !isPronunciationEligible(activeCard)) return null;
    return getOrCreateRecord(activeCard.card_id, demoMode);
  }

  function safeRevoke(url) {
    if (!url) return;
    try {
      revokeObjectURL(url);
    } catch {
      // Ignore revoke errors
    }
  }

  function stopStreamTracks(stream) {
    if (!stream || typeof stream.getTracks !== "function") return;
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore track stop errors
      }
    }
  }

  function detachAndStopRecorder(recorder) {
    if (!recorder) return;
    try {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      recorder.onerror = null;
    } catch {
      // Ignore property assignment errors on custom mocks
    }
    try {
      if (recorder.state && recorder.state !== "inactive" && typeof recorder.stop === "function") {
        recorder.stop();
      }
    } catch {
      // Ignore recorder stop errors
    }
  }

  /**
   * Immediately aborts any local capture phase (requesting_mic, recording,
   * stopping, hashing) by bumping captureToken and tearing down media handles.
   * Does NOT abort an already-dispatched network upload (handled separately by
   * consent withdrawal).
   */
  function abortLocalCapture(record) {
    record.captureToken += 1;
    const rec = record.activeRecorder;
    const stream = record.activeStream;
    record.activeRecorder = null;
    record.activeStream = null;
    record.activeChunks = [];
    detachAndStopRecorder(rec);
    stopStreamTracks(stream);
    if (
      record.capturePhase === "requesting_mic" ||
      record.capturePhase === "recording" ||
      record.capturePhase === "stopping" ||
      record.capturePhase === "hashing"
    ) {
      record.capturePhase = "idle";
    }
  }

  function clearServerClipDisplay(record) {
    if (record.serverClipUrl) {
      safeRevoke(record.serverClipUrl);
      record.serverClipUrl = "";
    }
    record.serverClipStatus = "none";
    record.serverClipHash = null;
    record.serverClipSize = null;
    record.serverClipMediaType = "";
    record.hasConfirmedServerClip = false;
  }

  function setServerClipDisplay(record, blob, hash, mediaType) {
    if (record.serverClipUrl) {
      safeRevoke(record.serverClipUrl);
    }
    record.serverClipUrl = createObjectURL(blob);
    record.serverClipStatus = "saved";
    record.serverClipHash = hash;
    record.serverClipSize = blob?.size ?? null;
    record.serverClipMediaType = normalizeMediaType(mediaType || blob?.type);
    record.serverClipError = "";
    record.hasConfirmedServerClip = true;
  }

  function updateCleanupSummary(record) {
    let anyVerifying = false;
    let anyFailed = false;
    let lastErr = "";
    for (const w of record.withdrawnTakes.values()) {
      if (
        w.status === "verifying" ||
        w.status === "pending" ||
        (w.inFlight && w.status !== "watching")
      ) {
        anyVerifying = true;
      } else if (w.status === "failed") {
        anyFailed = true;
        if (w.error) lastErr = w.error;
      }
    }
    if (anyVerifying) {
      record.cleanupStatus = "verifying";
      record.cleanupError = anyFailed ? lastErr : "";
    } else if (anyFailed) {
      record.cleanupStatus = "failed";
      record.cleanupError = lastErr || "No se pudo completar la limpieza de la grabación retirada.";
    } else {
      record.cleanupStatus = "none";
      record.cleanupError = "";
    }
  }

  function clearWithdrawnTimer(withdrawn) {
    if (withdrawn.deferredTimerId !== null && withdrawn.deferredTimerId !== undefined) {
      clearTimeoutFn(withdrawn.deferredTimerId);
      withdrawn.deferredTimerId = null;
    }
  }

  function pauseWatchingTimers(record) {
    if (!record) return;
    for (const w of record.withdrawnTakes.values()) {
      if (w.status === "watching") {
        clearWithdrawnTimer(w);
      }
    }
  }

  function scheduleNextDeferredCheck(record, withdrawn) {
    clearWithdrawnTimer(withdrawn);
    const delayIdx = deferredCheckDelaysMs.length - withdrawn.deferredChecksRemaining;
    const delay =
      deferredCheckDelaysMs[Math.max(0, Math.min(delayIdx, deferredCheckDelaysMs.length - 1))] ??
      200;
    withdrawn.deferredChecksRemaining -= 1;
    withdrawn.status = "verifying";
    updateCleanupSummary(record);
    notify();

    withdrawn.deferredTimerId = setTimeoutFn(() => {
      withdrawn.deferredTimerId = null;
      if (!record.withdrawnTakes.has(withdrawn.uploadId)) return;
      void runWithdrawnVerificationPass(record, withdrawn, { isManualRetry: false });
    }, delay);
  }

  function scheduleUncertainWatchCheck(record, withdrawn) {
    clearWithdrawnTimer(withdrawn);
    withdrawn.abortUncertain = true;
    withdrawn.status = "watching";
    updateCleanupSummary(record);
    notify();

    // Keep resilient periodic re-verification running while the learner stays on
    // this card in real mode; if they leave the card, activateCard / handlePageShow
    // will immediately re-verify when they return.
    if (demoMode || !activeCard || String(activeCard.card_id) !== record.cardId) {
      return;
    }

    withdrawn.deferredTimerId = setTimeoutFn(() => {
      withdrawn.deferredTimerId = null;
      if (!record.withdrawnTakes.has(withdrawn.uploadId)) return;
      if (demoMode || !activeCard || String(activeCard.card_id) !== record.cardId) return;
      void runWithdrawnVerificationPass(record, withdrawn, { isManualRetry: false });
    }, uncertainPollIntervalMs);
  }

  /**
   * Safe signature-verified cleanup for a withdrawn upload.
   *
   * NEVER sends a blind DELETE! Always fetches GET first, hashes the returned
   * bytes, and ONLY sends a conditional DELETE (If-Match: <hash>) when the
   * server clip matches a withdrawn hash.
   */
  async function runWithdrawnVerificationPass(record, withdrawn, { isManualRetry = false } = {}) {
    if (!record.withdrawnTakes.has(withdrawn.uploadId)) return;
    if (withdrawn.inFlight) {
      withdrawn.rerunRequested = true;
      return;
    }

    const isBackgroundWatch = withdrawn.status === "watching" && !isManualRetry;
    const startEpoch = record.mutationEpoch;
    clearWithdrawnTimer(withdrawn);
    withdrawn.inFlight = true;
    if (!isBackgroundWatch) {
      withdrawn.status = "verifying";
      updateCleanupSummary(record);
      notify();
    }

    let reconcileAfter412 = false;
    try {
      const getRes = await api.getPronunciationRecording(record.cardId);

      if (getRes.ok && getRes.blob) {
        const serverHash = await computeBlobSha256(getRes.blob, cryptoObj);
        const matchesWithdrawn =
          serverHash === withdrawn.hash || record.withdrawnHashes.has(serverHash);

        if (matchesWithdrawn) {
          // Confirmed withdrawn clip on server: never display it as saved; delete it
          // atomically using If-Match so a concurrent consented take C cannot be deleted.
          withdrawn.status = "verifying";
          updateCleanupSummary(record);
          clearServerClipDisplay(record);
          notify();

          const delRes = await api.deletePronunciationRecording(record.cardId, {
            ifMatch: serverHash,
          });
          if (delRes.ok) {
            record.mutationEpoch += 1;
            record.lastDeleteCompletedEpoch = record.mutationEpoch;
            clearServerClipDisplay(record);
            clearWithdrawnTimer(withdrawn);
            withdrawn.status = "resolved";
            record.withdrawnTakes.delete(withdrawn.uploadId);
          } else if (delRes.status === 412) {
            // Another consented take (e.g. from another tab) replaced or removed
            // the withdrawn clip before DELETE executed. Preserve it via GET.
            clearWithdrawnTimer(withdrawn);
            withdrawn.status = "resolved";
            record.withdrawnTakes.delete(withdrawn.uploadId);
            reconcileAfter412 = true;
          } else {
            withdrawn.status = "failed";
            withdrawn.error =
              delRes.error || "No se pudo eliminar la grabación retirada del servidor.";
            clearServerClipDisplay(record);
          }
        } else {
          // Server clip does NOT match any withdrawn hash (e.g. previously saved take A).
          // NEVER delete take A! Restore/preserve take A in the UI unless a newer
          // DELETE or POST already superseded this verification GET.
          if (
            record.pendingDeletes.size === 0 &&
            record.lastDeleteCompletedEpoch <= startEpoch &&
            record.lastUploadCompletedEpoch <= startEpoch
          ) {
            setServerClipDisplay(record, getRes.blob, serverHash, getRes.mediaType);
          }

          if (withdrawn.aborted && !isManualRetry) {
            // Aborted upload could still commit late on the server; keep verifying.
            withdrawn.inFlight = false;
            if (withdrawn.deferredChecksRemaining > 0) {
              scheduleNextDeferredCheck(record, withdrawn);
            } else {
              scheduleUncertainWatchCheck(record, withdrawn);
            }
            return;
          }

          // Not aborted (or manual retry confirmed A): resolve this withdrawn op.
          // Keep withdrawn.hash in record.withdrawnHashes so any even-later commit
          // is still caught on reopen/reconcile.
          clearWithdrawnTimer(withdrawn);
          withdrawn.status = "resolved";
          record.withdrawnTakes.delete(withdrawn.uploadId);
        }
      } else if (getRes.status === 404) {
        if (
          record.pendingUploads.size === 0 &&
          record.lastUploadCompletedEpoch <= startEpoch
        ) {
          clearServerClipDisplay(record);
        }
        if (withdrawn.aborted && !isManualRetry) {
          // Early 404 or early DELETE 204 before a late-committing aborted POST.
          withdrawn.inFlight = false;
          if (withdrawn.deferredChecksRemaining > 0) {
            scheduleNextDeferredCheck(record, withdrawn);
          } else {
            scheduleUncertainWatchCheck(record, withdrawn);
          }
          return;
        }
        clearWithdrawnTimer(withdrawn);
        withdrawn.status = "resolved";
        record.withdrawnTakes.delete(withdrawn.uploadId);
      } else {
        // Transient GET failure (e.g. 503 or network error): NEVER send blind DELETE!
        if (isBackgroundWatch) {
          withdrawn.inFlight = false;
          scheduleUncertainWatchCheck(record, withdrawn);
          return;
        }

        withdrawn.sawTransientError = true;
        withdrawn.error =
          getRes.error || "No se pudo verificar el estado de la grabación retirada.";

        if (!isManualRetry && withdrawn.deferredChecksRemaining > 0) {
          withdrawn.inFlight = false;
          scheduleNextDeferredCheck(record, withdrawn);
          return;
        }
        withdrawn.status = "failed";
      }
    } finally {
      withdrawn.inFlight = false;
      updateCleanupSummary(record);
      notify();
    }

    if (reconcileAfter412) {
      await restoreRecording(record.cardId, { isDemo: false });
      return;
    }

    if (withdrawn.rerunRequested && record.withdrawnTakes.has(withdrawn.uploadId)) {
      withdrawn.rerunRequested = false;
      void runWithdrawnVerificationPass(record, withdrawn, { isManualRetry: false });
    }
  }

  /**
   * Called when restoreRecording encounters a clip whose hash is in
   * record.withdrawnHashes (e.g. a late commit discovered on reopen/pageshow).
   */
  async function cleanupDiscoveredWithdrawnClip(record, hash) {
    clearServerClipDisplay(record);
    const syntheticId = `discovered:${hash}`;
    let withdrawn = record.withdrawnTakes.get(syntheticId);
    if (!withdrawn) {
      withdrawn = {
        uploadId: syntheticId,
        hash,
        settled: true,
        aborted: false,
        abortUncertain: false,
        committed: true,
        status: "verifying",
        error: "",
        inFlight: false,
        rerunRequested: false,
        deferredChecksRemaining: 0,
        deferredTimerId: null,
        sawTransientError: false,
      };
      record.withdrawnTakes.set(syntheticId, withdrawn);
    }
    updateCleanupSummary(record);
    notify();

    const delRes = await api.deletePronunciationRecording(record.cardId, {
      ifMatch: hash,
    });
    let reconcileAfter412 = false;
    if (delRes.ok) {
      record.mutationEpoch += 1;
      record.lastDeleteCompletedEpoch = record.mutationEpoch;
      clearServerClipDisplay(record);
      withdrawn.status = "resolved";
      record.withdrawnTakes.delete(syntheticId);
    } else if (delRes.status === 412) {
      withdrawn.status = "resolved";
      record.withdrawnTakes.delete(syntheticId);
      reconcileAfter412 = true;
    } else {
      withdrawn.status = "failed";
      withdrawn.error = delRes.error || "No se pudo eliminar la grabación retirada.";
      clearServerClipDisplay(record);
    }
    updateCleanupSummary(record);
    notify();
    if (reconcileAfter412) {
      await restoreRecording(record.cardId, { isDemo: false });
    }
  }

  async function restoreRecording(cardId, { isDemo = demoMode } = {}) {
    if (isDemo) return;
    const record = getOrCreateRecord(cardId, false);
    const seq = ++record.restoreSeq;
    const startEpoch = record.mutationEpoch;

    if (record.serverClipStatus === "idle" || record.serverClipStatus === "error") {
      record.serverClipStatus = "loading";
      record.serverClipError = "";
      notify();
    }

    const res = await api.getPronunciationRecording(record.cardId);
    if (seq !== record.restoreSeq || res.aborted) return;

    // A DELETE 204 or POST 201 completed after this GET started: never overwrite
    // the newer mutation's state with a stale GET response.
    if (
      record.lastDeleteCompletedEpoch > startEpoch ||
      record.lastUploadCompletedEpoch > startEpoch
    ) {
      return;
    }

    if (res.ok && res.blob) {
      const hash = await computeBlobSha256(res.blob, cryptoObj);
      if (
        seq !== record.restoreSeq ||
        record.lastDeleteCompletedEpoch > startEpoch ||
        record.lastUploadCompletedEpoch > startEpoch
      ) {
        return;
      }

      if (record.withdrawnHashes.has(hash)) {
        await cleanupDiscoveredWithdrawnClip(record, hash);
        return;
      }

      setServerClipDisplay(record, res.blob, hash, res.mediaType);
      notify();
      return;
    }

    if (res.status === 404) {
      // A POST 201 completed after this GET started: do not overwrite the new clip with none.
      if (record.lastUploadCompletedEpoch > startEpoch) {
        return;
      }
      clearServerClipDisplay(record);
      record.serverClipError = "";
      notify();
      return;
    }

    // Transient GET error (e.g. 503 or network failure)
    if (
      record.lastUploadCompletedEpoch > startEpoch ||
      record.lastDeleteCompletedEpoch > startEpoch
    ) {
      return;
    }
    if (record.serverClipStatus !== "saved") {
      record.serverClipStatus = "error";
    }
    record.serverClipError = res.error || "No se pudo recuperar la grabación guardada.";
    notify();
  }

  function maybeReconcileAfterMutations(record) {
    if (
      record.needsReconcile &&
      record.pendingUploads.size === 0 &&
      record.pendingDeletes.size === 0
    ) {
      record.needsReconcile = false;
      void restoreRecording(record.cardId, { isDemo: false });
    }
  }

  function invalidateInFlightCompare(record) {
    record.compareSeq += 1;
    if (record.compareAbort) {
      try {
        record.compareAbort.abort();
      } catch {
        // Ignore abort errors
      }
      record.compareAbort = null;
    }
    record.compareLoading = false;
  }

  function switchToMicrophoneFallback(record, message) {
    record.microphoneAvailable = false;
    record.microphoneDenied = true;
    record.captureError =
      message ||
      "Permiso de micrófono denegado o no disponible. Usa el modo alternativo con transcripción.";
    // Invalidate any in-flight comparison so stale recorded-mode feedback never renders.
    invalidateInFlightCompare(record);
    if (record.compareResult && record.compareResult.recording_status === "recorded") {
      record.compareResult = null;
    }
  }

  async function finalizeAndUploadBlob(record, blob, mediaType, token, isDemo) {
    if (token !== record.captureToken || !record.consentGranted) {
      return;
    }

    if (!blob || blob.size === 0) {
      record.capturePhase = "idle";
      record.captureError = "La grabación está vacía. Intenta hablar más cerca del micrófono.";
      notify();
      return;
    }

    if (blob.size > MAX_RECORDING_BYTES) {
      record.capturePhase = "idle";
      record.captureError = "La grabación supera el límite de 512 KiB. Graba una frase más corta.";
      notify();
      return;
    }

    const normalizedType = normalizeMediaType(mediaType || blob.type);

    if (isDemo) {
      const hash = await computeBlobSha256(blob, cryptoObj);
      if (token !== record.captureToken || !record.consentGranted) return;
      record.capturePhase = "idle";
      record.captureError = "";
      setServerClipDisplay(record, blob, hash, normalizedType);
      notify();
      return;
    }

    // Hash the blob BEFORE sending POST so we have its exact signature if
    // consent is withdrawn mid-upload (#144, #146).
    record.capturePhase = "hashing";
    record.captureError = "";
    notify();

    let hash;
    try {
      hash = await computeBlobSha256(blob, cryptoObj);
    } catch {
      if (token !== record.captureToken) return;
      record.capturePhase = "idle";
      record.captureError = "No se pudo preparar el audio para subirlo.";
      notify();
      return;
    }

    // Re-check guard after async hashing (Delete, Cancel, Consent Withdrawal, or new take).
    if (token !== record.captureToken || !record.consentGranted) {
      return;
    }

    const uploadId = record.nextUploadId++;
    const abortController = new AbortController();
    const overlappedWithDelete = record.pendingDeletes.size > 0;
    if (overlappedWithDelete) {
      for (const delOp of record.pendingDeletes.values()) {
        delOp.overlappedWithUpload = true;
      }
    }

    const uploadOp = {
      uploadId,
      blob,
      hash,
      mediaType: normalizedType,
      abortController,
      withdrawn: false,
      overlappedWithDelete,
    };

    record.mutationEpoch += 1;
    record.pendingUploads.set(uploadId, uploadOp);
    record.activeUploadAbort = abortController;
    record.activeUploadId = uploadId;
    record.capturePhase = "uploading";
    notify();

    const res = await api.uploadPronunciationRecording(record.cardId, blob, {
      mediaType: normalizedType,
      signal: abortController.signal,
    });

    record.pendingUploads.delete(uploadId);
    if (record.activeUploadId === uploadId) {
      record.activeUploadId = null;
      record.activeUploadAbort = null;
      if (record.capturePhase === "uploading") {
        record.capturePhase = "idle";
      }
    }

    if (uploadOp.withdrawn) {
      const withdrawn = record.withdrawnTakes.get(uploadId);
      if (!withdrawn) {
        updateCleanupSummary(record);
        notify();
        return;
      }

      withdrawn.settled = true;

      if (DEFINITIVE_UPLOAD_REJECTION_STATUSES.has(res.status)) {
        // Server definitively rejected the withdrawn upload; nothing to clean up.
        clearWithdrawnTimer(withdrawn);
        withdrawn.status = "resolved";
        record.withdrawnTakes.delete(uploadId);
        const hashStillWithdrawn = [...record.withdrawnTakes.values()].some(
          (w) => w.hash === withdrawn.hash
        );
        if (!hashStillWithdrawn) {
          record.withdrawnHashes.delete(withdrawn.hash);
        }
        updateCleanupSummary(record);
        notify();
        return;
      }

      if (res.ok) {
        withdrawn.committed = true;
        withdrawn.aborted = false;
      } else {
        // AbortError, network error (0), or 5xx: server may have committed or may still commit.
        withdrawn.aborted = true;
      }

      void runWithdrawnVerificationPass(record, withdrawn, { isManualRetry: false });
      return;
    }

    // Non-withdrawn upload completion
    if (res.ok) {
      record.mutationEpoch += 1;
      record.lastUploadCompletedEpoch = record.mutationEpoch;
      record.captureError = "";
      // User intentionally uploaded this clip with consent on.
      record.withdrawnHashes.delete(hash);
      for (const [wId, w] of record.withdrawnTakes.entries()) {
        if (w.abortUncertain && w.status === "watching") {
          clearWithdrawnTimer(w);
          w.status = "resolved";
          record.withdrawnTakes.delete(wId);
        }
      }
      updateCleanupSummary(record);

      if (record.pendingDeletes.size > 0) {
        record.needsReconcile = true;
        notify();
        return;
      }

      if (uploadOp.overlappedWithDelete) {
        // Reconcile against authoritative server state when POST overlapped with DELETE.
        record.needsReconcile = true;
        notify();
        maybeReconcileAfterMutations(record);
        return;
      }

      setServerClipDisplay(record, blob, hash, res.data?.media_type || normalizedType);
      notify();
      return;
    }

    // Non-withdrawn upload failed (e.g., 503, 409, 413, 415, 422, network error).
    // Preserve any previously saved clip (take A) instead of resetting to "none"!
    record.captureError = res.error || "No se pudo guardar la grabación.";
    if (uploadOp.overlappedWithDelete) {
      record.needsReconcile = true;
      notify();
      maybeReconcileAfterMutations(record);
      return;
    }
    notify();
  }

  /* ========================================================================
     Public Controller API
     ======================================================================== */

  const controller = {
    activateCard(card) {
      // Tear down any active local capture on the previous card (network uploads keep running!).
      const prev = getActiveRecord();
      if (prev && (!card || String(card.card_id) !== prev.cardId)) {
        abortLocalCapture(prev);
        invalidateInFlightCompare(prev);
        pauseWatchingTimers(prev);
      }

      activeCard = card && isPronunciationEligible(card) ? card : null;
      if (!activeCard) {
        notify();
        return;
      }

      const record = getOrCreateRecord(activeCard.card_id, demoMode);
      notify();

      if (!demoMode) {
        // Re-verify any failed/pending withdrawn cleanup or restore server clip on open/reopen.
        let triggeredVerification = false;
        if (record.withdrawnTakes.size > 0) {
          for (const withdrawn of record.withdrawnTakes.values()) {
            if (withdrawn.settled && !withdrawn.inFlight && withdrawn.status !== "verifying") {
              triggeredVerification = true;
              void runWithdrawnVerificationPass(record, withdrawn, { isManualRetry: false });
            }
          }
        }
        if (!triggeredVerification) {
          void restoreRecording(activeCard.card_id, { isDemo: false });
        }
      }
    },

    deactivateCard() {
      const prev = getActiveRecord();
      if (prev) {
        abortLocalCapture(prev);
        invalidateInFlightCompare(prev);
        pauseWatchingTimers(prev);
      }
      activeCard = null;
      notify();
    },

    setDemoMode(enabled) {
      const next = Boolean(enabled);
      if (next === demoMode) return;
      const prev = getActiveRecord();
      if (prev) {
        abortLocalCapture(prev);
        invalidateInFlightCompare(prev);
        pauseWatchingTimers(prev);
      }
      if (!next) {
        // Leaving Demo mode: clear ephemeral demo blob URLs, but NEVER clear realRecords!
        for (const rec of demoRecords.values()) {
          safeRevoke(rec.serverClipUrl);
          safeRevoke(rec.refAudioUrl);
        }
        demoRecords.clear();
      }
      demoMode = next;
      activeCard = null;
      notify();
    },

    resetDemoState() {
      for (const rec of demoRecords.values()) {
        abortLocalCapture(rec);
        safeRevoke(rec.serverClipUrl);
        safeRevoke(rec.refAudioUrl);
      }
      demoRecords.clear();
      if (demoMode) {
        activeCard = null;
      }
      notify();
    },

    handlePageHide() {
      const rec = getActiveRecord();
      if (rec) {
        abortLocalCapture(rec);
        notify();
      }
    },

    handlePageShow() {
      if (demoMode || !activeCard) return;
      const record = getOrCreateRecord(activeCard.card_id, false);
      let triggeredVerification = false;
      if (record.withdrawnTakes.size > 0) {
        for (const withdrawn of record.withdrawnTakes.values()) {
          if (withdrawn.settled && !withdrawn.inFlight) {
            triggeredVerification = true;
            void runWithdrawnVerificationPass(record, withdrawn, { isManualRetry: false });
          }
        }
      }
      if (!triggeredVerification) {
        void restoreRecording(activeCard.card_id, { isDemo: false });
      }
    },

    getViewState(card = activeCard) {
      if (!card || !isPronunciationEligible(card)) return null;
      const rec = getOrCreateRecord(card.card_id, demoMode);
      const isBusyCapture =
        rec.capturePhase === "requesting_mic" ||
        rec.capturePhase === "stopping" ||
        rec.capturePhase === "hashing" ||
        rec.capturePhase === "uploading";
      const deleteInFlight = rec.pendingDeletes.size > 0;
      const hasSavedClip = rec.serverClipStatus === "saved" && Boolean(rec.serverClipUrl);

      return {
        cardId: rec.cardId,
        demoMode,
        consentGranted: rec.consentGranted,
        shadowingActive: rec.shadowingActive,
        refAudioLoading: rec.refAudioLoading,
        refAudioUrl: rec.refAudioUrl,
        refAudioError: rec.refAudioError,
        capturePhase: rec.capturePhase,
        captureError: rec.captureError,
        serverClipStatus: rec.serverClipStatus,
        serverClipUrl: rec.serverClipUrl,
        serverClipHash: rec.serverClipHash,
        serverClipSize: rec.serverClipSize,
        serverClipMediaType: rec.serverClipMediaType,
        serverClipError: rec.serverClipError,
        hasSavedClip,
        deleteInFlight,
        cleanupStatus: rec.cleanupStatus,
        cleanupError: rec.cleanupError,
        microphoneAvailable: rec.microphoneAvailable,
        microphoneDenied: rec.microphoneDenied,
        transcript: rec.transcript,
        learnerNotes: rec.learnerNotes,
        compareLoading: rec.compareLoading,
        compareResult: rec.compareResult,
        compareError: rec.compareError,
        canRecord:
          rec.consentGranted &&
          rec.microphoneAvailable &&
          rec.capturePhase === "idle" &&
          rec.cleanupStatus !== "verifying",
        canCompare: !rec.compareLoading && !isBusyCapture,
      };
    },

    getRecordForTesting(cardId, { isDemo = false } = {}) {
      return getStore(isDemo).get(String(cardId)) || null;
    },

    toggleShadowing() {
      const rec = getActiveRecord();
      if (!rec) return;
      rec.shadowingActive = !rec.shadowingActive;
      notify();
    },

    setTranscript(value) {
      const rec = getActiveRecord();
      if (!rec) return;
      rec.transcript = String(value ?? "");
    },

    setLearnerNotes(value) {
      const rec = getActiveRecord();
      if (!rec) return;
      rec.learnerNotes = String(value ?? "");
    },

    async loadReferenceAudio() {
      const rec = getActiveRecord();
      if (!rec || rec.refAudioLoading) return;
      if (demoMode) {
        rec.refAudioError =
          "Audio de referencia Polly deshabilitado en Datos demo. Usa el texto de referencia para practicar shadowing.";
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
        safeRevoke(rec.refAudioUrl);
        rec.refAudioUrl = createObjectURL(res.blob);
      } else if (res.status === 503) {
        rec.refAudioError =
          "Audio Polly no disponible en este servidor. Revela la tarjeta para practicar con el texto.";
      } else {
        rec.refAudioError = res.error || "No se pudo sintetizar el audio de referencia.";
      }
      notify();
    },

    setConsent(granted) {
      const rec = getActiveRecord();
      if (!rec) return;
      const next = Boolean(granted);
      rec.consentGranted = next;

      if (!next) {
        // Withdrawing consent MUST immediately tear down any local capture
        // (including requesting_mic, recording, stopping, hashing) and abort
        // any in-flight upload while scheduling safe signature-verified cleanup.
        abortLocalCapture(rec);

        if (rec.activeUploadId !== null) {
          const uploadId = rec.activeUploadId;
          const uploadOp = rec.pendingUploads.get(uploadId);
          const abortCtrl = rec.activeUploadAbort;
          rec.activeUploadId = null;
          rec.activeUploadAbort = null;
          if (rec.capturePhase === "uploading") {
            rec.capturePhase = "idle";
          }

          if (uploadOp && !demoMode) {
            uploadOp.withdrawn = true;
            rec.withdrawnHashes.add(uploadOp.hash);
            rec.withdrawnTakes.set(uploadId, {
              uploadId,
              hash: uploadOp.hash,
              settled: false,
              aborted: false,
              abortUncertain: false,
              committed: false,
              status: "verifying",
              error: "",
              inFlight: false,
              rerunRequested: false,
              deferredChecksRemaining: deferredCheckDelaysMs.length,
              deferredTimerId: null,
              sawTransientError: false,
            });
            updateCleanupSummary(rec);
          }

          if (abortCtrl) {
            try {
              abortCtrl.abort();
            } catch {
              // Ignore abort errors
            }
          }
        }
      }
      notify();
    },

    retryMicrophone() {
      const rec = getActiveRecord();
      if (!rec) return;
      rec.microphoneAvailable = true;
      rec.microphoneDenied = false;
      rec.captureError = "";
      notify();
    },

    async startRecording() {
      const rec = getActiveRecord();
      if (!rec) return;
      if (!rec.consentGranted) {
        rec.captureError = "Activa primero el consentimiento explícito para grabar.";
        notify();
        return;
      }
      if (rec.capturePhase !== "idle") return;

      const isDemo = demoMode;
      const token = ++rec.captureToken;
      rec.captureError = "";

      if (!mediaDevices || typeof mediaDevices.getUserMedia !== "function" || !MediaRecorderCtor) {
        switchToMicrophoneFallback(
          rec,
          "Tu navegador no soporta grabación de micrófono aquí. Usa el modo alternativo con transcripción."
        );
        notify();
        return;
      }

      rec.capturePhase = "requesting_mic";
      notify();

      let stream;
      try {
        stream = await mediaDevices.getUserMedia({ audio: true });
      } catch (err) {
        if (token !== rec.captureToken) return;
        rec.capturePhase = "idle";
        const detail =
          err?.name === "NotAllowedError" || err?.name === "PermissionDeniedError"
            ? "Permiso de micrófono denegado. Cambiado automáticamente a modo alternativo sin micrófono."
            : "No se pudo acceder al micrófono. Cambiado automáticamente a modo alternativo.";
        switchToMicrophoneFallback(rec, detail);
        notify();
        return;
      }

      // Guard if cancelled, consent withdrawn, card changed, or new take started while awaiting mic.
      if (token !== rec.captureToken || !rec.consentGranted || demoMode !== isDemo) {
        stopStreamTracks(stream);
        return;
      }

      const mimeType = pickRecorderMimeType(MediaRecorderCtor);
      let recorder;
      try {
        recorder = new MediaRecorderCtor(stream, mimeType ? { mimeType } : undefined);
      } catch {
        try {
          recorder = new MediaRecorderCtor(stream);
        } catch {
          stopStreamTracks(stream);
          rec.capturePhase = "idle";
          switchToMicrophoneFallback(
            rec,
            "No se pudo inicializar el grabador de audio. Usa el modo alternativo con transcripción."
          );
          notify();
          return;
        }
      }

      const chunks = [];
      rec.activeStream = stream;
      rec.activeRecorder = recorder;
      rec.activeChunks = chunks;
      rec.activeMimeType = normalizeMediaType(recorder.mimeType || mimeType);
      rec.capturePhase = "recording";
      rec.microphoneAvailable = true;
      rec.microphoneDenied = false;

      recorder.ondataavailable = (event) => {
        if (token !== rec.captureToken) return;
        if (event?.data && event.data.size > 0) {
          chunks.push(event.data);
        }
      };

      recorder.onerror = () => {
        if (token !== rec.captureToken) return;
        abortLocalCapture(rec);
        rec.captureError = "Error durante la grabación de audio. Intenta de nuevo.";
        notify();
      };

      recorder.onstop = () => {
        // Strict token & consent guard: late stop events from canceled/deleted/withdrawn
        // takes are ALWAYS ignored and never touch a newer take's state (#140, #142).
        if (token !== rec.captureToken || !rec.consentGranted) {
          stopStreamTracks(stream);
          return;
        }
        rec.activeRecorder = null;
        rec.activeStream = null;
        stopStreamTracks(stream);
        const finalType = normalizeMediaType(recorder.mimeType || rec.activeMimeType);
        const blob = new Blob(chunks, { type: finalType });
        rec.activeChunks = [];
        void finalizeAndUploadBlob(rec, blob, finalType, token, isDemo);
      };

      try {
        recorder.start();
      } catch {
        abortLocalCapture(rec);
        rec.captureError = "No se pudo iniciar la grabación de audio.";
      }
      notify();
    },

    stopRecording() {
      const rec = getActiveRecord();
      if (!rec || rec.capturePhase !== "recording" || !rec.activeRecorder) return;
      rec.capturePhase = "stopping";
      notify();
      try {
        rec.activeRecorder.stop();
      } catch {
        abortLocalCapture(rec);
        rec.captureError = "No se pudo detener la grabación correctamente.";
        notify();
      }
    },

    cancelCapture() {
      const rec = getActiveRecord();
      if (!rec) return;
      if (rec.capturePhase === "uploading" && rec.activeUploadAbort) {
        // Canceling an active upload is treated identically to withdrawing that upload
        // so we never leave an orphaned unwanted take on the server.
        const uploadId = rec.activeUploadId;
        const uploadOp = rec.pendingUploads.get(uploadId);
        const abortCtrl = rec.activeUploadAbort;
        rec.activeUploadId = null;
        rec.activeUploadAbort = null;
        rec.capturePhase = "idle";
        if (uploadOp && !demoMode) {
          uploadOp.withdrawn = true;
          rec.withdrawnHashes.add(uploadOp.hash);
          rec.withdrawnTakes.set(uploadId, {
            uploadId,
            hash: uploadOp.hash,
            settled: false,
            aborted: false,
            abortUncertain: false,
            committed: false,
            status: "verifying",
            error: "",
            inFlight: false,
            rerunRequested: false,
            deferredChecksRemaining: deferredCheckDelaysMs.length,
            deferredTimerId: null,
            sawTransientError: false,
          });
          updateCleanupSummary(rec);
        }
        try {
          abortCtrl.abort();
        } catch {
          // Ignore abort errors
        }
        notify();
        return;
      }

      abortLocalCapture(rec);
      rec.captureError = "";
      notify();
    },

    async restoreCurrentRecording() {
      const rec = getActiveRecord();
      if (!rec || demoMode) return;
      await restoreRecording(rec.cardId, { isDemo: false });
    },

    async deleteRecording() {
      const rec = getActiveRecord();
      if (!rec) return;

      // Deleting immediately aborts any in-progress local capture (including
      // stopping & hashing phases) and invalidates any in-flight Compare so
      // stale recorded-mode feedback or callbacks can never surface (#142, #146).
      abortLocalCapture(rec);
      invalidateInFlightCompare(rec);

      if (demoMode) {
        clearServerClipDisplay(rec);
        if (rec.compareResult && rec.compareResult.recording_status === "recorded") {
          rec.compareResult = null;
        }
        rec.serverClipError = "";
        notify();
        return;
      }

      const deleteId = rec.nextDeleteId++;
      const overlappedWithUpload = rec.pendingUploads.size > 0;
      if (overlappedWithUpload) {
        for (const uploadOp of rec.pendingUploads.values()) {
          uploadOp.overlappedWithDelete = true;
        }
      }

      const deleteOp = { deleteId, overlappedWithUpload };
      rec.mutationEpoch += 1;
      rec.pendingDeletes.set(deleteId, deleteOp);
      rec.serverClipError = "";
      notify();

      const res = await api.deletePronunciationRecording(rec.cardId);
      rec.pendingDeletes.delete(deleteId);

      if (res.ok) {
        rec.mutationEpoch += 1;
        rec.lastDeleteCompletedEpoch = rec.mutationEpoch;
        // Invalidate any Compare started before or during DELETE 204 and clear
        // stale recorded-mode comparison results.
        invalidateInFlightCompare(rec);
        if (rec.compareResult && rec.compareResult.recording_status === "recorded") {
          rec.compareResult = null;
        }
        // Immediately clear any saved clip & playback URL so deleted audio is
        // never left playable (including bfcache restore & overlapping POST cases).
        clearServerClipDisplay(rec);
        rec.serverClipError = "";

        if (deleteOp.overlappedWithUpload && rec.pendingUploads.size === 0) {
          rec.needsReconcile = true;
        }
        notify();
        maybeReconcileAfterMutations(rec);
        return;
      }

      // Delete failed (e.g. 503 or 409)
      rec.serverClipError = res.error || "No se pudo eliminar la grabación.";
      if (deleteOp.overlappedWithUpload) {
        rec.needsReconcile = true;
      }
      notify();
      maybeReconcileAfterMutations(rec);
    },

    async retryCleanup() {
      const rec = getActiveRecord();
      if (!rec || demoMode) return;
      const targets = [...rec.withdrawnTakes.values()];
      if (targets.length === 0) {
        await restoreRecording(rec.cardId, { isDemo: false });
        return;
      }
      await Promise.all(
        targets.map((w) => runWithdrawnVerificationPass(rec, w, { isManualRetry: true }))
      );
    },

    async compare() {
      const rec = getActiveRecord();
      if (!rec) return;
      if (
        rec.compareLoading ||
        rec.capturePhase === "requesting_mic" ||
        rec.capturePhase === "stopping" ||
        rec.capturePhase === "hashing" ||
        rec.capturePhase === "uploading"
      ) {
        return;
      }

      const payload = {
        microphone_available: Boolean(rec.microphoneAvailable),
        spoken_transcript: rec.transcript.trim() || null,
        learner_notes: rec.learnerNotes.trim() || null,
      };

      if (demoMode) {
        const fullCard = getDemoCard(rec.cardId) || activeCard;
        const hasRecording = rec.serverClipStatus === "saved" && Boolean(rec.serverClipUrl);
        const res = buildDemoComparison(fullCard, payload, hasRecording);
        if (res.ok) {
          rec.compareResult = res.data;
          rec.compareError = "";
        } else {
          rec.compareError = res.error;
        }
        notify();
        return;
      }

      invalidateInFlightCompare(rec);
      const seq = rec.compareSeq;
      const startDeleteEpoch = rec.lastDeleteCompletedEpoch;
      const abortCtrl = new AbortController();
      rec.compareAbort = abortCtrl;
      rec.compareLoading = true;
      rec.compareError = "";
      notify();

      const res = await api.comparePronunciation(rec.cardId, payload, {
        signal: abortCtrl.signal,
      });

      if (seq !== rec.compareSeq || res.aborted || rec.lastDeleteCompletedEpoch > startDeleteEpoch) {
        return;
      }
      rec.compareAbort = null;
      rec.compareLoading = false;
      if (res.ok && res.data) {
        rec.compareResult = res.data;
        rec.compareError = "";
      } else {
        rec.compareError = res.error || "No se pudo comparar la pronunciación.";
      }
      notify();
    },
  };

  return controller;
}
