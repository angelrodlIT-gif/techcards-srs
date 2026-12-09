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
