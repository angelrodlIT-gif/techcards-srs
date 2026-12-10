/**
 * Pronunciation & Shadowing state machine and controller for TechCards SRS.
 *
 * Designed as a pure, dependency-injected ES module so browser runtime and
 * deterministic Node.js race-condition tests exercise the exact same logic.
 */

export const PRONUNCIATION_ELIGIBLE_KINDS = new Set([
  "pronunciation",
  "vocabulary",
  "sentence",
  "interview_phrase",
  "listening",
]);

export const ALLOWED_AUDIO_MEDIA_TYPES = [
  "audio/webm",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/mpeg",
  "audio/mp4",
];

export const MAX_RECORDING_BYTES = 512 * 1024;

export function isPronunciationEligible(card) {
  return Boolean(card && PRONUNCIATION_ELIGIBLE_KINDS.has(card.kind));
}

export function normalizeAudioMediaType(rawType) {
  if (!rawType || typeof rawType !== "string") return "audio/webm";
  const base = rawType.split(";", 1)[0].trim().toLowerCase();
  if (ALLOWED_AUDIO_MEDIA_TYPES.includes(base)) return base;
  return "audio/webm";
}

export function pickSupportedRecorderMimeType(MediaRecorderCtor) {
  if (!MediaRecorderCtor || typeof MediaRecorderCtor.isTypeSupported !== "function") {
    return "";
  }
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/ogg;codecs=opus",
    "audio/ogg",
    "audio/mp4",
  ];
  for (const mime of candidates) {
    try {
      if (MediaRecorderCtor.isTypeSupported(mime)) return mime;
    } catch {
      // Ignore probe errors
    }
  }
  return "";
}

export function createInitialPronunciationState(card = null) {
  const eligible = isPronunciationEligible(card);
  return {
    cardId: card ? String(card.card_id) : "",
    eligible,
    panelOpen: Boolean(card && card.kind === "pronunciation"),

    // Listen (reference audio)
    refAudioLoading: false,
    refAudioUrl: "",
    refAudioError: "",

    // Recording mode & consent
    mode: "microphone", // "microphone" | "fallback"
    microphoneAvailable: true,
    fallbackReason: "",
    recordingConsent: false,

    // Active capture lifecycle
    captureState: "idle", // "idle" | "requesting_mic" | "recording" | "uploading"
    captureError: "",

    // Server-persisted clip state (take A / restored / uploaded)
    restoreState: "idle", // "idle" | "loading" | "found" | "empty" | "error"
    restoreError: "",
    hasServerRecording: false,
    savedClipUrl: "",
    savedClipMeta: null, // { mediaType, sizeBytes, expiresInSeconds? }

    // Delete lifecycle
    deleting: false,
    deleteError: "",

    // Compare lifecycle
    spokenTranscript: "",
    learnerNotes: "",
    compareLoading: false,
    compareError: "",
    compareResult: null,
  };
}

/**
 * Pure UI flags derived from pronunciation state so rendering and tests share
 * the exact same invariants.
 */
export function getPronunciationUiFlags(p) {
  const isCapturing = p.captureState === "recording" || p.captureState === "requesting_mic";
  return {
    isCapturing,
    showActiveCaptureStrip: isCapturing,
    canRecord:
      p.eligible &&
      p.mode === "microphone" &&
      p.recordingConsent &&
      p.captureState === "idle" &&
      !p.deleting,
    canCompare:
      p.eligible &&
      p.captureState === "idle" &&
      !p.deleting &&
      !p.compareLoading,
    canDeleteSavedClip:
      p.eligible &&
      !p.deleting &&
      (p.hasServerRecording || Boolean(p.savedClipUrl) || p.restoreState === "error"),
    showRestoreRecovery: p.restoreState === "error",
  };
}

function formatMicError(err) {
  const name = err?.name || "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "Permiso de micrófono denegado. Activamos el modo sin micrófono para que puedas practicar shadowing en voz alta y comparar con transcripción opcional.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "No se detectó un micrófono disponible. Activamos el modo sin micrófono para continuar practicando.";
  }
  if (name === "SecurityError") {
    return "El navegador bloqueó el micrófono en este contexto. Usa el modo sin micrófono o abre la app en localhost.";
  }
  return "No se pudo acceder al micrófono. Activamos el modo sin micrófono para que continúes practicando.";
}

function extractTerms(text) {
  const matches = String(text || "")
    .toLowerCase()
    .match(/[a-z0-9_']+/g);
  return Array.from(new Set(matches || []));
}

/**
 * Local offline comparison for explicit Demo Mode (mirrors backend
 * app/pronunciation.py without inventing acoustic/percentage scores).
 */
export function buildDemoPronunciationCompare(card, fullCard, payload, hasRecording) {
  const referenceText = fullCard?.back || card?.front || "";
  const explanation = fullCard?.explanation || null;
  const referenceTerms = extractTerms(referenceText);
  const spokenTerms = extractTerms(payload.spoken_transcript || "");
  const spokenSet = new Set(spokenTerms);
  const refSet = new Set(referenceTerms);

  const notes = ["Stress the words that carry meaning. Pause between clauses."];
  if (explanation) notes.push(explanation);
  if (payload.learner_notes) notes.push(payload.learner_notes);

  let status = "microphone_denied_fallback";
  if (payload.microphone_available) {
    status = hasRecording ? "recorded" : "transcript_only";
  }

  return {
    card_id: String(card.card_id),
    deck_id: card.deck_id ? String(card.deck_id) : null,
    kind: card.kind,
    reference_text: referenceText,
    card_explanation: explanation,
    has_recording: Boolean(hasRecording),
    recording_status: status,
    matched_terms: referenceTerms.filter((w) => spokenSet.has(w)),
    missing_terms: spokenTerms.length ? referenceTerms.filter((w) => !spokenSet.has(w)) : [],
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
      // Ignore track stop errors
    }
  }
}

export function createPronunciationController(deps) {
  const {
    getStudy,
    isDemoMode,
    getDemoCard = () => null,
    api,
    render = () => {},
    toast = { show: () => {} },
    getMediaDevices = () =>
      typeof navigator !== "undefined" ? navigator.mediaDevices : null,
    getMediaRecorderCtor = () =>
      typeof MediaRecorder !== "undefined" ? MediaRecorder : null,
    createObjectURL = (blob) => URL.createObjectURL(blob),
    revokeObjectURL = (url) => URL.revokeObjectURL(url),
  } = deps;

  let cardEpoch = 0;
  let restoreSeq = 0;
  let refAudioSeq = 0;
  let captureSessionId = 0;
  let clipGeneration = 0;
  let compareSeq = 0;

  let activeStream = null;
  let activeRecorder = null;
  let activeChunks = [];

  function getState() {
    const study = getStudy();
    if (!study.pronunciation) {
      study.pronunciation = createInitialPronunciationState(study.card);
    }
    return study.pronunciation;
  }

  function revokeUrlSafely(url) {
    if (!url) return;
    try {
      revokeObjectURL(url);
    } catch {
      // Ignore revoke errors
    }
  }

  function invalidateCompare({ clearResult = false } = {}) {
    compareSeq += 1;
    const p = getState();
    p.compareLoading = false;
    p.compareError = "";
    if (clearResult) {
      p.compareResult = null;
    }
  }

  function detachRecorderAndStream() {
    const rec = activeRecorder;
    activeRecorder = null;
    activeChunks = [];
    if (rec) {
      rec.ondataavailable = null;
      rec.onstop = null;
      rec.onerror = null;
      try {
        if (rec.state && rec.state !== "inactive") {
          rec.stop();
        }
      } catch {
        // Ignore stop errors
      }
    }
    const stream = activeStream;
    activeStream = null;
    stopMediaStream(stream);
  }

  function cancelActiveCapture() {
    captureSessionId += 1;
    detachRecorderAndStream();
    const p = getState();
    if (p.captureState !== "idle") {
      p.captureState = "idle";
    }
  }

  function clearObjectUrls(p) {
    if (p.refAudioUrl) {
      revokeUrlSafely(p.refAudioUrl);
      p.refAudioUrl = "";
    }
    if (p.savedClipUrl) {
      revokeUrlSafely(p.savedClipUrl);
      p.savedClipUrl = "";
    }
  }

  async function restoreSavedRecording() {
    const study = getStudy();
    const p = getState();
    if (!study.card || !p.eligible || isDemoMode()) return;

    const epoch = cardEpoch;
    const seq = ++restoreSeq;
    const cardId = String(study.card.card_id);

    p.restoreState = "loading";
    p.restoreError = "";
    render();

    const res = await api.getPronunciationRecording(cardId);
    if (epoch !== cardEpoch || seq !== restoreSeq || isDemoMode()) {
      return;
    }

    const current = getState();
    if (res.ok && res.blob) {
      // Preserve server clip A even if the user already started take B
      // (requesting_mic or recording) before this GET resolved!
      if (current.savedClipUrl) revokeUrlSafely(current.savedClipUrl);
      current.savedClipUrl = createObjectURL(res.blob);
      current.hasServerRecording = true;
      current.savedClipMeta = {
        mediaType: res.mediaType || normalizeAudioMediaType(res.blob.type),
        sizeBytes: res.sizeBytes ?? res.blob.size ?? 0,
      };
      current.restoreState = "found";
      current.restoreError = "";
      render();
      return;
    }

    if (res.status === 404) {
      current.restoreState = "empty";
      current.restoreError = "";
      if (!current.hasServerRecording) {
        current.savedClipMeta = null;
      }
      render();
      return;
    }

    // Transient error (network/5xx/403/etc.): expose retry + delete recovery controls.
    current.restoreState = "error";
    current.restoreError =
      res.error || "No se pudo comprobar si existe una grabación guardada en el servidor.";
    render();
  }

  function loadCard(card) {
    cardEpoch += 1;
    restoreSeq += 1;
    refAudioSeq += 1;
    captureSessionId += 1;
    clipGeneration += 1;
    compareSeq += 1;

    detachRecorderAndStream();
    const study = getStudy();
    if (study.pronunciation) {
      clearObjectUrls(study.pronunciation);
    }

    const next = createInitialPronunciationState(card);
    study.pronunciation = next;
    render();

    if (card && next.eligible && !isDemoMode()) {
      restoreSavedRecording();
    }
  }

  function cleanup() {
    cardEpoch += 1;
    restoreSeq += 1;
    refAudioSeq += 1;
    captureSessionId += 1;
    clipGeneration += 1;
    compareSeq += 1;

    detachRecorderAndStream();
    const study = getStudy();
    if (study.pronunciation) {
      clearObjectUrls(study.pronunciation);
      study.pronunciation = createInitialPronunciationState(null);
    }
  }

  function handlePageShow(event) {
    const study = getStudy();
    if (!study.card || !isPronunciationEligible(study.card)) return;
    const p = study.pronunciation;
    const needsRestore =
      Boolean(event?.persisted) ||
      !p ||
      !p.eligible ||
      p.cardId !== String(study.card.card_id);
    if (needsRestore) {
      loadCard(study.card);
    }
  }

  function togglePanel() {
    const p = getState();
    p.panelOpen = !p.panelOpen;
    render();
  }

  async function loadReferenceAudio() {
    const study = getStudy();
    const p = getState();
    if (!study.card || !p.eligible || p.refAudioLoading) return;

    if (isDemoMode()) {
      p.refAudioError =
        "Audio Polly deshabilitado en Datos demo. Usa el texto de referencia para practicar shadowing.";
      render();
      return;
    }

    const epoch = cardEpoch;
    const seq = ++refAudioSeq;
    const cardId = String(study.card.card_id);

    p.refAudioLoading = true;
    p.refAudioError = "";
    render();

    const res = await api.pronunciationAudio(cardId);
    if (epoch !== cardEpoch || seq !== refAudioSeq || isDemoMode()) return;

    const current = getState();
    current.refAudioLoading = false;
    if (res.ok && res.blob) {
      if (current.refAudioUrl) revokeUrlSafely(current.refAudioUrl);
      current.refAudioUrl = createObjectURL(res.blob);
    } else if (res.status === 503) {
      current.refAudioError =
        "Audio de referencia no disponible (Polly deshabilitado por defecto). Practica leyendo y repitiendo el texto en voz alta.";
    } else {
      current.refAudioError = res.error || "No se pudo cargar el audio de referencia.";
    }
    render();
  }

  function setRecordingConsent(consented) {
    const p = getState();
    const nextConsent = Boolean(consented);
    p.recordingConsent = nextConsent;
    p.captureError = "";
    if (!nextConsent && (p.captureState === "requesting_mic" || p.captureState === "recording")) {
      cancelActiveCapture();
      p.captureError = "Consentimiento revocado. Se canceló la captura del micrófono.";
    }
    render();
  }

  function enterFallbackMode(reason) {
    const p = getState();
    cancelActiveCapture();
    p.mode = "fallback";
    p.microphoneAvailable = false;
    p.fallbackReason =
      reason ||
      "Modo sin micrófono activo. Repite la referencia en voz alta y compara con transcripción opcional.";
    p.captureError = "";
    invalidateCompare({ clearResult: true });
    render();
  }

  function exitFallbackMode() {
    const p = getState();
    if (p.captureState !== "idle") return;
    p.mode = "microphone";
    p.microphoneAvailable = true;
    p.fallbackReason = "";
    p.captureError = "";
    invalidateCompare({ clearResult: true });
    render();
  }

  function cancelCapture() {
    const p = getState();
    if (p.captureState !== "requesting_mic" && p.captureState !== "recording") return;
    cancelActiveCapture();
    p.captureError = "";
    render();
  }

  async function finalizeAndUploadRecording(blob, mimeType, epoch, sessionId, cardId) {
    const p = getState();
    if (epoch !== cardEpoch || sessionId !== captureSessionId) return;

    if (!blob || blob.size === 0) {
      p.captureState = "idle";
      p.captureError = "La grabación salió vacía. Intenta hablar de nuevo.";
      render();
      return;
    }

    if (blob.size > MAX_RECORDING_BYTES) {
      p.captureState = "idle";
      p.captureError = "La grabación supera el límite de 512 KB. Intenta una toma más corta.";
      render();
      return;
    }

    const mediaType = normalizeAudioMediaType(mimeType || blob.type);
    const uploadGen = clipGeneration;
    p.captureState = "uploading";
    p.captureError = "";
    invalidateCompare({ clearResult: true });
    render();

    if (isDemoMode()) {
      if (epoch !== cardEpoch || sessionId !== captureSessionId || uploadGen !== clipGeneration) {
        return;
      }
      restoreSeq += 1;
      if (p.savedClipUrl) revokeUrlSafely(p.savedClipUrl);
      p.savedClipUrl = createObjectURL(blob);
      p.hasServerRecording = true;
      p.savedClipMeta = { mediaType, sizeBytes: blob.size };
      p.restoreState = "found";
      p.restoreError = "";
      p.captureState = "idle";
      toast.show("Grabación guardada solo en memoria (Datos demo).", { tone: "success" });
      render();
      return;
    }

    const res = await api.uploadPronunciationRecording(cardId, blob, { mediaType });
    if (epoch !== cardEpoch || sessionId !== captureSessionId || isDemoMode()) return;

    const current = getState();
    if (uploadGen !== clipGeneration) {
      // A delete was initiated while this upload was in-flight; never resurrect the deleted clip.
      if (current.captureState === "uploading") {
        current.captureState = "idle";
        render();
      }
      return;
    }

    current.captureState = "idle";
    if (!res.ok) {
      // Preserve any previously saved server clip (take A) if replacement upload fails!
      current.captureError = res.error || "No se pudo subir la grabación.";
      render();
      return;
    }

    // Supersede any older in-flight restore GET so it cannot overwrite the new take.
    restoreSeq += 1;
    if (current.savedClipUrl) revokeUrlSafely(current.savedClipUrl);
    current.savedClipUrl = createObjectURL(blob);
    current.hasServerRecording = true;
    current.savedClipMeta = {
      mediaType: res.data?.media_type || mediaType,
      sizeBytes: res.data?.size_bytes ?? blob.size,
      expiresInSeconds: res.data?.expires_in_seconds,
    };
    current.restoreState = "found";
    current.restoreError = "";
    current.deleteError = "";
    invalidateCompare({ clearResult: true });
    toast.show("Grabación lista para escuchar y comparar.", { tone: "success" });
    render();
  }

  async function startRecording() {
    const study = getStudy();
    const p = getState();
    if (!study.card || !p.eligible || p.deleting) return;
    if (p.mode !== "microphone") return;
    if (!p.recordingConsent) {
      p.captureError = "Activa el consentimiento de grabación antes de usar el micrófono.";
      render();
      return;
    }
    if (p.captureState !== "idle") return;

    // Starting a replacement take invalidates any in-flight compare request.
    invalidateCompare({ clearResult: true });

    const mediaDevices = getMediaDevices();
    const MediaRecorderCtor = getMediaRecorderCtor();
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== "function" || !MediaRecorderCtor) {
      enterFallbackMode(
        "Este navegador no soporta captura de micrófono. Activamos el modo sin micrófono para practicar."
      );
      return;
    }

    const epoch = cardEpoch;
    const sessionId = ++captureSessionId;
    const cardId = String(study.card.card_id);

    p.captureState = "requesting_mic";
    p.captureError = "";
    render();

    let stream;
    try {
      stream = await mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      if (epoch !== cardEpoch || sessionId !== captureSessionId) {
        return;
      }
      // Automatic microphone-denied fallback + invalidate any in-flight compare.
      const current = getState();
      current.captureState = "idle";
      current.mode = "fallback";
      current.microphoneAvailable = false;
      current.fallbackReason = formatMicError(err);
      current.captureError = "";
      invalidateCompare({ clearResult: true });
      render();
      return;
    }

    const current = getState();
    if (
      epoch !== cardEpoch ||
      sessionId !== captureSessionId ||
      !current.recordingConsent ||
      current.mode !== "microphone"
    ) {
      // Session was invalidated (manual fallback, consent revoked, card changed, or canceled)
      // while getUserMedia() was pending. Release mic tracks immediately and do NOT record.
      stopMediaStream(stream);
      return;
    }

    const preferredMime = pickSupportedRecorderMimeType(MediaRecorderCtor);
    let recorder;
    try {
      recorder = preferredMime
        ? new MediaRecorderCtor(stream, { mimeType: preferredMime })
        : new MediaRecorderCtor(stream);
    } catch (err) {
      stopMediaStream(stream);
      current.captureState = "idle";
      current.captureError = err?.message || "No se pudo iniciar la grabadora de audio.";
      render();
      return;
    }

    activeStream = stream;
    activeRecorder = recorder;
    activeChunks = [];

    recorder.ondataavailable = (event) => {
      if (epoch !== cardEpoch || sessionId !== captureSessionId) return;
      if (event?.data && event.data.size > 0) {
        activeChunks.push(event.data);
      }
    };

    recorder.onerror = () => {
      if (epoch !== cardEpoch || sessionId !== captureSessionId) return;
      detachRecorderAndStream();
      const latest = getState();
      latest.captureState = "idle";
      latest.captureError = "Ocurrió un error al grabar audio. Puedes reintentar o usar el modo sin micrófono.";
      render();
    };

    recorder.onstop = () => {
      const chunks = activeChunks.slice();
      const recordedMime = recorder.mimeType || preferredMime || "audio/webm";
      detachRecorderAndStream();
      if (epoch !== cardEpoch || sessionId !== captureSessionId) return;
      const blob = new Blob(chunks, { type: normalizeAudioMediaType(recordedMime) });
      finalizeAndUploadRecording(blob, recordedMime, epoch, sessionId, cardId);
    };

    try {
      recorder.start();
    } catch (err) {
      detachRecorderAndStream();
      current.captureState = "idle";
      current.captureError = err?.message || "No se pudo iniciar la grabación.";
      render();
      return;
    }

    current.captureState = "recording";
    current.captureError = "";
    render();
  }

  function stopRecording() {
    const p = getState();
    if (p.captureState !== "recording" || !activeRecorder) return;

    // Stopping a replacement take invalidates any in-flight compare request.
    invalidateCompare({ clearResult: true });

    try {
      activeRecorder.stop();
    } catch {
      detachRecorderAndStream();
      p.captureState = "idle";
      p.captureError = "No se pudo detener la grabación correctamente.";
      render();
    }
  }

  async function deleteRecording() {
    const study = getStudy();
    const p = getState();
    if (!study.card || !p.eligible || p.deleting) return;

    const epoch = cardEpoch;
    const cardId = String(study.card.card_id);

    // Invalidate any in-flight upload response so a late POST 201 cannot resurrect a deleted clip.
    clipGeneration += 1;
    if (p.captureState === "uploading") {
      p.captureState = "idle";
    }

    // Do NOT clear savedClipUrl / hasServerRecording / savedClipMeta before DELETE completes!
    p.deleting = true;
    p.deleteError = "";
    invalidateCompare({ clearResult: false });
    render();

    if (isDemoMode()) {
      restoreSeq += 1;
      p.deleting = false;
      if (p.savedClipUrl) revokeUrlSafely(p.savedClipUrl);
      p.savedClipUrl = "";
      p.hasServerRecording = false;
      p.savedClipMeta = null;
      p.restoreState = "empty";
      p.restoreError = "";
      p.deleteError = "";
      p.compareResult = null;
      toast.show("Grabación eliminada en memoria (Datos demo).");
      render();
      return;
    }

    const res = await api.deletePronunciationRecording(cardId);
    if (epoch !== cardEpoch || isDemoMode()) return;

    const current = getState();
    current.deleting = false;
    if (!res.ok) {
      // Preserve savedClipUrl, hasServerRecording, savedClipMeta, and restoreState
      // so the Delete button remains available to retry!
      current.deleteError = res.error || "No se pudo eliminar la grabación del servidor.";
      render();
      return;
    }

    restoreSeq += 1;
    if (current.savedClipUrl) revokeUrlSafely(current.savedClipUrl);
    current.savedClipUrl = "";
    current.hasServerRecording = false;
    current.savedClipMeta = null;
    current.restoreState = "empty";
    current.restoreError = "";
    current.deleteError = "";
    current.compareResult = null;
    toast.show("Grabación eliminada.", { tone: "success" });
    render();
  }

  function setSpokenTranscript(value) {
    const p = getState();
    p.spokenTranscript = String(value ?? "");
  }

  function setLearnerNotes(value) {
    const p = getState();
    p.learnerNotes = String(value ?? "");
  }

  async function comparePronunciation() {
    const study = getStudy();
    const p = getState();
    if (!study.card || !p.eligible) return;

    const flags = getPronunciationUiFlags(p);
    if (!flags.canCompare) return;

    const spokenTrimmed = p.spokenTranscript.trim();
    const notesTrimmed = p.learnerNotes.trim();
    const micAvailable = p.mode === "microphone";

    if (micAvailable && !p.hasServerRecording && !spokenTrimmed) {
      p.compareError =
        "Graba un intento o escribe una transcripción para comparar, o activa el modo sin micrófono.";
      render();
      return;
    }

    const epoch = cardEpoch;
    const seq = ++compareSeq;
    const modeAtStart = p.mode;
    const cardId = String(study.card.card_id);
    const payload = {
      microphone_available: micAvailable,
      spoken_transcript: spokenTrimmed || null,
      learner_notes: notesTrimmed || null,
    };

    p.compareLoading = true;
    p.compareError = "";
    render();

    if (isDemoMode()) {
      if (epoch !== cardEpoch || seq !== compareSeq || p.mode !== modeAtStart) return;
      p.compareLoading = false;
      p.compareResult = buildDemoPronunciationCompare(
        study.card,
        getDemoCard(cardId),
        payload,
        p.hasServerRecording
      );
      render();
      return;
    }

    const res = await api.comparePronunciation(cardId, payload);
    if (
      epoch !== cardEpoch ||
      seq !== compareSeq ||
      isDemoMode() ||
      getState().mode !== modeAtStart
    ) {
      return;
    }

    const current = getState();
    current.compareLoading = false;
    if (!res.ok) {
      current.compareError = res.error || "No se pudo comparar la pronunciación.";
    } else {
      current.compareResult = res.data;
    }
    render();
  }

  return {
    loadCard,
    cleanup,
    handlePageShow,
    togglePanel,
    loadReferenceAudio,
    setRecordingConsent,
    startRecording,
    stopRecording,
    cancelCapture,
    enterFallbackMode,
    exitFallbackMode,
    retryRestoreRecording: restoreSavedRecording,
    deleteRecording,
    setSpokenTranscript,
    setLearnerNotes,
    comparePronunciation,
  };
}
