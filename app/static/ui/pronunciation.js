/**
 * Pronunciation & shadowing practice controller for TechCards SRS.
 *
 * Separates per-card server recording state from transient view/capture state
 * so cross-navigation uploads, bfcache restores, interleaved replacement takes,
 * and failed deletes reconcile accurately against server truth.
 */

export const MAX_RECORDING_BYTES = 512 * 1024;

export const PRONUNCIATION_ELIGIBLE_KINDS = new Set([
  "pronunciation",
  "vocabulary",
  "sentence",
  "interview_phrase",
  "listening",
]);

export const SUPPORTED_MEDIA_TYPES = new Set([
  "audio/webm",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/mpeg",
  "audio/mp4",
]);

const PREFERRED_RECORDER_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/ogg",
  "audio/mp4",
];

export function isPronunciationEligible(card) {
  return Boolean(card && PRONUNCIATION_ELIGIBLE_KINDS.has(card.kind));
}

export function normalizeMediaType(rawType) {
  const cleaned = String(rawType || "")
    .split(";", 1)[0]
    .trim()
    .toLowerCase();
  if (SUPPORTED_MEDIA_TYPES.has(cleaned)) return cleaned;
  return "audio/webm";
}

function pickRecorderMimeType(MediaRecorderCtor) {
  if (!MediaRecorderCtor || typeof MediaRecorderCtor.isTypeSupported !== "function") {
    return "";
  }
  for (const mime of PREFERRED_RECORDER_MIME_TYPES) {
    try {
      if (MediaRecorderCtor.isTypeSupported(mime)) return mime;
    } catch {
      // Ignore unsupported mime probe errors.
    }
  }
  return "";
}

function formatMicRejectionReason(err) {
  const name = err?.name || "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    return "Permiso de micrófono denegado. Practica en modo sin micrófono usando tu transcripción y notas.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "No se detectó ningún micrófono disponible. Practica en modo sin micrófono.";
  }
  return "No se pudo acceder al micrófono. Practica en modo sin micrófono usando tu transcripción y notas.";
}

function extractTerms(text) {
  const matches = String(text || "")
    .toLowerCase()
    .match(/[\p{L}\p{N}_']+/gu);
  if (!matches) return [];
  return Array.from(new Set(matches));
}

export function buildDemoComparison(card, payload, hasRecording) {
  const referenceText = card?.back || card?.front || "";
  const reference = extractTerms(referenceText);
  const spoken = extractTerms(payload.spoken_transcript || "");
  const spokenSet = new Set(spoken);
  const referenceSet = new Set(reference);

  const notes = ["Stress the words that carry meaning. Pause between clauses."];
  if (card?.explanation) notes.push(card.explanation);
  if (payload.learner_notes) notes.push(payload.learner_notes);

  let status = "microphone_denied_fallback";
  if (payload.microphone_available) {
    status = hasRecording ? "recorded" : "transcript_only";
  }

  return {
    card_id: card?.id || card?.card_id || "",
    deck_id: card?.deck_id || null,
    kind: card?.kind || "pronunciation",
    reference_text: referenceText,
    card_explanation: card?.explanation || null,
    has_recording: hasRecording,
    recording_status: status,
    matched_terms: reference.filter((word) => spokenSet.has(word)),
    missing_terms: spoken.length > 0 ? reference.filter((word) => !spokenSet.has(word)) : [],
    extra_terms: spoken.filter((word) => !referenceSet.has(word)),
    intelligibility_focus: "Listen for clear content words and natural phrase breaks.",
    pronunciation_notes: notes,
    workflow_steps: ["Listen", "Shadow", "Record or repeat aloud", "Compare and self-grade"],
    evaluation_disclaimer: "Term matching uses your transcript. Audio is for self-review.",
  };
}

function createEmptyServerRecord() {
  return {
    status: "idle", // "idle" | "loading" | "saved" | "none" | "error"
    blob: null,
    audioUrl: "",
    mediaType: "",
    sizeBytes: 0,
    expiresInSeconds: 0,
    error: "",
    inFlightRestores: new Set(),
    inFlightUploads: new Map(),
    inFlightDeletes: new Set(),
    lastUploadSuccessStartSeq: 0,
    lastDeleteSuccessStartSeq: 0,
    lastDeleteSuccessEndSeq: 0,
    lastMutationEndSeq: 0,
  };
}

function createEmptyViewState() {
  return {
    cardId: "",
    cardKind: "",
    eligible: false,
    workflowStep: "listen", // "listen" | "shadow" | "record" | "compare"
    shadowLoopCount: 0,
    referenceAudioLoading: false,
    referenceAudioUrl: "",
    referenceAudioError: "",
    consentGranted: false,
    captureState: "idle", // "idle" | "requesting_mic" | "recording"
    captureError: "",
    microphoneMode: "available", // "available" | "fallback"
    fallbackReason: "",
    spokenTranscript: "",
    learnerNotes: "",
    comparing: false,
    compareError: "",
    comparison: null,
  };
}

export function createPronunciationController(deps = {}) {
  const api = deps.api;
  const getMediaDevices =
    deps.getMediaDevices ||
    (() => (typeof navigator !== "undefined" ? navigator.mediaDevices : null));
  const getMediaRecorderCtor =
    deps.getMediaRecorderCtor ||
    (() => (typeof MediaRecorder !== "undefined" ? MediaRecorder : null));
  const createMediaRecorder =
    deps.createMediaRecorder ||
    ((stream, options) => {
      const Ctor = getMediaRecorderCtor();
      return options && options.mimeType ? new Ctor(stream, options) : new Ctor(stream);
    });
  const createObjectUrl =
    deps.createObjectUrl || ((blob) => URL.createObjectURL(blob));
  const revokeObjectUrl =
    deps.revokeObjectUrl || ((url) => URL.revokeObjectURL(url));
  const onChange = deps.onChange || (() => {});
  const isDemoMode = deps.isDemoMode || (() => false);
  const getDemoCard = deps.getDemoCard || (() => null);

  let opSeq = 0;
  let referenceAudioSeq = 0;
  let captureSeq = 0;
  let compareSeq = 0;

  const serverRecords = new Map();
  let viewState = createEmptyViewState();

  let activeStream = null;
  let activeRecorder = null;
  let activeChunks = [];
  let activeRecorderMimeType = "audio/webm";
  let compareAbortController = null;
  let referenceAbortController = null;

  function nextOpSeq() {
    opSeq += 1;
    return opSeq;
  }

  function getOrCreateRecord(cardId) {
    let record = serverRecords.get(cardId);
    if (!record) {
      record = createEmptyServerRecord();
      serverRecords.set(cardId, record);
    }
    return record;
  }

  function safeRevoke(url) {
    if (!url) return;
    try {
      revokeObjectUrl(url);
    } catch {
      // Ignore revoke errors in constrained environments.
    }
  }

  function revokeRecordUrl(record) {
    if (record && record.audioUrl) {
      safeRevoke(record.audioUrl);
      record.audioUrl = "";
    }
  }

  function clearReferenceAudio() {
    referenceAudioSeq += 1;
    if (referenceAbortController) {
      referenceAbortController.abort();
      referenceAbortController = null;
    }
    if (viewState.referenceAudioUrl) {
      safeRevoke(viewState.referenceAudioUrl);
      viewState.referenceAudioUrl = "";
    }
    viewState.referenceAudioLoading = false;
    viewState.referenceAudioError = "";
  }

  function invalidateCompare() {
    compareSeq += 1;
    if (compareAbortController) {
      compareAbortController.abort();
      compareAbortController = null;
    }
    viewState.comparing = false;
    viewState.compareError = "";
  }

  function stopStreamTracks(stream) {
    if (!stream || typeof stream.getTracks !== "function") return;
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore already-stopped tracks.
      }
    }
  }

  function teardownLocalCapture() {
    captureSeq += 1;
    const recorder = activeRecorder;
    const stream = activeStream;
    activeRecorder = null;
    activeStream = null;
    activeChunks = [];
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      recorder.onerror = null;
      if (recorder.state && recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch {
          // Ignore recorder stop errors during teardown.
        }
      }
    }
    stopStreamTracks(stream);
    viewState.captureState = "idle";
  }

  function setServerClipSaved(cardId, record, { blob, mediaType, sizeBytes, expiresInSeconds }) {
    revokeRecordUrl(record);
    record.status = "saved";
    record.blob = blob;
    record.mediaType = mediaType || normalizeMediaType(blob?.type);
    record.sizeBytes = sizeBytes ?? (blob?.size || 0);
    record.expiresInSeconds = expiresInSeconds ?? record.expiresInSeconds ?? 0;
    if (viewState.cardId === cardId && blob) {
      record.audioUrl = createObjectUrl(blob);
    }
  }

  function setServerClipNone(record) {
    revokeRecordUrl(record);
    record.status = "none";
    record.blob = null;
    record.mediaType = "";
    record.sizeBytes = 0;
    record.expiresInSeconds = 0;
  }

  function notifyIfActive(cardId) {
    if (cardId === undefined || viewState.cardId === cardId) {
      onChange();
    }
  }

  function getState() {
    const cardId = viewState.cardId;
    const record = cardId ? serverRecords.get(cardId) || createEmptyServerRecord() : createEmptyServerRecord();
    const hasServerRecording = record.status === "saved";
    const uploading = record.inFlightUploads.size > 0;
    const deleting = record.inFlightDeletes.size > 0;
    const hasTranscript = viewState.spokenTranscript.trim().length > 0;

    return {
      cardId: viewState.cardId,
      cardKind: viewState.cardKind,
      eligible: viewState.eligible,
      workflowStep: viewState.workflowStep,
      shadowLoopCount: viewState.shadowLoopCount,
      referenceAudioLoading: viewState.referenceAudioLoading,
      referenceAudioUrl: viewState.referenceAudioUrl,
      referenceAudioError: viewState.referenceAudioError,
      consentGranted: viewState.consentGranted,
      captureState: viewState.captureState,
      captureError: viewState.captureError,
      microphoneMode: viewState.microphoneMode,
      fallbackReason: viewState.fallbackReason,
      spokenTranscript: viewState.spokenTranscript,
      learnerNotes: viewState.learnerNotes,
      comparing: viewState.comparing,
      compareError: viewState.compareError,
      comparison: viewState.comparison,
      serverStatus: record.status,
      serverAudioUrl: record.audioUrl,
      serverMediaType: record.mediaType,
      serverSizeBytes: record.sizeBytes,
      serverExpiresInSeconds: record.expiresInSeconds,
      serverError: record.error,
      hasServerRecording,
      uploading,
      deleting,
      canRecord:
        viewState.eligible &&
        viewState.consentGranted &&
        viewState.microphoneMode === "available" &&
        viewState.captureState === "idle" &&
        !uploading,
      canCompare:
        viewState.eligible &&
        !viewState.comparing &&
        viewState.captureState !== "requesting_mic" &&
        viewState.captureState !== "recording" &&
        (viewState.microphoneMode === "fallback" || hasServerRecording || hasTranscript),
      canDelete:
        viewState.eligible &&
        !deleting &&
        (hasServerRecording || record.status === "error" || uploading),
      canRetryRestore:
        viewState.eligible &&
        (record.status === "error" ||
          (record.status === "saved" && !record.audioUrl && Boolean(record.error))),
    };
  }

  async function restoreRecording(cardId = viewState.cardId) {
    if (!cardId || isDemoMode()) return;
    const record = getOrCreateRecord(cardId);
    const startSeq = nextOpSeq();
    record.inFlightRestores.add(startSeq);
    if (record.status === "idle" || record.status === "error") {
      record.status = "loading";
      record.error = "";
      notifyIfActive(cardId);
    }

    const res = await api.getPronunciationRecording(cardId);
    record.inFlightRestores.delete(startSeq);

    // Discard stale GET snapshots superseded by a completed POST 201 or DELETE 204.
    if (startSeq < record.lastMutationEndSeq) {
      notifyIfActive(cardId);
      return;
    }

    if (res.ok && res.blob) {
      // Preserve restored server clip even while mic is pending or recording a replacement take.
      setServerClipSaved(cardId, record, {
        blob: res.blob,
        mediaType: res.mediaType || normalizeMediaType(res.blob.type),
        sizeBytes: res.blob.size,
        expiresInSeconds: record.expiresInSeconds,
      });
      record.error = "";
    } else if (res.status === 404) {
      setServerClipNone(record);
      record.error = "";
    } else if (!res.aborted) {
      if (record.status !== "saved" || !record.audioUrl) {
        record.status = "error";
      }
      record.error = res.error || "No se pudo consultar la grabación en el servidor.";
    }

    notifyIfActive(cardId);
  }

  function activateCard(card) {
    const prevCardId = viewState.cardId;
    if (prevCardId) {
      revokeRecordUrl(serverRecords.get(prevCardId));
    }
    teardownLocalCapture();
    clearReferenceAudio();
    invalidateCompare();

    const prevConsent = viewState.consentGranted;
    viewState = createEmptyViewState();
    viewState.consentGranted = prevConsent;

    if (!card || !isPronunciationEligible(card)) {
      notifyIfActive();
      return;
    }

    const cardId = String(card.card_id || card.id || "");
    viewState.cardId = cardId;
    viewState.cardKind = card.kind;
    viewState.eligible = true;

    const record = getOrCreateRecord(cardId);
    if (record.status === "saved" && record.blob && !record.audioUrl) {
      record.audioUrl = createObjectUrl(record.blob);
    }

    notifyIfActive(cardId);
    if (!isDemoMode()) {
      restoreRecording(cardId);
    }
  }

  function deactivateView() {
    if (viewState.cardId) {
      revokeRecordUrl(serverRecords.get(viewState.cardId));
    }
    teardownLocalCapture();
    clearReferenceAudio();
    invalidateCompare();
    const prevConsent = viewState.consentGranted;
    viewState = createEmptyViewState();
    viewState.consentGranted = prevConsent;
  }

  function handlePageHide() {
    if (viewState.cardId) {
      revokeRecordUrl(serverRecords.get(viewState.cardId));
    }
    teardownLocalCapture();
    clearReferenceAudio();
    invalidateCompare();
  }

  function handlePageShow({ persisted = false } = {}) {
    if (!viewState.cardId || !viewState.eligible) return;
    if (isDemoMode()) {
      const record = serverRecords.get(viewState.cardId);
      if (record && record.status === "saved" && record.blob && !record.audioUrl) {
        record.audioUrl = createObjectUrl(record.blob);
      }
      notifyIfActive(viewState.cardId);
      return;
    }
    if (persisted || !serverRecords.get(viewState.cardId)?.audioUrl) {
      restoreRecording(viewState.cardId);
    }
  }

  function resetForModeChange() {
    teardownLocalCapture();
    clearReferenceAudio();
    invalidateCompare();
    for (const record of serverRecords.values()) {
      revokeRecordUrl(record);
    }
    serverRecords.clear();
    viewState = createEmptyViewState();
  }

  function invalidateCard(cardId) {
    const key = String(cardId || "");
    const record = serverRecords.get(key);
    if (record) {
      revokeRecordUrl(record);
      serverRecords.delete(key);
    }
    if (viewState.cardId === key) {
      viewState.comparison = null;
      notifyIfActive(key);
    }
  }

  function setWorkflowStep(step) {
    if (!["listen", "shadow", "record", "compare"].includes(step)) return;
    viewState.workflowStep = step;
    notifyIfActive();
  }

  function markShadowPass() {
    if (!viewState.eligible) return;
    viewState.shadowLoopCount += 1;
    viewState.workflowStep = "shadow";
    notifyIfActive();
  }

  async function loadReferenceAudio() {
    if (!viewState.cardId || !viewState.eligible || viewState.referenceAudioLoading) return;
    const cardId = viewState.cardId;
    if (isDemoMode()) {
      viewState.referenceAudioError =
        "Audio Polly deshabilitado en Datos demo. Usa el texto de referencia para practicar shadowing.";
      notifyIfActive(cardId);
      return;
    }

    referenceAudioSeq += 1;
    const reqSeq = referenceAudioSeq;
    if (referenceAbortController) referenceAbortController.abort();
    referenceAbortController = typeof AbortController !== "undefined" ? new AbortController() : null;

    viewState.referenceAudioLoading = true;
    viewState.referenceAudioError = "";
    notifyIfActive(cardId);

    const res = await api.pronunciationAudio(cardId, {
      signal: referenceAbortController?.signal,
    });
    if (reqSeq !== referenceAudioSeq || viewState.cardId !== cardId) {
      return;
    }

    viewState.referenceAudioLoading = false;
    if (res.ok && res.blob) {
      if (viewState.referenceAudioUrl) safeRevoke(viewState.referenceAudioUrl);
      viewState.referenceAudioUrl = createObjectUrl(res.blob);
      viewState.workflowStep = "listen";
    } else if (res.status === 503) {
      viewState.referenceAudioError =
        "Audio de referencia Polly no disponible en este servidor. Revela la tarjeta para practicar con el texto.";
    } else if (!res.aborted) {
      viewState.referenceAudioError = res.error;
    }
    notifyIfActive(cardId);
  }

  function setConsent(granted) {
    viewState.consentGranted = Boolean(granted);
    if (!viewState.consentGranted) {
      if (viewState.captureState !== "idle") {
        teardownLocalCapture();
      }
      viewState.captureError = "";
    }
    notifyIfActive();
  }

  function setSpokenTranscript(text, { silent = false } = {}) {
    viewState.spokenTranscript = String(text ?? "");
    if (!silent) notifyIfActive();
  }

  function setLearnerNotes(text, { silent = false } = {}) {
    viewState.learnerNotes = String(text ?? "");
    if (!silent) notifyIfActive();
  }

  function enableFallbackMode(reason = "") {
    teardownLocalCapture();
    invalidateCompare();
    viewState.comparison = null;
    viewState.microphoneMode = "fallback";
    viewState.fallbackReason =
      reason ||
      "Modo sin micrófono activo. Practica en voz alta y compara con tu transcripción y notas.";
    viewState.captureError = "";
    notifyIfActive();
  }

  function retryMicrophoneMode() {
    invalidateCompare();
    viewState.comparison = null;
    viewState.microphoneMode = "available";
    viewState.fallbackReason = "";
    viewState.captureError = "";
    notifyIfActive();
  }

  async function uploadRecording(cardId, blob, mediaType) {
    const cleanType = normalizeMediaType(mediaType || blob?.type);
    const record = getOrCreateRecord(cardId);

    if (!blob || blob.size === 0) {
      if (viewState.cardId === cardId) {
        viewState.captureError = "La grabación está vacía. Intenta grabar de nuevo.";
        notifyIfActive(cardId);
      }
      return;
    }
    if (blob.size > MAX_RECORDING_BYTES) {
      if (viewState.cardId === cardId) {
        viewState.captureError = "La grabación supera el límite de 512 KiB. Graba una toma más corta.";
        notifyIfActive(cardId);
      }
      return;
    }

    if (isDemoMode()) {
      setServerClipSaved(cardId, record, {
        blob,
        mediaType: cleanType,
        sizeBytes: blob.size,
        expiresInSeconds: 3600,
      });
      record.error = "";
      if (viewState.cardId === cardId) {
        viewState.captureError = "";
        viewState.workflowStep = "compare";
      }
      notifyIfActive(cardId);
      return;
    }

    const startSeq = nextOpSeq();
    record.inFlightUploads.set(startSeq, { blob, mediaType: cleanType, sizeBytes: blob.size });
    if (viewState.cardId === cardId) {
      viewState.captureError = "";
    }
    notifyIfActive(cardId);

    const res = await api.uploadPronunciationRecording(cardId, blob, { mediaType: cleanType });
    record.inFlightUploads.delete(startSeq);

    if (res.ok) {
      const endSeq = nextOpSeq();
      // If a newer upload already succeeded, keep the newer take.
      if (record.lastUploadSuccessStartSeq > startSeq) {
        notifyIfActive(cardId);
        return;
      }
      // If a DELETE that started after this upload started already returned 204,
      // the server may have executed DELETE before POST (leaving this clip saved)
      // or POST before DELETE (leaving no clip). Re-sync with the server instead
      // of discarding 201 and guessing.
      if (record.lastDeleteSuccessStartSeq > startSeq) {
        record.lastMutationEndSeq = endSeq;
        notifyIfActive(cardId);
        await restoreRecording(cardId);
        return;
      }
      record.lastUploadSuccessStartSeq = startSeq;
      record.lastMutationEndSeq = endSeq;
      setServerClipSaved(cardId, record, {
        blob,
        mediaType: res.data?.media_type || cleanType,
        sizeBytes: res.data?.size_bytes ?? blob.size,
        expiresInSeconds: res.data?.expires_in_seconds ?? 3600,
      });
      record.error = "";
      if (viewState.cardId === cardId) {
        viewState.workflowStep = "compare";
      }
    } else if (!res.aborted) {
      if (viewState.cardId === cardId) {
        viewState.captureError = res.error || "No se pudo guardar la grabación.";
      }
    }

    notifyIfActive(cardId);
  }

  async function startRecording() {
    if (!viewState.cardId || !viewState.eligible) return;
    if (!viewState.consentGranted) {
      viewState.captureError = "Marca primero el consentimiento de grabación local.";
      notifyIfActive();
      return;
    }
    if (viewState.captureState !== "idle") return;

    const cardId = viewState.cardId;
    const mediaDevices = getMediaDevices();
    const MediaRecorderCtor = getMediaRecorderCtor();
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== "function" || !MediaRecorderCtor) {
      enableFallbackMode(
        "Tu navegador no soporta grabación de micrófono en este contexto. Usa el modo sin micrófono."
      );
      return;
    }

    captureSeq += 1;
    const reqCaptureSeq = captureSeq;
    viewState.captureState = "requesting_mic";
    viewState.captureError = "";
    viewState.workflowStep = "record";
    notifyIfActive(cardId);

    let stream;
    try {
      stream = await mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      if (reqCaptureSeq !== captureSeq || viewState.cardId !== cardId || !viewState.consentGranted) {
        return;
      }
      // Automatic microphone-denied fallback invalidates any in-flight comparison.
      enableFallbackMode(formatMicRejectionReason(err));
      return;
    }

    if (reqCaptureSeq !== captureSeq || viewState.cardId !== cardId || !viewState.consentGranted) {
      stopStreamTracks(stream);
      return;
    }

    const chosenMime = pickRecorderMimeType(MediaRecorderCtor);
    let recorder;
    try {
      recorder = createMediaRecorder(stream, chosenMime ? { mimeType: chosenMime } : undefined);
    } catch {
      stopStreamTracks(stream);
      enableFallbackMode(
        "No se pudo iniciar la grabadora de audio. Usa el modo sin micrófono."
      );
      return;
    }

    const chunks = [];
    activeStream = stream;
    activeRecorder = recorder;
    activeChunks = chunks;
    activeRecorderMimeType = normalizeMediaType(recorder.mimeType || chosenMime || "audio/webm");

    recorder.ondataavailable = (event) => {
      if (event?.data && event.data.size > 0) {
        chunks.push(event.data);
      }
    };

    recorder.onerror = () => {
      if (reqCaptureSeq !== captureSeq || viewState.cardId !== cardId) return;
      teardownLocalCapture();
      viewState.captureError = "Ocurrió un error durante la grabación. Intenta de nuevo.";
      notifyIfActive(cardId);
    };

    recorder.start();
    viewState.captureState = "recording";
    notifyIfActive(cardId);
  }

  function cancelRecording() {
    if (viewState.captureState === "idle") return;
    teardownLocalCapture();
    viewState.captureError = "";
    notifyIfActive();
  }

  function stopRecording() {
    if (viewState.captureState !== "recording" || !activeRecorder) return;
    const cardId = viewState.cardId;
    const recorder = activeRecorder;
    const stream = activeStream;
    const mimeType = activeRecorderMimeType;
    const chunks = activeChunks;
    const reqCaptureSeq = captureSeq;

    activeRecorder = null;
    activeStream = null;
    activeChunks = [];
    viewState.captureState = "idle";

    return new Promise((resolve) => {
      let finalized = false;
      const finish = () => {
        if (finalized) return;
        finalized = true;
        stopStreamTracks(stream);
        if (reqCaptureSeq !== captureSeq) {
          resolve();
          return;
        }
        const blob = new Blob(chunks, { type: mimeType });
        uploadRecording(cardId, blob, mimeType).then(resolve);
      };

      recorder.onstop = finish;
      try {
        recorder.stop();
      } catch {
        finish();
      }
    });
  }

  async function deleteRecording(cardId = viewState.cardId) {
    if (!cardId) return;
    const record = getOrCreateRecord(cardId);
    if (record.inFlightDeletes.size > 0) return;

    if (isDemoMode()) {
      setServerClipNone(record);
      record.error = "";
      if (viewState.cardId === cardId && viewState.comparison?.recording_status === "recorded") {
        viewState.comparison = null;
      }
      notifyIfActive(cardId);
      return;
    }

    const startSeq = nextOpSeq();
    record.inFlightDeletes.add(startSeq);
    record.error = "";
    notifyIfActive(cardId);

    // Do NOT invalidate in-flight uploads; if DELETE fails while a replacement
    // upload succeeds, the upload's 201 must still reconcile to the server's active take.
    const res = await api.deletePronunciationRecording(cardId);
    record.inFlightDeletes.delete(startSeq);

    if (res.ok || res.status === 404) {
      const endSeq = nextOpSeq();
      record.lastDeleteSuccessStartSeq = Math.max(record.lastDeleteSuccessStartSeq, startSeq);
      record.lastDeleteSuccessEndSeq = endSeq;
      record.lastMutationEndSeq = endSeq;

      if (record.lastUploadSuccessStartSeq > startSeq) {
        // A newer upload started after this delete started and already succeeded;
        // ask the server for ground truth rather than guessing.
        notifyIfActive(cardId);
        if (viewState.cardId === cardId) {
          await restoreRecording(cardId);
        }
        return;
      }

      setServerClipNone(record);
      record.error = "";
      if (viewState.cardId === cardId && viewState.comparison?.recording_status === "recorded") {
        viewState.comparison = null;
      }
    } else if (!res.aborted) {
      // Preserve whatever clip state is currently authoritative (including a newer take B).
      record.error = res.error || "No se pudo eliminar la grabación del servidor.";
    }

    notifyIfActive(cardId);
  }

  async function compare() {
    if (!viewState.cardId || !viewState.eligible) return;
    if (
      viewState.comparing ||
      viewState.captureState === "requesting_mic" ||
      viewState.captureState === "recording"
    ) {
      return;
    }

    const cardId = viewState.cardId;
    const record = serverRecords.get(cardId);
    const hasRecording = record?.status === "saved";
    const payload = {
      microphone_available: viewState.microphoneMode === "available",
      spoken_transcript: viewState.spokenTranscript.trim() || null,
      learner_notes: viewState.learnerNotes.trim() || null,
    };

    if (payload.microphone_available && !hasRecording && !payload.spoken_transcript) {
      viewState.compareError =
        "Graba una toma o escribe tu transcripción antes de comparar.";
      notifyIfActive(cardId);
      return;
    }

    if (isDemoMode()) {
      const demoCard = getDemoCard(cardId);
      viewState.comparison = buildDemoComparison(demoCard, payload, hasRecording);
      viewState.compareError = "";
      viewState.workflowStep = "compare";
      notifyIfActive(cardId);
      return;
    }

    compareSeq += 1;
    const reqSeq = compareSeq;
    if (compareAbortController) compareAbortController.abort();
    compareAbortController = typeof AbortController !== "undefined" ? new AbortController() : null;

    viewState.comparing = true;
    viewState.compareError = "";
    notifyIfActive(cardId);

    const res = await api.comparePronunciation(cardId, payload, {
      signal: compareAbortController?.signal,
    });

    if (reqSeq !== compareSeq || viewState.cardId !== cardId) {
      return;
    }

    viewState.comparing = false;
    if (res.ok) {
      viewState.comparison = res.data;
      viewState.workflowStep = "compare";
    } else if (!res.aborted) {
      viewState.compareError = res.error || "No se pudo comparar la pronunciación.";
    }
    notifyIfActive(cardId);
  }

  return {
    getState,
    activateCard,
    deactivateView,
    handlePageHide,
    handlePageShow,
    resetForModeChange,
    invalidateCard,
    restoreRecording,
    setWorkflowStep,
    markShadowPass,
    loadReferenceAudio,
    setConsent,
    setSpokenTranscript,
    setLearnerNotes,
    enableFallbackMode,
    retryMicrophoneMode,
    startRecording,
    cancelRecording,
    stopRecording,
    deleteRecording,
    compare,
  };
}
