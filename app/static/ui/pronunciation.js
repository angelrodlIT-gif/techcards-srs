/**
 * Pronunciation & Shadowing Practice controller for TechCards SRS.
 *
 * Pure ES module with dependency injection so it can run both in the browser
 * (/ui/) and under deterministic Node tests (`node --test`).
 *
 * Key invariants:
 * - Recording consent is explicit and fail-closed: withdrawing consent at any
 *   point (including during `stopping` before MediaRecorder's async `stop`
 *   event fires) prevents `POST /study/{card_id}/pronunciation/recording`.
 * - Capture state (`idle` | `requesting_mic` | `recording` | `stopping`) is
 *   strictly separated from per-card server clip state so active capture never
 *   discards authoritative server knowledge, and stale capture callbacks are
 *   ignored via unique `captureId` tokens.
 * - Per-card server state (`realCards`) survives navigation, reopen, bfcache,
 *   and Demo mode switches (`demoCards` is isolated), preserving withdrawn
 *   take cleanup state (`cleanup_failed`) and reconciling overlapping POST/DELETE
 *   completions via authoritative GET.
 * - Withdrawing an aborted replacement upload never blindly issues a card-wide
 *   DELETE that could destroy a previously saved take A; it inspects the server
 *   clip signature first and only deletes withdrawn takes.
 */

export const PRONUNCIATION_KINDS = new Set([
  "pronunciation",
  "vocabulary",
  "sentence",
  "interview_phrase",
  "listening",
]);

export const MAX_PRONUNCIATION_CHARS = 1000;
export const MAX_RECORDING_BYTES = 512 * 1024;

export const SUPPORTED_RECORDING_MIME_TYPES = [
  "audio/webm",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/mpeg",
  "audio/mp4",
];

export const WORKFLOW_STEPS = [
  { id: "listen", label: "1. Escuchar", hint: "Modelo de referencia" },
  { id: "shadow", label: "2. Shadowing", hint: "Repite casi al unísono" },
  { id: "record", label: "3. Grabar / repetir", hint: "Con consentimiento o sin mic" },
  { id: "compare", label: "4. Comparar", hint: "Inteligibilidad y términos" },
];

export function isPronunciationEligible(card, referenceText = null) {
  if (!card || !PRONUNCIATION_KINDS.has(card.kind)) return false;
  if (typeof referenceText === "string" && referenceText.length > 0) {
    return referenceText.length <= MAX_PRONUNCIATION_CHARS;
  }
  return true;
}

export function normalizeMediaType(rawType) {
  const base = String(rawType || "").split(";", 1)[0].trim().toLowerCase();
  return SUPPORTED_RECORDING_MIME_TYPES.includes(base) ? base : "audio/webm";
}

function pickSupportedMimeType(MediaRecorderCtor) {
  if (!MediaRecorderCtor || typeof MediaRecorderCtor.isTypeSupported !== "function") {
    return "audio/webm";
  }
  for (const mime of SUPPORTED_RECORDING_MIME_TYPES) {
    try {
      if (MediaRecorderCtor.isTypeSupported(mime)) return mime;
    } catch {
      // Ignore browser quirks
    }
  }
  return "audio/webm";
}

/**
 * Computes a deterministic content fingerprint for an audio Blob/Uint8Array so
 * the client can distinguish prior saved take A from a withdrawn take B without
 * relying on server-side take IDs.
 */
export async function computeBlobSignature(blob) {
  const mediaType = normalizeMediaType(blob?.type);
  let bytes;
  if (blob instanceof Uint8Array) {
    bytes = blob;
  } else if (blob && typeof blob.arrayBuffer === "function") {
    bytes = new Uint8Array(await blob.arrayBuffer());
  } else if (blob && typeof blob.bytes === "function") {
    bytes = await blob.bytes();
  } else if (blob?._bytes instanceof Uint8Array) {
    bytes = blob._bytes;
  } else {
    bytes = new Uint8Array(0);
  }

  // Dual 32-bit FNV-1a hash (64 bits total) for fast, dependency-free comparison.
  let h1 = 0x811c9dc5;
  let h2 = 0x84222325;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= b ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  const hex1 = (h1 >>> 0).toString(16).padStart(8, "0");
  const hex2 = (h2 >>> 0).toString(16).padStart(8, "0");
  return `${mediaType}:${bytes.length}:${hex1}${hex2}`;
}

function extractTerms(text) {
  const matches = String(text || "").toLowerCase().match(/[\p{L}\p{N}_']+/gu) || [];
  return Array.from(new Set(matches));
}

/**
 * Mirrors `app/pronunciation.py:comparison()` for offline/Demo mode without
 * writing to the API.
 */
export function buildDemoComparison(card, referenceText, payload, hasRecording) {
  const ref = String(referenceText || card?.back || card?.front || "");
  const spokenText = String(payload?.spoken_transcript || "").trim();
  const learnerNotes = String(payload?.learner_notes || "").trim();
  const micAvailable = payload?.microphone_available !== false;

  const refTerms = extractTerms(ref);
  const spokenTerms = extractTerms(spokenText);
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
    card_id: String(card?.card_id || card?.id || ""),
    deck_id: card?.deck_id ?? null,
    kind: card?.kind || "pronunciation",
    reference_text: ref,
    card_explanation: card?.explanation || null,
    has_recording: Boolean(hasRecording),
    recording_status: recordingStatus,
    matched_terms: refTerms.filter((w) => spokenSet.has(w)),
    missing_terms: spokenTerms.length > 0 ? refTerms.filter((w) => !spokenSet.has(w)) : [],
    extra_terms: spokenTerms.filter((w) => !refSet.has(w)),
    intelligibility_focus: "Listen for clear content words and natural phrase breaks.",
    pronunciation_notes: notes,
    workflow_steps: ["Listen", "Shadow", "Record or repeat aloud", "Compare and self-grade"],
    evaluation_disclaimer: "Term matching uses your transcript. Audio is for self-review.",
  };
}

function stopMediaStream(stream) {
  if (!stream || typeof stream.getTracks !== "function") return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore already-stopped tracks
    }
  }
}

export function createPronunciationController(deps = {}) {
  const {
    api,
    onChange = () => {},
    mediaDevices = typeof navigator !== "undefined" ? navigator.mediaDevices : null,
    MediaRecorderCtor = typeof MediaRecorder !== "undefined" ? MediaRecorder : null,
    speechSynthesis = typeof window !== "undefined" ? window.speechSynthesis : null,
    SpeechSynthesisUtteranceCtor =
      typeof SpeechSynthesisUtterance !== "undefined" ? SpeechSynthesisUtterance : null,
    createObjectURL = typeof URL !== "undefined" && URL.createObjectURL
      ? (blob) => URL.createObjectURL(blob)
      : () => "",
    revokeObjectURL = typeof URL !== "undefined" && URL.revokeObjectURL
      ? (url) => URL.revokeObjectURL(url)
      : () => {},
    setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
    clearTimeoutFn = (id) => clearTimeout(id),
    deferredCheckDelayMs = 400,
    deferredCheckDelaysMs = null,
    computeBlobSignature: computeBlobSignatureFn = computeBlobSignature,
    demoLookup = null,
  } = deps;

  const deferredCheckDelays =
    Array.isArray(deferredCheckDelaysMs) && deferredCheckDelaysMs.length > 0
      ? deferredCheckDelaysMs
      : [
          deferredCheckDelayMs,
          deferredCheckDelayMs * 3,
          deferredCheckDelayMs * 7,
          deferredCheckDelayMs * 15,
        ];

  // Separate per-card registries so Demo mode never wipes real-mode cleanup/server state (#144).
  const realCards = new Map();
  const demoCards = new Map();

  let nextCaptureId = 0;
  let nextOpId = 0;
  let refAudioSeq = 0;

  const view = {
    demoMode: false,
    activeCardId: "",
    activeCard: null,
    referenceText: "",

    refAudioLoading: false,
    refAudioUrl: "",
    refAudioError: "",
    refAudioSource: "", // "" | "polly" | "speech_synthesis"
    speechSpeaking: false,
    shadowMode: false,
    shadowSlowRate: false,

    consent: false,
    captureState: "idle", // "idle" | "requesting_mic" | "recording" | "stopping"
    captureError: "",
    micFallback: false,
    activeCapture: null,

    spokenTranscript: "",
    learnerNotes: "",
    comparing: false,
    compareError: "",
    compareResult: null,
    compareSeq: 0,
  };

  function getRegistry(demoMode = view.demoMode) {
    return demoMode ? demoCards : realCards;
  }

  function ensureCardRecord(cardId, demoMode = view.demoMode) {
    const key = String(cardId);
    const registry = getRegistry(demoMode);
    let record = registry.get(key);
    if (!record) {
      record = {
        cardId: key,
        // "none" | "loading" | "saved" | "load_error" | "cleanup_failed"
        serverState: "none",
        serverStateKnown: false,
        serverError: "",
        savedBlob: null,
        savedUrl: "",
        savedMediaType: "",
        savedSizeBytes: 0,
        savedSignature: "",
        expiresInSeconds: 0,

        inFlightUploads: new Set(),
        inFlightDeletes: new Set(),
        inFlightRestores: 0,
        needsReconcile: false,
        lastMutationSeq: 0,
        deleteSeq: 0,
        commitSeq: 0,
        restoreSeq: 0,

        consentGranted: false,
        consentEpoch: 0,

        withdrawnSignatures: new Set(),
        withdrawnAbortUncertain: false,
        deferredCheckAttempt: 0,
        cleanupStatus: "none", // "none" | "cleaning" | "cleanup_failed"
        cleanupError: "",
        deferredCheckTimer: null,
      };
      registry.set(key, record);
    }
    return record;
  }

  function revokeSavedUrl(record) {
    if (record.savedUrl) {
      try {
        revokeObjectURL(record.savedUrl);
      } catch {
        // Ignore revoke errors
      }
      record.savedUrl = "";
    }
  }

  function clearSavedClip(record) {
    revokeSavedUrl(record);
    record.savedBlob = null;
    record.savedMediaType = "";
    record.savedSizeBytes = 0;
    record.savedSignature = "";
    record.expiresInSeconds = 0;
  }

  function setSavedClip(
    record,
    { blob, mediaType, sizeBytes, signature, expiresInSeconds, preserveServerError = false }
  ) {
    revokeSavedUrl(record);
    record.savedBlob = blob;
    record.savedMediaType = mediaType || normalizeMediaType(blob?.type);
    record.savedSizeBytes = sizeBytes ?? blob?.size ?? 0;
    record.savedSignature = signature || "";
    if (expiresInSeconds !== undefined) {
      record.expiresInSeconds = expiresInSeconds;
    }
    record.savedUrl = blob ? createObjectURL(blob) : "";
    record.serverState = "saved";
    record.serverStateKnown = true;
    if (!preserveServerError) {
      record.serverError = "";
    }
    record.cleanupStatus = "none";
    record.cleanupError = "";
  }

  function clearDeferredCheck(record) {
    if (record.deferredCheckTimer !== null) {
      clearTimeoutFn(record.deferredCheckTimer);
      record.deferredCheckTimer = null;
    }
  }

  function scheduleDeferredWithdrawnCheck(cardId, record, { reset = false } = {}) {
    if (record.withdrawnSignatures.size === 0) {
      record.withdrawnAbortUncertain = false;
      clearDeferredCheck(record);
      return;
    }
    if (reset) {
      record.deferredCheckAttempt = 0;
    }
    if (record.deferredCheckAttempt >= deferredCheckDelays.length) {
      record.withdrawnAbortUncertain = false;
      clearDeferredCheck(record);
      return;
    }
    const delayMs = deferredCheckDelays[record.deferredCheckAttempt];
    record.deferredCheckAttempt += 1;
    clearDeferredCheck(record);
    record.deferredCheckTimer = setTimeoutFn(() => {
      record.deferredCheckTimer = null;
      if (record.withdrawnSignatures.size === 0) {
        record.withdrawnAbortUncertain = false;
        return;
      }
      if (record.inFlightUploads.size > 0 || record.inFlightDeletes.size > 0) return;
      reconcileFromServer(cardId, { isDeferredWithdrawnCheck: true });
    }, delayMs);
  }

  function clearRefAudio() {
    refAudioSeq += 1;
    if (view.refAudioUrl) {
      try {
        revokeObjectURL(view.refAudioUrl);
      } catch {
        // Ignore
      }
      view.refAudioUrl = "";
    }
    view.refAudioLoading = false;
    view.refAudioError = "";
    view.refAudioSource = "";
    stopSpeech(false);
  }

  function stopSpeech(shouldNotify = true) {
    if (speechSynthesis && typeof speechSynthesis.cancel === "function") {
      try {
        speechSynthesis.cancel();
      } catch {
        // Ignore
      }
    }
    if (view.speechSpeaking) {
      view.speechSpeaking = false;
      if (shouldNotify) notify();
    }
  }

  function abortActiveCapture({ clearError = false } = {}) {
    const session = view.activeCapture;
    view.activeCapture = null;
    view.captureState = "idle";
    if (clearError) view.captureError = "";
    if (!session) return;
    session.cancelled = true;
    session.shouldUpload = false;
    stopMediaStream(session.stream);
    if (session.recorder && session.recorder.state !== "inactive") {
      try {
        session.recorder.stop();
      } catch {
        // Ignore recorder stop errors
      }
    }
  }

  function activateMicFallback(message) {
    view.micFallback = true;
    view.captureError = message;
    // Invalidate any in-flight compare request so stale recorded-mode feedback cannot render (#136).
    view.compareSeq += 1;
    view.comparing = false;
    if (view.compareResult?.recording_status === "recorded") {
      view.compareResult = null;
    }
  }

  function notify() {
    onChange(getSnapshot());
  }

  async function cleanupWithdrawnTakeOnServer(cardId, record, { scheduleLateCheck = false } = {}) {
    record.cleanupStatus = "cleaning";
    record.cleanupError = "";
    // Never leave a withdrawn clip playable while cleaning.
    clearSavedClip(record);
    notify();

    const delOp = {
      id: ++nextOpId,
      cardId: String(cardId),
      overlapped: record.inFlightUploads.size > 0,
      isCleanup: true,
    };
    if (record.inFlightUploads.size > 0) {
      for (const up of record.inFlightUploads) up.overlapped = true;
      record.needsReconcile = true;
    }
    record.inFlightDeletes.add(delOp);
    record.lastMutationSeq += 1;
    record.deleteSeq += 1;
    record.commitSeq += 1;

    const res = await api.deletePronunciationRecording(cardId);

    record.inFlightDeletes.delete(delOp);
    record.lastMutationSeq += 1;
    record.deleteSeq += 1;
    record.commitSeq += 1;

    if (delOp.overlapped || record.needsReconcile) {
      if (!res.ok && res.status !== 404) {
        record.cleanupStatus = "cleanup_failed";
        record.cleanupError =
          res.error || "No se pudo eliminar la grabación tras retirar el consentimiento.";
        record.serverError = record.cleanupError;
        record.serverStateKnown = false;
      }
      if (record.inFlightUploads.size === 0 && record.inFlightDeletes.size === 0) {
        record.needsReconcile = false;
        await reconcileFromServer(cardId);
      } else {
        notify();
      }
      return res;
    }

    if (res.ok || res.status === 404) {
      clearSavedClip(record);
      record.cleanupStatus = "none";
      record.cleanupError = "";
      record.serverState = "none";
      record.serverStateKnown = true;
      record.serverError = "";
      if (scheduleLateCheck && record.withdrawnSignatures.size > 0) {
        // Guard against a late-committing withdrawn take after an early DELETE 404/204 (#144).
        record.withdrawnAbortUncertain = true;
        scheduleDeferredWithdrawnCheck(cardId, record, { reset: true });
      }
    } else {
      clearSavedClip(record);
      record.cleanupStatus = "cleanup_failed";
      record.cleanupError =
        res.error || "No se pudo eliminar la grabación tras retirar el consentimiento.";
      record.serverState = "cleanup_failed";
      record.serverStateKnown = false;
      record.serverError = record.cleanupError;
    }
    notify();
    return res;
  }

  async function reconcileAfterWithdrawnAbort(cardId, record, uploadOp) {
    const seq = ++record.restoreSeq;
    const startDeleteSeq = record.deleteSeq;
    const startCommitSeq = record.commitSeq;
    record.inFlightRestores += 1;
    let res;
    try {
      res = await api.getPronunciationRecording(cardId);
    } finally {
      record.inFlightRestores = Math.max(0, record.inFlightRestores - 1);
    }
    if (
      seq !== record.restoreSeq ||
      record.deleteSeq !== startDeleteSeq ||
      record.inFlightDeletes.size > 0 ||
      record.commitSeq !== startCommitSeq
    ) {
      return;
    }

    if (res.ok && res.blob) {
      const sig = await computeBlobSignatureFn(res.blob);
      if (
        seq !== record.restoreSeq ||
        record.deleteSeq !== startDeleteSeq ||
        record.inFlightDeletes.size > 0 ||
        record.commitSeq !== startCommitSeq
      ) {
        return;
      }

      if (record.withdrawnSignatures.has(sig)) {
        // Server DID commit the withdrawn replacement take B -> delete it now.
        record.withdrawnAbortUncertain = false;
        clearDeferredCheck(record);
        await cleanupWithdrawnTakeOnServer(cardId, record, { scheduleLateCheck: false });
        return;
      }

      // Server STILL holds prior saved take A (B was rejected/aborted before commit) -> preserve A! (#144)
      setSavedClip(record, {
        blob: res.blob,
        mediaType: res.mediaType || res.blob.type,
        sizeBytes: res.blob.size,
        signature: sig,
      });
      // Still schedule bounded deferred checks in case B commits late over A (#144).
      if (record.withdrawnSignatures.has(uploadOp.signature)) {
        record.withdrawnAbortUncertain = true;
        scheduleDeferredWithdrawnCheck(cardId, record, { reset: true });
      }
      notify();
      return;
    }

    if (res.status === 404) {
      clearSavedClip(record);
      record.serverState = "none";
      record.serverStateKnown = true;
      record.serverError = "";
      record.cleanupStatus = "none";
      record.cleanupError = "";
      if (record.withdrawnSignatures.has(uploadOp.signature)) {
        record.withdrawnAbortUncertain = true;
        scheduleDeferredWithdrawnCheck(cardId, record, { reset: true });
      }
      notify();
      return;
    }

    // Transient GET failure while checking withdrawn abort: do not expose B, offer cleanup retry.
    record.cleanupStatus = "cleanup_failed";
    record.cleanupError =
      res.error || "No se pudo verificar el estado de la grabación tras retirar el consentimiento.";
    record.serverState = "cleanup_failed";
    record.serverStateKnown = false;
    record.serverError = record.cleanupError;
    notify();
  }

  async function reconcileFromServer(
    cardId,
    { isInitialRestore = false, isDeferredWithdrawnCheck = false, preserveServerError = false } = {}
  ) {
    if (!cardId || view.demoMode) return;
    const key = String(cardId);
    const record = ensureCardRecord(key, false);

    const seq = ++record.restoreSeq;
    const startDeleteSeq = record.deleteSeq;
    const startCommitSeq = record.commitSeq;

    if (
      isInitialRestore &&
      record.serverState === "none" &&
      record.cleanupStatus !== "cleanup_failed"
    ) {
      record.serverState = "loading";
      record.serverError = "";
      notify();
    }

    record.inFlightRestores += 1;
    let res;
    try {
      res = await api.getPronunciationRecording(key);
    } finally {
      record.inFlightRestores = Math.max(0, record.inFlightRestores - 1);
    }

    if (seq !== record.restoreSeq) return;

    // A DELETE started/completed or a POST committed while this GET was in flight (#138, #144).
    // Note: a failed replacement POST (e.g. 503) does NOT bump commitSeq, so an in-flight
    // reopen GET can still restore take A instead of staying stuck in load_error (#144).
    if (
      record.deleteSeq !== startDeleteSeq ||
      record.inFlightDeletes.size > 0 ||
      record.commitSeq !== startCommitSeq
    ) {
      if (record.inFlightUploads.size === 0 && record.inFlightDeletes.size === 0) {
        if (record.needsReconcile) {
          record.needsReconcile = false;
          await reconcileFromServer(key);
        }
        return;
      }
      if (record.inFlightDeletes.size > 0) {
        return;
      }
    }

    if (res.ok && res.blob) {
      const sig = await computeBlobSignatureFn(res.blob);
      if (seq !== record.restoreSeq) return;
      // Re-check delete/commit sequences AFTER async hashing so a completed DELETE 204
      // during bfcache/restore hashing can never bring back deleted audio (#138).
      if (
        record.deleteSeq !== startDeleteSeq ||
        record.inFlightDeletes.size > 0 ||
        record.commitSeq !== startCommitSeq
      ) {
        return;
      }

      // Guard against late-committing or cleanup_failed withdrawn takes (#144).
      if (record.withdrawnSignatures.has(sig)) {
        record.withdrawnAbortUncertain = false;
        clearDeferredCheck(record);
        await cleanupWithdrawnTakeOnServer(key, record, { scheduleLateCheck: false });
        return;
      }

      setSavedClip(record, {
        blob: res.blob,
        mediaType: res.mediaType || res.blob.type,
        sizeBytes: res.blob.size,
        signature: sig,
        preserveServerError,
      });
      if (
        isDeferredWithdrawnCheck &&
        record.withdrawnAbortUncertain &&
        record.withdrawnSignatures.size > 0
      ) {
        scheduleDeferredWithdrawnCheck(key, record);
      }
      notify();
      return;
    }

    if (res.status === 404) {
      // If an upload is currently in flight, don't clear any tentative state except loading.
      if (record.inFlightUploads.size === 0) {
        clearSavedClip(record);
        record.serverState = "none";
        record.serverStateKnown = true;
        if (!preserveServerError) {
          record.serverError = "";
        }
        if (record.cleanupStatus === "cleanup_failed") {
          record.cleanupStatus = "none";
          record.cleanupError = "";
        }
      } else if (record.serverState === "loading") {
        record.serverState = "none";
      }
      if (
        isDeferredWithdrawnCheck &&
        record.withdrawnAbortUncertain &&
        record.withdrawnSignatures.size > 0
      ) {
        scheduleDeferredWithdrawnCheck(key, record);
      }
      notify();
      return;
    }

    if (res.aborted) return;

    // Transient GET failure on revisit (#136): expose retry & delete recovery controls.
    record.serverStateKnown = false;
    if (record.cleanupStatus === "cleanup_failed") {
      record.serverState = "cleanup_failed";
      record.serverError = record.cleanupError || res.error;
    } else {
      record.serverState = "load_error";
      record.serverError = res.error || "No se pudo comprobar la grabación guardada en el servidor.";
    }
    notify();
  }

  async function uploadRecording(
    cardId,
    blob,
    { demoMode = view.demoMode, consentEpoch = null } = {}
  ) {
    const key = String(cardId);
    const record = ensureCardRecord(key, demoMode);
    const expectedEpoch = consentEpoch ?? record.consentEpoch;

    // Fail-closed per-card consent guard BEFORE async hashing (#140).
    if (!record.consentGranted || record.consentEpoch !== expectedEpoch) return null;
    if (view.activeCardId === key && view.demoMode === demoMode && !view.consent) return null;

    const signature = await computeBlobSignatureFn(blob);

    // Re-check THIS card's consent epoch after async hashing so withdrawing consent on card 1
    // and granting consent on card 2 (or re-granting on card 1) can NEVER authorize this take (#140).
    if (record.consentEpoch !== expectedEpoch) return null;
    if (view.activeCardId === key && view.demoMode === demoMode && !record.consentGranted) {
      return null;
    }

    if (demoMode) {
      record.withdrawnSignatures.delete(signature);
      setSavedClip(record, {
        blob,
        mediaType: normalizeMediaType(blob?.type),
        sizeBytes: blob?.size ?? 0,
        signature,
        expiresInSeconds: 3600,
      });
      notify();
      return { ok: true, status: 201 };
    }

    record.withdrawnSignatures.delete(signature);
    clearDeferredCheck(record);

    const hadSavedBeforeUpload =
      record.serverState === "saved" || Boolean(record.savedBlob);
    const knownEmptyBeforeUpload =
      record.serverStateKnown &&
      record.serverState === "none" &&
      !record.savedBlob &&
      record.inFlightRestores === 0;
    const priorSavedSignature = record.savedSignature;

    const controller = new AbortController();
    const uploadOp = {
      id: ++nextOpId,
      cardId: key,
      blob,
      signature,
      controller,
      withdrawn: false,
      overlapped: record.inFlightDeletes.size > 0,
      hadSavedBeforeUpload,
      knownEmptyBeforeUpload,
      priorSavedSignature,
    };

    if (record.inFlightDeletes.size > 0) {
      for (const delOp of record.inFlightDeletes) delOp.overlapped = true;
      record.needsReconcile = true;
    }

    record.inFlightUploads.add(uploadOp);
    record.lastMutationSeq += 1;
    record.serverError = "";
    notify();

    const res = await api.uploadPronunciationRecording(key, blob, {
      consent: true,
      signal: controller.signal,
    });

    record.inFlightUploads.delete(uploadOp);
    record.lastMutationSeq += 1;

    // Case 1: Consent was withdrawn while this upload was in flight (#142, #144).
    if (uploadOp.withdrawn) {
      const isSameAsPrior =
        uploadOp.hadSavedBeforeUpload &&
        uploadOp.priorSavedSignature &&
        uploadOp.signature === uploadOp.priorSavedSignature;
      if (!isSameAsPrior) {
        record.withdrawnSignatures.add(uploadOp.signature);
      }

      if (res.ok) {
        // Server committed the withdrawn take despite withdrawal -> delete immediately.
        record.commitSeq += 1;
        await cleanupWithdrawnTakeOnServer(key, record, { scheduleLateCheck: true });
        return res;
      }

      if (res.aborted) {
        record.withdrawnAbortUncertain = true;
        record.deferredCheckAttempt = 0;
        if (!uploadOp.knownEmptyBeforeUpload) {
          // Prior server state was saved or unknown (loading / load_error):
          // NEVER blindly DELETE prior take A; inspect server clip first (#144).
          await reconcileAfterWithdrawnAbort(key, record, uploadOp);
        } else {
          // Authoritatively knew server had no prior clip; issue cleanup DELETE and guard against late commit (#144).
          await cleanupWithdrawnTakeOnServer(key, record, { scheduleLateCheck: true });
        }
        return res;
      }

      // Non-abort error (e.g. 415/413/503): server rejected the withdrawn upload.
      if (uploadOp.hadSavedBeforeUpload || !uploadOp.knownEmptyBeforeUpload) {
        if (!record.savedBlob || record.serverState !== "saved") {
          await reconcileFromServer(key);
        }
      }
      notify();
      return res;
    }

    // Case 2: Upload overlapped with a DELETE (#138, #140) -> reconcile via authoritative GET.
    if (uploadOp.overlapped || record.needsReconcile) {
      if (res.ok) {
        record.commitSeq += 1;
      } else {
        record.serverError = res.error;
      }
      if (record.inFlightUploads.size === 0 && record.inFlightDeletes.size === 0) {
        record.needsReconcile = false;
        await reconcileFromServer(key);
      } else {
        notify();
      }
      return res;
    }

    // Case 3: Normal 201 success (survives navigation/reopen because state is per-card #138).
    if (res.ok) {
      record.commitSeq += 1;
      record.withdrawnAbortUncertain = false;
      clearDeferredCheck(record);
      setSavedClip(record, {
        blob,
        mediaType: res.data?.media_type || normalizeMediaType(blob?.type),
        sizeBytes: res.data?.size_bytes ?? blob?.size ?? 0,
        signature,
        expiresInSeconds: res.data?.expires_in_seconds ?? 3600,
      });
      notify();
      return res;
    }

    // Case 4: Upload failed (e.g. 503/413/415/409/0).
    // If a replacement upload failed after reopen or while server state was unknown/load_error,
    // preserve take A or reconcile authoritatively instead of staying stuck in load_error (#144).
    record.serverError = res.error || "No se pudo subir la grabación.";
    if (uploadOp.hadSavedBeforeUpload) {
      if (record.savedBlob) {
        record.serverState = "saved";
        if (!record.savedUrl) {
          record.savedUrl = createObjectURL(record.savedBlob);
        }
        notify();
      } else if (record.inFlightRestores === 0) {
        await reconcileFromServer(key, { preserveServerError: true });
      } else {
        notify();
      }
    } else if (
      !uploadOp.knownEmptyBeforeUpload ||
      record.serverState === "loading" ||
      record.serverState === "load_error"
    ) {
      if (record.inFlightRestores === 0) {
        await reconcileFromServer(key, { preserveServerError: true });
      } else {
        // An in-flight reopen GET will settle and restore take A (commitSeq was not bumped on 503).
        notify();
      }
    } else {
      notify();
    }
    return res;
  }

  async function deleteRecording(cardId = view.activeCardId) {
    if (!cardId) return null;
    const key = String(cardId);

    // Deleting while a replacement capture is recording/stopping must abort it immediately (#142).
    if (key === view.activeCardId && view.activeCapture) {
      abortActiveCapture({ clearError: true });
    }

    if (view.demoMode) {
      const record = ensureCardRecord(key, true);
      clearSavedClip(record);
      record.serverState = "none";
      record.serverError = "";
      record.cleanupStatus = "none";
      record.cleanupError = "";
      notify();
      return { ok: true, status: 204 };
    }

    const record = ensureCardRecord(key, false);
    clearDeferredCheck(record);

    const delOp = {
      id: ++nextOpId,
      cardId: key,
      overlapped: record.inFlightUploads.size > 0,
    };

    if (record.inFlightUploads.size > 0) {
      for (const up of record.inFlightUploads) up.overlapped = true;
      record.needsReconcile = true;
    }

    record.inFlightDeletes.add(delOp);
    record.lastMutationSeq += 1;
    record.deleteSeq += 1;
    record.commitSeq += 1;
    record.serverError = "";
    notify();

    const res = await api.deletePronunciationRecording(key);

    record.inFlightDeletes.delete(delOp);
    record.lastMutationSeq += 1;
    record.deleteSeq += 1;
    record.commitSeq += 1;

    // Overlapping POST + DELETE (#138, #140) -> reconcile against authoritative server state via GET.
    if (delOp.overlapped || record.needsReconcile) {
      if (!res.ok && res.status !== 404) {
        record.serverError = res.error;
      }
      if (record.inFlightUploads.size === 0 && record.inFlightDeletes.size === 0) {
        record.needsReconcile = false;
        await reconcileFromServer(key);
      } else {
        notify();
      }
      return res;
    }

    if (res.ok || res.status === 404) {
      clearSavedClip(record);
      record.serverState = "none";
      record.serverStateKnown = true;
      record.serverError = "";
      record.cleanupStatus = "none";
      record.cleanupError = "";
      if (record.withdrawnSignatures.size > 0 && record.withdrawnAbortUncertain) {
        scheduleDeferredWithdrawnCheck(key, record, { reset: true });
      }
      notify();
      return res;
    }

    record.serverError = res.error || "No se pudo eliminar la grabación.";
    if (record.cleanupStatus === "cleanup_failed") {
      record.cleanupError = record.serverError;
      record.serverState = "cleanup_failed";
      record.serverStateKnown = false;
    }
    notify();
    return res;
  }

  function openCard(card, { referenceText = "", demoMode = view.demoMode } = {}) {
    abortActiveCapture({ clearError: true });
    clearRefAudio();

    view.demoMode = Boolean(demoMode);
    view.activeCard = card || null;
    view.activeCardId = card ? String(card.card_id || card.id || "") : "";
    view.referenceText = referenceText || "";

    view.shadowMode = false;
    view.consent = false;
    view.micFallback = false;
    view.spokenTranscript = "";
    view.learnerNotes = "";
    view.comparing = false;
    view.compareError = "";
    view.compareResult = null;
    view.compareSeq += 1;

    if (view.activeCardId && isPronunciationEligible(card)) {
      const record = ensureCardRecord(view.activeCardId, view.demoMode);
      record.consentGranted = false;
      notify();
      if (!view.demoMode) {
        reconcileFromServer(view.activeCardId, { isInitialRestore: true });
      }
    } else {
      notify();
    }
  }

  function setReferenceText(text) {
    view.referenceText = String(text || "");
    notify();
  }

  function closeStudy() {
    abortActiveCapture({ clearError: true });
    clearRefAudio();
    view.activeCard = null;
    view.activeCardId = "";
    view.referenceText = "";
    view.compareSeq += 1;
    view.comparing = false;
    view.compareError = "";
    view.compareResult = null;
    notify();
  }

  function setDemoMode(enabled, { resetDemo = false } = {}) {
    const nextDemo = Boolean(enabled);
    abortActiveCapture({ clearError: true });
    clearRefAudio();
    view.demoMode = nextDemo;
    view.compareSeq += 1;
    view.comparing = false;
    view.compareError = "";
    view.compareResult = null;
    if (resetDemo) {
      for (const record of demoCards.values()) {
        clearDeferredCheck(record);
        clearSavedClip(record);
      }
      demoCards.clear();
    }
    // IMPORTANT (#144): Never clear `realCards` when switching to/from Demo mode!
    notify();
  }

  function handlePageShow(persisted) {
    if (!persisted || view.demoMode || !view.activeCardId) return;
    if (view.activeCard && isPronunciationEligible(view.activeCard)) {
      reconcileFromServer(view.activeCardId);
    }
  }

  function setConsent(enabled) {
    const next = Boolean(enabled);
    view.consent = next;
    view.captureError = "";

    const activeRecord = view.activeCardId
      ? ensureCardRecord(view.activeCardId, view.demoMode)
      : null;
    if (activeRecord) {
      activeRecord.consentGranted = next;
      if (!next) {
        activeRecord.consentEpoch += 1;
      }
    }

    if (!next) {
      // Withdrawing consent cancels any active or stopping capture (#140).
      if (view.activeCapture) {
        abortActiveCapture({ clearError: false });
      }
      // Abort any in-flight uploads on the active card (#142, #144).
      if (activeRecord && !view.demoMode) {
        for (const uploadOp of activeRecord.inFlightUploads) {
          uploadOp.withdrawn = true;
          const isSameAsPrior =
            uploadOp.hadSavedBeforeUpload &&
            uploadOp.priorSavedSignature &&
            uploadOp.signature === uploadOp.priorSavedSignature;
          if (!isSameAsPrior) {
            activeRecord.withdrawnSignatures.add(uploadOp.signature);
          }
          uploadOp.controller.abort();
        }
      }
    }
    notify();
  }

  async function startRecording() {
    if (!view.activeCard || !view.activeCardId || !isPronunciationEligible(view.activeCard)) {
      return;
    }
    const cardRecord = ensureCardRecord(view.activeCardId, view.demoMode);
    if (!view.consent || !cardRecord.consentGranted) {
      view.captureError = "Activa primero el consentimiento explícito de grabación.";
      notify();
      return;
    }
    if (view.captureState !== "idle") return;

    if (!mediaDevices || typeof mediaDevices.getUserMedia !== "function" || !MediaRecorderCtor) {
      activateMicFallback(
        "El micrófono no está disponible en este navegador. Usa el modo alternativo con transcripción y autoevaluación."
      );
      notify();
      return;
    }

    const captureId = ++nextCaptureId;
    const captureSession = {
      captureId,
      cardId: view.activeCardId,
      demoMode: view.demoMode,
      consentEpoch: cardRecord.consentEpoch,
      recorder: null,
      stream: null,
      chunks: [],
      mimeType: pickSupportedMimeType(MediaRecorderCtor),
      cancelled: false,
      shouldUpload: false,
    };

    view.activeCapture = captureSession;
    view.captureState = "requesting_mic";
    view.captureError = "";
    view.micFallback = false;
    notify();

    let stream;
    try {
      stream = await mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      if (captureSession.cancelled || view.activeCapture !== captureSession) {
        return;
      }
      view.activeCapture = null;
      view.captureState = "idle";
      const errName = err?.name || "";
      const msg =
        errName === "NotAllowedError" || errName === "PermissionDeniedError"
          ? "Permiso de micrófono denegado. Activamos el modo alternativo: practica en voz alta y escribe tu transcripción para comparar."
          : "No se pudo acceder al micrófono. Activamos el modo alternativo con transcripción y autoevaluación.";
      activateMicFallback(msg);
      notify();
      return;
    }

    // Verify capture wasn't cancelled, consent wasn't withdrawn, and card didn't change while awaiting mic.
    if (
      captureSession.cancelled ||
      view.activeCapture !== captureSession ||
      !view.consent ||
      !cardRecord.consentGranted ||
      cardRecord.consentEpoch !== captureSession.consentEpoch ||
      view.activeCardId !== captureSession.cardId ||
      view.demoMode !== captureSession.demoMode
    ) {
      stopMediaStream(stream);
      return;
    }

    captureSession.stream = stream;

    let recorder;
    try {
      const options = captureSession.mimeType ? { mimeType: captureSession.mimeType } : undefined;
      recorder = options ? new MediaRecorderCtor(stream, options) : new MediaRecorderCtor(stream);
    } catch {
      recorder = new MediaRecorderCtor(stream);
    }
    captureSession.recorder = recorder;

    recorder.ondataavailable = (event) => {
      if (captureSession.cancelled || view.activeCapture !== captureSession) return;
      if (event?.data && event.data.size > 0) {
        captureSession.chunks.push(event.data);
      }
    };

    recorder.onerror = () => {
      if (captureSession.cancelled || view.activeCapture !== captureSession) return;
      stopMediaStream(captureSession.stream);
      view.activeCapture = null;
      view.captureState = "idle";
      view.captureError = "Error durante la grabación de audio. Intenta de nuevo o usa el modo alternativo.";
      notify();
    };

    recorder.onstop = () => {
      // Ignore late stop callbacks from cancelled takes (#142).
      if (captureSession.cancelled || view.activeCapture !== captureSession) {
        stopMediaStream(captureSession.stream);
        return;
      }

      stopMediaStream(captureSession.stream);
      view.activeCapture = null;
      view.captureState = "idle";

      // Fail-closed consent guard between Stop click and async stop event (#140).
      if (
        !captureSession.shouldUpload ||
        !view.consent ||
        !cardRecord.consentGranted ||
        cardRecord.consentEpoch !== captureSession.consentEpoch ||
        view.activeCardId !== captureSession.cardId ||
        view.demoMode !== captureSession.demoMode
      ) {
        notify();
        return;
      }

      const rawType = recorder.mimeType || captureSession.mimeType || "audio/webm";
      const mediaType = normalizeMediaType(rawType);
      const blob = new Blob(captureSession.chunks, { type: mediaType });

      if (!blob || blob.size === 0) {
        view.captureError = "La grabación está vacía. Habla cerca del micrófono e inténtalo de nuevo.";
        notify();
        return;
      }
      if (blob.size > MAX_RECORDING_BYTES) {
        view.captureError = "La grabación supera el límite de 512 KiB. Haz una toma más corta.";
        notify();
        return;
      }

      uploadRecording(captureSession.cardId, blob, {
        demoMode: captureSession.demoMode,
        consentEpoch: captureSession.consentEpoch,
      });
    };

    try {
      recorder.start();
    } catch {
      stopMediaStream(stream);
      view.activeCapture = null;
      view.captureState = "idle";
      activateMicFallback("No se pudo iniciar la grabadora. Usa el modo alternativo con transcripción.");
      notify();
      return;
    }

    view.captureState = "recording";
    notify();
  }

  function stopAndSaveRecording() {
    const session = view.activeCapture;
    if (!session || view.captureState !== "recording") return;
    if (!view.consent) {
      cancelRecording();
      return;
    }
    session.shouldUpload = true;
    view.captureState = "stopping";
    notify();
    try {
      session.recorder.stop();
    } catch {
      abortActiveCapture({ clearError: false });
      view.captureError = "No se pudo finalizar la grabación.";
      notify();
    }
  }

  function cancelRecording() {
    if (!view.activeCapture) return;
    abortActiveCapture({ clearError: true });
    notify();
  }

  async function loadReferenceAudio() {
    if (!view.activeCard || !view.activeCardId || view.refAudioLoading) return;

    if (view.demoMode) {
      view.refAudioError =
        "Audio Polly deshabilitado en Datos demo. Usa 'Leer en navegador' o practica shadowing con el texto.";
      notify();
      return;
    }

    const seq = ++refAudioSeq;
    const cardId = view.activeCardId;
    view.refAudioLoading = true;
    view.refAudioError = "";
    notify();

    const res = await api.pronunciationAudio(cardId);
    if (seq !== refAudioSeq || view.activeCardId !== cardId || view.demoMode) return;

    view.refAudioLoading = false;
    if (res.ok && res.blob) {
      if (view.refAudioUrl) {
        try {
          revokeObjectURL(view.refAudioUrl);
        } catch {
          // Ignore
        }
      }
      view.refAudioUrl = createObjectURL(res.blob);
      view.refAudioSource = "polly";
      view.refAudioError = "";
    } else if (res.status === 503) {
      view.refAudioError =
        "Audio Polly no disponible en este servidor. Usa 'Leer en navegador' (Web Speech) o practica leyendo el texto.";
    } else {
      view.refAudioError = res.error;
    }
    notify();
  }

  function speakReferenceLocal({ slow = view.shadowSlowRate } = {}) {
    const text =
      view.referenceText ||
      (view.demoMode && demoLookup ? demoLookup(view.activeCardId)?.back : "") ||
      "";
    if (!text) {
      view.refAudioError = "Revela la tarjeta para usar la lectura local en el navegador.";
      notify();
      return;
    }
    if (!speechSynthesis || !SpeechSynthesisUtteranceCtor) {
      view.refAudioError = "Este navegador no soporta síntesis de voz local (Web Speech).";
      notify();
      return;
    }
    stopSpeech(false);
    const utterance = new SpeechSynthesisUtteranceCtor(text);
    utterance.lang = "en-US";
    utterance.rate = slow ? 0.8 : 1.0;
    utterance.onend = () => {
      view.speechSpeaking = false;
      notify();
    };
    utterance.onerror = () => {
      view.speechSpeaking = false;
      notify();
    };
    view.speechSpeaking = true;
    view.refAudioSource = "speech_synthesis";
    view.refAudioError = "";
    speechSynthesis.speak(utterance);
    notify();
  }

  function toggleShadowMode() {
    view.shadowMode = !view.shadowMode;
    notify();
  }

  function toggleShadowSlowRate() {
    view.shadowSlowRate = !view.shadowSlowRate;
    notify();
  }

  function setMicFallback(enabled) {
    const next = Boolean(enabled);
    if (next && view.activeCapture) {
      abortActiveCapture({ clearError: true });
    }
    view.micFallback = next;
    if (next) {
      view.compareSeq += 1;
      view.comparing = false;
    }
    notify();
  }

  function setSpokenTranscript(text) {
    view.spokenTranscript = String(text ?? "");
  }

  function setLearnerNotes(text) {
    view.learnerNotes = String(text ?? "");
  }

  async function compareAttempt() {
    if (!view.activeCard || !view.activeCardId) return null;
    // Block compare while requesting_mic (#136).
    if (view.captureState === "requesting_mic" || view.comparing) return null;

    const seq = ++view.compareSeq;
    const cardId = view.activeCardId;
    const mode = view.demoMode;
    const record = ensureCardRecord(cardId, mode);
    const microphoneAvailable = !view.micFallback;

    const payload = {
      microphone_available: microphoneAvailable,
      spoken_transcript: view.spokenTranscript.trim() || null,
      learner_notes: view.learnerNotes.trim() || null,
    };

    if (mode) {
      const fullCard = demoLookup ? demoLookup(cardId) : null;
      const refText = view.referenceText || fullCard?.back || view.activeCard.front;
      const hasRec = record.serverState === "saved";
      if (microphoneAvailable && !hasRec && !payload.spoken_transcript) {
        view.compareError =
          "Graba un intento o escribe tu transcripción para comparar (o activa el modo sin micrófono).";
        notify();
        return null;
      }
      view.compareError = "";
      view.compareResult = buildDemoComparison(
        { ...view.activeCard, explanation: fullCard?.explanation || null },
        refText,
        payload,
        hasRec
      );
      notify();
      return { ok: true, data: view.compareResult };
    }

    view.comparing = true;
    view.compareError = "";
    notify();

    const res = await api.comparePronunciation(cardId, payload);

    // Discard stale compare if card changed, mode changed, or mic fallback invalidated compareSeq (#136).
    if (seq !== view.compareSeq || view.activeCardId !== cardId || view.demoMode !== mode) {
      return null;
    }

    view.comparing = false;
    if (res.ok) {
      view.compareResult = res.data;
      view.compareError = "";
      // Extra guard (#144): if server unexpectedly reports a recording while we have withdrawn takes, reconcile!
      if (
        res.data?.has_recording &&
        record.serverState !== "saved" &&
        record.withdrawnSignatures.size > 0
      ) {
        reconcileFromServer(cardId);
      }
    } else {
      view.compareError = res.error;
    }
    notify();
    return res;
  }

  function retryRestore(cardId = view.activeCardId) {
    if (!cardId || view.demoMode) return;
    reconcileFromServer(String(cardId), { isInitialRestore: true });
  }

  function retryCleanup(cardId = view.activeCardId) {
    if (!cardId || view.demoMode) return;
    const key = String(cardId);
    const record = ensureCardRecord(key, false);
    return cleanupWithdrawnTakeOnServer(key, record, { scheduleLateCheck: true });
  }

  function getSnapshot() {
    const record = view.activeCardId ? ensureCardRecord(view.activeCardId, view.demoMode) : null;
    const uploading = record ? record.inFlightUploads.size > 0 : false;
    const deleting = record ? record.inFlightDeletes.size > 0 : false;
    return {
      demoMode: view.demoMode,
      activeCardId: view.activeCardId,
      eligible: isPronunciationEligible(view.activeCard, view.referenceText || null),
      referenceText: view.referenceText,

      refAudioLoading: view.refAudioLoading,
      refAudioUrl: view.refAudioUrl,
      refAudioError: view.refAudioError,
      refAudioSource: view.refAudioSource,
      speechSpeaking: view.speechSpeaking,
      shadowMode: view.shadowMode,
      shadowSlowRate: view.shadowSlowRate,

      consent: view.consent,
      captureState: view.captureState,
      captureError: view.captureError,
      micFallback: view.micFallback,

      serverState: record ? record.serverState : "none",
      serverError: record ? record.serverError : "",
      savedUrl: record ? record.savedUrl : "",
      savedMediaType: record ? record.savedMediaType : "",
      savedSizeBytes: record ? record.savedSizeBytes : 0,
      savedSignature: record ? record.savedSignature : "",
      expiresInSeconds: record ? record.expiresInSeconds : 0,
      hasSavedRecording: record ? record.serverState === "saved" : false,
      uploading,
      deleting,
      cleanupStatus: record ? record.cleanupStatus : "none",
      cleanupError: record ? record.cleanupError : "",

      spokenTranscript: view.spokenTranscript,
      learnerNotes: view.learnerNotes,
      comparing: view.comparing,
      compareDisabled: view.comparing || view.captureState === "requesting_mic",
      compareError: view.compareError,
      compareResult: view.compareResult,
    };
  }

  return {
    openCard,
    setReferenceText,
    closeStudy,
    setDemoMode,
    handlePageShow,
    setConsent,
    startRecording,
    stopAndSaveRecording,
    cancelRecording,
    deleteRecording,
    loadReferenceAudio,
    speakReferenceLocal,
    stopSpeech,
    toggleShadowMode,
    toggleShadowSlowRate,
    setMicFallback,
    setSpokenTranscript,
    setLearnerNotes,
    compareAttempt,
    retryRestore,
    retryCleanup,
    reconcileFromServer,
    getSnapshot,
    getCardRecord: (cardId, { demoMode = view.demoMode } = {}) =>
      getRegistry(demoMode).get(String(cardId)) || null,
  };
}
