/**
 * Pure helpers for pronunciation and shadowing practice in the Cabina UI.
 *
 * Focuses on intelligibility and actionable notes; intentionally avoids
 * inventing numeric pronunciation or fluency scores.
 */

export const PRONUNCIATION_ELIGIBLE_KINDS = new Set([
  "pronunciation",
  "vocabulary",
  "sentence",
  "interview_phrase",
  "listening",
]);

export const PRONUNCIATION_MAX_RECORDING_BYTES = 512 * 1024;
export const PRONUNCIATION_MAX_REFERENCE_CHARS = 1000;

export const PRONUNCIATION_BASE_MIME_TYPES = new Set([
  "audio/webm",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/mpeg",
  "audio/mp4",
]);

export const PRONUNCIATION_PREFERRED_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/ogg",
  "audio/mp4",
  "audio/wav",
  "audio/mpeg",
];

export const PRONUNCIATION_WORKFLOW_STEPS = [
  "Escuchar",
  "Shadowing",
  "Grabar o repetir en voz alta",
  "Comparar y autoevaluar",
];

export function isPronunciationEligibleKind(kind) {
  return typeof kind === "string" && PRONUNCIATION_ELIGIBLE_KINDS.has(kind);
}

/**
 * Normalizes a MediaRecorder or Blob MIME type (e.g. "audio/webm;codecs=opus")
 * to its base type if supported by the backend pronunciation recording endpoint.
 */
export function normalizeRecordingMimeType(rawMimeType) {
  if (!rawMimeType || typeof rawMimeType !== "string") return "";
  const base = rawMimeType.split(";", 1)[0].trim().toLowerCase();
  return PRONUNCIATION_BASE_MIME_TYPES.has(base) ? base : "";
}

/**
 * Picks the best MediaRecorder MIME type supported by the current browser
 * that maps to an accepted backend audio media type.
 */
export function pickSupportedRecordingMimeType(mediaRecorderCtor = globalThis.MediaRecorder) {
  if (!mediaRecorderCtor || typeof mediaRecorderCtor.isTypeSupported !== "function") {
    return "";
  }
  for (const candidate of PRONUNCIATION_PREFERRED_MIME_TYPES) {
    try {
      if (mediaRecorderCtor.isTypeSupported(candidate)) {
        return candidate;
      }
    } catch {
      // Ignore browser-specific errors from isTypeSupported
    }
  }
  return "";
}

export function createInitialPronunciationState({ expanded = false } = {}) {
  return {
    expanded: Boolean(expanded),
    refAudioLoading: false,
    refAudioUrl: "",
    refAudioError: "",
    consentGranted: false,
    recordingState: "idle", // "idle" | "requesting_mic" | "recording" | "uploading" | "recorded"
    recordingUrl: "",
    recordingMeta: null, // { media_type, size_bytes, expires_in_seconds, uploaded }
    hasServerRecording: false,
    recordingError: "",
    deletingRecording: false,
    microphoneAvailable: true,
    microphoneFallbackReason: "",
    spokenTranscript: "",
    learnerNotes: "",
    comparing: false,
    compareResult: null,
    compareError: "",
  };
}

/**
 * Maps browser microphone / MediaRecorder errors to an honest Spanish message
 * suitable for switching into the microphone-denied fallback flow.
 */
export function classifyMicrophoneError(err) {
  const name = err?.name || "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    return "Permiso de micrófono denegado o bloqueado. Puedes practicar sin micrófono usando el modo alternativo con transcripción.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "No se detectó ningún micrófono disponible. Puedes practicar sin micrófono usando el modo alternativo con transcripción.";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "El micrófono está ocupado o no se pudo iniciar. Puedes continuar con el modo alternativo sin micrófono.";
  }
  if (name === "UnsupportedRecorderError") {
    return "Este navegador no soporta grabación de audio compatible. Continúa en modo alternativo sin micrófono.";
  }
  return "No se pudo acceder al micrófono. Activa el modo alternativo sin micrófono para comparar con tu transcripción.";
}

export function formatAudioBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "0 B";
  if (n < 1024) return `${Math.round(n)} B`;
  return `${(n / 1024).toFixed(1)} KiB`;
}

export function recordingStatusLabel(status) {
  switch (status) {
    case "recorded":
      return "Grabación lista para autoevaluar";
    case "transcript_only":
      return "Solo transcripción";
    case "microphone_denied_fallback":
      return "Modo sin micrófono (fallback)";
    default:
      return status || "Comparación";
  }
}

function tokenizeTerms(text) {
  if (!text || typeof text !== "string") return [];
  const matches = text.toLowerCase().match(/[\p{L}\p{N}_']+/gu) || [];
  return Array.from(new Set(matches));
}

/**
 * Deterministic in-memory comparison mirroring app/pronunciation.py::comparison
 * for opt-in Demo / Worst-case mode (never writes to the API and never invents scores).
 */
export function buildDemoPronunciationCompare({
  card,
  referenceText,
  explanation = null,
  hasRecording = false,
  microphoneAvailable = true,
  spokenTranscript = "",
  learnerNotes = "",
}) {
  const trimmedTranscript = (spokenTranscript || "").trim();
  const trimmedNotes = (learnerNotes || "").trim();

  if (microphoneAvailable && !hasRecording && !trimmedTranscript) {
    return {
      ok: false,
      status: 409,
      data: null,
      error: "Graba un intento o escribe una transcripción para comparar (o activa el modo sin micrófono).",
    };
  }

  const refTerms = tokenizeTerms(referenceText || "");
  const spokenTerms = tokenizeTerms(trimmedTranscript);
  const spokenSet = new Set(spokenTerms);
  const refSet = new Set(refTerms);

  const notes = ["Stress the words that carry meaning. Pause between clauses."];
  if (explanation) notes.push(explanation);
  if (trimmedNotes) notes.push(trimmedNotes);

  let recordingStatus = "microphone_denied_fallback";
  if (microphoneAvailable) {
    recordingStatus = hasRecording ? "recorded" : "transcript_only";
  }

  return {
    ok: true,
    status: 200,
    error: "",
    data: {
      card_id: card.card_id,
      deck_id: card.deck_id ?? null,
      kind: card.kind,
      reference_text: referenceText || "",
      card_explanation: explanation || null,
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

function stopStreamTracks(stream) {
  if (!stream || typeof stream.getTracks !== "function") return;
  stream.getTracks().forEach((track) => {
    try {
      track.stop();
    } catch {
      // Ignore track stop errors during teardown
    }
  });
}

function idleOrRecordedState(p) {
  return p && (p.recordingUrl || p.recordingMeta || p.hasServerRecording) ? "recorded" : "idle";
}

/**
 * Controller for pronunciation & shadowing practice state, microphone capture,
 * server clip restore/deletion, and intelligibility comparison.
 */
export function createPronunciationController({
  getState,
  getStudySeq,
  getDataModeEpoch,
  getPronunciationSeq,
  bumpPronunciationSeq,
  api,
  toast,
  render,
  getMediaDevices = () => globalThis.navigator?.mediaDevices,
  getMediaRecorderCtor = () => globalThis.window?.MediaRecorder ?? globalThis.MediaRecorder,
  urlApi = globalThis.URL,
}) {
  let activeRecorder = null;
  let activeMediaStream = null;
  let activeRecordingChunks = [];
  let activeRecordingSessionId = 0;
  let compareRequestSeq = 0;

  function invalidateCompare(p = getState().study?.pronunciation) {
    compareRequestSeq += 1;
    if (p) {
      p.comparing = false;
    }
  }

  function isPronunciationStillCurrent(study, cardId, seq, pronSeq, epoch) {
    const state = getState();
    return (
      seq === getStudySeq() &&
      pronSeq === getPronunciationSeq() &&
      epoch === getDataModeEpoch() &&
      state.study === study &&
      study.card?.card_id === cardId
    );
  }

  function stopActiveMicrophone({ discard = false } = {}) {
    if (discard) {
      activeRecordingSessionId += 1;
      activeRecordingChunks = [];
    }
    const recorder = activeRecorder;
    const stream = activeMediaStream;
    activeRecorder = null;
    activeMediaStream = null;
    if (recorder && recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {
        // Ignore recorder stop errors during teardown
      }
    }
    stopStreamTracks(stream);
  }

  function clearStudyPronunciation({ expanded = false } = {}) {
    bumpPronunciationSeq();
    invalidateCompare();
    stopActiveMicrophone({ discard: true });
    const state = getState();
    const prev = state.study?.pronunciation;
    if (prev?.refAudioUrl) {
      urlApi.revokeObjectURL(prev.refAudioUrl);
    }
    if (prev?.recordingUrl) {
      urlApi.revokeObjectURL(prev.recordingUrl);
    }
    if (state.study) {
      state.study.pronunciation = createInitialPronunciationState({ expanded });
    }
  }

  async function restorePronunciationRecording(study, cardId) {
    const state = getState();
    if (
      !study ||
      !cardId ||
      state.demoMode ||
      !study.card ||
      study.card.card_id !== cardId ||
      !isPronunciationEligibleKind(study.card.kind)
    ) {
      return;
    }
    const seq = getStudySeq();
    const pronSeq = getPronunciationSeq();
    const epoch = getDataModeEpoch();

    const res = await api.getPronunciationRecording(cardId);
    if (
      !isPronunciationStillCurrent(study, cardId, seq, pronSeq, epoch) ||
      getState().demoMode
    ) {
      return;
    }
    const p = study.pronunciation;
    if (!p || p.recordingState !== "idle" || p.recordingUrl || p.deletingRecording) {
      return;
    }
    if (!res.ok || !res.blob) {
      return;
    }
    const mediaType = normalizeRecordingMimeType(res.blob.type) || res.blob.type || "audio/webm";
    p.recordingUrl = urlApi.createObjectURL(res.blob);
    p.recordingMeta = {
      media_type: mediaType,
      size_bytes: res.blob.size,
      expires_in_seconds: 3600,
      uploaded: true,
    };
    p.hasServerRecording = true;
    p.recordingState = "recorded";
    render();
  }

  function togglePronunciationPanel() {
    const p = getState().study?.pronunciation;
    if (!p) return;
    const collapsing = p.expanded;
    p.expanded = !p.expanded;
    if (collapsing && (p.recordingState === "recording" || p.recordingState === "requesting_mic")) {
      stopActiveMicrophone({ discard: true });
      p.recordingState = idleOrRecordedState(p);
      p.recordingError = "";
    }
    render();
  }

  async function loadPronunciationAudio() {
    const state = getState();
    const study = state.study;
    const p = study?.pronunciation;
    if (!study?.card || !p || p.refAudioLoading || study.loading) return;
    if (!isPronunciationEligibleKind(study.card.kind)) return;

    if (state.demoMode) {
      p.refAudioError =
        "Audio Polly deshabilitado en Datos demo. Lee la referencia en voz alta para practicar shadowing.";
      render();
      return;
    }

    const seq = getStudySeq();
    const pronSeq = getPronunciationSeq();
    const epoch = getDataModeEpoch();
    const cardId = study.card.card_id;
    p.refAudioLoading = true;
    p.refAudioError = "";
    render();

    const res = await api.pronunciationAudio(cardId);
    if (!isPronunciationStillCurrent(study, cardId, seq, pronSeq, epoch)) {
      return;
    }
    p.refAudioLoading = false;
    if (res.ok && res.blob) {
      if (p.refAudioUrl) urlApi.revokeObjectURL(p.refAudioUrl);
      p.refAudioUrl = urlApi.createObjectURL(res.blob);
    } else if (res.status === 503) {
      p.refAudioError =
        "Audio Polly no disponible (deshabilitado por defecto en este servidor). Haz shadowing leyendo la referencia en voz alta.";
    } else {
      p.refAudioError = res.error;
    }
    render();
  }

  function setPronunciationConsent(granted) {
    const p = getState().study?.pronunciation;
    if (!p) return;
    p.consentGranted = Boolean(granted);
    if (!p.consentGranted) {
      stopActiveMicrophone({ discard: true });
      if (p.recordingState === "recording" || p.recordingState === "requesting_mic") {
        p.recordingState = idleOrRecordedState(p);
        p.recordingError = "";
      }
    }
    render();
  }

  function setPronunciationMicrophoneMode(available) {
    const p = getState().study?.pronunciation;
    if (!p) return;
    const nextAvailable = Boolean(available);
    invalidateCompare(p);
    if (!nextAvailable) {
      stopActiveMicrophone({ discard: true });
      if (p.recordingState === "recording" || p.recordingState === "requesting_mic") {
        p.recordingState = idleOrRecordedState(p);
      }
      p.microphoneAvailable = false;
      p.microphoneFallbackReason =
        p.microphoneFallbackReason ||
        "Modo alternativo sin micrófono activo. Repite en voz alta y escribe tu transcripción para comparar.";
      p.recordingError = "";
    } else {
      p.microphoneAvailable = true;
      p.microphoneFallbackReason = "";
      p.recordingError = "";
    }
    render();
  }

  function setPronunciationTranscript(text) {
    const p = getState().study?.pronunciation;
    if (!p) return;
    p.spokenTranscript = String(text ?? "");
    p.compareError = "";
  }

  function setPronunciationNotes(text) {
    const p = getState().study?.pronunciation;
    if (!p) return;
    p.learnerNotes = String(text ?? "");
  }

  async function startPronunciationRecording() {
    const state = getState();
    const study = state.study;
    const p = study?.pronunciation;
    const cardId = study?.card?.card_id;
    if (
      !cardId ||
      !p ||
      !isPronunciationEligibleKind(study.card.kind) ||
      !p.consentGranted ||
      !p.microphoneAvailable ||
      study.loading ||
      p.deletingRecording ||
      p.recordingState === "requesting_mic" ||
      p.recordingState === "recording" ||
      p.recordingState === "uploading"
    ) {
      return;
    }

    const mediaDevices = getMediaDevices();
    const MediaRecorderCtor = getMediaRecorderCtor();
    if (!mediaDevices?.getUserMedia || typeof MediaRecorderCtor !== "function") {
      p.microphoneAvailable = false;
      p.microphoneFallbackReason = classifyMicrophoneError({ name: "UnsupportedRecorderError" });
      p.recordingError = p.microphoneFallbackReason;
      render();
      return;
    }

    const seq = getStudySeq();
    const pronSeq = getPronunciationSeq();
    const epoch = getDataModeEpoch();
    activeRecordingSessionId += 1;
    const sessionId = activeRecordingSessionId;
    invalidateCompare(p);

    p.recordingState = "requesting_mic";
    p.recordingError = "";
    p.microphoneFallbackReason = "";
    p.compareError = "";
    render();

    let stream;
    try {
      stream = await mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      if (
        sessionId !== activeRecordingSessionId ||
        !isPronunciationStillCurrent(study, cardId, seq, pronSeq, epoch)
      ) {
        return;
      }
      p.recordingState = idleOrRecordedState(p);
      p.microphoneAvailable = false;
      p.microphoneFallbackReason = classifyMicrophoneError(err);
      p.recordingError = p.microphoneFallbackReason;
      render();
      return;
    }

    if (
      sessionId !== activeRecordingSessionId ||
      !isPronunciationStillCurrent(study, cardId, seq, pronSeq, epoch) ||
      !p.consentGranted ||
      !p.microphoneAvailable
    ) {
      stopStreamTracks(stream);
      return;
    }

    const preferredMime = pickSupportedRecordingMimeType(MediaRecorderCtor);
    let recorder;
    try {
      recorder = preferredMime
        ? new MediaRecorderCtor(stream, { mimeType: preferredMime })
        : new MediaRecorderCtor(stream);
    } catch {
      stopStreamTracks(stream);
      p.recordingState = idleOrRecordedState(p);
      p.microphoneAvailable = false;
      p.microphoneFallbackReason = classifyMicrophoneError({ name: "UnsupportedRecorderError" });
      p.recordingError = p.microphoneFallbackReason;
      render();
      return;
    }

    activeMediaStream = stream;
    activeRecorder = recorder;
    activeRecordingChunks = [];

    recorder.ondataavailable = (ev) => {
      if (sessionId === activeRecordingSessionId && ev.data && ev.data.size > 0) {
        activeRecordingChunks.push(ev.data);
      }
    };

    recorder.onerror = () => {
      stopStreamTracks(stream);
      if (activeRecorder === recorder) {
        activeRecorder = null;
        activeMediaStream = null;
        activeRecordingChunks = [];
      }
      if (
        sessionId !== activeRecordingSessionId ||
        !isPronunciationStillCurrent(study, cardId, seq, pronSeq, epoch)
      ) {
        return;
      }
      p.recordingState = idleOrRecordedState(p);
      p.recordingError = "Error durante la grabación de audio. Puedes reintentar o usar el modo sin micrófono.";
      render();
    };

    recorder.onstop = async () => {
      stopStreamTracks(stream);
      if (activeRecorder === recorder) {
        activeRecorder = null;
        activeMediaStream = null;
      }
      const chunks = activeRecordingChunks;
      activeRecordingChunks = [];

      if (
        sessionId !== activeRecordingSessionId ||
        !isPronunciationStillCurrent(study, cardId, seq, pronSeq, epoch) ||
        !p.consentGranted ||
        !p.microphoneAvailable
      ) {
        return;
      }

      const rawType = recorder.mimeType || preferredMime || chunks[0]?.type || "audio/webm";
      const blob = new Blob(chunks, { type: rawType });
      if (blob.size === 0) {
        p.recordingState = idleOrRecordedState(p);
        p.recordingError = "La grabación está vacía. Intenta hablar más cerca del micrófono.";
        render();
        return;
      }

      const mediaType = normalizeRecordingMimeType(blob.type || rawType);
      if (!mediaType) {
        p.recordingState = idleOrRecordedState(p);
        p.recordingError =
          "El formato de audio grabado no es compatible con el servidor. Usa el modo alternativo con transcripción.";
        render();
        return;
      }

      if (blob.size > PRONUNCIATION_MAX_RECORDING_BYTES) {
        p.recordingState = idleOrRecordedState(p);
        p.recordingError =
          "La grabación supera el límite de 512 KiB. Graba una frase más breve o compara con transcripción.";
        render();
        return;
      }

      invalidateCompare(p);
      if (p.recordingUrl) urlApi.revokeObjectURL(p.recordingUrl);
      p.recordingUrl = urlApi.createObjectURL(blob);
      p.compareResult = null;
      p.compareError = "";

      if (getState().demoMode) {
        p.recordingMeta = {
          media_type: mediaType,
          size_bytes: blob.size,
          expires_in_seconds: 3600,
          uploaded: false,
        };
        p.recordingState = "recorded";
        p.recordingError = "";
        toast.show("Grabación lista en memoria (Datos demo).", { tone: "success" });
        render();
        return;
      }

      p.recordingState = "uploading";
      p.recordingError = "";
      render();

      const res = await api.uploadPronunciationRecording(cardId, blob, mediaType);
      if (
        sessionId !== activeRecordingSessionId ||
        !isPronunciationStillCurrent(study, cardId, seq, pronSeq, epoch)
      ) {
        return;
      }

      if (res.ok) {
        p.recordingMeta = {
          media_type: res.data?.media_type || mediaType,
          size_bytes: res.data?.size_bytes ?? blob.size,
          expires_in_seconds: res.data?.expires_in_seconds ?? 3600,
          uploaded: true,
        };
        p.hasServerRecording = true;
        p.recordingState = "recorded";
        p.recordingError = "";
        toast.show("Grabación guardada en memoria local (expira en 1 h).", { tone: "success" });
      } else {
        p.recordingMeta = {
          media_type: mediaType,
          size_bytes: blob.size,
          expires_in_seconds: 0,
          uploaded: false,
        };
        p.recordingState = "recorded";
        p.recordingError = res.error;
      }
      render();
    };

    try {
      recorder.start();
    } catch {
      stopActiveMicrophone({ discard: true });
      p.recordingState = idleOrRecordedState(p);
      p.recordingError = "No se pudo iniciar la grabación. Puedes usar el modo alternativo sin micrófono.";
      render();
      return;
    }

    p.recordingState = "recording";
    p.microphoneAvailable = true;
    render();
  }

  function stopPronunciationRecording() {
    const p = getState().study?.pronunciation;
    if (!p || p.recordingState !== "recording" || !activeRecorder) return;
    invalidateCompare(p);
    if (activeRecorder.state !== "inactive") {
      try {
        activeRecorder.stop();
      } catch {
        stopActiveMicrophone({ discard: true });
        p.recordingState = idleOrRecordedState(p);
        render();
      }
    }
  }

  async function deletePronunciationRecording() {
    const state = getState();
    const study = state.study;
    const p = study?.pronunciation;
    const cardId = study?.card?.card_id;
    if (!cardId || !p || p.deletingRecording) return;

    stopActiveMicrophone({ discard: true });
    invalidateCompare(p);
    const deletePronSeq = bumpPronunciationSeq();
    const seq = getStudySeq();
    const epoch = getDataModeEpoch();
    p.refAudioLoading = false;

    const hadServerClip = Boolean(p.hasServerRecording || p.recordingMeta?.uploaded);

    if (state.demoMode || !hadServerClip) {
      if (p.recordingUrl) {
        urlApi.revokeObjectURL(p.recordingUrl);
        p.recordingUrl = "";
      }
      p.recordingMeta = null;
      p.hasServerRecording = false;
      p.recordingState = "idle";
      p.recordingError = "";
      p.compareResult = null;
      p.compareError = "";
      toast.show("Grabación eliminada.");
      render();
      return;
    }

    p.deletingRecording = true;
    p.recordingError = "";
    render();

    const res = await api.deletePronunciationRecording(cardId);
    if (!isPronunciationStillCurrent(study, cardId, seq, deletePronSeq, epoch)) {
      return;
    }
    p.deletingRecording = false;
    if (res.ok || res.status === 404) {
      if (p.recordingUrl) {
        urlApi.revokeObjectURL(p.recordingUrl);
        p.recordingUrl = "";
      }
      p.recordingMeta = null;
      p.hasServerRecording = false;
      p.recordingState = "idle";
      p.recordingError = "";
      p.compareResult = null;
      p.compareError = "";
      toast.show("Grabación eliminada de la memoria local.", { tone: "success" });
    } else {
      p.hasServerRecording = true;
      p.recordingState = "recorded";
      p.recordingError = res.error;
      toast.show(res.error, { tone: "error" });
    }
    render();
  }

  async function comparePronunciation() {
    const state = getState();
    const study = state.study;
    const p = study?.pronunciation;
    const card = study?.card;
    if (
      !card ||
      !p ||
      p.comparing ||
      study.loading ||
      p.deletingRecording ||
      p.recordingState === "recording" ||
      p.recordingState === "uploading"
    ) {
      return;
    }
    if (!isPronunciationEligibleKind(card.kind)) return;

    const spokenTranscript = p.spokenTranscript.trim() || null;
    const learnerNotes = p.learnerNotes.trim() || null;
    const microphoneAvailable = Boolean(p.microphoneAvailable);

    if (state.demoMode) {
      const full = state.demoData?.cards?.find((c) => c.id === card.card_id);
      const demoRes = buildDemoPronunciationCompare({
        card,
        referenceText: full?.back || study.reveal?.back || "",
        explanation: full?.explanation || study.reveal?.explanation || null,
        hasRecording: Boolean(p.recordingUrl || p.hasServerRecording),
        microphoneAvailable,
        spokenTranscript: spokenTranscript || "",
        learnerNotes: learnerNotes || "",
      });
      if (!demoRes.ok) {
        p.compareError = demoRes.error;
      } else {
        p.compareError = "";
        p.compareResult = demoRes.data;
      }
      render();
      return;
    }

    const seq = getStudySeq();
    const pronSeq = getPronunciationSeq();
    const epoch = getDataModeEpoch();
    const cardId = card.card_id;
    compareRequestSeq += 1;
    const compareSeq = compareRequestSeq;

    p.comparing = true;
    p.compareError = "";
    render();

    const res = await api.comparePronunciation(cardId, {
      microphone_available: microphoneAvailable,
      spoken_transcript: spokenTranscript,
      learner_notes: learnerNotes,
    });
    if (
      compareSeq !== compareRequestSeq ||
      !isPronunciationStillCurrent(study, cardId, seq, pronSeq, epoch)
    ) {
      return;
    }
    p.comparing = false;
    if (res.ok && res.data) {
      p.compareResult = res.data;
      p.compareError = "";
    } else {
      p.compareError = res.error;
    }
    render();
  }

  return {
    stopActiveMicrophone,
    clearStudyPronunciation,
    isPronunciationStillCurrent,
    restorePronunciationRecording,
    togglePronunciationPanel,
    loadPronunciationAudio,
    setPronunciationConsent,
    setPronunciationMicrophoneMode,
    setPronunciationTranscript,
    setPronunciationNotes,
    startPronunciationRecording,
    stopPronunciationRecording,
    deletePronunciationRecording,
    comparePronunciation,
  };
}
