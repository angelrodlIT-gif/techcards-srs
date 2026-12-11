/**
 * Pronunciation & Shadowing state controller for TechCards SRS (/ui/).
 *
 * Manages per-card reference audio, recording consent, MediaRecorder capture,
 * server clip restoration/reconciliation, ETag/If-Match concurrency guards,
 * withdrawn-take cleanup with persisted markers, and intelligibility comparison.
 */

export const PRONUNCIATION_ELIGIBLE_KINDS = new Set([
  "pronunciation",
  "vocabulary",
  "sentence",
  "interview_phrase",
  "listening",
]);

export const WITHDRAWN_STORAGE_KEY = "techcards_pronunciation_withdrawn_v1";
export const WITHDRAWN_TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;

export function isPronunciationEligible(card) {
  return Boolean(card && PRONUNCIATION_ELIGIBLE_KINDS.has(card.kind));
}

export async function defaultHashBlob(blob) {
  if (!blob) return "";
  const buf =
    typeof blob.arrayBuffer === "function"
      ? await blob.arrayBuffer()
      : new Uint8Array(0).buffer;
  const bytes = new Uint8Array(buf);
  if (globalThis.crypto?.subtle?.digest) {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  // Deterministic fallback when Web Crypto subtle is unavailable.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < bytes.length; i += 1) {
    h1 ^= bytes[i];
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= bytes[i] + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `fallback-${bytes.length}-${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0)
    .toString(16)
    .padStart(8, "0")}`;
}

function getDefaultStorage() {
  try {
    if (globalThis.localStorage && typeof globalThis.localStorage.getItem === "function") {
      return globalThis.localStorage;
    }
  } catch {
    // ignore
  }
  try {
    if (globalThis.sessionStorage && typeof globalThis.sessionStorage.getItem === "function") {
      return globalThis.sessionStorage;
    }
  } catch {
    // ignore
  }
  return null;
}

function readAllPersistedMarkers(storage) {
  if (!storage) return {};
  try {
    const raw = storage.getItem(WITHDRAWN_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeAllPersistedMarkers(storage, map) {
  if (!storage) return;
  try {
    const cleaned = {};
    for (const [k, v] of Object.entries(map)) {
      if (Array.isArray(v) && v.length > 0) cleaned[k] = v;
    }
    if (Object.keys(cleaned).length === 0) {
      storage.removeItem(WITHDRAWN_STORAGE_KEY);
    } else {
      storage.setItem(WITHDRAWN_STORAGE_KEY, JSON.stringify(cleaned));
    }
  } catch {
    // ignore storage quota/privacy errors
  }
}

function stopMediaStream(stream) {
  if (!stream || typeof stream.getTracks !== "function") return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // ignore
    }
  }
}

function isUncertainUploadOutcome(res) {
  if (!res || res.aborted) return true;
  const status = res.status;
  if (typeof status !== "number" || status <= 0) return true;
  if (status === 408 || status >= 500) return true;
  return false;
}

function awaitWithAbort(promise, signal) {
  if (!signal) return Promise.resolve(promise);
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).finally(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

export function createPronunciationController(options = {}) {
  const {
    api,
    mediaDevices = globalThis.navigator?.mediaDevices || null,
    MediaRecorderCtor = globalThis.MediaRecorder || null,
    createObjectURL = (blob) => URL.createObjectURL(blob),
    revokeObjectURL = (url) => URL.revokeObjectURL(url),
    storage = getDefaultStorage(),
    hashBlob = defaultHashBlob,
    setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
    clearTimeoutFn = (id) => clearTimeout(id),
    nowFn = () => Date.now(),
    cleanupDelayMs = 400,
    maxCleanupAttempts = 4,
    requiredCleanChecks = 2,
    withdrawnTtlMs = WITHDRAWN_TOMBSTONE_TTL_MS,
    onStateChange = () => {},
  } = options;

  let demoMode = false;
  let activeCardId = null;
  let nextUploadId = 0;
  let nextDeleteId = 0;
  let nextTakeSeq = 0;

  const records = new Map();

  function notify(cardId = activeCardId) {
    onStateChange(cardId);
  }

  function isExpiredDormant(entry, now = nowFn()) {
    return (
      entry.status === "dormant" &&
      typeof entry.createdAt === "number" &&
      now - entry.createdAt > withdrawnTtlMs
    );
  }

  function hasPendingWithdrawn(record) {
    for (const entry of record.withdrawnTakes.values()) {
      if (entry.status === "pending") return true;
    }
    return false;
  }

  function hasDormantWithdrawn(record) {
    for (const entry of record.withdrawnTakes.values()) {
      if (entry.status === "dormant") return true;
    }
    return false;
  }

  function persistWithdrawn(record) {
    if (!storage) return;
    const now = nowFn();
    const all = readAllPersistedMarkers(storage);
    const list = [];
    for (const [takeId, entry] of Array.from(record.withdrawnTakes.entries())) {
      if (isExpiredDormant(entry, now)) {
        record.withdrawnTakes.delete(takeId);
        continue;
      }
      list.push({
        takeId: entry.takeId,
        clipHash: entry.clipHash || null,
        etag: entry.etag || null,
        priorClipHash: entry.priorClipHash || null,
        priorEtag: entry.priorEtag || null,
        serverConfirmed: Boolean(entry.serverConfirmed),
        status: entry.status === "dormant" ? "dormant" : "pending",
        createdAt: entry.createdAt,
      });
    }
    if (list.length > 0) {
      all[record.cardId] = list;
    } else {
      delete all[record.cardId];
    }
    writeAllPersistedMarkers(storage, all);
  }

  function hydrateWithdrawn(record) {
    if (!storage) return;
    const now = nowFn();
    const all = readAllPersistedMarkers(storage);
    const list = all[record.cardId];
    if (!Array.isArray(list)) return;
    let pruned = false;
    for (const item of list) {
      if (!item || !item.takeId) continue;
      const hydratedStatus = item.status === "dormant" ? "dormant" : "pending";
      const createdAt = typeof item.createdAt === "number" ? item.createdAt : now;
      if (hydratedStatus === "dormant" && now - createdAt > withdrawnTtlMs) {
        pruned = true;
        continue;
      }
      if (!record.withdrawnTakes.has(item.takeId)) {
        record.withdrawnTakes.set(item.takeId, {
          takeId: item.takeId,
          clipHash: item.clipHash || null,
          etag: item.etag || null,
          priorClipHash: item.priorClipHash || null,
          priorEtag: item.priorEtag || null,
          serverConfirmed: Boolean(item.serverConfirmed),
          status: hydratedStatus,
          attempts: 0,
          cleanChecks: 0,
          createdAt,
        });
      }
    }
    if (pruned) {
      persistWithdrawn(record);
    }
    if (hasPendingWithdrawn(record) && record.cleanupStatus === "idle") {
      record.cleanupStatus = "pending";
    }
  }

  function ensureRecord(cardId) {
    const key = String(cardId);
    let record = records.get(key);
    if (!record) {
      record = {
        cardId: key,
        // Consent
        recordingConsent: false,
        microphoneAvailable: true,
        // Reference audio
        refAudioLoading: false,
        refAudioUrl: "",
        refAudioError: "",
        refAudioSeq: 0,
        refAudioAbortController: null,
        // Displayed server clip
        hasSavedClip: false,
        savedClipUrl: "",
        savedClipHash: "",
        savedClipEtag: null,
        savedClipMeta: null,
        // Server concurrency state
        serverEtag: null,
        consentedEtags: new Set(),
        // Restore state
        restoreStatus: "idle", // "idle" | "loading" | "ready" | "error"
        restoreError: "",
        restoreSeq: 0,
        restoreAbortController: null,
        restorePromise: null,
        // Mutation sequencing
        mutationSeq: 0,
        activeDeleteSeq: 0,
        inFlightUploads: new Map(),
        inFlightDeletes: new Set(),
        needsReconcile: false,
        uploadError: "",
        deleteError: "",
        // Withdrawn take cleanup
        withdrawnTakes: new Map(),
        cleanupStatus: "idle", // "idle" | "pending" | "failed"
        cleanupError: "",
        cleanupTimer: null,
        cleanupRunning: false,
        // Capture state
        captureState: "idle", // "idle" | "requesting_mic" | "recording" | "stopping"
        activeCaptureId: 0,
        captureCancelled: false,
        captureRecorder: null,
        captureStream: null,
        captureError: "",
        // Compare state
        spokenTranscript: "",
        learnerNotes: "",
        compareLoading: false,
        compareSeq: 0,
        compareAbortController: null,
        compareResult: null,
        compareError: "",
      };
      records.set(key, record);
    }
    hydrateWithdrawn(record);
    return record;
  }

  function clearSavedClip(record, { invalidateRecordedCompare = true } = {}) {
    if (record.savedClipUrl) {
      try {
        revokeObjectURL(record.savedClipUrl);
      } catch {
        // ignore
      }
      record.savedClipUrl = "";
    }
    record.hasSavedClip = false;
    record.savedClipHash = "";
    record.savedClipEtag = null;
    record.savedClipMeta = null;
    if (invalidateRecordedCompare) {
      invalidateCompare(record, { onlyRecorded: true });
    }
  }

  function invalidateCompare(record, { onlyRecorded = false } = {}) {
    record.compareSeq += 1;
    if (record.compareAbortController) {
      record.compareAbortController.abort();
      record.compareAbortController = null;
    }
    record.compareLoading = false;
    if (!onlyRecorded || record.compareResult?.recording_status === "recorded") {
      record.compareResult = null;
    }
  }

  function matchesWithdrawnTake(record, { clipHash, etag }) {
    if (etag && record.consentedEtags.has(etag)) {
      return null;
    }
    for (const entry of record.withdrawnTakes.values()) {
      if (etag && entry.etag && etag === entry.etag) return entry;
      if (clipHash && entry.clipHash && clipHash === entry.clipHash) {
        // Never treat prior consented take A as the withdrawn take if it still has A's ETag.
        if (etag && entry.priorEtag && etag === entry.priorEtag) continue;
        return entry;
      }
    }
    return null;
  }

  function refreshCleanupStatus(record) {
    let anyFailed = false;
    let anyPending = false;
    for (const entry of record.withdrawnTakes.values()) {
      if (entry.status === "failed") {
        anyFailed = true;
      } else if (entry.status === "pending") {
        anyPending = true;
      }
    }
    if (anyFailed) {
      record.cleanupStatus = "failed";
      return;
    }
    if (anyPending) {
      record.cleanupStatus = "pending";
      return;
    }
    record.cleanupStatus = "idle";
    record.cleanupError = "";
    if (record.cleanupTimer !== null) {
      clearTimeoutFn(record.cleanupTimer);
      record.cleanupTimer = null;
    }
  }

  function scheduleCleanupWatcher(record, { immediate = false } = {}) {
    if (demoMode || !hasPendingWithdrawn(record)) return;
    if (record.cleanupRunning) return;
    if (record.cleanupTimer !== null) {
      clearTimeoutFn(record.cleanupTimer);
      record.cleanupTimer = null;
    }
    const run = () => {
      record.cleanupTimer = null;
      void runWithdrawnCleanupPass(record.cardId);
    };
    if (immediate) {
      run();
    } else {
      record.cleanupTimer = setTimeoutFn(run, cleanupDelayMs);
    }
  }

  async function runWithdrawnCleanupPass(cardId) {
    const record = ensureRecord(cardId);
    if (demoMode || !hasPendingWithdrawn(record) || record.cleanupRunning) return;
    record.cleanupRunning = true;

    let shouldNotify = false;
    let needsReschedule = false;

    try {
      const startMutationSeq = record.mutationSeq;
      const startDeleteSeq = record.activeDeleteSeq;
      const getRes = await api.pronunciationGetRecording(record.cardId);
      if (getRes.aborted) return;

      // Guard against concurrent manual DELETE or other mutations while cleanup GET was in flight
      if (record.activeDeleteSeq !== startDeleteSeq || record.mutationSeq !== startMutationSeq) {
        if (hasPendingWithdrawn(record)) {
          needsReschedule = true;
        }
        return;
      }

      if (getRes.status === 404) {
        record.serverEtag = getRes.etag || record.serverEtag;
        for (const [takeId, entry] of Array.from(record.withdrawnTakes.entries())) {
          if (entry.status !== "pending") continue;
          if (entry.serverConfirmed) {
            record.withdrawnTakes.delete(takeId);
            shouldNotify = true;
          } else {
            entry.cleanChecks += 1;
            if (entry.cleanChecks >= requiredCleanChecks) {
              // Keep persisted dormant tombstone so a late-committing upload is never exposed (#142, #144, #152)
              entry.status = "dormant";
              shouldNotify = true;
            } else {
              needsReschedule = true;
            }
          }
        }
        persistWithdrawn(record);
        refreshCleanupStatus(record);
      } else if (!getRes.ok) {
        // Transient GET failure (e.g., 503): NEVER blindly DELETE and NEVER prematurely mark clean!
        for (const entry of record.withdrawnTakes.values()) {
          if (entry.status !== "pending") continue;
          entry.attempts += 1;
          if (entry.attempts >= maxCleanupAttempts) {
            entry.status = "failed";
            record.cleanupError =
              "No se pudo verificar ni limpiar la toma retirada en el servidor (error temporal). Reintenta la limpieza.";
            shouldNotify = true;
          } else {
            needsReschedule = true;
          }
        }
        persistWithdrawn(record);
        refreshCleanupStatus(record);
      } else if (getRes.ok && getRes.blob) {
        const serverHash = await hashBlob(getRes.blob);
        // Guard against manual DELETE or other mutations completing while cleanup GET/hash was in flight
        if (record.activeDeleteSeq !== startDeleteSeq || record.mutationSeq !== startMutationSeq) {
          if (hasPendingWithdrawn(record)) {
            needsReschedule = true;
          }
          return;
        }
        hydrateWithdrawn(record);
        const serverEtag = getRes.etag || null;
        const matched = matchesWithdrawnTake(record, { clipHash: serverHash, etag: serverEtag });

        if (matched) {
          matched.status = "pending";
          matched.serverConfirmed = true;
          if (serverEtag) matched.etag = serverEtag;
          // Server currently holds the withdrawn take — delete ONLY with exact If-Match ETag!
          if (!serverEtag) {
            matched.attempts += 1;
            if (matched.attempts >= maxCleanupAttempts) {
              matched.status = "failed";
              record.cleanupError =
                "No se pudo verificar el ETag de la toma retirada para eliminarla de forma segura.";
              shouldNotify = true;
            } else {
              needsReschedule = true;
            }
          } else {
            const delRes = await api.pronunciationDeleteRecording(record.cardId, {
              ifMatch: serverEtag,
            });
            if (delRes.status === 204) {
              record.mutationSeq += 1;
              record.serverEtag = delRes.etag || null;
              record.withdrawnTakes.delete(matched.takeId);
              // Also remove any other withdrawn entries matching the exact deleted hash/etag
              for (const [tid, entry] of Array.from(record.withdrawnTakes.entries())) {
                if (
                  (entry.etag && entry.etag === serverEtag) ||
                  (entry.clipHash && entry.clipHash === serverHash)
                ) {
                  record.withdrawnTakes.delete(tid);
                }
              }
              if (record.hasSavedClip) {
                clearSavedClip(record, { invalidateRecordedCompare: true });
              } else {
                // Automatic cleanup DELETE 204 invalidates stale recorded Compare results just like manual Delete (#148)
                invalidateCompare(record, { onlyRecorded: true });
              }
              shouldNotify = true;
              if (record.needsReconcile) {
                record.needsReconcile = false;
                void restoreRecording(record.cardId, { force: true, background: true });
              }
            } else if (delRes.status === 412) {
              // Another tab saved a new clip in between — re-verify on next pass without hiding it (#148)
              needsReschedule = true;
            } else {
              matched.attempts += 1;
              if (matched.attempts >= maxCleanupAttempts) {
                matched.status = "failed";
                record.cleanupError =
                  delRes.error ||
                  "No se pudo eliminar la toma retirada del servidor. Reintenta la limpieza.";
                shouldNotify = true;
              } else {
                needsReschedule = true;
              }
            }
          }
          persistWithdrawn(record);
          refreshCleanupStatus(record);
        } else {
          // Server holds a NON-withdrawn clip (e.g. prior take A or newer consented take C).
          // NEVER delete it! (#144, #146, #148)
          // Avoid revoking/recreating URL or triggering full re-render if unchanged (#148)!
          if (record.hasSavedClip && record.savedClipHash === serverHash) {
            record.serverEtag = serverEtag || record.serverEtag;
          } else if (
            !record.hasSavedClip &&
            record.inFlightDeletes.size === 0 &&
            record.activeDeleteSeq === startDeleteSeq &&
            record.mutationSeq === startMutationSeq
          ) {
            // Safe to expose non-withdrawn server clip (e.g. take C saved in another tab)
            record.savedClipUrl = createObjectURL(getRes.blob);
            record.hasSavedClip = true;
            record.savedClipHash = serverHash;
            record.savedClipEtag = serverEtag;
            record.serverEtag = serverEtag;
            record.savedClipMeta = {
              mediaType: getRes.mediaType || getRes.blob.type || "audio/webm",
              sizeBytes: getRes.blob.size,
            };
            shouldNotify = true;
          }

          for (const [takeId, entry] of Array.from(record.withdrawnTakes.entries())) {
            if (entry.status !== "pending") continue;
            if (entry.serverConfirmed) {
              // Confirmed withdrawn take is no longer the active clip (overwritten by C).
              record.withdrawnTakes.delete(takeId);
              shouldNotify = true;
            } else {
              entry.cleanChecks += 1;
              if (entry.cleanChecks >= requiredCleanChecks) {
                // Keep persisted dormant tombstone so a late-committing upload is never exposed (#142, #144, #152)
                entry.status = "dormant";
                shouldNotify = true;
              } else {
                needsReschedule = true;
              }
            }
          }
          persistWithdrawn(record);
          refreshCleanupStatus(record);
        }
      }
    } finally {
      record.cleanupRunning = false;
    }

    if (shouldNotify) {
      notify(record.cardId);
    }
    if (needsReschedule && hasPendingWithdrawn(record) && !demoMode) {
      scheduleCleanupWatcher(record, { immediate: false });
    }
  }

  function registerWithdrawnTake(record, tracker, { etag = null, serverConfirmed = false } = {}) {
    let entry = record.withdrawnTakes.get(tracker.takeId);
    if (!entry) {
      entry = {
        takeId: tracker.takeId,
        clipHash: tracker.clipHash || null,
        etag: etag || null,
        priorClipHash: tracker.priorClipHash || null,
        priorEtag: tracker.priorEtag || null,
        serverConfirmed: Boolean(serverConfirmed),
        status: "pending",
        attempts: 0,
        cleanChecks: 0,
        createdAt: nowFn(),
      };
      record.withdrawnTakes.set(tracker.takeId, entry);
    } else {
      if (tracker.clipHash) entry.clipHash = tracker.clipHash;
      if (etag) entry.etag = etag;
      if (serverConfirmed) entry.serverConfirmed = true;
      if (entry.status === "failed" || entry.status === "dormant") {
        entry.status = "pending";
        entry.attempts = 0;
        entry.cleanChecks = 0;
      }
    }
    record.cleanupStatus = "pending";
    record.cleanupError = "";
    persistWithdrawn(record);
    return entry;
  }

  function restoreRecording(cardId, { force = false, background = false } = {}) {
    const record = ensureRecord(cardId);
    if (demoMode) return Promise.resolve();
    if (!force && record.restoreStatus === "loading" && record.restorePromise) {
      return record.restorePromise;
    }

    if (record.restoreAbortController) {
      record.restoreAbortController.abort();
    }
    const abortController = new AbortController();
    record.restoreAbortController = abortController;
    const seq = ++record.restoreSeq;
    const startMutationSeq = record.mutationSeq;
    const startDeleteSeq = record.activeDeleteSeq;

    if (!background) {
      record.restoreStatus = "loading";
      record.restoreError = "";
      notify(record.cardId);
    }

    const promise = (async () => {
      const res = await api.pronunciationGetRecording(record.cardId, {
        signal: abortController.signal,
      });
      if (record.restoreAbortController === abortController) {
        record.restoreAbortController = null;
      }
      if (res.aborted || seq !== record.restoreSeq) return;

      // Guard against concurrent mutations/deletions while GET was in flight (#138, #140, #150)
      if (record.activeDeleteSeq !== startDeleteSeq || record.mutationSeq !== startMutationSeq) {
        if (record.restoreStatus === "loading") {
          record.restoreStatus = "ready";
        }
        if (record.needsReconcile && record.inFlightUploads.size === 0 && record.inFlightDeletes.size === 0) {
          record.needsReconcile = false;
          void restoreRecording(record.cardId, { force: true, background: true });
        }
        return;
      }

      if (res.status === 404) {
        record.serverEtag = res.etag || record.serverEtag;
        record.restoreStatus = "ready";
        record.restoreError = "";
        record.needsReconcile = false;
        if (record.hasSavedClip) {
          clearSavedClip(record, { invalidateRecordedCompare: true });
        }
        notify(record.cardId);
        return;
      }

      if (!res.ok || !res.blob) {
        // Transient restore failure (#136): preserve any existing clip state and expose retry/delete recovery
        record.restoreStatus = "error";
        record.restoreError = res.error || "No se pudo comprobar si existe una grabación guardada.";
        notify(record.cardId);
        return;
      }

      const serverHash = await hashBlob(res.blob);
      if (
        seq !== record.restoreSeq ||
        record.activeDeleteSeq !== startDeleteSeq ||
        record.mutationSeq !== startMutationSeq
      ) {
        return;
      }

      hydrateWithdrawn(record);
      const serverEtag = res.etag || null;
      const matchedWithdrawn = matchesWithdrawnTake(record, {
        clipHash: serverHash,
        etag: serverEtag,
      });
      if (matchedWithdrawn) {
        // Never expose a withdrawn take as playable; trigger safe If-Match cleanup (#144, #148, #152)
        if (record.hasSavedClip) {
          clearSavedClip(record, { invalidateRecordedCompare: true });
        }
        record.restoreStatus = "ready";
        record.restoreError = "";
        record.needsReconcile = false;
        matchedWithdrawn.status = "pending";
        matchedWithdrawn.attempts = 0;
        matchedWithdrawn.cleanChecks = 0;
        if (serverEtag) matchedWithdrawn.etag = serverEtag;
        matchedWithdrawn.serverConfirmed = true;
        refreshCleanupStatus(record);
        persistWithdrawn(record);
        notify(record.cardId);
        scheduleCleanupWatcher(record, { immediate: true });
        return;
      }

      // Unchanged clip check (#148): avoid revoking URL or triggering re-render that interrupts playback/focus
      if (
        background &&
        record.hasSavedClip &&
        record.savedClipUrl &&
        record.savedClipHash === serverHash
      ) {
        record.serverEtag = serverEtag || record.serverEtag;
        if (serverEtag && !record.savedClipEtag) {
          record.savedClipEtag = serverEtag;
        }
        record.restoreStatus = "ready";
        record.restoreError = "";
        record.needsReconcile = false;
        return;
      }

      const sameHash = record.hasSavedClip && record.savedClipUrl && record.savedClipHash === serverHash;
      if (!sameHash) {
        if (record.savedClipUrl) {
          try {
            revokeObjectURL(record.savedClipUrl);
          } catch {
            // ignore
          }
        }
        record.savedClipUrl = createObjectURL(res.blob);
      }
      record.hasSavedClip = true;
      record.savedClipHash = serverHash;
      record.savedClipEtag = serverEtag;
      record.serverEtag = serverEtag;
      record.savedClipMeta = {
        mediaType: res.mediaType || res.blob.type || "audio/webm",
        sizeBytes: res.blob.size,
      };
      if (record.withdrawnTakes.size === 0 && serverEtag) {
        record.consentedEtags.add(serverEtag);
      }
      record.restoreStatus = "ready";
      record.restoreError = "";
      record.needsReconcile = false;
      notify(record.cardId);
    })();

    record.restorePromise = promise;
    return promise.finally(() => {
      if (record.restorePromise === promise) {
        record.restorePromise = null;
      }
    });
  }

  function cancelActiveCapture(record, { notifyChange = true } = {}) {
    record.activeCaptureId += 1;
    record.captureCancelled = true;
    const recorder = record.captureRecorder;
    const stream = record.captureStream;
    record.captureRecorder = null;
    record.captureStream = null;
    if (recorder && recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {
        // ignore
      }
    }
    stopMediaStream(stream);
    record.captureState = "idle";
    if (notifyChange) {
      notify(record.cardId);
    }
  }

  async function uploadRecordedBlob(cardId, blob, captureBase = null) {
    const record = ensureRecord(cardId);
    if (demoMode) return;

    const baseHadSavedClip = captureBase ? Boolean(captureBase.hadSavedClip) : record.hasSavedClip;
    const baseClipHash = captureBase
      ? captureBase.clipHash || null
      : record.hasSavedClip
        ? record.savedClipHash
        : null;
    const baseEtag = captureBase
      ? captureBase.etag || null
      : record.hasSavedClip
        ? record.savedClipEtag
        : record.serverEtag;

    const uploadId = ++nextUploadId;
    const takeId = `take-${cardId}-${++nextTakeSeq}-${Date.now()}`;
    const tracker = {
      id: uploadId,
      takeId,
      abortController: new AbortController(),
      withdrawn: false,
      cancelledByDelete: false,
      clipHash: null,
      priorHadSavedClip: baseHadSavedClip,
      priorClipHash: baseClipHash,
      priorEtag: baseHadSavedClip ? baseEtag : null,
      baseEtag,
      phase: "hashing",
    };

    // Track upload BEFORE async hashing so DELETE or consent withdrawal cancels it cleanly (#146, #150)
    record.inFlightUploads.set(uploadId, tracker);
    const startDeleteSeq = record.activeDeleteSeq;
    let incrementedMutationSeq = false;
    if (baseEtag) {
      record.mutationSeq += 1;
      incrementedMutationSeq = true;
    }
    record.uploadError = "";
    notify(record.cardId);

    let clipHash = "";
    try {
      clipHash = await hashBlob(blob);
    } catch {
      clipHash = "";
    }
    tracker.clipHash = clipHash;

    // Guard after async hashing (#140, #146)
    if (
      tracker.withdrawn ||
      tracker.cancelledByDelete ||
      !record.recordingConsent ||
      record.activeDeleteSeq !== startDeleteSeq
    ) {
      record.inFlightUploads.delete(uploadId);
      notify(record.cardId);
      return;
    }

    // Never adopt an unseen or changed server clip discovered during capture/hashing
    if (
      record.hasSavedClip &&
      (!tracker.priorHadSavedClip ||
        (tracker.priorClipHash &&
          record.savedClipHash &&
          record.savedClipHash !== tracker.priorClipHash))
    ) {
      record.inFlightUploads.delete(uploadId);
      record.uploadError =
        "Se encontró una grabación guardada en el servidor. Escúchala o elimínala antes de reemplazarla.";
      notify(record.cardId);
      return;
    }

    if (hasPendingWithdrawn(record)) {
      record.inFlightUploads.delete(uploadId);
      record.uploadError =
        "Se detectó una toma retirada pendiente de limpieza en el servidor.";
      notify(record.cardId);
      return;
    }

    let expectedIfMatch = tracker.priorHadSavedClip
      ? tracker.priorEtag
      : tracker.baseEtag || record.serverEtag;
    if (!expectedIfMatch) {
      // Never send POST with a null If-Match before initial restore establishes the server ETag (#150, #152)
      tracker.phase = "preflight_restore";
      if (record.restoreStatus === "loading" && record.restorePromise) {
        await awaitWithAbort(record.restorePromise, tracker.abortController.signal);
      } else {
        await awaitWithAbort(
          restoreRecording(record.cardId, { force: true, background: false }),
          tracker.abortController.signal
        );
      }

      if (
        tracker.withdrawn ||
        tracker.cancelledByDelete ||
        !record.recordingConsent ||
        record.activeDeleteSeq !== startDeleteSeq
      ) {
        record.inFlightUploads.delete(uploadId);
        notify(record.cardId);
        return;
      }

      if (
        record.hasSavedClip &&
        (!tracker.priorHadSavedClip ||
          (tracker.priorClipHash &&
            record.savedClipHash &&
            record.savedClipHash !== tracker.priorClipHash))
      ) {
        // Initial restore revealed an unseen saved recording (e.g. from another tab) — never blindly overwrite!
        record.inFlightUploads.delete(uploadId);
        record.uploadError =
          "Se encontró una grabación guardada en el servidor. Escúchala o elimínala antes de reemplazarla.";
        notify(record.cardId);
        return;
      }

      if (hasPendingWithdrawn(record)) {
        record.inFlightUploads.delete(uploadId);
        record.uploadError =
          "Se detectó una toma retirada pendiente de limpieza en el servidor.";
        notify(record.cardId);
        return;
      }

      expectedIfMatch = tracker.priorHadSavedClip ? tracker.priorEtag : record.serverEtag;
      if (!expectedIfMatch) {
        record.inFlightUploads.delete(uploadId);
        record.uploadError =
          record.restoreError ||
          "No se pudo verificar el estado actual de la grabación en el servidor. Reintenta restaurar antes de guardar.";
        notify(record.cardId);
        return;
      }
    }

    if (!incrementedMutationSeq) {
      record.mutationSeq += 1;
      incrementedMutationSeq = true;
    }

    tracker.phase = "uploading";
    let res = await api.pronunciationUploadRecording(record.cardId, blob, {
      ifMatch: expectedIfMatch,
      signal: tracker.abortController.signal,
    });

    // Conflict-retry flow on 412 / 409 (#150, #152)
    if (
      (res.status === 412 || res.status === 409) &&
      !tracker.withdrawn &&
      !tracker.cancelledByDelete &&
      record.recordingConsent &&
      record.activeDeleteSeq === startDeleteSeq
    ) {
      tracker.phase = "conflict_get";
      const seqBeforeGet = record.mutationSeq;
      const deleteSeqBeforeGet = record.activeDeleteSeq;
      const check = await api.pronunciationGetRecording(record.cardId, {
        signal: tracker.abortController.signal,
      });

      if (
        tracker.withdrawn ||
        tracker.cancelledByDelete ||
        !record.recordingConsent ||
        check.aborted
      ) {
        // Consent withdrawn or deleted during conflict GET: NEVER send a second POST (#150)
        res = { ok: false, status: -1, aborted: true, etag: null, error: "Solicitud cancelada" };
      } else if (
        record.activeDeleteSeq !== deleteSeqBeforeGet ||
        record.mutationSeq !== seqBeforeGet
      ) {
        // Concurrent DELETE/mutation during conflict GET: NEVER republish or retry (#150)
        record.needsReconcile = true;
        res = { ok: false, status: 409, etag: null, error: "Conflicto concurrente detectado." };
      } else if (check.status === 404) {
        // Another tab deleted the recording: NEVER silently adopt empty ETag to recreate over DELETE (#152)
        record.serverEtag = check.etag || record.serverEtag;
        clearSavedClip(record, { invalidateRecordedCompare: true });
        record.restoreStatus = "ready";
        record.restoreError = "";
        res = {
          ok: false,
          status: 412,
          etag: check.etag,
          error:
            "La grabación se eliminó en otra pestaña. No se resubió automáticamente; vuelve a grabar si deseas guardarla.",
        };
      } else if (check.ok && check.blob) {
        const checkHash = await hashBlob(check.blob);
        if (
          tracker.withdrawn ||
          tracker.cancelledByDelete ||
          !record.recordingConsent ||
          record.activeDeleteSeq !== deleteSeqBeforeGet ||
          record.mutationSeq !== seqBeforeGet
        ) {
          res = { ok: false, status: -1, aborted: true, etag: null, error: "Solicitud cancelada" };
        } else {
          hydrateWithdrawn(record);
          const checkEtag = check.etag || null;
          const matchedWithdrawn = matchesWithdrawnTake(record, {
            clipHash: checkHash,
            etag: checkEtag,
          });
          if (matchedWithdrawn) {
            // Never promote unknown/withdrawn ETag into consentedEtags (#150)
            matchedWithdrawn.status = "pending";
            matchedWithdrawn.attempts = 0;
            matchedWithdrawn.cleanChecks = 0;
            if (checkEtag) matchedWithdrawn.etag = checkEtag;
            matchedWithdrawn.serverConfirmed = true;
            refreshCleanupStatus(record);
            persistWithdrawn(record);
            scheduleCleanupWatcher(record, { immediate: true });
            res = {
              ok: false,
              status: 412,
              etag: checkEtag,
              error: "Se detectó una toma retirada pendiente de limpieza en el servidor.",
            };
          } else if (
            !record.hasSavedClip ||
            !record.savedClipHash ||
            checkHash !== record.savedClipHash
          ) {
            // Another tab saved an unseen or different recording (#152, #154):
            // - Never retry and overwrite an unseen clip when this tab started empty (#154)
            // - Never overwrite displayed take A's savedClipEtag (#152)
            // - Never adopt the unseen clip's ETag into serverEtag when no clip is displayed yet
            record.needsReconcile = true;
            res = {
              ok: false,
              status: 412,
              etag: checkEtag,
              error:
                "Otra pestaña guardó una grabación más reciente. Sincroniza antes de reemplazarla.",
            };
          } else if (checkEtag && checkEtag !== expectedIfMatch) {
            // Same clip hash as the currently displayed clip and not withdrawn — safe to retry once with refreshed ETag
            tracker.phase = "retry_uploading";
            res = await api.pronunciationUploadRecording(record.cardId, blob, {
              ifMatch: checkEtag,
              signal: tracker.abortController.signal,
            });
          }
        }
      }
    }

    record.inFlightUploads.delete(uploadId);

    // Outcome A: Consent was withdrawn while upload was in flight (#142, #144, #146, #148, #150, #154)
    if (tracker.withdrawn) {
      if (res.ok) {
        registerWithdrawnTake(record, tracker, { etag: res.etag, serverConfirmed: true });
        notify(record.cardId);
        scheduleCleanupWatcher(record, { immediate: true });
      } else if (isUncertainUploadOutcome(res)) {
        // AbortError, network error (status 0), timeout (408), or 5xx may have committed on the server (#154)
        registerWithdrawnTake(record, tracker, { etag: null, serverConfirmed: false });
        notify(record.cardId);
        scheduleCleanupWatcher(record, { immediate: true });
      } else {
        // Server definitively rejected the upload (4xx client error other than 408) — nothing stored
        record.withdrawnTakes.delete(tracker.takeId);
        persistWithdrawn(record);
        refreshCleanupStatus(record);
        notify(record.cardId);
      }
      return;
    }

    // Outcome B: Cancelled by concurrent DELETE (#146)
    if (tracker.cancelledByDelete || record.activeDeleteSeq !== startDeleteSeq) {
      if (res.ok) {
        // Upload committed after/around DELETE: reconcile against authoritative server state (#140)
        record.needsReconcile = true;
        if (record.inFlightDeletes.size === 0) {
          void restoreRecording(record.cardId, { force: true, background: true });
        }
      }
      notify(record.cardId);
      return;
    }

    // Outcome C: Upload succeeded (201)
    if (res.ok) {
      record.mutationSeq += 1;
      if (record.savedClipUrl) {
        try {
          revokeObjectURL(record.savedClipUrl);
        } catch {
          // ignore
        }
      }
      record.savedClipUrl = createObjectURL(blob);
      record.hasSavedClip = true;
      record.savedClipHash = clipHash;
      record.savedClipEtag = res.etag || null;
      record.serverEtag = res.etag || null;
      record.savedClipMeta = {
        mediaType: blob.type || "audio/webm",
        sizeBytes: blob.size,
      };
      if (res.etag) {
        record.consentedEtags.add(res.etag);
      }
      record.restoreStatus = "ready";
      record.restoreError = "";
      record.uploadError = "";
      record.deleteError = "";

      if (record.inFlightDeletes.size > 0) {
        record.needsReconcile = true;
      } else if (record.needsReconcile) {
        record.needsReconcile = false;
        void restoreRecording(record.cardId, { force: true, background: true });
      }
      notify(record.cardId);
      return;
    }

    // Outcome D: Upload failed (e.g. 503) — preserve existing saved take A (#144)
    record.uploadError = res.error || "No se pudo guardar la grabación.";
    if (!record.hasSavedClip && tracker.priorClipHash) {
      void restoreRecording(record.cardId, { force: true, background: false });
    }
    notify(record.cardId);
  }

  return {
    getState(cardId) {
      return ensureRecord(cardId);
    },

    setDemoMode(enabled) {
      demoMode = Boolean(enabled);
      if (demoMode) {
        for (const rec of records.values()) {
          if (rec.captureState !== "idle") {
            cancelActiveCapture(rec, { notifyChange: false });
          }
        }
      }
      // Preserve per-card withdrawnTakes and cleanup state across Demo mode switches (#144)!
      if (!demoMode && activeCardId) {
        const record = ensureRecord(activeCardId);
        if (hasPendingWithdrawn(record)) {
          scheduleCleanupWatcher(record, { immediate: true });
        }
      }
    },

    openCard(cardId, { force = false } = {}) {
      const nextKey = cardId ? String(cardId) : null;
      const prevActiveCardId = activeCardId;
      if (prevActiveCardId && prevActiveCardId !== nextKey) {
        const prevRecord = records.get(prevActiveCardId);
        if (prevRecord && prevRecord.captureState !== "idle") {
          cancelActiveCapture(prevRecord, { notifyChange: false });
        }
      }
      if (!nextKey) {
        for (const rec of records.values()) {
          if (rec.captureState !== "idle") {
            cancelActiveCapture(rec, { notifyChange: false });
          }
        }
        activeCardId = null;
        return null;
      }
      const switchedCard = prevActiveCardId !== nextKey;
      activeCardId = nextKey;
      const record = ensureRecord(nextKey);
      if (demoMode) return record;

      if (hasPendingWithdrawn(record) && record.cleanupStatus !== "failed") {
        scheduleCleanupWatcher(record, { immediate: true });
      }

      const dormantReopen = switchedCard && hasDormantWithdrawn(record);
      if (
        force ||
        record.restoreStatus === "idle" ||
        record.restoreStatus === "error" ||
        record.needsReconcile ||
        dormantReopen
      ) {
        void restoreRecording(nextKey, {
          force: force || dormantReopen,
          background: dormantReopen && record.restoreStatus === "ready" && record.hasSavedClip,
        });
      }
      return record;
    },

    handlePageShow(persisted) {
      if (persisted && activeCardId && !demoMode) {
        void restoreRecording(activeCardId, { force: true, background: false });
      }
    },

    retryRestore(cardId) {
      const record = ensureRecord(cardId);
      if (demoMode) return;
      void restoreRecording(record.cardId, { force: true, background: false });
    },

    retryCleanup(cardId) {
      const record = ensureRecord(cardId);
      if (demoMode) return;
      for (const entry of record.withdrawnTakes.values()) {
        if (entry.status === "failed") {
          entry.status = "pending";
          entry.attempts = 0;
        }
      }
      refreshCleanupStatus(record);
      record.cleanupError = "";
      persistWithdrawn(record);
      notify(record.cardId);
      scheduleCleanupWatcher(record, { immediate: true });
    },

    async loadReferenceAudio(cardId) {
      const record = ensureRecord(cardId);
      if (record.refAudioLoading) return;
      if (demoMode) {
        record.refAudioError =
          "Audio de referencia deshabilitado en Datos demo. Revela la tarjeta para ver el texto.";
        notify(record.cardId);
        return;
      }
      if (record.refAudioAbortController) {
        record.refAudioAbortController.abort();
      }
      const abortController = new AbortController();
      record.refAudioAbortController = abortController;
      const seq = ++record.refAudioSeq;
      record.refAudioLoading = true;
      record.refAudioError = "";
      notify(record.cardId);

      const res = await api.pronunciationAudio(record.cardId, {
        signal: abortController.signal,
      });
      if (record.refAudioAbortController === abortController) {
        record.refAudioAbortController = null;
      }
      if (res.aborted || seq !== record.refAudioSeq) return;

      record.refAudioLoading = false;
      if (res.ok && res.blob) {
        if (record.refAudioUrl) {
          try {
            revokeObjectURL(record.refAudioUrl);
          } catch {
            // ignore
          }
        }
        record.refAudioUrl = createObjectURL(res.blob);
      } else if (res.status === 503) {
        record.refAudioError =
          "Audio de referencia no disponible (Polly deshabilitado por defecto). Revela la tarjeta para practicar con el texto.";
      } else {
        record.refAudioError = res.error || "No se pudo cargar el audio de referencia.";
      }
      notify(record.cardId);
    },

    setConsent(cardId, granted) {
      const record = ensureRecord(cardId);
      const next = Boolean(granted);
      if (record.recordingConsent === next) return;
      record.recordingConsent = next;
      record.captureError = "";
      if (!next) {
        record.mutationSeq += 1;
        // Cancel any active/stopping capture immediately (#140)
        if (record.captureState !== "idle") {
          cancelActiveCapture(record, { notifyChange: false });
        }
        // Abort and mark all in-flight uploads (including conflict-retry GET) as withdrawn (#142, #150)
        for (const tracker of record.inFlightUploads.values()) {
          tracker.withdrawn = true;
          if (tracker.phase !== "hashing" && tracker.phase !== "preflight_restore") {
            registerWithdrawnTake(record, tracker, { etag: null, serverConfirmed: false });
          }
          tracker.abortController.abort();
        }
      }
      notify(record.cardId);
    },

    setTranscript(cardId, value) {
      const record = ensureRecord(cardId);
      record.spokenTranscript = String(value ?? "");
    },

    setLearnerNotes(cardId, value) {
      const record = ensureRecord(cardId);
      record.learnerNotes = String(value ?? "");
    },

    async startRecording(cardId) {
      const record = ensureRecord(cardId);
      if (demoMode) {
        record.captureError = "La grabación está deshabilitada en Datos demo.";
        notify(record.cardId);
        return;
      }
      if (!record.recordingConsent) {
        record.captureError = "Activa el consentimiento explícito antes de grabar.";
        notify(record.cardId);
        return;
      }
      if (record.captureState !== "idle") return;

      const myCaptureId = ++record.activeCaptureId;
      const captureBase = {
        hadSavedClip: record.hasSavedClip,
        clipHash: record.hasSavedClip ? record.savedClipHash : null,
        etag: record.hasSavedClip ? record.savedClipEtag : record.serverEtag,
      };
      record.captureState = "requesting_mic";
      record.captureCancelled = false;
      record.captureError = "";
      record.uploadError = "";
      notify(record.cardId);

      if (!mediaDevices?.getUserMedia || !MediaRecorderCtor) {
        if (myCaptureId !== record.activeCaptureId) return;
        record.captureState = "idle";
        record.microphoneAvailable = false;
        invalidateCompare(record, { onlyRecorded: false });
        record.captureError =
          "Este navegador no admite grabación de micrófono. Puedes usar Comparar en modo alternativo con tu transcripción.";
        notify(record.cardId);
        return;
      }

      let stream;
      try {
        stream = await mediaDevices.getUserMedia({ audio: true });
      } catch {
        if (myCaptureId !== record.activeCaptureId) return;
        record.captureState = "idle";
        record.microphoneAvailable = false;
        // Invalidate any in-flight Compare request so stale recorded feedback never renders in fallback mode (#136)
        invalidateCompare(record, { onlyRecorded: false });
        record.captureError =
          "Permiso de micrófono denegado o no disponible. Cambiado a modo alternativo: usa Comparar con tu transcripción o notas.";
        notify(record.cardId);
        return;
      }

      if (
        myCaptureId !== record.activeCaptureId ||
        record.captureCancelled ||
        !record.recordingConsent
      ) {
        stopMediaStream(stream);
        if (myCaptureId === record.activeCaptureId) {
          record.captureState = "idle";
          notify(record.cardId);
        }
        return;
      }

      const chunks = [];
      let recorder;
      try {
        recorder = new MediaRecorderCtor(stream);
      } catch {
        stopMediaStream(stream);
        record.captureState = "idle";
        record.microphoneAvailable = false;
        invalidateCompare(record, { onlyRecorded: false });
        record.captureError = "No se pudo inicializar el grabador de audio.";
        notify(record.cardId);
        return;
      }

      record.microphoneAvailable = true;
      record.captureStream = stream;
      record.captureRecorder = recorder;
      record.captureState = "recording";

      recorder.ondataavailable = (event) => {
        if (myCaptureId !== record.activeCaptureId) return;
        if (event?.data && event.data.size > 0) {
          chunks.push(event.data);
        }
      };

      recorder.onstop = () => {
        stopMediaStream(stream);
        // Ignore stale stop callback from an earlier cancelled take (#142)
        if (myCaptureId !== record.activeCaptureId) return;
        record.captureRecorder = null;
        record.captureStream = null;
        record.captureState = "idle";

        // Withdrawing consent or cancelling before async stop must prevent any upload (#140, #142)
        if (record.captureCancelled || !record.recordingConsent) {
          notify(record.cardId);
          return;
        }

        const mimeType = recorder.mimeType || chunks[0]?.type || "audio/webm";
        const blob = new Blob(chunks, { type: mimeType });
        if (blob.size === 0) {
          record.captureError = "No se capturó audio. Intenta grabar de nuevo.";
          notify(record.cardId);
          return;
        }
        void uploadRecordedBlob(record.cardId, blob, captureBase);
      };

      recorder.onerror = () => {
        stopMediaStream(stream);
        if (myCaptureId !== record.activeCaptureId) return;
        record.captureRecorder = null;
        record.captureStream = null;
        record.captureState = "idle";
        record.captureError = "Ocurrió un error durante la grabación.";
        notify(record.cardId);
      };

      recorder.start();
      notify(record.cardId);
    },

    stopAndSaveRecording(cardId) {
      const record = ensureRecord(cardId);
      if (record.captureState !== "recording" || !record.captureRecorder) return;
      record.captureState = "stopping";
      notify(record.cardId);
      try {
        record.captureRecorder.stop();
      } catch {
        cancelActiveCapture(record, { notifyChange: true });
      }
    },

    cancelRecording(cardId) {
      const record = ensureRecord(cardId);
      if (record.captureState === "idle") return;
      cancelActiveCapture(record, { notifyChange: true });
    },

    async deleteRecording(cardId) {
      const record = ensureRecord(cardId);
      if (demoMode) return;

      const deleteId = ++nextDeleteId;
      record.activeDeleteSeq += 1;
      record.mutationSeq += 1;
      record.deleteError = "";

      // Immediately abort any active/stopping capture (#142)
      if (record.captureState !== "idle") {
        cancelActiveCapture(record, { notifyChange: false });
      }
      // Invalidate any in-flight blob hashing / preflight restore / conflict-retry GET (#146, #150)
      for (const tracker of record.inFlightUploads.values()) {
        tracker.cancelledByDelete = true;
        if (
          tracker.phase === "hashing" ||
          tracker.phase === "preflight_restore" ||
          tracker.phase === "conflict_get"
        ) {
          tracker.abortController.abort();
        }
      }

      // Bind If-Match strictly to the currently displayed take's ETag (#152)
      const ifMatch = record.hasSavedClip ? record.savedClipEtag : null;
      record.inFlightDeletes.add(deleteId);
      notify(record.cardId);

      const res = await api.pronunciationDeleteRecording(record.cardId, { ifMatch });
      record.inFlightDeletes.delete(deleteId);

      if (res.status === 204) {
        record.mutationSeq += 1;
        record.serverEtag = res.etag || null;
        // Immediately clear playable URL/state even if a replacement POST is still pending (#146)
        clearSavedClip(record, { invalidateRecordedCompare: true });
        record.restoreStatus = "ready";
        record.restoreError = "";
        record.deleteError = "";
        if (record.inFlightUploads.size > 0 || record.needsReconcile) {
          record.needsReconcile = true;
          if (record.inFlightUploads.size === 0) {
            record.needsReconcile = false;
            void restoreRecording(record.cardId, { force: true, background: true });
          }
        }
        notify(record.cardId);
        return;
      }

      if (res.status === 412) {
        // Another tab updated/saved a newer take C; reconcile instead of deleting C (#152)
        record.deleteError =
          res.error || "La grabación cambió en otra pestaña. Sincronizando la toma activa…";
        notify(record.cardId);
        void restoreRecording(record.cardId, { force: true, background: false });
        return;
      }

      // DELETE failed (e.g. 503): do not overwrite a newer upload that succeeded (#138)
      record.deleteError = res.error || "No se pudo eliminar la grabación del servidor.";
      if (record.needsReconcile && record.inFlightUploads.size === 0) {
        record.needsReconcile = false;
        void restoreRecording(record.cardId, { force: true, background: true });
      }
      notify(record.cardId);
    },

    async compare(cardId) {
      const record = ensureRecord(cardId);
      // Disable Compare while requesting_mic (#136)
      if (record.captureState === "requesting_mic") return;
      if (demoMode) {
        record.compareError =
          "Comparación de pronunciación no disponible en Datos demo (solo vista).";
        notify(record.cardId);
        return;
      }

      if (record.compareAbortController) {
        record.compareAbortController.abort();
      }
      const abortController = new AbortController();
      record.compareAbortController = abortController;
      const seq = ++record.compareSeq;
      record.compareLoading = true;
      record.compareError = "";
      notify(record.cardId);

      const payload = {
        microphone_available: record.microphoneAvailable,
        spoken_transcript: record.spokenTranscript.trim() || null,
        learner_notes: record.learnerNotes.trim() || null,
      };

      const res = await api.pronunciationCompare(record.cardId, payload, {
        signal: abortController.signal,
      });
      if (record.compareAbortController === abortController) {
        record.compareAbortController = null;
      }
      if (res.aborted || seq !== record.compareSeq) return;

      record.compareLoading = false;
      if (res.ok && res.data) {
        record.compareResult = res.data;
        record.compareError = "";
      } else {
        record.compareError = res.error || "No se pudo comparar el intento.";
      }
      notify(record.cardId);
    },

    dispose() {
      for (const record of records.values()) {
        if (record.cleanupTimer !== null) {
          clearTimeoutFn(record.cleanupTimer);
          record.cleanupTimer = null;
        }
        if (record.restoreAbortController) record.restoreAbortController.abort();
        if (record.refAudioAbortController) record.refAudioAbortController.abort();
        if (record.compareAbortController) record.compareAbortController.abort();
        for (const tracker of record.inFlightUploads.values()) {
          tracker.abortController.abort();
        }
        cancelActiveCapture(record, { notifyChange: false });
        clearSavedClip(record, { invalidateRecordedCompare: false });
        if (record.refAudioUrl) {
          try {
            revokeObjectURL(record.refAudioUrl);
          } catch {
            // ignore
          }
          record.refAudioUrl = "";
        }
      }
      records.clear();
    },
  };
}
