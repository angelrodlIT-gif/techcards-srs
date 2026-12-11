/**
 * Pronunciation & Shadowing Practice Controller (Issue #22 + #136–#150).
 *
 * Race-safe per-card / per-take state machine with:
 * - Explicit opt-in recording consent & withdrawal at any lifecycle point
 * - ETag / If-Match conditional uploads and deletes (never deletes another take)
 * - Full conflict-retry GET lifecycle tracking (#150)
 * - Safe withdrawn-take verification & cleanup across transient 503s, late 201s,
 *   navigation/bfcache, and Demo-mode switches (#136–#148)
 * - Automatic & manual microphone-denied fallback + Polly opt-in / SpeechSynthesis
 */

export const PRONUNCIATION_ELIGIBLE_KINDS = new Set([
  "pronunciation",
  "vocabulary",
  "sentence",
  "interview_phrase",
  "listening",
]);

export const MAX_PRONUNCIATION_CHARS = 280;

export function isPronunciationEligible(card, reveal = null) {
  if (!card || !PRONUNCIATION_ELIGIBLE_KINDS.has(card.kind)) return false;
  const backText =
    reveal && reveal.card_id === card.card_id && typeof reveal.back === "string"
      ? reveal.back
      : typeof card.back === "string"
        ? card.back
        : null;
  if (backText === null) return true;
  return backText.length >= 1 && backText.length <= MAX_PRONUNCIATION_CHARS;
}

export async function defaultHashBlob(blob) {
  const buf = await blob.arrayBuffer();
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === "function") {
    const digest = await subtle.digest("SHA-256", buf);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  // Deterministic fallback for non-secure contexts without crypto.subtle
  const bytes = new Uint8Array(buf);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < bytes.length; i += 1) {
    h1 = Math.imul(h1 ^ bytes[i], 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (bytes[i] + i), 0x85ebca6b) >>> 0;
  }
  return `${bytes.length.toString(16)}-${h1.toString(16).padStart(8, "0")}-${h2.toString(16).padStart(8, "0")}`;
}

function defaultGenerateTakeId(seq) {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `take-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${seq}`;
}

function createCardRecord(cardId) {
  return {
    cardId: String(cardId),
    consentGranted: false,

    // "unknown" | "loading" | "none" | "saved" | "load_error" | "cleanup_pending" | "cleanup_failed"
    clipState: "unknown",
    serverEtag: "",
    serverClipHash: "",
    serverClipMediaType: "",
    serverClipUrl: "",
    clipError: "",

    // Monotonic sequence counters
    lastMutationSeq: 0,
    lastDeleteSeq: 0,
    lastConsentSeq: 0,

    // "idle" | "requesting_mic" | "recording" | "stopping" | "hashing" | "uploading"
    captureState: "idle",
    activeTakeId: null,
    activeCapture: null,

    // Map<takeId, UploadRecord>
    inFlightUploads: new Map(),
    inFlightDeletes: 0,

    // Trusted ETags belonging to consented takes
    consentedEtags: new Set(),

    // Persistent withdrawn take identifiers for this card (never cleared by empty poll checks)
    withdrawnTakeIds: new Set(),
    withdrawnEtags: new Set(),

    // Withdrawn-take cleanup & watcher state
    withdrawnCleanup: {
      active: false,
      failed: false,
      error: "",
      pendingTakeIds: new Set(),
      pendingEtags: new Set(),
      abortedUnknownTakeIds: new Set(),
      preservedEtag: "",
      watcherTimer: null,
      watcherInFlight: false,
      rerunRequested: false,
      cleanChecks: 0,
      attempts: 0,
    },

    // Microphone fallback & Compare state
    // "available" | "denied_fallback" | "manual_fallback"
    micMode: "available",
    micError: "",
    compareSeq: 0,
    compareLoading: false,
    compareError: "",
    compareResult: null,
    spokenTranscript: "",
    learnerNotes: "",

    // Reference audio & shadowing workflow
    refAudioLoading: false,
    refAudioUrl: "",
    refAudioError: "",
    refAudioNotice: "",
    refAudioSeq: 0,
    speechPlaying: false,
    shadowingStep: "listen",
  };
}

function stopMediaStream(stream) {
  if (!stream || typeof stream.getTracks !== "function") return;
  try {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore track stop errors
      }
    }
  } catch {
    // Ignore stream errors
  }
}

export function createPronunciationController(deps = {}) {
  const {
    api,
    onChange = () => {},
    getUserMedia = (constraints) => {
      if (!globalThis.navigator?.mediaDevices?.getUserMedia) {
        return Promise.reject(new DOMException("Microphone API unavailable", "NotSupportedError"));
      }
      return globalThis.navigator.mediaDevices.getUserMedia(constraints);
    },
    createMediaRecorder = (stream) => {
      if (typeof globalThis.MediaRecorder !== "function") {
        throw new Error("MediaRecorder unavailable");
      }
      const preferred = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg", "audio/mp4"];
      const supported =
        typeof globalThis.MediaRecorder.isTypeSupported === "function"
          ? preferred.find((mime) => globalThis.MediaRecorder.isTypeSupported(mime))
          : "";
      return supported
        ? new globalThis.MediaRecorder(stream, { mimeType: supported })
        : new globalThis.MediaRecorder(stream);
    },
    createObjectURL = (blob) => globalThis.URL.createObjectURL(blob),
    revokeObjectURL = (url) => {
      if (url && typeof globalThis.URL?.revokeObjectURL === "function") {
        globalThis.URL.revokeObjectURL(url);
      }
    },
    hashBlob = defaultHashBlob,
    generateTakeId = defaultGenerateTakeId,
    speechSynthesis = globalThis.speechSynthesis || null,
    SpeechSynthesisUtteranceCtor = globalThis.SpeechSynthesisUtterance || null,
    setTimer = (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimer = (id) => globalThis.clearTimeout(id),
    watcherDelayMs = 350,
    watcherMaxCleanChecks = 3,
    watcherMaxAttempts = 6,
    isDemoMode = () => false,
    getDemoCardBack = () => "",
  } = deps;

  const realRecords = new Map();
  const demoRecords = new Map();
  let nextTakeSeq = 0;

  function recordMap(demo = isDemoMode()) {
    return demo ? demoRecords : realRecords;
  }

  function getRecord(cardId, { demo = isDemoMode() } = {}) {
    const key = String(cardId);
    const map = recordMap(demo);
    let rec = map.get(key);
    if (!rec) {
      rec = createCardRecord(key);
      map.set(key, rec);
    }
    return rec;
  }

  function notify() {
    onChange();
  }

  function revokeClipUrl(record) {
    if (record.serverClipUrl) {
      revokeObjectURL(record.serverClipUrl);
      record.serverClipUrl = "";
    }
  }

  function revokeRefAudioUrl(record) {
    if (record.refAudioUrl) {
      revokeObjectURL(record.refAudioUrl);
      record.refAudioUrl = "";
    }
  }

  function clearWatcherTimer(record) {
    if (record.withdrawnCleanup.watcherTimer !== null) {
      clearTimer(record.withdrawnCleanup.watcherTimer);
      record.withdrawnCleanup.watcherTimer = null;
    }
  }

  function hasInFlightWithdrawnUpload(record) {
    for (const upload of record.inFlightUploads.values()) {
      if (upload.withdrawn) return true;
    }
    return false;
  }

  function hasPendingWithdrawnWork(record) {
    const wc = record.withdrawnCleanup;
    return (
      wc.active ||
      wc.failed ||
      wc.pendingEtags.size > 0 ||
      wc.pendingTakeIds.size > 0 ||
      wc.abortedUnknownTakeIds.size > 0 ||
      hasInFlightWithdrawnUpload(record)
    );
  }

  function isWithdrawnClip(record, { etag = "", clientTakeId = "" } = {}) {
    if (etag && record.consentedEtags.has(etag)) return false;
    const wc = record.withdrawnCleanup;
    if (etag && (wc.pendingEtags.has(etag) || record.withdrawnEtags.has(etag))) {
      return true;
    }
    if (
      clientTakeId &&
      (wc.pendingTakeIds.has(clientTakeId) || record.withdrawnTakeIds.has(clientTakeId))
    ) {
      return true;
    }
    return false;
  }

  function invalidateRecordedCompare(record) {
    record.compareSeq += 1;
    record.compareLoading = false;
    if (record.compareResult?.recording_status === "recorded") {
      record.compareResult = null;
    }
  }

  function teardownActiveCapture(record, { taint = true, cancel = false } = {}) {
    const cap = record.activeCapture;
    if (cap) {
      if (taint) cap.tainted = true;
      if (cancel) cap.canceled = true;
      stopMediaStream(cap.stream);
      if (cap.recorder && cap.recorder.state && cap.recorder.state !== "inactive") {
        try {
          cap.recorder.stop();
        } catch {
          // Ignore recorder stop errors
        }
      }
      cap.stream = null;
    }
    record.activeCapture = null;
    record.activeTakeId = null;
    if (
      record.captureState === "requesting_mic" ||
      record.captureState === "recording" ||
      record.captureState === "stopping" ||
      record.captureState === "hashing"
    ) {
      record.captureState = "idle";
    }
  }

  function setSavedClip(record, { blob, hash, mediaType, etag, trustEtag = false }) {
    if (etag) {
      record.serverEtag = etag;
      if (trustEtag) record.consentedEtags.add(etag);
    }
    if (
      record.clipState === "saved" &&
      record.serverClipHash &&
      hash &&
      record.serverClipHash === hash &&
      record.serverClipUrl
    ) {
      // Unchanged clip (#148): avoid revoking URL or triggering re-render
      return false;
    }
    revokeClipUrl(record);
    record.serverClipUrl = blob ? createObjectURL(blob) : "";
    record.serverClipHash = hash || "";
    record.serverClipMediaType = mediaType || blob?.type || "audio/webm";
    record.clipState = "saved";
    record.clipError = "";
    return true;
  }

  function clearSavedClip(record, nextState = "none") {
    const changed =
      Boolean(record.serverClipUrl) ||
      record.clipState !== nextState ||
      Boolean(record.serverClipHash);
    revokeClipUrl(record);
    record.serverClipHash = "";
    record.serverClipMediaType = "";
    record.clipState = nextState;
    return changed;
  }

  function scheduleWatcher(record, delay = watcherDelayMs) {
    clearWatcherTimer(record);
    record.withdrawnCleanup.watcherTimer = setTimer(() => {
      record.withdrawnCleanup.watcherTimer = null;
      return runWithdrawnCleanup(record.cardId);
    }, delay);
  }

  async function reconcileWithServer(cardId, { allowTrustInitialEtag = false } = {}) {
    const record = getRecord(cardId, { demo: false });
    if (hasPendingWithdrawnWork(record)) {
      await runWithdrawnCleanup(cardId);
      return;
    }

    const startDeleteSeq = record.lastDeleteSeq;
    const startMutationSeq = record.lastMutationSeq;
    const res = await api.getPronunciationRecording(record.cardId);
    if (res.aborted) return;

    // Guard against concurrent DELETE or newer mutation (#138, #140, #150)
    if (
      record.lastDeleteSeq !== startDeleteSeq ||
      record.inFlightDeletes > 0 ||
      record.lastMutationSeq !== startMutationSeq
    ) {
      return;
    }
    if (hasPendingWithdrawnWork(record)) {
      await runWithdrawnCleanup(cardId);
      return;
    }

    if (res.ok && res.blob) {
      if (isWithdrawnClip(record, { etag: res.etag, clientTakeId: res.clientTakeId })) {
        const wc = record.withdrawnCleanup;
        if (res.etag) {
          wc.pendingEtags.add(res.etag);
          record.withdrawnEtags.add(res.etag);
          record.serverEtag = res.etag;
        }
        if (res.clientTakeId) {
          wc.pendingTakeIds.add(res.clientTakeId);
          record.withdrawnTakeIds.add(res.clientTakeId);
        }
        wc.active = true;
        wc.failed = false;
        wc.cleanChecks = 0;
        wc.attempts = 0;
        clearSavedClip(record, "cleanup_pending");
        record.clipError = "";
        notify();
        await runWithdrawnCleanup(cardId);
        return;
      }
      const hash = await hashBlob(res.blob);
      if (
        record.lastDeleteSeq !== startDeleteSeq ||
        record.inFlightDeletes > 0 ||
        record.lastMutationSeq !== startMutationSeq
      ) {
        return;
      }
      if (
        hasPendingWithdrawnWork(record) ||
        isWithdrawnClip(record, { etag: res.etag, clientTakeId: res.clientTakeId })
      ) {
        await runWithdrawnCleanup(cardId);
        return;
      }
      const changed = setSavedClip(record, {
        blob: res.blob,
        hash,
        mediaType: res.mediaType,
        etag: res.etag,
        trustEtag: allowTrustInitialEtag && !hasPendingWithdrawnWork(record),
      });
      if (changed) notify();
      return;
    }

    if (res.status === 404) {
      if (res.etag) record.serverEtag = res.etag;
      const changed = clearSavedClip(record, "none");
      record.clipError = "";
      if (changed) notify();
      return;
    }

    // Transient error (e.g. 503): keep Retry + Delete recovery controls (#136)
    record.clipState = "load_error";
    record.clipError = res.error || "No se pudo consultar la grabación en el servidor.";
    notify();
  }

  async function runWithdrawnCleanup(cardId, { manualRetry = false } = {}) {
    const record = getRecord(cardId, { demo: false });
    const wc = record.withdrawnCleanup;

    if (manualRetry) {
      wc.failed = false;
      wc.active = true;
      wc.attempts = 0;
      wc.cleanChecks = 0;
      wc.error = "";
      if (record.clipState === "cleanup_failed") {
        record.clipState = "cleanup_pending";
        record.clipError = "";
        notify();
      }
    }

    if (wc.watcherInFlight) {
      wc.rerunRequested = true;
      return;
    }

    clearWatcherTimer(record);
    wc.watcherInFlight = true;
    wc.rerunRequested = false;

    let sawTransientError = false;
    let deletedWithdrawn = false;
    let sawServerChangedExternally = false;

    try {
      // 1. Delete any exact withdrawn ETags using conditional If-Match (#142, #144, #148)
      for (const withdrawnEtag of Array.from(wc.pendingEtags)) {
        const delRes = await api.deletePronunciationRecording(record.cardId, {
          ifMatch: withdrawnEtag,
        });
        if (delRes.status === 204) {
          wc.pendingEtags.delete(withdrawnEtag);
          record.withdrawnEtags.delete(withdrawnEtag);
          record.lastDeleteSeq += 1;
          record.lastMutationSeq += 1;
          deletedWithdrawn = true;
          invalidateRecordedCompare(record);

          // If another tab/take already moved serverEtag to a newer consented ETag (#148),
          // do not blindly hide it in "none" — reconcile with server.
          if (
            record.serverEtag &&
            record.serverEtag !== withdrawnEtag &&
            record.consentedEtags.has(record.serverEtag)
          ) {
            sawServerChangedExternally = true;
          } else {
            if (delRes.etag) record.serverEtag = delRes.etag;
            if (record.clipState !== "saved" || record.serverEtag !== wc.preservedEtag) {
              clearSavedClip(record, "cleanup_pending");
            }
          }
        } else if (delRes.status === 412) {
          // Server already replaced or deleted the withdrawn take — preserved take C is safe!
          wc.pendingEtags.delete(withdrawnEtag);
          record.withdrawnEtags.delete(withdrawnEtag);
          if (delRes.etag) record.serverEtag = delRes.etag;
          sawServerChangedExternally = true;
        } else {
          sawTransientError = true;
          wc.error = delRes.error || "No se pudo eliminar la grabación retirada.";
        }
      }

      // 2. Verify server state via GET when aborted uploads or pending take IDs exist (#144, #146, #148)
      const needsVerificationGet =
        wc.abortedUnknownTakeIds.size > 0 ||
        wc.pendingTakeIds.size > 0 ||
        (manualRetry && wc.pendingEtags.size === 0);

      if (needsVerificationGet) {
        const getRes = await api.getPronunciationRecording(record.cardId);
        if (getRes.ok && getRes.blob) {
          const serverHash = await hashBlob(getRes.blob);
          const serverEtag = getRes.etag || "";
          const serverClientTakeId = getRes.clientTakeId || "";
          const matchesWithdrawn = isWithdrawnClip(record, {
            etag: serverEtag,
            clientTakeId: serverClientTakeId,
          });

          if (!matchesWithdrawn) {
            // Take A (or another client's take, even with identical audio bytes) is on the server —
            // NEVER delete it without an exact withdrawn ETag or X-Client-Take-Id match!
            if (serverEtag) record.serverEtag = serverEtag;
            const changed = setSavedClip(record, {
              blob: getRes.blob,
              hash: serverHash,
              mediaType: getRes.mediaType,
              etag: serverEtag,
              trustEtag: false,
            });
            if (changed) notify();
          } else {
            // Server holds an unconsented/withdrawn clip B -> conditional DELETE with If-Match!
            const delOpts = serverEtag ? { ifMatch: serverEtag } : {};
            const delRes = await api.deletePronunciationRecording(record.cardId, delOpts);
            if (delRes.status === 204) {
              record.lastDeleteSeq += 1;
              record.lastMutationSeq += 1;
              deletedWithdrawn = true;
              invalidateRecordedCompare(record);
              if (serverClientTakeId) {
                wc.pendingTakeIds.delete(serverClientTakeId);
                record.withdrawnTakeIds.delete(serverClientTakeId);
              }
              if (serverEtag) {
                wc.pendingEtags.delete(serverEtag);
                record.withdrawnEtags.delete(serverEtag);
              }
              if (!hasInFlightWithdrawnUpload(record)) {
                wc.abortedUnknownTakeIds.clear();
              }
              if (delRes.etag) record.serverEtag = delRes.etag;
              clearSavedClip(record, hasInFlightWithdrawnUpload(record) ? "cleanup_pending" : "none");
              record.clipError = "";
              notify();
            } else if (delRes.status === 412) {
              // Another tab/take changed server between GET and DELETE — re-verify
              if (delRes.etag) record.serverEtag = delRes.etag;
              sawServerChangedExternally = true;
              sawTransientError = true;
            } else {
              sawTransientError = true;
              wc.error = delRes.error || "No se pudo eliminar la grabación retirada.";
              revokeClipUrl(record);
              record.serverClipHash = "";
              record.clipState = "cleanup_failed";
              record.clipError = wc.error;
              wc.failed = true;
              notify();
            }
          }
        } else if (getRes.status === 404) {
          if (getRes.etag) record.serverEtag = getRes.etag;
          if (record.clipState === "saved" && (!wc.preservedEtag || record.serverEtag !== wc.preservedEtag)) {
            clearSavedClip(record, hasInFlightWithdrawnUpload(record) ? "cleanup_pending" : "none");
            notify();
          }
        } else if (!getRes.aborted) {
          // Transient GET 503 (#146, #148): NEVER blindly delete and NEVER count as clean!
          sawTransientError = true;
          wc.error = getRes.error || "No se pudo verificar la limpieza en el servidor.";
        }
      }
    } finally {
      wc.watcherInFlight = false;
    }

    if (wc.rerunRequested) {
      wc.rerunRequested = false;
      scheduleWatcher(record, 0);
      return;
    }

    const uploadsStillWithdrawn = hasInFlightWithdrawnUpload(record);
    if (uploadsStillWithdrawn) {
      wc.active = true;
      scheduleWatcher(record, watcherDelayMs);
      return;
    }

    if (sawTransientError) {
      wc.attempts += 1;
      if (wc.attempts < watcherMaxAttempts) {
        wc.active = true;
        scheduleWatcher(record, watcherDelayMs);
        return;
      }
      // Exhausted retries while still seeing 503 (#148): MUST end in cleanup_failed, never clean!
      wc.active = false;
      wc.failed = true;
      revokeClipUrl(record);
      record.serverClipHash = "";
      record.clipState = "cleanup_failed";
      record.clipError =
        wc.error || "No se pudo confirmar la eliminación de la grabación retirada. Reintenta limpieza.";
      notify();
      return;
    }

    // Definitive non-error check with no withdrawn uploads in flight
    if (deletedWithdrawn && wc.pendingEtags.size === 0 && wc.abortedUnknownTakeIds.size === 0) {
      wc.pendingTakeIds.clear();
    }

    const stillWatchingForLateCommit =
      wc.pendingEtags.size > 0 || wc.abortedUnknownTakeIds.size > 0 || wc.pendingTakeIds.size > 0;

    if (stillWatchingForLateCommit) {
      wc.cleanChecks += 1;
      if (wc.cleanChecks < watcherMaxCleanChecks) {
        wc.active = true;
        scheduleWatcher(record, watcherDelayMs);
        return;
      }
    }

    // Active polling burst finished — keep persistent record.withdrawnTakeIds / record.withdrawnEtags
    // intact so any late-committing withdrawn upload seen on a future GET is still deleted and
    // never rendered as playable.
    wc.pendingEtags.clear();
    wc.pendingTakeIds.clear();
    wc.abortedUnknownTakeIds.clear();
    wc.preservedEtag = "";
    wc.active = false;
    wc.failed = false;
    wc.error = "";
    wc.cleanChecks = 0;
    wc.attempts = 0;

    if (
      record.clipState === "cleanup_pending" ||
      record.clipState === "cleanup_failed" ||
      sawServerChangedExternally
    ) {
      await reconcileWithServer(record.cardId, {
        allowTrustInitialEtag: sawServerChangedExternally,
      });
    } else {
      notify();
    }
  }

  async function finalizeUploadResponse(record, upload, res, { isRetry = false } = {}) {
    // 1. Withdrawn during POST or conflict-retry (#142, #144, #148, #150)
    if (upload.withdrawn || upload.consentSeq !== record.lastConsentSeq || !record.consentGranted) {
      record.inFlightUploads.delete(upload.takeId);
      if (record.activeTakeId === upload.takeId) {
        record.activeTakeId = null;
        record.captureState = "idle";
      }
      const wc = record.withdrawnCleanup;
      if (res.ok && res.etag) {
        wc.pendingEtags.add(res.etag);
        record.withdrawnEtags.add(res.etag);
        if (upload.clientTakeId) {
          wc.pendingTakeIds.add(upload.clientTakeId);
          record.withdrawnTakeIds.add(upload.clientTakeId);
        }
        record.consentedEtags.delete(res.etag);
        wc.abortedUnknownTakeIds.delete(upload.takeId);
        record.serverEtag = res.etag;
        revokeClipUrl(record);
        record.serverClipHash = "";
        record.clipState = "cleanup_pending";
        wc.active = true;
        wc.cleanChecks = 0;
        notify();
      } else if (res.status === 412) {
        // Server rejected the withdrawn take — it could not overwrite a newer take!
        wc.abortedUnknownTakeIds.delete(upload.takeId);
        if (upload.clientTakeId) {
          wc.pendingTakeIds.delete(upload.clientTakeId);
          record.withdrawnTakeIds.delete(upload.clientTakeId);
        }
        if (res.etag) record.serverEtag = res.etag;
      } else if (res.aborted) {
        // Server may have committed before TCP abort took effect
        wc.abortedUnknownTakeIds.add(upload.takeId);
        if (upload.clientTakeId) {
          wc.pendingTakeIds.add(upload.clientTakeId);
          record.withdrawnTakeIds.add(upload.clientTakeId);
        }
        wc.active = true;
        wc.cleanChecks = 0;
      } else if (!res.ok) {
        // Server returned 4xx/5xx — still verify if 5xx/0 in case commit happened
        if (res.status === 0 || res.status >= 500) {
          wc.abortedUnknownTakeIds.add(upload.takeId);
          if (upload.clientTakeId) {
            wc.pendingTakeIds.add(upload.clientTakeId);
            record.withdrawnTakeIds.add(upload.clientTakeId);
          }
          wc.active = true;
          wc.cleanChecks = 0;
        } else {
          wc.abortedUnknownTakeIds.delete(upload.takeId);
          if (upload.clientTakeId) {
            wc.pendingTakeIds.delete(upload.clientTakeId);
            record.withdrawnTakeIds.delete(upload.clientTakeId);
          }
        }
      }
      if (hasPendingWithdrawnWork(record)) {
        await runWithdrawnCleanup(record.cardId);
      } else {
        notify();
      }
      return;
    }

    // 2. Successful 201 commit for a consented take
    if (res.ok) {
      record.inFlightUploads.delete(upload.takeId);
      if (record.activeTakeId === upload.takeId) {
        record.activeTakeId = null;
        record.captureState = "idle";
      }
      // Overlapping DELETE occurred while POST was in flight (#140)
      if (
        upload.invalidatedByDelete ||
        record.lastDeleteSeq !== upload.deleteSeq ||
        record.inFlightDeletes > 0
      ) {
        if (res.etag) record.consentedEtags.add(res.etag);
        await reconcileWithServer(record.cardId);
        return;
      }
      record.lastMutationSeq += 1;
      setSavedClip(record, {
        blob: upload.blob,
        hash: upload.clipHash,
        mediaType: upload.mediaType,
        etag: res.etag,
        trustEtag: true,
      });
      notify();
      return;
    }

    // 3. Precondition failed (412) or conflict (409) -> single conflict-retry GET lifecycle (#150)
    if (!isRetry && (res.status === 412 || res.status === 409) && !upload.invalidatedByDelete) {
      upload.phase = "conflict_get";
      const getStartDeleteSeq = record.lastDeleteSeq;
      const getRes = await api.getPronunciationRecording(record.cardId, {
        signal: upload.abortController.signal,
      });

      // Check withdrawal (even if consent was regranted before GET resolved! #150)
      if (
        upload.withdrawn ||
        upload.consentSeq !== record.lastConsentSeq ||
        !record.consentGranted ||
        getRes.aborted
      ) {
        record.inFlightUploads.delete(upload.takeId);
        if (record.activeTakeId === upload.takeId) {
          record.activeTakeId = null;
          record.captureState = "idle";
        }
        if (hasPendingWithdrawnWork(record)) {
          await runWithdrawnCleanup(record.cardId);
        } else {
          notify();
        }
        return;
      }

      // Guard conflict-retry GET against concurrent DELETE (#150)
      if (
        upload.invalidatedByDelete ||
        record.lastDeleteSeq !== getStartDeleteSeq ||
        record.inFlightDeletes > 0
      ) {
        record.inFlightUploads.delete(upload.takeId);
        if (record.activeTakeId === upload.takeId) {
          record.activeTakeId = null;
          record.captureState = "idle";
        }
        notify();
        return;
      }

      if (getRes.ok || getRes.status === 404) {
        // NEVER promote an unknown ETag from conflict-retry GET into consentedEtags (#150)!
        const freshEtag = getRes.etag || "";
        if (freshEtag) record.serverEtag = freshEtag;
        upload.phase = "posting";
        upload.startedMutationSeq = ++record.lastMutationSeq;
        const retryRes = await api.uploadPronunciationRecording(record.cardId, upload.blob, {
          ifMatch: freshEtag,
          clientTakeId: upload.clientTakeId,
          signal: upload.abortController.signal,
        });
        await finalizeUploadResponse(record, upload, retryRes, { isRetry: true });
        return;
      }

      // Conflict-retry GET failed transiently
      record.inFlightUploads.delete(upload.takeId);
      if (record.activeTakeId === upload.takeId) {
        record.activeTakeId = null;
        record.captureState = "idle";
      }
      record.clipError = getRes.error || res.error;
      notify();
      return;
    }

    // 4. Non-withdrawn upload failed (e.g. 503, 413, 415) (#144)
    record.inFlightUploads.delete(upload.takeId);
    if (record.activeTakeId === upload.takeId) {
      record.activeTakeId = null;
      record.captureState = "idle";
    }
    record.clipError = res.error || "No se pudo subir la grabación.";

    // Preserve previously saved take A rather than landing in "none" (#144)
    if (record.clipState === "unknown" || record.clipState === "loading") {
      await reconcileWithServer(record.cardId, { allowTrustInitialEtag: true });
    } else {
      notify();
    }
  }

  async function uploadTake(record, capture, blob) {
    const isDemoCapture = Boolean(capture.demo);
    // Immediate pre-hash guard (#140, #142, #146, Demo/Real isolation)
    if (
      capture.tainted ||
      capture.canceled ||
      !record.consentGranted ||
      capture.consentSeq !== record.lastConsentSeq ||
      capture.deleteSeq !== record.lastDeleteSeq ||
      Boolean(isDemoMode()) !== isDemoCapture
    ) {
      if (record.activeTakeId === capture.takeId) {
        record.activeTakeId = null;
        record.activeCapture = null;
        record.captureState = "idle";
        notify();
      }
      return;
    }

    const upload = {
      takeId: capture.takeId,
      clientTakeId: capture.clientTakeId || generateTakeId(capture.takeId),
      demo: isDemoCapture,
      consentSeq: capture.consentSeq,
      deleteSeq: capture.deleteSeq,
      blob,
      clipHash: "",
      mediaType: (blob.type || "audio/webm").split(";")[0].trim().toLowerCase() || "audio/webm",
      abortController: new AbortController(),
      withdrawn: false,
      invalidatedByDelete: false,
      canceledByModeSwitch: false,
      phase: "hashing",
      startedMutationSeq: 0,
    };

    record.inFlightUploads.set(upload.takeId, upload);
    record.captureState = "hashing";
    record.activeCapture = null;
    notify();

    let clipHash = "";
    try {
      clipHash = await hashBlob(blob);
    } catch {
      clipHash = "";
    }
    upload.clipHash = clipHash;

    // Post-hashing guard (#146 + strict Demo/Real isolation: NEVER upload Demo audio to real server)
    if (
      upload.withdrawn ||
      upload.invalidatedByDelete ||
      upload.canceledByModeSwitch ||
      capture.tainted ||
      capture.canceled ||
      !record.consentGranted ||
      upload.consentSeq !== record.lastConsentSeq ||
      upload.deleteSeq !== record.lastDeleteSeq ||
      Boolean(isDemoMode()) !== isDemoCapture
    ) {
      record.inFlightUploads.delete(upload.takeId);
      if (record.activeTakeId === upload.takeId) {
        record.activeTakeId = null;
        record.captureState = "idle";
      }
      notify();
      return;
    }

    if (isDemoCapture) {
      record.inFlightUploads.delete(upload.takeId);
      if (record.activeTakeId === upload.takeId) {
        record.activeTakeId = null;
        record.captureState = "idle";
      }
      setSavedClip(record, {
        blob,
        hash: clipHash,
        mediaType: upload.mediaType,
        etag: `"demo-${upload.takeId}"`,
        trustEtag: true,
      });
      notify();
      return;
    }

    upload.phase = "posting";
    record.captureState = "uploading";
    upload.startedMutationSeq = ++record.lastMutationSeq;
    notify();

    const res = await api.uploadPronunciationRecording(record.cardId, blob, {
      ifMatch: record.serverEtag || "",
      clientTakeId: upload.clientTakeId,
      signal: upload.abortController.signal,
    });
    await finalizeUploadResponse(record, upload, res, { isRetry: false });
  }

  /* ========================================================================
     Public Controller API
     ======================================================================== */

  async function openCard(cardId) {
    if (!cardId) return;
    const demo = isDemoMode();
    const record = getRecord(cardId, { demo });
    if (demo) {
      if (record.clipState === "unknown") record.clipState = "none";
      notify();
      return;
    }

    if (hasPendingWithdrawnWork(record)) {
      await runWithdrawnCleanup(cardId);
      return;
    }

    if (record.clipState === "unknown") {
      record.clipState = "loading";
      notify();
    }
    await reconcileWithServer(cardId, { allowTrustInitialEtag: true });
  }

  function leaveCard(cardId) {
    if (!cardId) return;
    const record = getRecord(cardId);
    // Stop live mic capture if user navigates away, but NEVER discard in-flight POST/DELETE (#138)
    if (
      record.captureState === "requesting_mic" ||
      record.captureState === "recording"
    ) {
      teardownActiveCapture(record, { taint: true, cancel: true });
    }
    stopSpeech(cardId);
    notify();
  }

  function onDemoModeSwitch(enabled) {
    // Pause any active mic capture across both namespaces without clearing real withdrawnCleanup (#144)
    for (const rec of realRecords.values()) {
      if (
        rec.captureState === "requesting_mic" ||
        rec.captureState === "recording" ||
        rec.captureState === "stopping"
      ) {
        teardownActiveCapture(rec, { taint: true, cancel: true });
      }
      stopSpeech(rec.cardId, { demo: false });
    }
    for (const rec of demoRecords.values()) {
      if (
        rec.captureState === "requesting_mic" ||
        rec.captureState === "recording" ||
        rec.captureState === "stopping"
      ) {
        teardownActiveCapture(rec, { taint: true, cancel: true });
      }
      if (!enabled) {
        for (const upload of rec.inFlightUploads.values()) {
          upload.canceledByModeSwitch = true;
        }
      }
      stopSpeech(rec.cardId, { demo: true });
    }
  }

  function setConsent(cardId, granted) {
    const record = getRecord(cardId);
    if (granted) {
      record.consentGranted = true;
      notify();
      return;
    }
    withdrawConsent(cardId);
  }

  function withdrawConsent(cardId) {
    const demo = isDemoMode();
    const record = getRecord(cardId, { demo });
    record.consentGranted = false;
    record.lastConsentSeq += 1;

    // 1. Taint and tear down any active capture (including stopping/hashing! #140, #142)
    teardownActiveCapture(record, { taint: true, cancel: true });

    // 2. Mark and abort all in-flight uploads (including conflict-retry GET! #142, #144, #150)
    const wc = record.withdrawnCleanup;
    let triggeredCleanup = false;
    if (record.inFlightUploads.size > 0) {
      // Preserve previously saved consented take A so cleanup NEVER deletes A (#144)
      if (
        !wc.preservedEtag &&
        record.clipState === "saved" &&
        record.serverEtag &&
        record.consentedEtags.has(record.serverEtag)
      ) {
        wc.preservedEtag = record.serverEtag;
      }

      for (const upload of record.inFlightUploads.values()) {
        upload.withdrawn = true;
        if (upload.phase === "posting") {
          wc.abortedUnknownTakeIds.add(upload.takeId);
          if (upload.clientTakeId) {
            wc.pendingTakeIds.add(upload.clientTakeId);
            record.withdrawnTakeIds.add(upload.clientTakeId);
          }
          triggeredCleanup = true;
        }
        try {
          upload.abortController.abort();
        } catch {
          // Ignore abort errors
        }
      }

      if (triggeredCleanup && !demo) {
        wc.active = true;
        wc.failed = false;
        wc.cleanChecks = 0;
        wc.attempts = 0;
        if (record.clipState !== "saved") {
          record.clipState = "cleanup_pending";
        }
      }
    }

    notify();
    if (triggeredCleanup && !demo) {
      runWithdrawnCleanup(cardId);
    }
  }

  async function startRecording(cardId) {
    const demo = Boolean(isDemoMode());
    const record = getRecord(cardId, { demo });
    if (!record.consentGranted) return false;
    if (
      record.captureState === "requesting_mic" ||
      record.captureState === "recording" ||
      record.captureState === "stopping" ||
      record.captureState === "hashing" ||
      record.captureState === "uploading"
    ) {
      return false;
    }

    const takeId = ++nextTakeSeq;
    const clientTakeId = generateTakeId(takeId);
    const capture = {
      takeId,
      clientTakeId,
      demo,
      consentSeq: record.lastConsentSeq,
      deleteSeq: record.lastDeleteSeq,
      tainted: false,
      canceled: false,
      recorder: null,
      stream: null,
      chunks: [],
    };

    record.activeTakeId = takeId;
    record.activeCapture = capture;
    record.captureState = "requesting_mic";
    record.micError = "";
    record.shadowingStep = "record";
    notify();

    let stream;
    try {
      stream = await getUserMedia({ audio: true });
    } catch (err) {
      // Automatic microphone-denied fallback (#22, #136)
      if (capture.tainted || capture.canceled || record.activeTakeId !== takeId) {
        return false;
      }
      record.activeCapture = null;
      record.activeTakeId = null;
      record.captureState = "idle";
      record.micMode = "denied_fallback";
      record.micError =
        err?.message ||
        "Micrófono no disponible o permiso denegado. Usa la comparación por transcripción.";
      // Invalidate any in-flight Compare so stale recorded-mode feedback never renders (#136)
      invalidateRecordedCompare(record);
      notify();
      return false;
    }

    // Re-check guards after async getUserMedia (#140, #142, Demo/Real isolation)
    if (
      capture.tainted ||
      capture.canceled ||
      !record.consentGranted ||
      capture.consentSeq !== record.lastConsentSeq ||
      capture.deleteSeq !== record.lastDeleteSeq ||
      record.activeTakeId !== takeId ||
      Boolean(isDemoMode()) !== capture.demo
    ) {
      stopMediaStream(stream);
      if (record.activeTakeId === takeId) {
        record.activeCapture = null;
        record.activeTakeId = null;
        record.captureState = "idle";
        notify();
      }
      return false;
    }

    capture.stream = stream;
    let recorder;
    try {
      recorder = createMediaRecorder(stream);
    } catch (err) {
      stopMediaStream(stream);
      record.activeCapture = null;
      record.activeTakeId = null;
      record.captureState = "idle";
      record.micMode = "denied_fallback";
      record.micError =
        err?.message || "Tu navegador no soporta grabación de audio. Usa el modo de transcripción.";
      invalidateRecordedCompare(record);
      notify();
      return false;
    }

    capture.recorder = recorder;
    recorder.ondataavailable = (event) => {
      if (event?.data && event.data.size > 0) {
        capture.chunks.push(event.data);
      }
    };
    recorder.onstop = () => {
      stopMediaStream(capture.stream);
      capture.stream = null;
      // Ignore late stop from canceled/tainted/superseded take or mode switch (#140, #142)
      if (
        capture.tainted ||
        capture.canceled ||
        !record.consentGranted ||
        capture.consentSeq !== record.lastConsentSeq ||
        capture.deleteSeq !== record.lastDeleteSeq ||
        record.activeTakeId !== capture.takeId ||
        Boolean(isDemoMode()) !== capture.demo
      ) {
        if (record.activeTakeId === capture.takeId) {
          record.activeCapture = null;
          record.activeTakeId = null;
          record.captureState = "idle";
          notify();
        }
        return;
      }
      const mimeType = recorder.mimeType || capture.chunks[0]?.type || "audio/webm";
      const blob = new Blob(capture.chunks, { type: mimeType });
      if (blob.size === 0) {
        record.activeCapture = null;
        record.activeTakeId = null;
        record.captureState = "idle";
        record.clipError = "La grabación quedó vacía. Intenta grabar de nuevo.";
        notify();
        return;
      }
      uploadTake(record, capture, blob);
    };

    try {
      recorder.start();
    } catch (err) {
      stopMediaStream(stream);
      record.activeCapture = null;
      record.activeTakeId = null;
      record.captureState = "idle";
      record.micMode = "denied_fallback";
      record.micError = err?.message || "No se pudo iniciar la grabación.";
      invalidateRecordedCompare(record);
      notify();
      return false;
    }

    record.micMode = "available";
    record.captureState = "recording";
    notify();
    return true;
  }

  function stopAndSaveRecording(cardId) {
    const record = getRecord(cardId);
    const cap = record.activeCapture;
    if (!cap || record.captureState !== "recording") return;
    record.captureState = "stopping";
    notify();
    if (cap.recorder && cap.recorder.state !== "inactive") {
      try {
        cap.recorder.stop();
      } catch {
        stopMediaStream(cap.stream);
        record.activeCapture = null;
        record.activeTakeId = null;
        record.captureState = "idle";
        notify();
      }
    }
  }

  function cancelRecording(cardId) {
    const record = getRecord(cardId);
    if (
      record.captureState !== "requesting_mic" &&
      record.captureState !== "recording" &&
      record.captureState !== "stopping"
    ) {
      return;
    }
    teardownActiveCapture(record, { taint: true, cancel: true });
    notify();
  }

  async function deleteRecording(cardId) {
    const demo = isDemoMode();
    const record = getRecord(cardId, { demo });

    // Immediately taint/tear down any stopping or active capture (#142, #146)
    teardownActiveCapture(record, { taint: true, cancel: true });

    // Invalidate hashing & conflict_get uploads immediately (#146, #150)
    let hadInFlightPost = false;
    for (const upload of record.inFlightUploads.values()) {
      if (upload.phase === "hashing" || upload.phase === "conflict_get") {
        upload.invalidatedByDelete = true;
        try {
          upload.abortController.abort();
        } catch {
          // Ignore
        }
      } else if (upload.phase === "posting" && !upload.withdrawn) {
        hadInFlightPost = true;
      }
    }

    if (demo) {
      record.lastDeleteSeq += 1;
      record.lastMutationSeq += 1;
      clearSavedClip(record, "none");
      record.clipError = "";
      invalidateRecordedCompare(record);
      notify();
      return true;
    }

    const deleteStartEtag = record.serverEtag;
    record.lastMutationSeq += 1;
    record.inFlightDeletes += 1;
    notify();

    const deleteOpts = deleteStartEtag ? { ifMatch: deleteStartEtag } : {};
    const res = await api.deletePronunciationRecording(record.cardId, deleteOpts);
    record.inFlightDeletes = Math.max(0, record.inFlightDeletes - 1);

    if (res.ok) {
      record.lastDeleteSeq += 1;
      record.lastMutationSeq += 1;
      if (res.etag) record.serverEtag = res.etag;
      // Immediately clear A's playable state/URL even if a replacement POST is pending (#146)
      const nextState = hasPendingWithdrawnWork(record) ? "cleanup_pending" : "none";
      clearSavedClip(record, nextState);
      record.clipError = "";
      invalidateRecordedCompare(record);

      // Invalidate any hashing/conflict_get uploads that arrived during DELETE (#146)
      for (const upload of record.inFlightUploads.values()) {
        if (upload.phase === "hashing" || upload.phase === "conflict_get") {
          upload.invalidatedByDelete = true;
        }
      }
      notify();

      // If no POST is still in flight but an overlapping POST already completed, reconcile (#140)
      if (hadInFlightPost && record.inFlightUploads.size === 0) {
        await reconcileWithServer(cardId);
      }
      return true;
    }

    if (res.status === 412) {
      // Another tab saved a newer take than the one displayed — never delete it; re-sync via GET
      if (res.etag) record.serverEtag = res.etag;
      await reconcileWithServer(cardId);
      return false;
    }

    // Failed DELETE (e.g. 503) (#138): never restore stale take A over active take B!
    record.clipError = res.error || "No se pudo eliminar la grabación.";
    if (record.serverEtag !== deleteStartEtag || hadInFlightPost) {
      await reconcileWithServer(cardId);
    } else {
      notify();
    }
    return false;
  }

  function setMicMode(cardId, mode) {
    const record = getRecord(cardId);
    const normalized =
      mode === "denied_fallback" || mode === "manual_fallback" ? mode : "available";
    if (record.micMode === normalized) return;
    record.micMode = normalized;
    if (normalized !== "available") {
      teardownActiveCapture(record, { taint: true, cancel: true });
      invalidateRecordedCompare(record);
    } else {
      record.micError = "";
    }
    notify();
  }

  function setTranscript(cardId, text) {
    const record = getRecord(cardId);
    record.spokenTranscript = String(text ?? "");
  }

  function setLearnerNotes(cardId, text) {
    const record = getRecord(cardId);
    record.learnerNotes = String(text ?? "");
  }

  function setShadowingStep(cardId, step) {
    const record = getRecord(cardId);
    record.shadowingStep = step;
    notify();
  }

  async function compare(cardId) {
    const demo = isDemoMode();
    const record = getRecord(cardId, { demo });

    // Disable Compare while requesting_mic / stopping / hashing / uploading (#136)
    if (
      record.captureState === "requesting_mic" ||
      record.captureState === "stopping" ||
      record.captureState === "hashing" ||
      record.captureState === "uploading"
    ) {
      return null;
    }

    const microphoneAvailable = record.micMode === "available";
    const spokenTranscript = record.spokenTranscript.trim() || null;
    const learnerNotes = record.learnerNotes.trim() || null;
    const seq = ++record.compareSeq;
    record.compareLoading = true;
    record.compareError = "";
    record.shadowingStep = "compare";
    notify();

    if (demo) {
      const refText = getDemoCardBack(cardId) || "";
      const hasRec = record.clipState === "saved";
      if (microphoneAvailable && !hasRec && !spokenTranscript) {
        record.compareLoading = false;
        record.compareError = "Graba un intento o escribe una transcripción para comparar.";
        notify();
        return null;
      }
      const refWords = Array.from(new Set((refText.toLowerCase().match(/[\w']+/g) || [])));
      const spokenWords = Array.from(
        new Set(((spokenTranscript || "").toLowerCase().match(/[\w']+/g) || []))
      );
      const status = microphoneAvailable
        ? hasRec
          ? "recorded"
          : "transcript_only"
        : "microphone_denied_fallback";
      record.compareLoading = false;
      record.compareResult = {
        card_id: String(cardId),
        reference_text: refText,
        has_recording: hasRec,
        recording_status: status,
        matched_terms: refWords.filter((w) => spokenWords.includes(w)),
        missing_terms: spokenWords.length ? refWords.filter((w) => !spokenWords.includes(w)) : [],
        extra_terms: spokenWords.filter((w) => !refWords.includes(w)),
        intelligibility_focus: "Listen for clear content words and natural phrase breaks.",
        pronunciation_notes: [
          "Stress the words that carry meaning. Pause between clauses.",
          ...(learnerNotes ? [learnerNotes] : []),
        ],
        workflow_steps: ["Listen", "Shadow", "Record or repeat aloud", "Compare and self-grade"],
        evaluation_disclaimer: "Term matching uses your transcript. Audio is for self-review.",
      };
      notify();
      return record.compareResult;
    }

    const res = await api.comparePronunciation(record.cardId, {
      microphone_available: microphoneAvailable,
      spoken_transcript: spokenTranscript,
      learner_notes: learnerNotes,
    });

    // Stale compare guard (#136, #148)
    if (seq !== record.compareSeq) {
      return null;
    }
    record.compareLoading = false;
    if (res.ok && res.data) {
      // Never render stale recorded-mode feedback in fallback mode (#136)
      if (record.micMode !== "available" && res.data.recording_status === "recorded") {
        record.compareResult = null;
      } else {
        record.compareResult = res.data;
      }
      record.compareError = "";
    } else {
      record.compareError = res.error || "No se pudo comparar la pronunciación.";
    }
    notify();
    return record.compareResult;
  }

  async function loadReferenceAudio(cardId, { fallbackText = "" } = {}) {
    const demo = isDemoMode();
    const record = getRecord(cardId, { demo });
    if (record.refAudioLoading) return;
    record.shadowingStep = "listen";

    if (demo) {
      record.refAudioError = "";
      record.refAudioNotice =
        "Audio Polly deshabilitado en Datos demo. Puedes usar la voz del navegador o leer la referencia.";
      notify();
      return;
    }

    const seq = ++record.refAudioSeq;
    record.refAudioLoading = true;
    record.refAudioError = "";
    record.refAudioNotice = "";
    notify();

    const res = await api.pronunciationAudio(record.cardId);
    if (seq !== record.refAudioSeq) return;
    record.refAudioLoading = false;

    if (res.ok && res.blob) {
      revokeRefAudioUrl(record);
      record.refAudioUrl = createObjectURL(res.blob);
      record.refAudioNotice = "";
    } else if (res.status === 503 || res.status === 429) {
      record.refAudioError = "";
      record.refAudioNotice =
        res.status === 429
          ? "Presupuesto de síntesis Polly alcanzado. Usa la voz del navegador o lee la transcripción."
          : "Audio Polly deshabilitado en este servidor (opt-in requerido). Usa la voz del navegador o lee la referencia.";
      if (fallbackText && speechSynthesis && SpeechSynthesisUtteranceCtor) {
        // Keep browser speech available as explicit user fallback
      }
    } else {
      record.refAudioError = res.error || "No se pudo cargar el audio de referencia.";
    }
    notify();
  }

  function speakWithBrowser(cardId, text) {
    const record = getRecord(cardId);
    if (!text) return false;
    if (!speechSynthesis || !SpeechSynthesisUtteranceCtor) {
      record.refAudioNotice = "La síntesis de voz del navegador no está disponible en este entorno.";
      notify();
      return false;
    }
    try {
      speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtteranceCtor(text);
      utterance.lang = "en-US";
      utterance.rate = 0.95;
      utterance.onend = () => {
        record.speechPlaying = false;
        notify();
      };
      utterance.onerror = () => {
        record.speechPlaying = false;
        notify();
      };
      record.speechPlaying = true;
      record.shadowingStep = "shadow";
      notify();
      speechSynthesis.speak(utterance);
      return true;
    } catch {
      record.speechPlaying = false;
      record.refAudioNotice = "No se pudo reproducir la voz del navegador.";
      notify();
      return false;
    }
  }

  function stopSpeech(cardId, { demo = isDemoMode() } = {}) {
    const record = getRecord(cardId, { demo });
    if (record.speechPlaying && speechSynthesis && typeof speechSynthesis.cancel === "function") {
      try {
        speechSynthesis.cancel();
      } catch {
        // Ignore
      }
    }
    record.speechPlaying = false;
  }

  function retryLoad(cardId) {
    return openCard(cardId);
  }

  function retryCleanup(cardId) {
    return runWithdrawnCleanup(cardId, { manualRetry: true });
  }

  function dispose() {
    for (const map of [realRecords, demoRecords]) {
      for (const rec of map.values()) {
        clearWatcherTimer(rec);
        teardownActiveCapture(rec, { taint: true, cancel: true });
        revokeClipUrl(rec);
        revokeRefAudioUrl(rec);
      }
    }
  }

  return {
    getRecord,
    openCard,
    leaveCard,
    onDemoModeSwitch,
    setConsent,
    withdrawConsent,
    startRecording,
    stopAndSaveRecording,
    cancelRecording,
    deleteRecording,
    setMicMode,
    setTranscript,
    setLearnerNotes,
    setShadowingStep,
    compare,
    loadReferenceAudio,
    speakWithBrowser,
    stopSpeech,
    retryLoad,
    retryCleanup,
    reconcileWithServer,
    runWithdrawnCleanup,
    dispose,
  };
}
