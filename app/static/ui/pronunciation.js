/**
 * Pronunciation & Shadowing Practice Controller (TechCards SRS)
 *
 * Manages Listen (opt-in reference audio), Shadow (guided steps), Record (explicit
 * consent + MediaRecorder + server persistence), and Compare (intelligibility notes
 * and transcript matching, including microphone-denied fallback).
 *
 * Concurrency & state invariants:
 * - Server clip state is tracked per cardId (surviving card navigation, reopen,
 *   and bfcache pageshow) so in-flight POST/DELETE completions are never dropped.
 * - Starting a new capture never discards a saved clip or an in-flight restore GET.
 * - Overlapping POST/DELETE mutations always reconcile against authoritative GET.
 * - Capture sessions use monotonic tokens so late MediaRecorder stop/error/data
 *   callbacks from canceled or torn-down takes are always ignored.
 * - Withdrawing consent tears down active/stopping captures immediately, aborts
 *   in-flight uploads, triggers server DELETE cleanup even on AbortError, and
 *   never surfaces a withdrawn take as saved while consent is off.
 */

export const PRONUNCIATION_ELIGIBLE_KINDS = new Set([
  "pronunciation",
  "vocabulary",
  "sentence",
  "interview_phrase",
  "listening",
]);

export const MAX_RECORDING_BYTES = 512 * 1024;
export const MAX_REFERENCE_CHARS = 1000;
export const SUPPORTED_RECORDING_TYPES = [
  "audio/webm",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/mpeg",
  "audio/mp4",
];

const DEFINITIVE_NO_STORE_STATUSES = new Set([400, 401, 403, 404, 409, 413, 415, 422]);

export function isPronunciationEligible(card, reveal = null) {
  if (!card || !PRONUNCIATION_ELIGIBLE_KINDS.has(card.kind)) return false;
  if (reveal && typeof reveal.back === "string") {
    const len = reveal.back.length;
    if (len < 1 || len > MAX_REFERENCE_CHARS) return false;
  }
  return true;
}

export function normalizeMediaType(rawType) {
  const base = String(rawType || "").split(";", 1)[0].trim().toLowerCase();
  if (SUPPORTED_RECORDING_TYPES.includes(base)) return base;
  return "audio/webm";
}

function tokenizeTerms(text) {
  const matches = String(text || "").toLowerCase().match(/[\p{L}\p{N}_']+/gu) || [];
  return Array.from(new Set(matches));
}

export function buildDemoComparison(card, reveal, payload, hasRecording) {
  const referenceText = reveal?.back || card?.back || card?.front || "";
  const microphoneAvailable = Boolean(payload?.microphone_available);
  const spokenTranscript = String(payload?.spoken_transcript || "").trim();
  const learnerNotes = String(payload?.learner_notes || "").trim();

  if (microphoneAvailable && !hasRecording && !spokenTranscript) {
    return {
      ok: false,
      status: 409,
      data: null,
      error: "Graba un intento o escribe una transcripción para comparar.",
    };
  }

  const refTerms = tokenizeTerms(referenceText);
  const spokenTerms = tokenizeTerms(spokenTranscript);
  const refSet = new Set(refTerms);
  const spokenSet = new Set(spokenTerms);

  const notes = ["Marca las palabras que aportan significado. Haz pausas entre cláusulas."];
  const explanation = reveal?.explanation || card?.explanation;
  if (explanation) notes.push(explanation);
  if (learnerNotes) notes.push(learnerNotes);

  let status = "microphone_denied_fallback";
  if (microphoneAvailable) {
    status = hasRecording ? "recorded" : "transcript_only";
  }

  return {
    ok: true,
    status: 200,
    data: {
      card_id: card?.card_id || card?.id || "",
      deck_id: card?.deck_id || null,
      kind: card?.kind || "pronunciation",
      reference_text: referenceText,
      card_explanation: explanation || null,
      has_recording: hasRecording,
      recording_status: status,
      matched_terms: refTerms.filter((w) => spokenSet.has(w)),
      missing_terms: spokenTerms.length ? refTerms.filter((w) => !spokenSet.has(w)) : [],
      extra_terms: spokenTerms.filter((w) => !refSet.has(w)),
      intelligibility_focus: "Busca claridad en las palabras de contenido y pausas naturales entre frases.",
      pronunciation_notes: notes,
      workflow_steps: [
        "Escuchar",
        "Shadowing",
        "Grabar o repetir en voz alta",
        "Comparar y autocalificar",
      ],
      evaluation_disclaimer:
        "La comparación de términos usa tu transcripción. El audio es solo para tu autorevisión (Datos demo).",
    },
    error: "",
  };
}

function isAbortErr(err) {
  return Boolean(err && (err.name === "AbortError" || err.code === "ABORT_ERR"));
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

function pickRecorderMimeType(MediaRecorderCtor) {
  if (!MediaRecorderCtor || typeof MediaRecorderCtor.isTypeSupported !== "function") {
    return "audio/webm";
  }
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/ogg;codecs=opus",
    "audio/ogg",
    "audio/mp4",
    "audio/wav",
  ];
  for (const candidate of candidates) {
    try {
      if (MediaRecorderCtor.isTypeSupported(candidate)) return candidate;
    } catch {
      // Ignore unsupported probe
    }
  }
  return "audio/webm";
}

export function createPronunciationController(options = {}) {
  const {
    apiClient,
    getUserMedia = typeof navigator !== "undefined" && navigator.mediaDevices?.getUserMedia
      ? (constraints) => navigator.mediaDevices.getUserMedia(constraints)
      : null,
    MediaRecorderCtor = typeof MediaRecorder !== "undefined" ? MediaRecorder : null,
    createObjectURL = (blob) => URL.createObjectURL(blob),
    revokeObjectURL = (url) => URL.revokeObjectURL(url),
    onStateChange = () => {},
  } = options;

  const micSupported = Boolean(getUserMedia && MediaRecorderCtor);

  // Per-card authoritative server clip records (persisted across card switches & bfcache)
  const cardRecords = new Map();
  // Demo-mode in-memory recordings (never touch real API)
  const demoClips = new Map();

  let activeCardId = "";
  let activeCard = null;
  let activeReveal = null;
  let activeDemoFullCard = null;
  let isDemoMode = false;
  let eligible = false;

  // Listen (reference audio)
  let refAudioLoading = false;
  let refAudioUrl = "";
  let refAudioError = "";
  let refAudioSeq = 0;
  let refAudioAbortController = null;

  // Consent & Mic / Fallback
  let consentGranted = false;
  let microphoneAvailable = micSupported;
  let micError = "";

  // Active capture session
  let captureState = "idle"; // "idle" | "requesting_mic" | "recording" | "stopping"
  let captureError = "";
  let captureToken = 0;
  let activeSession = null;

  // Compare
  let spokenTranscript = "";
  let learnerNotes = "";
  let compareLoading = false;
  let compareResult = null;
  let compareError = "";
  let compareSeq = 0;
  let compareAbortController = null;

  function notify() {
    onStateChange(getSnapshot());
  }

  function getOrCreateRecord(cardId) {
    let rec = cardRecords.get(cardId);
    if (!rec) {
      rec = {
        cardId,
        serverStatus: "unknown", // "unknown" | "loading" | "none" | "saved" | "restore_error" | "cleanup_pending" | "cleanup_failed"
        serverClipUrl: "",
        serverClipMeta: null,
        serverError: "",
        inFlightUploads: new Set(),
        inFlightDeletes: new Set(),
        inFlightRestore: null,
        restoreSeq: 0,
        mutationSeq: 0,
        needsReconcile: false,
        withdrawnCleanupRequired: false,
        withdrawnAbortUncertain: false,
        withdrawnCleanupError: "",
        withdrawnUploadCompletedSeq: 0,
        latestDeleteStartSeq: 0,
      };
      cardRecords.set(cardId, rec);
    }
    return rec;
  }

  function clearRecordClip(record) {
    if (record.serverClipUrl) {
      revokeObjectURL(record.serverClipUrl);
      record.serverClipUrl = "";
    }
    record.serverClipMeta = null;
  }

  function setRecordClip(record, blob, meta = null) {
    const nextUrl = createObjectURL(blob);
    if (record.serverClipUrl) {
      revokeObjectURL(record.serverClipUrl);
    }
    record.serverClipUrl = nextUrl;
    record.serverClipMeta = meta;
  }

  function clearRefAudio() {
    refAudioSeq += 1;
    if (refAudioAbortController) {
      refAudioAbortController.abort();
      refAudioAbortController = null;
    }
    if (refAudioUrl) {
      revokeObjectURL(refAudioUrl);
      refAudioUrl = "";
    }
    refAudioLoading = false;
    refAudioError = "";
  }

  function invalidateCompare({ clearResult = false } = {}) {
    compareSeq += 1;
    if (compareAbortController) {
      compareAbortController.abort();
      compareAbortController = null;
    }
    compareLoading = false;
    if (clearResult) {
      compareResult = null;
      compareError = "";
    }
  }

  function teardownActiveCapture() {
    const session = activeSession;
    captureToken += 1;
    activeSession = null;
    captureState = "idle";
    if (!session) return;
    session.aborted = true;
    session.intent = "cancel";
    stopMediaStream(session.stream);
    if (session.recorder && session.recorder.state !== "inactive") {
      try {
        session.recorder.stop();
      } catch {
        // Ignore recorder stop errors during teardown
      }
    }
  }

  function enterMicFallback(message) {
    microphoneAvailable = false;
    micError =
      message ||
      "Micrófono no disponible o permiso denegado. Puedes continuar en modo sin micrófono usando tu transcripción o notas.";
    // Issue #136: invalidate any in-flight recorded-mode compare when switching to fallback
    invalidateCompare({ clearResult: false });
  }

  function getSnapshot() {
    const record = activeCardId
      ? isDemoMode
        ? demoClips.get(activeCardId) || null
        : cardRecords.get(activeCardId) || null
      : null;

    let serverStatus = "none";
    let serverClipUrl = "";
    let serverClipMeta = null;
    let serverError = "";
    let uploading = false;
    let deleting = false;
    let reconciling = false;
    let withdrawnCleanupRequired = false;
    let withdrawnCleanupError = "";

    if (isDemoMode) {
      if (record?.url) {
        serverStatus = "saved";
        serverClipUrl = record.url;
        serverClipMeta = record.meta || null;
      }
    } else if (record) {
      serverStatus = record.serverStatus;
      serverClipUrl = record.withdrawnCleanupRequired ? "" : record.serverClipUrl;
      serverClipMeta = record.withdrawnCleanupRequired ? null : record.serverClipMeta;
      serverError = record.serverError;
      uploading = record.inFlightUploads.size > 0;
      deleting = record.inFlightDeletes.size > 0;
      reconciling = Boolean(record.inFlightRestore && record.needsReconcile);
      withdrawnCleanupRequired = record.withdrawnCleanupRequired;
      withdrawnCleanupError = record.withdrawnCleanupError;
    }

    const hasSavedClip = serverStatus === "saved" && !withdrawnCleanupRequired && Boolean(serverClipUrl);
    const canRecord =
      eligible &&
      consentGranted &&
      microphoneAvailable &&
      captureState === "idle" &&
      !deleting;
    const canCompare =
      eligible &&
      !compareLoading &&
      captureState === "idle" &&
      !uploading;

    return {
      cardId: activeCardId,
      eligible,
      refAudioLoading,
      refAudioUrl,
      refAudioError,
      consentGranted,
      microphoneAvailable,
      micSupported,
      micError,
      captureState,
      captureError,
      serverStatus,
      serverClipUrl,
      serverClipMeta,
      serverError,
      uploading,
      deleting,
      reconciling,
      withdrawnCleanupRequired,
      withdrawnCleanupError,
      spokenTranscript,
      learnerNotes,
      compareLoading,
      compareResult,
      compareError,
      canRecord,
      canCompare,
      hasSavedClip,
    };
  }

  async function restoreServerClip(cardId) {
    if (!cardId || isDemoMode || !apiClient) return;
    const record = getOrCreateRecord(cardId);
    record.restoreSeq += 1;
    const seq = record.restoreSeq;
    const mutationSeqAtStart = record.mutationSeq;

    if (record.inFlightRestore?.abortController) {
      record.inFlightRestore.abortController.abort();
    }
    const abortController = new AbortController();
    record.inFlightRestore = { seq, abortController, mutationSeqAtStart };

    if (record.serverStatus === "unknown" || record.serverStatus === "restore_error") {
      record.serverStatus = "loading";
      record.serverError = "";
      if (cardId === activeCardId) notify();
    }

    let res;
    try {
      res = await apiClient.getPronunciationRecording(cardId, { signal: abortController.signal });
    } catch (err) {
      res = isAbortErr(err)
        ? { ok: false, status: -1, blob: null, mediaType: "", error: "Solicitud cancelada", aborted: true }
        : { ok: false, status: 0, blob: null, mediaType: "", error: "No se pudo verificar la grabación." };
    }

    if (record.inFlightRestore?.seq === seq) {
      record.inFlightRestore = null;
    }
    if (seq !== record.restoreSeq || res.aborted) {
      return;
    }

    // If a mutation (POST/DELETE) was in flight or occurred during this GET, defer to
    // the mutation / post-drain reconciliation instead of overwriting with stale GET data.
    if (
      record.mutationSeq !== mutationSeqAtStart ||
      record.inFlightUploads.size > 0 ||
      record.inFlightDeletes.size > 0
    ) {
      if (record.serverStatus === "loading") {
        record.serverStatus = record.serverClipUrl ? "saved" : "none";
        if (cardId === activeCardId) notify();
      }
      return;
    }

    // Issue #142: never expose a withdrawn or abort-uncertain clip as saved,
    // even if consent is later re-enabled without a new consented upload.
    if (record.withdrawnCleanupRequired || record.withdrawnAbortUncertain) {
      if (res.status === 404) {
        clearRecordClip(record);
        record.serverStatus = "none";
        record.serverError = "";
        record.withdrawnCleanupRequired = false;
        record.withdrawnCleanupError = "";
      } else if (res.ok && res.blob) {
        clearRecordClip(record);
        record.withdrawnCleanupRequired = true;
        if (record.serverStatus !== "cleanup_failed") {
          record.serverStatus = "cleanup_pending";
          record.withdrawnCleanupError = "";
          deleteRecording(cardId, { isWithdrawnCleanup: true });
        } else {
          record.withdrawnCleanupError =
            record.withdrawnCleanupError ||
            "La grabación retirada aún existe en el servidor. Reintenta eliminarla.";
        }
      } else {
        clearRecordClip(record);
        record.withdrawnCleanupRequired = true;
        record.serverStatus = "cleanup_failed";
        record.withdrawnCleanupError =
          record.withdrawnCleanupError ||
          res.error ||
          "La grabación retirada aún puede existir en el servidor. Reintenta eliminarla.";
      }
      if (cardId === activeCardId) notify();
      return;
    }

    if (res.ok && res.blob) {
      setRecordClip(record, res.blob, {
        media_type: res.mediaType || normalizeMediaType(res.blob.type),
        size_bytes: res.blob.size,
      });
      record.serverStatus = "saved";
      record.serverError = "";
      record.withdrawnCleanupRequired = false;
      record.withdrawnAbortUncertain = false;
      record.withdrawnCleanupError = "";
    } else if (res.status === 404) {
      clearRecordClip(record);
      record.serverStatus = "none";
      record.serverError = "";
      record.withdrawnCleanupRequired = false;
      record.withdrawnCleanupError = "";
    } else {
      // Issue #136: surface transient GET failure with retry & delete recovery controls
      record.serverStatus = "restore_error";
      record.serverError =
        res.error || "No se pudo cargar la grabación guardada. Puedes reintentar o eliminarla.";
    }

    if (cardId === activeCardId) notify();
  }

  function drainAndReconcile(cardId) {
    const record = getOrCreateRecord(cardId);
    if (record.inFlightUploads.size > 0 || record.inFlightDeletes.size > 0) {
      return;
    }

    // Priority 1: consent-withdrawn upload cleanup (Issue #142)
    if (record.withdrawnCleanupRequired) {
      const needsFreshDelete =
        record.latestDeleteStartSeq === 0 ||
        record.withdrawnUploadCompletedSeq > record.latestDeleteStartSeq;
      if (needsFreshDelete) {
        deleteRecording(cardId, { isWithdrawnCleanup: true });
      }
      return;
    }

    // Priority 2: overlapping POST/DELETE reconciliation (Issues #138, #140)
    if (record.needsReconcile) {
      record.needsReconcile = false;
      restoreServerClip(cardId);
    }
  }

  async function uploadRecording(cardId, blob) {
    if (!cardId || !blob) return;
    // Issue #140: never send POST without active consent
    if (!consentGranted) return;

    if (blob.size <= 0) {
      if (cardId === activeCardId) {
        captureError = "La grabación está vacía. Intenta hablar más cerca del micrófono.";
        notify();
      }
      return;
    }
    if (blob.size > MAX_RECORDING_BYTES) {
      if (cardId === activeCardId) {
        captureError = "La grabación supera el límite de 512 KiB. Graba un intento más breve.";
        notify();
      }
      return;
    }

    if (isDemoMode) {
      const prev = demoClips.get(cardId);
      if (prev?.url) revokeObjectURL(prev.url);
      demoClips.set(cardId, {
        url: createObjectURL(blob),
        meta: { media_type: normalizeMediaType(blob.type), size_bytes: blob.size },
      });
      if (cardId === activeCardId) {
        captureError = "";
        notify();
      }
      return;
    }

    const record = getOrCreateRecord(cardId);
    record.mutationSeq += 1;
    const abortController = new AbortController();
    const job = {
      id: record.mutationSeq,
      cardId,
      blob,
      abortController,
      withdrawn: false,
      overlapped: false,
    };

    if (record.inFlightDeletes.size > 0 || record.inFlightUploads.size > 0) {
      job.overlapped = true;
      for (const delJob of record.inFlightDeletes) {
        delJob.overlapped = true;
      }
      for (const upJob of record.inFlightUploads) {
        upJob.overlapped = true;
      }
      record.needsReconcile = true;
    }

    record.inFlightUploads.add(job);
    // Invalidate any in-flight restore GET
    record.restoreSeq += 1;
    if (record.inFlightRestore?.abortController) {
      record.inFlightRestore.abortController.abort();
      record.inFlightRestore = null;
    }
    if (cardId === activeCardId) {
      captureError = "";
      notify();
    }

    const mediaType = normalizeMediaType(blob.type);
    let res;
    try {
      res = await apiClient.uploadPronunciationRecording(cardId, blob, {
        mediaType,
        signal: abortController.signal,
      });
    } catch (err) {
      res = isAbortErr(err)
        ? { ok: false, status: -1, data: null, error: "Solicitud cancelada", aborted: true }
        : { ok: false, status: 0, data: null, error: "Error de red al guardar la grabación." };
    }

    record.inFlightUploads.delete(job);
    record.mutationSeq += 1;

    // Branch 1: Consent was withdrawn while this upload was in flight (Issue #142)
    if (job.withdrawn) {
      const serverMayHaveStored =
        res.ok ||
        Boolean(res.aborted) ||
        !DEFINITIVE_NO_STORE_STATUSES.has(res.status);
      if (serverMayHaveStored) {
        clearRecordClip(record);
        record.withdrawnCleanupRequired = true;
        if (Boolean(res.aborted) || res.status === 0) {
          record.withdrawnAbortUncertain = true;
        }
        record.withdrawnUploadCompletedSeq = record.mutationSeq;
        if (record.serverStatus !== "cleanup_failed") {
          record.serverStatus = "cleanup_pending";
        }
        drainAndReconcile(cardId);
      } else if (
        job.overlapped ||
        record.needsReconcile ||
        record.inFlightDeletes.size > 0 ||
        record.inFlightUploads.size > 0
      ) {
        record.needsReconcile = true;
        drainAndReconcile(cardId);
      } else if (record.serverStatus === "loading" && !record.withdrawnCleanupRequired) {
        restoreServerClip(cardId);
      } else {
        drainAndReconcile(cardId);
      }
      if (cardId === activeCardId) notify();
      return;
    }

    // Branch 2: Overlapped with DELETE or another POST (Issues #136, #138, #140)
    if (
      job.overlapped ||
      record.needsReconcile ||
      record.inFlightDeletes.size > 0 ||
      record.inFlightUploads.size > 0
    ) {
      // Clear any stale older clip URL so stale take A is never played while reconciling
      clearRecordClip(record);
      record.needsReconcile = true;
      if (!res.ok && !res.aborted && cardId === activeCardId) {
        captureError = res.error || "No se pudo guardar la grabación.";
      }
      drainAndReconcile(cardId);
      if (cardId === activeCardId) notify();
      return;
    }

    // Branch 3: Clean upload completion (including cross-navigation Issue #138)
    if (res.ok) {
      setRecordClip(record, blob, res.data || { media_type: mediaType, size_bytes: blob.size });
      record.serverStatus = "saved";
      record.serverError = "";
      record.withdrawnCleanupRequired = false;
      record.withdrawnAbortUncertain = false;
      record.withdrawnCleanupError = "";
      if (cardId === activeCardId) captureError = "";
    } else {
      if (!res.aborted && cardId === activeCardId) {
        captureError = res.error || "No se pudo guardar la grabación.";
      }
      if (
        record.serverStatus === "loading" &&
        record.inFlightUploads.size === 0 &&
        record.inFlightDeletes.size === 0 &&
        !record.withdrawnCleanupRequired
      ) {
        restoreServerClip(cardId);
      }
    }

    if (cardId === activeCardId) notify();
  }

  async function deleteRecording(cardId = activeCardId, { isWithdrawnCleanup = false } = {}) {
    if (!cardId) return;

    // Issue #142: deleting while a replacement capture is active or stopping immediately aborts it
    if (!isWithdrawnCleanup && cardId === activeCardId) {
      teardownActiveCapture();
    }

    if (isDemoMode) {
      const prev = demoClips.get(cardId);
      if (prev?.url) revokeObjectURL(prev.url);
      demoClips.delete(cardId);
      if (cardId === activeCardId) notify();
      return;
    }

    const record = getOrCreateRecord(cardId);
    record.mutationSeq += 1;
    const startSeq = record.mutationSeq;
    record.latestDeleteStartSeq = startSeq;
    const job = {
      id: startSeq,
      cardId,
      isWithdrawnCleanup,
      overlapped: false,
    };

    if (record.inFlightUploads.size > 0) {
      job.overlapped = true;
      for (const upJob of record.inFlightUploads) {
        upJob.overlapped = true;
      }
      record.needsReconcile = true;
    }

    record.inFlightDeletes.add(job);
    record.restoreSeq += 1;
    if (record.inFlightRestore?.abortController) {
      record.inFlightRestore.abortController.abort();
      record.inFlightRestore = null;
    }
    if (isWithdrawnCleanup) {
      clearRecordClip(record);
      record.serverStatus = "cleanup_pending";
      record.withdrawnCleanupError = "";
    }
    if (cardId === activeCardId) notify();

    let res;
    try {
      res = await apiClient.deletePronunciationRecording(cardId);
    } catch (err) {
      res = isAbortErr(err)
        ? { ok: false, status: -1, error: "Solicitud cancelada", aborted: true }
        : { ok: false, status: 0, error: "Error de red al eliminar la grabación." };
    }

    record.inFlightDeletes.delete(job);
    record.mutationSeq += 1;
    const confirmedDeleted = Boolean(res.ok || res.status === 204);
    const succeeded = Boolean(confirmedDeleted || res.status === 404);

    // Branch 1: Withdrawn-consent cleanup (Issue #142)
    if (record.withdrawnCleanupRequired) {
      clearRecordClip(record);
      if (succeeded) {
        const hasNewerWithdrawnUpload =
          record.inFlightUploads.size > 0 || record.withdrawnUploadCompletedSeq > startSeq;
        if (hasNewerWithdrawnUpload) {
          drainAndReconcile(cardId);
        } else {
          record.withdrawnCleanupRequired = false;
          // A 404 after an AbortError withdrawn upload does NOT prove the late POST
          // won't still commit on the server; keep withdrawnAbortUncertain until a
          // confirmed DELETE 204 or a new consented 201 upload.
          if (confirmedDeleted) {
            record.withdrawnAbortUncertain = false;
          }
          record.withdrawnCleanupError = "";
          record.needsReconcile = false;
          record.serverStatus = "none";
          record.serverError = "";
        }
      } else {
        // Cleanup failed (e.g. 503): keep consent off, never display withdrawn clip as saved
        record.serverStatus = "cleanup_failed";
        record.withdrawnCleanupError =
          res.error || "No se pudo eliminar la grabación retirada del servidor. Reintenta eliminarla.";
        record.needsReconcile = false;
      }
      if (cardId === activeCardId) notify();
      return;
    }

    // Branch 2: Overlapped with POST (Issues #138, #140)
    if (job.overlapped || record.needsReconcile || record.inFlightUploads.size > 0) {
      clearRecordClip(record);
      record.needsReconcile = true;
      if (!succeeded) {
        record.serverError = res.error || "No se pudo eliminar la grabación.";
      }
      drainAndReconcile(cardId);
      if (cardId === activeCardId) notify();
      return;
    }

    // Branch 3: Clean delete completion (including cross-navigation / bfcache Issue #138)
    if (succeeded) {
      clearRecordClip(record);
      if (confirmedDeleted) {
        record.withdrawnAbortUncertain = false;
      }
      record.serverStatus = "none";
      record.serverError = "";
    } else {
      record.serverError = res.error || "No se pudo eliminar la grabación.";
      if (record.serverStatus === "loading") {
        record.serverStatus = "restore_error";
      }
    }

    if (cardId === activeCardId) notify();
  }

  function openCard(card, { reveal = null, demoMode = false, demoFullCard = null } = {}) {
    const nextCardId = card?.card_id ? String(card.card_id) : "";
    const nextEligible = isPronunciationEligible(card, reveal);

    if (nextCardId && nextCardId === activeCardId && demoMode === isDemoMode) {
      activeCard = card;
      activeReveal = reveal;
      activeDemoFullCard = demoFullCard;
      eligible = nextEligible;
      if (eligible && !isDemoMode) {
        const record = getOrCreateRecord(nextCardId);
        if (record.serverStatus === "unknown") {
          restoreServerClip(nextCardId);
        }
      }
      notify();
      return;
    }

    leaveCard({ silent: true });
    activeCardId = nextCardId;
    activeCard = card || null;
    activeReveal = reveal;
    activeDemoFullCard = demoFullCard;
    isDemoMode = Boolean(demoMode);
    eligible = nextEligible;

    captureError = "";
    micError = "";
    spokenTranscript = "";
    learnerNotes = "";
    compareResult = null;
    compareError = "";

    if (eligible && activeCardId && !isDemoMode) {
      const record = getOrCreateRecord(activeCardId);
      if (!(record.withdrawnCleanupRequired && record.inFlightDeletes.size > 0)) {
        restoreServerClip(activeCardId);
      }
    }
    notify();
  }

  function leaveCard({ silent = false } = {}) {
    teardownActiveCapture();
    clearRefAudio();
    invalidateCompare({ clearResult: true });
    // Intentionally keep cardRecords intact so in-flight POST/DELETE finish & reconcile (Issue #138)
    activeCardId = "";
    activeCard = null;
    activeReveal = null;
    activeDemoFullCard = null;
    eligible = false;
    captureError = "";
    micError = "";
    if (!silent) notify();
  }

  function handlePageShow({ persisted = false } = {}) {
    if (!activeCardId || !eligible || isDemoMode) return;
    const record = getOrCreateRecord(activeCardId);
    if (record.inFlightDeletes.size === 0 && record.inFlightUploads.size === 0) {
      if (!record.withdrawnCleanupRequired) {
        restoreServerClip(activeCardId);
      }
    }
    if (persisted) {
      notify();
    }
  }

  function resetAll() {
    leaveCard({ silent: true });
    for (const record of cardRecords.values()) {
      record.restoreSeq += 1;
      record.inFlightRestore?.abortController?.abort();
      record.inFlightRestore = null;
      for (const up of record.inFlightUploads) {
        up.abortController.abort();
      }
      record.inFlightUploads.clear();
      record.inFlightDeletes.clear();
      clearRecordClip(record);
    }
    cardRecords.clear();
    for (const clip of demoClips.values()) {
      if (clip?.url) revokeObjectURL(clip.url);
    }
    demoClips.clear();
    consentGranted = false;
    microphoneAvailable = micSupported;
    notify();
  }

  async function loadReferenceAudio() {
    if (!activeCardId || !eligible || refAudioLoading) return;
    if (isDemoMode) {
      refAudioError =
        "Audio de referencia Polly deshabilitado en Datos demo. Usa la transcripción para hacer shadowing.";
      notify();
      return;
    }

    const cardId = activeCardId;
    refAudioSeq += 1;
    const seq = refAudioSeq;
    if (refAudioAbortController) refAudioAbortController.abort();
    refAudioAbortController = new AbortController();
    refAudioLoading = true;
    refAudioError = "";
    notify();

    let res;
    try {
      res = await apiClient.pronunciationAudio(cardId, { signal: refAudioAbortController.signal });
    } catch (err) {
      res = isAbortErr(err)
        ? { ok: false, status: -1, blob: null, error: "Solicitud cancelada", aborted: true }
        : { ok: false, status: 0, blob: null, error: "No se pudo cargar el audio de referencia." };
    }

    if (seq !== refAudioSeq || cardId !== activeCardId || res.aborted) return;
    refAudioAbortController = null;
    refAudioLoading = false;

    if (res.ok && res.blob) {
      if (refAudioUrl) revokeObjectURL(refAudioUrl);
      refAudioUrl = createObjectURL(res.blob);
      refAudioError = "";
    } else if (res.status === 503) {
      refAudioError =
        "Audio de referencia no disponible (Polly deshabilitado por defecto). Revela la tarjeta para hacer shadowing con el texto.";
    } else {
      refAudioError = res.error || "No se pudo obtener el audio de referencia.";
    }
    notify();
  }

  function setConsent(granted) {
    const next = Boolean(granted);
    if (consentGranted === next) return;
    consentGranted = next;

    if (!next) {
      // Issue #140: immediately cancel/tear down any active or stopping capture
      teardownActiveCapture();
      captureError = "";

      // Issue #142: abort any in-flight uploads; each upload decides on settlement
      // whether server DELETE cleanup is required (preserving prior saved takes when
      // a withdrawn replacement is rejected with a definitive non-stored status).
      if (!isDemoMode) {
        for (const record of cardRecords.values()) {
          if (record.inFlightUploads.size > 0) {
            for (const upJob of record.inFlightUploads) {
              upJob.withdrawn = true;
              upJob.abortController.abort();
            }
          }
        }
      }
    }
    notify();
  }

  function setMicrophoneFallback(useFallback) {
    if (useFallback) {
      teardownActiveCapture();
      enterMicFallback("Modo sin micrófono activo. Puedes comparar usando tu transcripción y notas.");
    } else {
      microphoneAvailable = micSupported;
      micError = micSupported
        ? ""
        : "Este navegador no soporta grabación de micrófono.";
    }
    notify();
  }

  async function startRecording() {
    if (!activeCardId || !eligible || !consentGranted || !microphoneAvailable) return;
    if (captureState !== "idle") return;

    if (!getUserMedia || !MediaRecorderCtor) {
      enterMicFallback(
        "Tu navegador no soporta grabación de micrófono. Continúa en modo sin micrófono."
      );
      notify();
      return;
    }

    const cardId = activeCardId;
    captureToken += 1;
    const token = captureToken;
    const session = {
      token,
      cardId,
      stream: null,
      recorder: null,
      chunks: [],
      aborted: false,
      intent: "save",
    };
    activeSession = session;
    captureState = "requesting_mic";
    captureError = "";
    micError = "";
    notify();

    let stream;
    try {
      stream = await getUserMedia({ audio: true });
    } catch {
      if (session !== activeSession || session.token !== captureToken || session.aborted) {
        return;
      }
      activeSession = null;
      captureState = "idle";
      enterMicFallback(
        "Permiso de micrófono denegado o micrófono no disponible. Cambiamos automáticamente al modo sin micrófono."
      );
      notify();
      return;
    }

    // If canceled, consent withdrawn, or switched cards while waiting for getUserMedia
    if (
      session !== activeSession ||
      session.token !== captureToken ||
      session.aborted ||
      !consentGranted ||
      activeCardId !== cardId
    ) {
      stopMediaStream(stream);
      return;
    }

    session.stream = stream;
    const mimeType = pickRecorderMimeType(MediaRecorderCtor);
    let recorder;
    try {
      recorder = new MediaRecorderCtor(stream, mimeType ? { mimeType } : undefined);
    } catch {
      try {
        recorder = new MediaRecorderCtor(stream);
      } catch {
        stopMediaStream(stream);
        activeSession = null;
        captureState = "idle";
        enterMicFallback("No se pudo iniciar el grabador de audio. Usa el modo sin micrófono.");
        notify();
        return;
      }
    }

    session.recorder = recorder;
    recorder.ondataavailable = (ev) => {
      if (session !== activeSession || session.token !== captureToken || session.aborted) return;
      if (ev?.data && ev.data.size > 0) {
        session.chunks.push(ev.data);
      }
    };
    recorder.onerror = () => {
      if (session !== activeSession || session.token !== captureToken || session.aborted) return;
      teardownActiveCapture();
      captureError = "Ocurrió un error al grabar audio. Intenta de nuevo o usa el modo sin micrófono.";
      notify();
    };
    recorder.onstop = () => {
      stopMediaStream(session.stream);
      // Issues #140 & #142: ignore late stop callbacks from canceled/aborted/stale captures
      if (
        session !== activeSession ||
        session.token !== captureToken ||
        session.aborted ||
        session.intent !== "save" ||
        !consentGranted ||
        activeCardId !== cardId
      ) {
        return;
      }
      activeSession = null;
      captureState = "idle";
      const finalType = normalizeMediaType(recorder.mimeType || mimeType);
      const blob = new Blob(session.chunks, { type: finalType });
      uploadRecording(cardId, blob);
    };

    captureState = "recording";
    try {
      recorder.start();
    } catch {
      teardownActiveCapture();
      captureError = "No se pudo iniciar la grabación.";
    }
    notify();
  }

  function stopAndSaveRecording() {
    if (!activeSession || captureState !== "recording") return;
    if (!consentGranted) {
      teardownActiveCapture();
      notify();
      return;
    }
    activeSession.intent = "save";
    captureState = "stopping";
    notify();
    try {
      activeSession.recorder.stop();
    } catch {
      teardownActiveCapture();
      captureError = "No se pudo detener la grabación.";
      notify();
    }
  }

  function cancelRecording() {
    teardownActiveCapture();
    notify();
  }

  function retryRestore() {
    if (!activeCardId || isDemoMode) return;
    restoreServerClip(activeCardId);
  }

  function retryCleanupDelete() {
    if (!activeCardId || isDemoMode) return;
    deleteRecording(activeCardId, { isWithdrawnCleanup: true });
  }

  function setSpokenTranscript(value) {
    spokenTranscript = String(value ?? "");
  }

  function setLearnerNotes(value) {
    learnerNotes = String(value ?? "");
  }

  async function compare() {
    if (!activeCardId || !eligible || compareLoading) return;
    // Issue #136: never allow starting compare during requesting_mic / recording / stopping
    if (captureState !== "idle") return;

    const cardId = activeCardId;
    const payload = {
      microphone_available: Boolean(microphoneAvailable),
      spoken_transcript: spokenTranscript.trim() || null,
      learner_notes: learnerNotes.trim() || null,
    };

    if (isDemoMode) {
      const hasRec = Boolean(demoClips.get(cardId)?.url);
      const res = buildDemoComparison(
        activeDemoFullCard || activeCard,
        activeReveal,
        payload,
        hasRec
      );
      if (res.ok) {
        compareResult = res.data;
        compareError = "";
      } else {
        compareError = res.error;
      }
      notify();
      return;
    }

    const record = cardRecords.get(cardId);
    if (record && record.inFlightUploads.size > 0) return;

    compareSeq += 1;
    const seq = compareSeq;
    if (compareAbortController) compareAbortController.abort();
    compareAbortController = new AbortController();
    compareLoading = true;
    compareError = "";
    notify();

    let res;
    try {
      res = await apiClient.comparePronunciation(cardId, payload, {
        signal: compareAbortController.signal,
      });
    } catch (err) {
      res = isAbortErr(err)
        ? { ok: false, status: -1, data: null, error: "Solicitud cancelada", aborted: true }
        : { ok: false, status: 0, data: null, error: "No se pudo comparar la pronunciación." };
    }

    if (seq !== compareSeq || cardId !== activeCardId || res.aborted) return;
    compareAbortController = null;
    compareLoading = false;

    if (res.ok && res.data) {
      compareResult = res.data;
      compareError = "";
    } else {
      compareError = res.error || "No se pudo completar la comparación.";
    }
    notify();
  }

  return {
    getSnapshot,
    openCard,
    leaveCard,
    handlePageShow,
    resetAll,
    loadReferenceAudio,
    setConsent,
    setMicrophoneFallback,
    startRecording,
    stopAndSaveRecording,
    cancelRecording,
    deleteRecording,
    retryRestore,
    retryCleanupDelete,
    setSpokenTranscript,
    setLearnerNotes,
    compare,
  };
}
