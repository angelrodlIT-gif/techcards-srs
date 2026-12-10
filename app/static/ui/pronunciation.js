/**
 * Race-safe Pronunciation & Shadowing Practice controller for TechCards SRS.
 *
 * Manages:
 * - Reference audio playback (POST /study/{card_id}/pronunciation/audio)
 * - Shadowing guidance and playback rate
 * - Explicit recording consent and MediaRecorder capture with async-stop guards
 * - Per-card server recording ledger across navigation, reopen, and bfcache
 * - Authoritative server reconciliation (GET) for overlapping POST/DELETE mutations
 * - Automatic and manual microphone-denied fallback with compare invalidation
 * - Intelligibility & pronunciation-note comparison (no unsupported scoring)
 */

export const MAX_PRONUNCIATION_CHARS = 1000;
export const MAX_RECORDING_BYTES = 512 * 1024;

export const PRONUNCIATION_ELIGIBLE_KINDS = new Set([
  "pronunciation",
  "vocabulary",
  "sentence",
  "interview_phrase",
  "listening",
]);

export const SUPPORTED_RECORDING_MEDIA_TYPES = [
  "audio/webm",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/mpeg",
  "audio/mp4",
];

const PREFERRED_RECORDER_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/ogg",
  "audio/mp4",
];

export function isPronunciationEligible(card, reveal = null) {
  if (!card || !PRONUNCIATION_ELIGIBLE_KINDS.has(card.kind)) return false;
  const back =
    reveal && reveal.card_id === card.card_id && typeof reveal.back === "string"
      ? reveal.back
      : typeof card.back === "string"
        ? card.back
        : null;
  if (back !== null) {
    return back.length >= 1 && back.length <= MAX_PRONUNCIATION_CHARS;
  }
  return true;
}

export function normalizeMediaType(rawType, fallback = "audio/webm") {
  const candidate = String(rawType || fallback || "audio/webm")
    .split(";", 1)[0]
    .trim()
    .toLowerCase();
  return candidate;
}

export function canComparePronunciation(state) {
  if (!state || !state.eligible || state.ineligible) return false;
  if (state.compareLoading) return false;
  if (state.captureState !== "idle") return false;
  if (state.serverClip.status === "loading" || state.serverClip.status === "reconciling") {
    return false;
  }
  if (state.fallbackMode || state.demoMode) return true;
  return state.serverClip.status === "saved" || Boolean(state.spokenTranscript.trim());
}

function tokenizeWords(text) {
  const matches = String(text || "").toLowerCase().match(/[\p{L}\p{N}_']+/gu) || [];
  return Array.from(new Set(matches));
}

export function buildDemoComparison(card, reveal, payload = {}) {
  const referenceText = reveal?.back || card?.back || card?.front || "";
  const explanation = reveal?.explanation || card?.explanation || null;
  const spokenText = String(payload.spoken_transcript || "").trim();
  const learnerNotes = String(payload.learner_notes || "").trim();
  const referenceTerms = tokenizeWords(referenceText);
  const spokenTerms = tokenizeWords(spokenText);
  const spokenSet = new Set(spokenTerms);
  const refSet = new Set(referenceTerms);

  const notes = ["Stress the words that carry meaning. Pause between clauses."];
  if (explanation) notes.push(explanation);
  if (learnerNotes) notes.push(learnerNotes);

  return {
    card_id: card?.card_id || card?.id || "",
    deck_id: card?.deck_id || null,
    kind: card?.kind || "pronunciation",
    reference_text: referenceText,
    card_explanation: explanation,
    has_recording: false,
    recording_status: payload.microphone_available ? "transcript_only" : "microphone_denied_fallback",
    matched_terms: referenceTerms.filter((w) => spokenSet.has(w)),
    missing_terms: spokenTerms.length > 0 ? referenceTerms.filter((w) => !spokenSet.has(w)) : [],
    extra_terms: spokenTerms.filter((w) => !refSet.has(w)),
    intelligibility_focus: "Listen for clear content words and natural phrase breaks.",
    pronunciation_notes: notes,
    workflow_steps: ["Listen", "Shadow", "Record or repeat aloud", "Compare and self-grade"],
    evaluation_disclaimer: "Term matching uses your transcript. Audio is for self-review.",
  };
}

function emptyServerClip(status = "none", error = "") {
  return {
    status,
    objectUrl: "",
    mediaType: "",
    sizeBytes: 0,
    expiresInSeconds: null,
    error,
  };
}

function stopStreamTracks(stream) {
  if (!stream || typeof stream.getTracks !== "function") return;
  try {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore individual track teardown errors.
      }
    }
  } catch {
    // Ignore stream teardown errors.
  }
}

export function createPronunciationController(deps = {}) {
  const {
    api,
    onChange = () => {},
    getMediaDevices = () => globalThis.navigator?.mediaDevices || null,
    getMediaRecorder = () => globalThis.MediaRecorder || null,
    createObjectURL = (blob) => URL.createObjectURL(blob),
    revokeObjectURL = (url) => URL.revokeObjectURL(url),
    createBlob = (chunks, opts) => new Blob(chunks, opts),
    isDemoMode = () => false,
  } = deps;

  const ledgers = new Map();
  const liveSessions = new Set();
  let globalOpSeq = 0;
  let captureSeq = 0;
  let refAudioSeq = 0;
  let compareSeq = 0;
  let activeSession = null;
  let currentCardRef = null;
  let currentRevealRef = null;

  const state = {
    cardId: null,
    cardKind: "",
    eligible: false,
    ineligible: false,
    demoMode: false,

    refAudioLoading: false,
    refAudioUrl: "",
    refAudioError: "",
    playbackRate: 1,

    consentGranted: false,
    fallbackMode: false,
    fallbackReason: "",

    captureState: "idle",
    captureError: "",

    serverClip: emptyServerClip("none"),

    spokenTranscript: "",
    learnerNotes: "",
    compareLoading: false,
    compareError: "",
    compareResult: null,
  };

  function notify() {
    onChange(state);
  }

  function getLedger(cardId) {
    let ledger = ledgers.get(cardId);
    if (!ledger) {
      ledger = {
        inFlightUploads: new Map(),
        inFlightDeletes: new Set(),
        mutationSeq: 0,
        completionSeq: 0,
        latestGetSeq: 0,
        needsReconcile: false,
      };
      ledgers.set(cardId, ledger);
    }
    return ledger;
  }

  function hasActiveUpload(ledger) {
    for (const entry of ledger.inFlightUploads.values()) {
      if (!entry.withdrawn) return true;
    }
    return false;
  }

  function revokeUrlSafe(url) {
    if (!url) return;
    try {
      revokeObjectURL(url);
    } catch {
      // Ignore already-revoked URLs.
    }
  }

  function clearRefAudio() {
    refAudioSeq += 1;
    revokeUrlSafe(state.refAudioUrl);
    state.refAudioUrl = "";
    state.refAudioLoading = false;
    state.refAudioError = "";
  }

  function clearServerClipUrl() {
    if (state.serverClip.objectUrl) {
      revokeUrlSafe(state.serverClip.objectUrl);
      state.serverClip.objectUrl = "";
    }
  }

  function setServerClip(nextClip) {
    const prevUrl = state.serverClip.objectUrl;
    state.serverClip = nextClip;
    if (prevUrl && prevUrl !== nextClip.objectUrl) {
      revokeUrlSafe(prevUrl);
    }
  }

  function invalidateCompare() {
    compareSeq += 1;
    state.compareLoading = false;
    state.compareError = "";
    state.compareResult = null;
  }

  function teardownSession(session) {
    if (!session) return;
    session.aborted = true;
    stopStreamTracks(session.stream);
    if (session.recorder && session.recorder.state !== "inactive") {
      try {
        session.recorder.stop();
      } catch {
        // Ignore recorder stop errors during abort.
      }
    }
    liveSessions.delete(session);
  }

  function abortActiveCapture() {
    captureSeq += 1;
    const session = activeSession;
    activeSession = null;
    if (session) {
      teardownSession(session);
    }
    for (const live of Array.from(liveSessions)) {
      teardownSession(live);
    }
    if (
      state.captureState === "requesting_mic" ||
      state.captureState === "recording" ||
      state.captureState === "stopping"
    ) {
      state.captureState = "idle";
    }
  }

  function abortCardUploads(cardId) {
    if (!cardId) return;
    const ledger = ledgers.get(cardId);
    if (!ledger) return;
    for (const entry of ledger.inFlightUploads.values()) {
      entry.withdrawn = true;
      if (entry.abortController) {
        try {
          entry.abortController.abort();
        } catch {
          // Ignore abort errors.
        }
      }
    }
    if (cardId === state.cardId && state.captureState === "uploading") {
      state.captureState = "idle";
    }
  }

  function hasMediaSupport() {
    const devices = getMediaDevices();
    const RecorderCtor = getMediaRecorder();
    return Boolean(devices && typeof devices.getUserMedia === "function" && RecorderCtor);
  }

  function pickRecorderMimeType(RecorderCtor) {
    if (!RecorderCtor || typeof RecorderCtor.isTypeSupported !== "function") {
      return "";
    }
    for (const candidate of PREFERRED_RECORDER_MIME_TYPES) {
      try {
        if (RecorderCtor.isTypeSupported(candidate)) return candidate;
      } catch {
        // Ignore browser-specific errors.
      }
    }
    return "";
  }

  function teardownActiveView() {
    abortActiveCapture();
    clearRefAudio();
    clearServerClipUrl();
    invalidateCompare();
    currentCardRef = null;
    currentRevealRef = null;
    state.cardId = null;
    state.cardKind = "";
    state.eligible = false;
    state.ineligible = false;
    state.consentGranted = false;
    state.fallbackMode = false;
    state.fallbackReason = "";
    state.captureState = "idle";
    state.captureError = "";
    state.serverClip = emptyServerClip("none");
    state.spokenTranscript = "";
    state.learnerNotes = "";
  }

  function enterFallbackMode(reason, message = "") {
    abortActiveCapture();
    // Invalidate any in-flight recorded-mode comparison so stale feedback
    // can never render after switching to fallback mode.
    invalidateCompare();
    state.fallbackMode = true;
    state.fallbackReason = reason || "manual";
    state.captureError = message;
    notify();
  }

  async function restoreRecording(cardId, { isReconcile = false } = {}) {
    if (!cardId || isDemoMode()) return;
    const ledger = getLedger(cardId);
    const getSeq = ++ledger.latestGetSeq;
    const startedMutationSeq = ledger.mutationSeq;
    const startedCompletionSeq = ledger.completionSeq;

    if (cardId === state.cardId) {
      if (isReconcile) {
        // Revoke any potentially stale local clip URL while reconciling.
        setServerClip(emptyServerClip("reconciling"));
      } else if (state.serverClip.status !== "saved") {
        setServerClip(emptyServerClip("loading"));
      }
      notify();
    }

    const res = await api.getPronunciationRecording(cardId);

    if (cardId !== state.cardId || isDemoMode()) return;
    if (getSeq !== ledger.latestGetSeq) return;
    if (ledger.completionSeq !== startedCompletionSeq) {
      // A POST or DELETE completed while this GET was in flight; its result
      // (or follow-up reconciliation GET) supersedes this stale read.
      return;
    }
    if (ledger.mutationSeq !== startedMutationSeq) {
      // A POST or DELETE started while this GET was in flight; wait for
      // mutations to settle instead of overwriting them with an older read.
      return;
    }

    if (res.ok && res.blob) {
      const objectUrl = createObjectURL(res.blob);
      const mediaType = normalizeMediaType(res.mediaType || res.blob.type || "audio/webm");
      setServerClip({
        status: "saved",
        objectUrl,
        mediaType,
        sizeBytes: res.sizeBytes ?? res.blob.size ?? 0,
        expiresInSeconds: null,
        error: "",
      });
    } else if (res.status === 404) {
      if (ledger.inFlightUploads.size > 0) {
        // An upload started before reopen is still pending; keep none status
        // while captureState stays "uploading" so POST 201 can populate it.
        setServerClip(emptyServerClip("none"));
      } else {
        setServerClip(emptyServerClip("none"));
      }
    } else if (res.status === 409) {
      state.ineligible = true;
      setServerClip(emptyServerClip("none", res.error));
    } else {
      setServerClip(
        emptyServerClip(
          "restore_error",
          res.error || "No se pudo comprobar si existe una grabación guardada en el servidor."
        )
      );
    }

    notify();
  }

  async function uploadRecording(cardId, blob, fallbackMediaType = "audio/webm") {
    // Hard consent guard right before any network write.
    if (!state.consentGranted) {
      if (cardId === state.cardId && state.captureState !== "idle") {
        state.captureState = "idle";
        notify();
      }
      return;
    }
    if (!cardId || isDemoMode()) return;

    if (!blob || !blob.size) {
      if (cardId === state.cardId) {
        state.captureState = "idle";
        state.captureError = "La grabación está vacía. Habla cerca del micrófono e intenta de nuevo.";
        notify();
      }
      return;
    }

    if (blob.size > MAX_RECORDING_BYTES) {
      if (cardId === state.cardId) {
        state.captureState = "idle";
        state.captureError = "La grabación supera el límite de 512 KiB. Graba una toma más breve.";
        notify();
      }
      return;
    }

    const mediaType = normalizeMediaType(blob.type || fallbackMediaType);
    if (!SUPPORTED_RECORDING_MEDIA_TYPES.includes(mediaType)) {
      if (cardId === state.cardId) {
        state.captureState = "idle";
        state.captureError = `Formato de audio no compatible (${mediaType || "desconocido"}).`;
        notify();
      }
      return;
    }

    const ledger = getLedger(cardId);
    const opId = ++globalOpSeq;
    const abortController = typeof AbortController === "function" ? new AbortController() : null;
    const uploadEntry = {
      opId,
      cardId,
      abortController,
      withdrawn: false,
    };
    if (ledger.inFlightUploads.size > 0 || ledger.inFlightDeletes.size > 0) {
      ledger.needsReconcile = true;
    }
    ledger.inFlightUploads.set(opId, uploadEntry);
    ledger.mutationSeq += 1;

    if (cardId === state.cardId) {
      state.captureState = "uploading";
      state.captureError = "";
      notify();
    }

    const uploadOpts = {
      consent: true,
      mediaType,
    };
    if (abortController) {
      uploadOpts.signal = abortController.signal;
    }

    const res = await api.uploadPronunciationRecording(cardId, blob, uploadOpts);

    ledger.inFlightUploads.delete(opId);
    ledger.completionSeq += 1;

    const wasWithdrawn = Boolean(uploadEntry.withdrawn || abortController?.signal?.aborted);
    const stillPending = ledger.inFlightUploads.size > 0 || ledger.inFlightDeletes.size > 0;

    if (wasWithdrawn) {
      if (stillPending) {
        ledger.needsReconcile = true;
        return;
      }

      if (res.ok && !isDemoMode()) {
        const delOpId = ++globalOpSeq;
        ledger.inFlightDeletes.add(delOpId);
        ledger.mutationSeq += 1;
        const delRes = await api.deletePronunciationRecording(cardId);
        ledger.inFlightDeletes.delete(delOpId);
        ledger.completionSeq += 1;

        const pendingAfterDel = ledger.inFlightUploads.size > 0 || ledger.inFlightDeletes.size > 0;
        if (pendingAfterDel) {
          ledger.needsReconcile = true;
          return;
        }
        if (ledger.needsReconcile) {
          ledger.needsReconcile = false;
          if (cardId === state.cardId && !isDemoMode()) {
            if (state.captureState === "uploading" || state.captureState === "deleting") {
              state.captureState = "idle";
            }
            notify();
            await restoreRecording(cardId, { isReconcile: true });
          }
          return;
        }
        if (cardId !== state.cardId || isDemoMode()) return;
        if (state.captureState === "uploading" || state.captureState === "deleting") {
          state.captureState = "idle";
        }
        if (delRes.ok || delRes.status === 404) {
          setServerClip(emptyServerClip("none"));
          if (state.compareResult?.has_recording) {
            state.compareResult = null;
          }
          notify();
        } else {
          state.captureError = delRes.error;
          notify();
          if (state.serverClip.status === "loading" || state.serverClip.status === "reconciling") {
            await restoreRecording(cardId, { isReconcile: true });
          }
        }
        return;
      }

      if (ledger.needsReconcile) {
        ledger.needsReconcile = false;
        if (cardId === state.cardId && !isDemoMode()) {
          if (state.captureState === "uploading") {
            state.captureState = "idle";
          }
          notify();
          await restoreRecording(cardId, { isReconcile: true });
        }
        return;
      }

      if (cardId !== state.cardId || isDemoMode()) return;
      if (state.captureState === "uploading") {
        state.captureState = "idle";
      }
      notify();
      if (state.serverClip.status === "loading" || state.serverClip.status === "reconciling") {
        await restoreRecording(cardId, { isReconcile: true });
      }
      return;
    }

    if (stillPending) {
      ledger.needsReconcile = true;
      if (cardId === state.cardId && !res.ok) {
        state.captureError = res.error;
        notify();
      }
      return;
    }

    if (ledger.needsReconcile) {
      ledger.needsReconcile = false;
      if (cardId === state.cardId && !isDemoMode()) {
        state.captureState = "idle";
        if (!res.ok) {
          state.captureError = res.error;
        }
        notify();
        await restoreRecording(cardId, { isReconcile: true });
      }
      return;
    }

    if (cardId !== state.cardId || isDemoMode()) return;

    state.captureState = "idle";
    if (res.ok) {
      const objectUrl = createObjectURL(blob);
      setServerClip({
        status: "saved",
        objectUrl,
        mediaType: res.data?.media_type || mediaType,
        sizeBytes: res.data?.size_bytes ?? blob.size,
        expiresInSeconds: res.data?.expires_in_seconds ?? 3600,
        error: "",
      });
      state.captureError = "";
      notify();
    } else if (res.status === 409) {
      state.captureError = res.error;
      notify();
      await restoreRecording(cardId, { isReconcile: true });
    } else {
      state.captureError = res.error;
      notify();
      if (state.serverClip.status === "loading" || state.serverClip.status === "reconciling") {
        await restoreRecording(cardId, { isReconcile: true });
      }
    }
  }

  return {
    state,

    openCard(card, reveal = null) {
      const nextCardId = card?.card_id ?? null;
      const demo = Boolean(isDemoMode());
      const nextEligible = isPronunciationEligible(card, reveal);

      if (nextCardId && nextCardId === state.cardId && demo === state.demoMode) {
        currentCardRef = card;
        currentRevealRef = reveal && reveal.card_id === nextCardId ? reveal : currentRevealRef;
        if (state.eligible !== nextEligible) {
          if (!nextEligible) {
            teardownActiveView();
            state.cardId = nextCardId;
            state.cardKind = card.kind || "";
            state.eligible = false;
            state.demoMode = demo;
            notify();
          } else {
            state.eligible = true;
            notify();
          }
        }
        return;
      }

      teardownActiveView();
      currentCardRef = card || null;
      currentRevealRef = reveal && reveal.card_id === nextCardId ? reveal : null;
      state.cardId = nextCardId;
      state.cardKind = card?.kind || "";
      state.eligible = nextEligible;
      state.demoMode = demo;

      if (!nextCardId || !nextEligible) {
        notify();
        return;
      }

      if (!demo && !hasMediaSupport()) {
        state.fallbackMode = true;
        state.fallbackReason = "unsupported";
      }

      if (!demo) {
        const ledger = getLedger(nextCardId);
        if (ledger.inFlightDeletes.size > 0) {
          state.captureState = "deleting";
        } else if (hasActiveUpload(ledger)) {
          state.captureState = "uploading";
        }
        notify();
        restoreRecording(nextCardId);
      } else {
        notify();
      }
    },

    deactivate() {
      teardownActiveView();
      notify();
    },

    handlePageHide() {
      abortActiveCapture();
      notify();
    },

    handlePageShow(persisted = true) {
      if (!persisted) return;
      if (state.cardId && state.eligible && !isDemoMode()) {
        restoreRecording(state.cardId, { isReconcile: true });
      }
    },

    async loadReferenceAudio() {
      if (!state.cardId || !state.eligible || state.ineligible || state.refAudioLoading) return;
      if (isDemoMode()) {
        state.refAudioError =
          "Audio Polly deshabilitado en Datos demo. Revela la tarjeta para practicar shadowing con el texto.";
        notify();
        return;
      }
      const seq = ++refAudioSeq;
      const cardId = state.cardId;
      state.refAudioLoading = true;
      state.refAudioError = "";
      notify();

      const res = await api.pronunciationAudio(cardId);
      if (seq !== refAudioSeq || cardId !== state.cardId || isDemoMode()) return;

      state.refAudioLoading = false;
      if (res.ok && res.blob) {
        revokeUrlSafe(state.refAudioUrl);
        state.refAudioUrl = createObjectURL(res.blob);
      } else if (res.status === 409) {
        state.ineligible = true;
        state.refAudioError = res.error;
      } else if (res.status === 503) {
        state.refAudioError =
          "Audio de referencia no disponible (Polly deshabilitado en este servidor). Revela la tarjeta para practicar con el texto.";
      } else {
        state.refAudioError = res.error;
      }
      notify();
    },

    setPlaybackRate(rate) {
      const numeric = Number(rate);
      if (!Number.isFinite(numeric) || numeric < 0.5 || numeric > 1.5) return;
      state.playbackRate = numeric;
      notify();
    },

    setConsent(granted) {
      const next = Boolean(granted);
      state.consentGranted = next;
      if (!next) {
        abortActiveCapture();
        abortCardUploads(state.cardId);
      }
      state.captureError = "";
      notify();
    },

    setFallbackMode(enabled) {
      if (enabled) {
        enterFallbackMode("manual", "");
      } else {
        if (!hasMediaSupport()) {
          enterFallbackMode(
            "unsupported",
            "Este navegador no admite grabación de micrófono. Continúa en modo sin micrófono."
          );
          return;
        }
        invalidateCompare();
        state.fallbackMode = false;
        state.fallbackReason = "";
        state.captureError = "";
        notify();
      }
    },

    setSpokenTranscript(value) {
      state.spokenTranscript = String(value ?? "");
    },

    setLearnerNotes(value) {
      state.learnerNotes = String(value ?? "");
    },

    async startRecording() {
      if (!state.cardId || !state.eligible || state.ineligible || isDemoMode()) return;
      if (state.fallbackMode) return;
      if (state.captureState !== "idle") return;
      if (!state.consentGranted) {
        state.captureError = "Activa el consentimiento de grabación antes de grabar.";
        notify();
        return;
      }

      const devices = getMediaDevices();
      const RecorderCtor = getMediaRecorder();
      if (!devices || typeof devices.getUserMedia !== "function" || !RecorderCtor) {
        enterFallbackMode(
          "unsupported",
          "Tu navegador no admite grabación de micrófono. Activamos el modo sin micrófono."
        );
        return;
      }

      if (activeSession || liveSessions.size > 0) {
        abortActiveCapture();
      }

      const session = {
        id: ++captureSeq,
        cardId: state.cardId,
        stream: null,
        recorder: null,
        chunks: [],
        mimeType: "",
        aborted: false,
      };
      liveSessions.add(session);
      activeSession = session;
      state.captureState = "requesting_mic";
      state.captureError = "";
      notify();

      let stream;
      try {
        stream = await devices.getUserMedia({ audio: true });
      } catch {
        liveSessions.delete(session);
        if (activeSession !== session || session.aborted || state.cardId !== session.cardId) {
          return;
        }
        activeSession = null;
        state.captureState = "idle";
        enterFallbackMode(
          "denied",
          "Permiso de micrófono denegado o no disponible. Cambiamos automáticamente al modo sin micrófono."
        );
        return;
      }

      if (
        activeSession !== session ||
        session.aborted ||
        !state.consentGranted ||
        state.cardId !== session.cardId ||
        isDemoMode()
      ) {
        stopStreamTracks(stream);
        liveSessions.delete(session);
        if (activeSession === session) {
          activeSession = null;
          state.captureState = "idle";
          notify();
        }
        return;
      }

      session.stream = stream;
      const mimeType = pickRecorderMimeType(RecorderCtor);
      session.mimeType = mimeType;

      let recorder;
      try {
        recorder = mimeType ? new RecorderCtor(stream, { mimeType }) : new RecorderCtor(stream);
      } catch {
        stopStreamTracks(stream);
        liveSessions.delete(session);
        if (activeSession === session) {
          activeSession = null;
        }
        state.captureState = "idle";
        enterFallbackMode(
          "unsupported",
          "No se pudo iniciar la grabadora de audio. Activamos el modo sin micrófono."
        );
        return;
      }

      session.recorder = recorder;

      const handleData = (event) => {
        if (session.aborted) return;
        if (event?.data && event.data.size > 0) {
          session.chunks.push(event.data);
        }
      };

      const handleError = () => {
        stopStreamTracks(session.stream);
        liveSessions.delete(session);
        if (activeSession === session) {
          activeSession = null;
        }
        if (session.aborted) return;
        session.aborted = true;
        if (state.cardId === session.cardId) {
          state.captureState = "idle";
          state.captureError = "Ocurrió un error durante la grabación. Intenta de nuevo o usa el modo sin micrófono.";
          notify();
        }
      };

      const handleStop = () => {
        stopStreamTracks(session.stream);
        liveSessions.delete(session);
        if (activeSession === session) {
          activeSession = null;
        }
        if (
          session.aborted ||
          !state.consentGranted ||
          state.cardId !== session.cardId ||
          isDemoMode()
        ) {
          if (
            state.cardId === session.cardId &&
            (state.captureState === "stopping" || state.captureState === "recording")
          ) {
            state.captureState = "idle";
            notify();
          }
          return;
        }

        const resolvedType = normalizeMediaType(
          session.mimeType || recorder.mimeType || session.chunks[0]?.type || "audio/webm"
        );
        const blob = createBlob(session.chunks, { type: resolvedType });
        uploadRecording(session.cardId, blob, resolvedType);
      };

      if (typeof recorder.addEventListener === "function") {
        recorder.addEventListener("dataavailable", handleData);
        recorder.addEventListener("error", handleError);
        recorder.addEventListener("stop", handleStop);
      } else {
        recorder.ondataavailable = handleData;
        recorder.onerror = handleError;
        recorder.onstop = handleStop;
      }

      try {
        recorder.start();
      } catch {
        stopStreamTracks(stream);
        liveSessions.delete(session);
        if (activeSession === session) {
          activeSession = null;
        }
        state.captureState = "idle";
        state.captureError = "No se pudo iniciar la grabación. Intenta de nuevo.";
        notify();
        return;
      }

      state.captureState = "recording";
      notify();
    },

    stopRecording() {
      if (!activeSession || state.captureState !== "recording") return;
      if (!state.consentGranted) {
        abortActiveCapture();
        notify();
        return;
      }
      state.captureState = "stopping";
      notify();
      try {
        activeSession.recorder.stop();
      } catch {
        abortActiveCapture();
        state.captureError = "No se pudo detener la grabación correctamente.";
        notify();
      }
    },

    cancelRecording() {
      abortActiveCapture();
      state.captureError = "";
      notify();
    },

    async retryRestore() {
      if (!state.cardId || !state.eligible || isDemoMode()) return;
      await restoreRecording(state.cardId, { isReconcile: false });
    },

    async deleteRecording() {
      const cardId = state.cardId;
      if (!cardId || isDemoMode()) return;

      if (
        activeSession &&
        (state.captureState === "requesting_mic" || state.captureState === "recording")
      ) {
        abortActiveCapture();
      }

      const ledger = getLedger(cardId);
      const opId = ++globalOpSeq;
      if (ledger.inFlightUploads.size > 0 || ledger.inFlightDeletes.size > 0) {
        ledger.needsReconcile = true;
      }
      ledger.inFlightDeletes.add(opId);
      ledger.mutationSeq += 1;

      state.captureState = "deleting";
      state.captureError = "";
      notify();

      const res = await api.deletePronunciationRecording(cardId);

      ledger.inFlightDeletes.delete(opId);
      ledger.completionSeq += 1;

      const stillPending = ledger.inFlightUploads.size > 0 || ledger.inFlightDeletes.size > 0;
      if (stillPending) {
        ledger.needsReconcile = true;
        if (cardId === state.cardId) {
          if (res.ok) {
            setServerClip(emptyServerClip("reconciling"));
          } else {
            state.captureError = res.error;
          }
          notify();
        }
        return;
      }

      if (ledger.needsReconcile) {
        ledger.needsReconcile = false;
        if (cardId === state.cardId && !isDemoMode()) {
          state.captureState = activeSession && !activeSession.aborted ? "stopping" : "idle";
          if (!res.ok) {
            state.captureError = res.error;
          }
          notify();
          await restoreRecording(cardId, { isReconcile: true });
        }
        return;
      }

      if (cardId !== state.cardId || isDemoMode()) return;

      state.captureState = activeSession && !activeSession.aborted ? "stopping" : "idle";
      if (res.ok) {
        setServerClip(emptyServerClip("none"));
        state.captureError = "";
        if (state.compareResult?.has_recording) {
          state.compareResult = null;
        }
        notify();
      } else if (res.status === 409) {
        state.captureError = res.error;
        notify();
        await restoreRecording(cardId, { isReconcile: true });
      } else {
        state.captureError = res.error;
        notify();
        if (state.serverClip.status === "loading" || state.serverClip.status === "reconciling") {
          await restoreRecording(cardId, { isReconcile: true });
        }
      }
    },

    async compare() {
      if (!state.cardId || !state.eligible || state.ineligible || state.compareLoading) return;
      const cardId = state.cardId;
      const payload = {
        microphone_available: !state.fallbackMode,
        spoken_transcript: state.spokenTranscript.trim() || null,
        learner_notes: state.learnerNotes.trim() || null,
      };

      if (isDemoMode()) {
        state.compareError = "";
        state.compareResult = buildDemoComparison(currentCardRef, currentRevealRef, payload);
        notify();
        return;
      }

      const seq = ++compareSeq;
      state.compareLoading = true;
      state.compareError = "";
      notify();

      const res = await api.comparePronunciation(cardId, payload);
      if (seq !== compareSeq || cardId !== state.cardId || isDemoMode()) return;

      state.compareLoading = false;
      if (res.ok && res.data) {
        state.compareResult = res.data;
        state.compareError = "";
      } else if (res.status === 409 && /ineligible/i.test(res.error || "")) {
        state.ineligible = true;
        state.compareError = res.error;
      } else {
        state.compareError = res.error;
      }
      notify();
    },
  };
}
