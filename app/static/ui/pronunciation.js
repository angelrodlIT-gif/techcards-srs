/**
 * Pronunciation & Shadowing Practice state machine.
 *
 * Implements listen, shadow, record (with explicit consent), delete, compare,
 * and microphone-denied fallback workflows with strict ETag/If-Match concurrency
 * guards, persistent cross-tab withdrawal/tombstone tracking, and atomic
 * state reconciliation across navigation, reopen, Demo mode, and bfcache.
 */

import { api as defaultApi } from "./api.js";

export const ELIGIBLE_PRONUNCIATION_KINDS = new Set([
  "pronunciation",
  "vocabulary",
  "sentence",
  "interview_phrase",
  "listening",
]);

export const MAX_PRONUNCIATION_CHARS = 1000;
const STORAGE_KEY_PREFIX = "techcards.pronunciation.v1:";
const DEFAULT_POLL_INTERVAL_MS = 3000;
const DEFAULT_WITHDRAWAL_TTL_MS = 3600_000;

export function isPronunciationEligible(card, reveal = null) {
  if (!card || !ELIGIBLE_PRONUNCIATION_KINDS.has(card.kind)) return false;
  const text = reveal?.back ?? card.back ?? "";
  if (typeof text === "string" && text.length > MAX_PRONUNCIATION_CHARS) {
    return false;
  }
  return true;
}

export async function defaultHashBlob(blob) {
  if (!blob) return "";
  let bytes;
  if (typeof blob.arrayBuffer === "function") {
    bytes = new Uint8Array(await blob.arrayBuffer());
  } else if (blob instanceof Uint8Array) {
    bytes = blob;
  } else {
    bytes = new TextEncoder().encode(String(blob));
  }
  if (globalThis.crypto?.subtle?.digest) {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  // Deterministic FNV-1a 64-bit fallback if WebCrypto is unavailable
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < bytes.length; i += 1) {
    h1 ^= bytes[i];
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= bytes[i] ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

/**
 * Persistent cross-tab store for pending withdrawal markers and deleted/withdrawn
 * ETag tombstones. Uses localStorage when available, with an in-memory fallback.
 */
export class PronunciationStorage {
  constructor(backingStorage = null, { now = () => Date.now(), ttlMs = DEFAULT_WITHDRAWAL_TTL_MS } = {}) {
    this._backing = backingStorage;
    this._memory = new Map();
    this._now = now;
    this._ttlMs = ttlMs;
  }

  _key(cardId) {
    return `${STORAGE_KEY_PREFIX}${String(cardId)}`;
  }

  _readRaw(cardId) {
    const k = this._key(cardId);
    try {
      if (this._backing && typeof this._backing.getItem === "function") {
        const raw = this._backing.getItem(k);
        return raw ? JSON.parse(raw) : null;
      }
    } catch {
      // Fall back to memory
    }
    return this._memory.get(k) || null;
  }

  _writeRaw(cardId, data) {
    const k = this._key(cardId);
    const cloned = {
      epoch: Number(data.epoch || 0),
      withdrawals: Array.isArray(data.withdrawals) ? data.withdrawals.map((w) => ({ ...w })) : [],
      tombstones: Array.isArray(data.tombstones) ? data.tombstones.map((t) => ({ ...t })) : [],
    };
    this._memory.set(k, cloned);
    try {
      if (this._backing && typeof this._backing.setItem === "function") {
        this._backing.setItem(k, JSON.stringify(cloned));
      }
    } catch {
      // Ignore quota / private browsing errors
    }
  }

  _loadPruned(cardId) {
    const nowMs = this._now();
    const raw = this._readRaw(cardId) || { epoch: 0, withdrawals: [], tombstones: [] };
    const withdrawals = (raw.withdrawals || []).filter(
      (w) => w && nowMs - (w.createdAt || 0) <= this._ttlMs
    );
    const tombstones = (raw.tombstones || []).filter(
      (t) => t && nowMs - (t.at || 0) <= this._ttlMs
    );
    return { epoch: Number(raw.epoch || 0), withdrawals, tombstones };
  }

  getEpoch(cardId) {
    return this._loadPruned(cardId).epoch;
  }

  getWithdrawals(cardId) {
    return this._loadPruned(cardId).withdrawals;
  }

  addWithdrawal(cardId, entry) {
    const data = this._loadPruned(cardId);
    const existingIdx = data.withdrawals.findIndex((w) => w.id === entry.id);
    const normalized = {
      id: entry.id,
      blobHash: entry.blobHash || "",
      baseEtag: entry.baseEtag || "",
      createdAt: entry.createdAt ?? this._now(),
    };
    if (existingIdx >= 0) data.withdrawals[existingIdx] = normalized;
    else data.withdrawals.push(normalized);
    data.epoch += 1;
    this._writeRaw(cardId, data);
    return data.epoch;
  }

  resolveWithdrawal(cardId, id) {
    const data = this._loadPruned(cardId);
    const next = data.withdrawals.filter((w) => w.id !== id);
    if (next.length === data.withdrawals.length) return data.epoch;
    data.withdrawals = next;
    data.epoch += 1;
    this._writeRaw(cardId, data);
    return data.epoch;
  }

  resolveWithdrawalsByHash(cardId, blobHash) {
    if (!blobHash) return this.getEpoch(cardId);
    const data = this._loadPruned(cardId);
    const next = data.withdrawals.filter((w) => w.blobHash !== blobHash);
    if (next.length === data.withdrawals.length) return data.epoch;
    data.withdrawals = next;
    data.epoch += 1;
    this._writeRaw(cardId, data);
    return data.epoch;
  }

  addTombstone(cardId, { etag = "", blobHash = "", reason = "deleted" } = {}) {
    if (!etag && !blobHash) return this.getEpoch(cardId);
    const data = this._loadPruned(cardId);
    const exists = data.tombstones.some(
      (t) => (etag && t.etag === etag) && (!blobHash || t.blobHash === blobHash)
    );
    if (!exists) {
      data.tombstones.push({ etag, blobHash, reason, at: this._now() });
    }
    data.epoch += 1;
    this._writeRaw(cardId, data);
    return data.epoch;
  }

  isTombstoned(cardId, etag) {
    if (!etag) return false;
    const data = this._loadPruned(cardId);
    return data.tombstones.some((t) => t.etag === etag);
  }

  hasPendingWithdrawals(cardId) {
    return this.getWithdrawals(cardId).length > 0;
  }
}

function createCardRecord(cardId) {
  return {
    cardId: String(cardId),
    // Reference audio & shadowing
    refAudioUrl: "",
    refAudioLoading: false,
    refAudioError: "",
    refAudioSeq: 0,
    shadowActive: false,

    // Recording & server clip state
    recordingStatus: "idle", // idle | loading | saved | none | error | deleting | cleanup_pending | cleanup_failed
    recordingUrl: "",
    recordingMediaType: "",
    recordingError: "",
    displayedEtag: "",
    displayedHash: "",
    serverEtag: "",
    consentedEtags: new Set(),
    lastKnownGoodClip: null, // { blob, etag, hash, mediaType }

    // Capture state
    captureState: "idle", // idle | requesting_mic | recording | stopping
    captureError: "",
    captureToken: 0,
    activeCapture: null,

    // Fallback & inputs
    fallbackMode: false,
    spokenTranscript: "",
    learnerNotes: "",

    // Compare state
    comparing: false,
    compareResult: null,
    compareError: "",
    compareSeq: 0,
    compareAbortController: null,

    // In-flight operations & concurrency counters
    activeUploads: new Map(),
    activeDeletes: new Set(),
    mutationSeq: 0,
    lastUploadCompletedSeq: 0,
    lastDeleteCompletedSeq: 0,
    restoreSeq: 0,

    // Withdrawal cleanup poller
    cleanupTimer: null,
    cleanupInFlight: false,
    cleanupRescheduleNeeded: false,
    cleanupImmediateNeeded: false,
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

export class PronunciationController {
  constructor(options = {}) {
    this.api = options.api || defaultApi;
    const backing =
      options.storage !== undefined
        ? options.storage
        : typeof globalThis.localStorage !== "undefined"
          ? globalThis.localStorage
          : null;
    this._now = options.now || (() => Date.now());
    this._pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this._withdrawalTtlMs = options.withdrawalTtlMs ?? DEFAULT_WITHDRAWAL_TTL_MS;
    this.storage = new PronunciationStorage(backing, {
      now: this._now,
      ttlMs: this._withdrawalTtlMs,
    });
    this._urlApi = options.urlApi || globalThis.URL;
    this._getMediaDevices =
      options.mediaDevices || (() => globalThis.navigator?.mediaDevices || null);
    this._getMediaRecorderCtor =
      options.MediaRecorderCtor || (() => globalThis.MediaRecorder || null);
    this._hashBlob = options.hashBlob || defaultHashBlob;
    this._setTimeout = options.setTimeout || ((fn, ms) => globalThis.setTimeout(fn, ms));
    this._clearTimeout = options.clearTimeout || ((id) => globalThis.clearTimeout(id));
    this._onChange = typeof options.onChange === "function" ? options.onChange : () => {};

    this.records = new Map();
    this.demoRecords = new Map();
    this.activeCardId = null;
    this.activeCard = null;
    this.activeReveal = null;
    this.demoMode = false;
    this.consentGranted = false;
    this._opSeq = 0;
  }

  _nextId(prefix) {
    this._opSeq += 1;
    return `${prefix}-${this._opSeq}-${this._now()}`;
  }

  _revokeUrl(url) {
    if (!url) return;
    try {
      this._urlApi?.revokeObjectURL?.(url);
    } catch {
      // Ignore revoke errors
    }
  }

  _createUrl(blob) {
    if (!blob || !this._urlApi?.createObjectURL) return "";
    return this._urlApi.createObjectURL(blob);
  }

  _getRecord(cardId, { demo = this.demoMode } = {}) {
    const key = String(cardId);
    const map = demo ? this.demoRecords : this.records;
    if (!map.has(key)) {
      map.set(key, createCardRecord(key));
    }
    return map.get(key);
  }

  _notifyIfActive(cardId, { demo = this.demoMode } = {}) {
    if (Boolean(demo) !== Boolean(this.demoMode)) return;
    if (this.activeCardId !== null && String(cardId) === String(this.activeCardId)) {
      this._onChange(this.getSnapshot());
    }
  }

  _notify() {
    this._onChange(this.getSnapshot());
  }

  setDemoMode(enabled) {
    const next = Boolean(enabled);
    if (this.demoMode === next) return;
    // Leave current active capture cleanly, but NEVER wipe real per-card records or storage!
    if (this.activeCardId !== null) {
      this._abortActiveCapture(this._getRecord(this.activeCardId, { demo: this.demoMode }));
    }
    this.demoMode = next;
    if (next) {
      this.demoRecords.clear();
    }
    this.activeCardId = null;
    this.activeCard = null;
    this.activeReveal = null;
    this._notify();
  }

  leaveCard() {
    if (this.activeCardId === null) return;
    const record = this._getRecord(this.activeCardId, { demo: this.demoMode });
    this._abortActiveCapture(record);
    this.activeCardId = null;
    this.activeCard = null;
    this.activeReveal = null;
  }

  async openCard(card, { reveal = null, autoRestore = true } = {}) {
    if (this.activeCardId !== null && String(this.activeCardId) !== String(card?.card_id ?? card?.id ?? "")) {
      const prev = this._getRecord(this.activeCardId, { demo: this.demoMode });
      this._abortActiveCapture(prev);
    }
    if (!card) {
      this.activeCardId = null;
      this.activeCard = null;
      this.activeReveal = null;
      this._notify();
      return;
    }
    const cardId = String(card.card_id ?? card.id);
    this.activeCardId = cardId;
    this.activeCard = card;
    this.activeReveal = reveal;

    const record = this._getRecord(cardId, { demo: this.demoMode });
    if (this.demoMode) {
      if (record.recordingStatus === "idle") record.recordingStatus = "none";
      this._notify();
      return;
    }

    // Resume any persisted withdrawal cleanup for this card
    if (this.storage.hasPendingWithdrawals(cardId)) {
      if (record.recordingStatus === "idle") {
        record.recordingStatus = "cleanup_pending";
      }
      this._ensureCleanupScheduled(cardId, { immediate: true });
    }

    this._notify();
    if (autoRestore && isPronunciationEligible(card, reveal)) {
      await this.restoreRecording(cardId);
    }
  }

  updateReveal(reveal) {
    this.activeReveal = reveal;
    this._notify();
  }

  async handlePageShow() {
    if (this.demoMode || this.activeCardId === null) return;
    const cardId = this.activeCardId;
    if (this.storage.hasPendingWithdrawals(cardId)) {
      this._ensureCleanupScheduled(cardId, { immediate: true });
    }
    await this.restoreRecording(cardId, { fromPageShow: true });
  }

  getSnapshot(cardId = this.activeCardId) {
    if (cardId === null || cardId === undefined) {
      return {
        cardId: null,
        eligible: false,
        consentGranted: this.consentGranted,
        demoMode: this.demoMode,
        recordingStatus: "idle",
        recordingUrl: "",
        recordingError: "",
        displayedEtag: "",
        serverEtag: "",
        captureState: "idle",
        captureError: "",
        fallbackMode: false,
        shadowActive: false,
        refAudioUrl: "",
        refAudioLoading: false,
        refAudioError: "",
        spokenTranscript: "",
        learnerNotes: "",
        comparing: false,
        compareResult: null,
        compareError: "",
        hasPendingUploads: false,
        hasPendingWithdrawals: false,
        canRecord: false,
        canDelete: false,
        canRetryRestore: false,
        canCompare: false,
      };
    }
    const record = this._getRecord(cardId, { demo: this.demoMode });
    const eligible =
      this.activeCard && String(this.activeCard.card_id ?? this.activeCard.id) === String(cardId)
        ? isPronunciationEligible(this.activeCard, this.activeReveal)
        : true;
    const hasPendingWithdrawals = !this.demoMode && this.storage.hasPendingWithdrawals(cardId);
    const hasSavedClip = record.recordingStatus === "saved" && Boolean(record.recordingUrl);
    const hasKnownServerState =
      this.demoMode || Boolean(record.displayedEtag || record.serverEtag);
    const canRecord =
      this.consentGranted && record.captureState === "idle" && hasKnownServerState;
    const canDelete =
      hasSavedClip ||
      record.recordingStatus === "error" ||
      record.recordingStatus === "cleanup_failed";
    const canRetryRestore = record.recordingStatus === "error";
    const hasTranscript = record.spokenTranscript.trim().length > 0;
    const canCompare =
      !record.comparing &&
      record.captureState !== "requesting_mic" &&
      (record.fallbackMode || hasSavedClip || hasTranscript);

    return {
      cardId: record.cardId,
      eligible,
      consentGranted: this.consentGranted,
      demoMode: this.demoMode,
      recordingStatus: record.recordingStatus,
      recordingUrl: record.recordingUrl,
      recordingError: record.recordingError,
      displayedEtag: record.displayedEtag,
      serverEtag: record.serverEtag,
      captureState: record.captureState,
      captureError: record.captureError,
      fallbackMode: record.fallbackMode,
      shadowActive: record.shadowActive,
      refAudioUrl: record.refAudioUrl,
      refAudioLoading: record.refAudioLoading,
      refAudioError: record.refAudioError,
      spokenTranscript: record.spokenTranscript,
      learnerNotes: record.learnerNotes,
      comparing: record.comparing,
      compareResult: record.compareResult,
      compareError: record.compareError,
      hasPendingUploads: record.activeUploads.size > 0,
      hasPendingWithdrawals,
      canRecord,
      canDelete,
      canRetryRestore,
      canCompare,
    };
  }

  /* ========================================================================
     UI State Helpers (Shadowing, Transcript, Notes, Fallback, Reference Audio)
     ======================================================================== */

  toggleShadowMode() {
    if (this.activeCardId === null) return;
    const record = this._getRecord(this.activeCardId);
    record.shadowActive = !record.shadowActive;
    this._notify();
  }

  setSpokenTranscript(value) {
    if (this.activeCardId === null) return;
    const record = this._getRecord(this.activeCardId);
    const prevCanCompare = this.getSnapshot(this.activeCardId).canCompare;
    record.spokenTranscript = String(value ?? "");
    const nextCanCompare = this.getSnapshot(this.activeCardId).canCompare;
    if (prevCanCompare !== nextCanCompare) {
      this._notify();
    }
  }

  setLearnerNotes(value) {
    if (this.activeCardId === null) return;
    const record = this._getRecord(this.activeCardId);
    record.learnerNotes = String(value ?? "");
  }

  setFallbackMode(enabled) {
    if (this.activeCardId === null) return;
    const record = this._getRecord(this.activeCardId);
    const next = Boolean(enabled);
    if (record.fallbackMode === next) return;
    record.fallbackMode = next;
    if (next) {
      this._abortActiveCapture(record);
      this._invalidateCompare(record, { clearRecordedResult: false });
    }
    this._notify();
  }

  async loadReferenceAudio() {
    if (this.activeCardId === null) return;
    const cardId = this.activeCardId;
    const demo = this.demoMode;
    const record = this._getRecord(cardId, { demo });
    if (record.refAudioLoading) return;
    if (demo) {
      record.refAudioError =
        "Audio de referencia Polly deshabilitado en Datos demo. Usa el texto de referencia para hacer shadowing.";
      this._notifyIfActive(cardId, { demo });
      return;
    }
    const seq = ++record.refAudioSeq;
    record.refAudioLoading = true;
    record.refAudioError = "";
    this._notifyIfActive(cardId, { demo });

    const res = await this.api.pronunciationAudio(cardId);
    if (seq !== record.refAudioSeq) return;
    record.refAudioLoading = false;
    if (res.ok && res.blob) {
      this._revokeUrl(record.refAudioUrl);
      record.refAudioUrl = this._createUrl(res.blob);
    } else if (res.status === 503) {
      record.refAudioError =
        "Audio Polly no disponible en este servidor. Lee el texto de referencia en voz alta para hacer shadowing.";
    } else if (!res.aborted) {
      record.refAudioError = res.error;
    }
    this._notifyIfActive(cardId, { demo });
  }

  /* ========================================================================
     Consent Control (#22, #140, #142, #144, #146, #148, #150, #152, #154, #156, #158)
     ======================================================================== */

  setConsent(granted) {
    const next = Boolean(granted);
    if (this.consentGranted === next) return;
    this.consentGranted = next;
    if (next) {
      this._notify();
      return;
    }

    // Consent withdrawn! Abort any active capture in Demo mode AND always abort
    // active captures and in-flight uploads on real records even while in Demo mode (#159 Finding 2).
    if (this.demoMode && this.activeCardId !== null) {
      this._abortActiveCapture(this._getRecord(this.activeCardId, { demo: true }));
    }
    for (const demoRec of this.demoRecords.values()) {
      if (demoRec.activeCapture) {
        this._abortActiveCapture(demoRec);
      }
    }

    const targets = new Set();
    if (!this.demoMode && this.activeCardId !== null) targets.add(String(this.activeCardId));
    for (const [cid, rec] of this.records.entries()) {
      if (rec.activeCapture || rec.activeUploads.size > 0) {
        targets.add(cid);
      }
    }

    for (const cardId of targets) {
      const record = this._getRecord(cardId, { demo: false });
      this._abortActiveCapture(record);

      let addedWithdrawal = false;
      for (const upload of record.activeUploads.values()) {
        upload.withdrawn = true;
        try {
          upload.abortController.abort();
        } catch {
          // Ignore abort errors
        }
        // Only persist a server-cleanup withdrawal if POST is actively in flight
        // (uncertain commit). Never for "hashing" or after a definitive 412 (#159 Finding 3).
        if (upload.phase === "uploading") {
          this.storage.addWithdrawal(cardId, {
            id: upload.id,
            blobHash: upload.blobHash,
            baseEtag: upload.captureBase.etag,
            createdAt: this._now(),
          });
          addedWithdrawal = true;
        }
      }
      if (addedWithdrawal) {
        if (record.recordingStatus !== "saved") {
          record.recordingStatus = "cleanup_pending";
        }
        record.recordingError = "";
        this._ensureCleanupScheduled(cardId, { immediate: true });
      }
    }

    this._notify();
  }

  /* ========================================================================
     Restore GET & Server State Reconciliation (#136, #138, #144, #148, #156)
     ======================================================================== */

  async restoreRecording(cardId = this.activeCardId, { fromPageShow = false } = {}) {
    if (cardId === null || cardId === undefined || this.demoMode) return;
    const key = String(cardId);
    const record = this._getRecord(key, { demo: false });

    const reqSeq = ++record.restoreSeq;
    const startMutationSeq = record.mutationSeq;
    const startStorageEpoch = this.storage.getEpoch(key);

    if (
      record.recordingStatus === "idle" ||
      record.recordingStatus === "error"
    ) {
      record.recordingStatus = "loading";
      record.recordingError = "";
      this._notifyIfActive(key, { demo: false });
    }

    const res = await this.api.pronunciationRecordingGet(key);
    if (res.aborted) return;

    // 404: No recording currently on server
    if (res.status === 404) {
      if (res.etag) record.serverEtag = res.etag;
      // If a non-reconciling upload is still in flight, do NOT clobber state; let upload resolve (#138)
      const hasInFlightUpload = Array.from(record.activeUploads.values()).some(
        (u) => u.phase !== "reconciling"
      );
      if (hasInFlightUpload) return;
      // If a local mutation occurred while GET was in flight (unless pageshow refresh), ignore stale 404
      if (!fromPageShow && startMutationSeq !== record.mutationSeq) return;
      if (reqSeq !== record.restoreSeq && !fromPageShow) return;

      const hadDisplayed = Boolean(record.recordingUrl || record.displayedEtag);
      this._clearDisplayedClip(record);
      record.lastKnownGoodClip = null;
      if (this.storage.hasPendingWithdrawals(key)) {
        record.recordingStatus = "cleanup_pending";
        this._ensureCleanupScheduled(key, { immediate: false });
      } else {
        record.recordingStatus = "none";
      }
      record.recordingError = "";
      if (hadDisplayed || record.recordingStatus !== "none" || this.activeCardId === key) {
        this._notifyIfActive(key, { demo: false });
      }
      return;
    }

    // Transient error (503, 0, etc.) -> keep retry + delete recovery available (#136)
    if (!res.ok || !res.blob) {
      if (record.recordingStatus !== "saved" && record.activeUploads.size === 0) {
        record.recordingStatus = "error";
        record.recordingError = res.error || "No se pudo verificar la grabación guardada.";
        this._notifyIfActive(key, { demo: false });
      }
      return;
    }

    // 200 OK with blob: hash asynchronously, then re-verify against shared storage (#156)
    const serverHash = await this._hashBlob(res.blob);
    const etag = res.etag || "";

    // Re-check shared storage tombstones AFTER async hash (#156 Finding 3)
    if (etag && this.storage.isTombstoned(key, etag)) {
      if (record.lastKnownGoodClip?.etag === etag) {
        record.lastKnownGoodClip = null;
      }
      if (record.displayedEtag === etag) {
        this._clearDisplayedClip(record);
        record.recordingStatus = "none";
        this._notifyIfActive(key, { demo: false });
      }
      return;
    }

    // If shared storage epoch changed during our async hash (e.g., another tab deleted
    // or withdrew a clip and removed its marker), verify whether this response is stale (#156)
    const currentStorageEpoch = this.storage.getEpoch(key);
    if (currentStorageEpoch !== startStorageEpoch) {
      if (this._matchesPendingWithdrawal(key, record, etag, serverHash)) {
        this._cleanupWithdrawnClip(key, etag, serverHash);
        return;
      }
      // If a tombstone was added for this hash or etag, reject stale response
      if (this._isHashOrEtagTombstoned(key, etag, serverHash)) {
        return;
      }
    }

    // Check active withdrawals BEFORE ever making a clip playable (#144, #150, #152)
    const withdrawals = this.storage.getWithdrawals(key);
    if (withdrawals.length > 0) {
      const isKnownConsented = this._isConsentedTake(record, withdrawals, etag, serverHash);
      if (!isKnownConsented) {
        // Unknown or matching withdrawn take -> NEVER expose as playable, clean it up!
        this._cleanupWithdrawnClip(key, etag, serverHash);
        return;
      }
    }

    // If a local DELETE or UPLOAD completed after this GET started, or a newer restore
    // superseded this GET (unless pageshow refresh), never republish stale audio (#150 Finding 2, #159 Finding 1).
    if (
      !fromPageShow &&
      (record.lastDeleteCompletedSeq > startMutationSeq ||
        record.lastUploadCompletedSeq > startMutationSeq ||
        reqSeq !== record.restoreSeq)
    ) {
      return;
    }

    // Preserve clip as lastKnownGoodClip (even if replacement upload B is pending, #144 Finding 4)
    record.lastKnownGoodClip = {
      blob: res.blob,
      etag,
      hash: serverHash,
      mediaType: res.mediaType || res.blob.type || "audio/webm",
    };

    // Unchanged-clip guard: do NOT revoke/recreate URL or re-render if identical (#148 Finding 4)
    if (
      record.recordingStatus === "saved" &&
      record.recordingUrl &&
      record.displayedEtag === etag &&
      record.displayedHash === serverHash
    ) {
      record.serverEtag = etag || record.serverEtag;
      return;
    }

    // Apply clip cleanly WITHOUT touching captureState (#136 Finding 1)
    this._setDisplayedClip(record, {
      blob: res.blob,
      etag,
      hash: serverHash,
      mediaType: res.mediaType || res.blob.type || "audio/webm",
      markConsented: withdrawals.length === 0,
    });
    this._notifyIfActive(key, { demo: false });
  }

  _isHashOrEtagTombstoned(cardId, etag, blobHash) {
    const data = this.storage._loadPruned(cardId);
    return data.tombstones.some(
      (t) => (etag && t.etag === etag) || (blobHash && t.blobHash === blobHash)
    );
  }

  _isConsentedTake(record, withdrawals, etag, serverHash) {
    if (etag && record.consentedEtags.has(etag)) return true;
    // If etag matches any withdrawal's baseEtag (i.e. take A that existed before B started),
    // it is the pre-existing consented take A — NEVER delete it!
    if (etag && withdrawals.some((w) => w.baseEtag && w.baseEtag === etag)) {
      return true;
    }
    // If any withdrawal matches these exact bytes, it is the withdrawn take!
    if (serverHash && withdrawals.some((w) => w.blobHash && w.blobHash === serverHash)) {
      return false;
    }
    // If every pending withdrawal has a known blobHash and NONE match serverHash,
    // this clip belongs to a different consented take (e.g. saved by another tab).
    if (serverHash && withdrawals.every((w) => Boolean(w.blobHash))) {
      return true;
    }
    return false;
  }

  _matchesPendingWithdrawal(cardId, record, etag, serverHash) {
    const withdrawals = this.storage.getWithdrawals(cardId);
    if (withdrawals.length === 0) return false;
    return !this._isConsentedTake(record, withdrawals, etag, serverHash);
  }

  _setDisplayedClip(record, { blob, etag, hash, mediaType, markConsented = true }) {
    this._revokeUrl(record.recordingUrl);
    record.recordingUrl = this._createUrl(blob);
    record.recordingMediaType = mediaType || "audio/webm";
    record.displayedEtag = etag || "";
    record.displayedHash = hash || "";
    if (etag) {
      record.serverEtag = etag;
      if (markConsented) record.consentedEtags.add(etag);
    }
    record.recordingStatus = "saved";
    record.recordingError = "";
  }

  _clearDisplayedClip(record) {
    this._revokeUrl(record.recordingUrl);
    record.recordingUrl = "";
    record.recordingMediaType = "";
    record.displayedEtag = "";
    record.displayedHash = "";
  }

  /* ========================================================================
     Capture Lifecycle (#22, #136, #140, #142, #146, #156)
     ======================================================================== */

  _abortActiveCapture(record) {
    if (!record) return;
    record.captureToken += 1;
    const cap = record.activeCapture;
    if (cap) {
      cap.canceled = true;
      stopMediaStream(cap.stream);
      if (cap.recorder && cap.recorder.state && cap.recorder.state !== "inactive") {
        try {
          cap.recorder.stop();
        } catch {
          // Ignore recorder stop errors
        }
      }
      record.activeCapture = null;
    }
    record.captureState = "idle";
  }

  async startRecording() {
    if (this.activeCardId === null) return;
    const cardId = this.activeCardId;
    const demo = this.demoMode;
    const record = this._getRecord(cardId, { demo });

    if (!this.consentGranted) {
      record.captureError = "Activa el consentimiento explícito antes de grabar.";
      this._notifyIfActive(cardId, { demo });
      return;
    }
    if (record.captureState === "requesting_mic" || record.captureState === "recording") {
      return;
    }
    // Require a resolved server ETag before capturing in real mode so an upload
    // can never omit If-Match and overwrite an unseen saved take (#159 Finding 1).
    if (!demo && !record.displayedEtag && !record.serverEtag) {
      record.captureError =
        record.recordingStatus === "error"
          ? "Reintenta verificar la grabación guardada antes de grabar."
          : "Espera a que termine de verificarse la grabación guardada antes de grabar.";
      this._notifyIfActive(cardId, { demo });
      return;
    }

    // Capture immutable captureBase at capture start (#156 Finding 1)
    const captureBase = {
      hasClip: record.recordingStatus === "saved" && Boolean(record.displayedEtag),
      etag: record.displayedEtag || record.serverEtag || "",
    };

    const token = ++record.captureToken;
    record.captureState = "requesting_mic";
    record.captureError = "";
    record.fallbackMode = false;
    this._notifyIfActive(cardId, { demo });

    const mediaDevices = this._getMediaDevices();
    const MediaRecorderCtor = this._getMediaRecorderCtor();

    if (!mediaDevices?.getUserMedia || !MediaRecorderCtor) {
      if (token !== record.captureToken) return;
      this._enterAutoFallback(
        record,
        "Tu navegador no soporta grabación de micrófono aquí. Usa el modo sin micrófono con tu transcripción."
      );
      this._notifyIfActive(cardId, { demo });
      return;
    }

    let stream;
    try {
      stream = await mediaDevices.getUserMedia({ audio: true });
    } catch {
      if (token !== record.captureToken) return;
      this._enterAutoFallback(
        record,
        "Permiso de micrófono denegado o no disponible. Cambiamos al modo alternativo sin micrófono."
      );
      this._notifyIfActive(cardId, { demo });
      return;
    }

    // Guard if canceled / consent withdrawn / navigated while getUserMedia was pending
    if (token !== record.captureToken || !this.consentGranted) {
      stopMediaStream(stream);
      return;
    }

    let recorder;
    try {
      recorder = new MediaRecorderCtor(stream);
    } catch {
      stopMediaStream(stream);
      if (token !== record.captureToken) return;
      this._enterAutoFallback(
        record,
        "No se pudo inicializar el grabador de audio. Usa el modo alternativo sin micrófono."
      );
      this._notifyIfActive(cardId, { demo });
      return;
    }

    const capture = {
      token,
      stream,
      recorder,
      chunks: [],
      captureBase,
      canceled: false,
      mediaType: recorder.mimeType || "audio/webm",
    };
    record.activeCapture = capture;

    const handleData = (evt) => {
      if (token !== record.captureToken || capture.canceled) return;
      if (evt?.data && evt.data.size > 0) {
        capture.chunks.push(evt.data);
      }
    };

    const handleStop = () => {
      stopMediaStream(stream);
      // Guard against canceled take A's late stop resetting take B (#142 Finding 3),
      // consent withdrawal between Stop click and stop event (#140 Finding 1),
      // or Delete during stopping (#142 Finding 2).
      if (token !== record.captureToken || capture.canceled || !this.consentGranted) {
        return;
      }
      record.activeCapture = null;
      record.captureState = "idle";

      const mediaType = (capture.mediaType || "audio/webm").split(";", 1)[0].trim();
      const blob =
        capture.chunks.length === 1 && capture.chunks[0] instanceof Blob
          ? capture.chunks[0]
          : new Blob(capture.chunks, { type: mediaType });

      if (demo) {
        this._setDisplayedClip(record, {
          blob,
          etag: `demo-${this._nextId("clip")}`,
          hash: "",
          mediaType,
          markConsented: true,
        });
        this._notifyIfActive(cardId, { demo: true });
        return;
      }

      this._notifyIfActive(cardId, { demo: false });
      this._uploadRecording(cardId, blob, { mediaType, captureBase });
    };

    if (typeof recorder.addEventListener === "function") {
      recorder.addEventListener("dataavailable", handleData);
      recorder.addEventListener("stop", handleStop);
    } else {
      recorder.ondataavailable = handleData;
      recorder.onstop = handleStop;
    }

    record.captureState = "recording";
    recorder.start();
    this._notifyIfActive(cardId, { demo });
  }

  _enterAutoFallback(record, message) {
    record.captureState = "idle";
    record.activeCapture = null;
    record.fallbackMode = true;
    record.captureError = message;
    // Invalidate any in-flight Compare request started during requesting_mic (#136 Finding 2)
    this._invalidateCompare(record, { clearRecordedResult: false });
  }

  stopRecording() {
    if (this.activeCardId === null) return;
    const cardId = this.activeCardId;
    const demo = this.demoMode;
    const record = this._getRecord(cardId, { demo });
    if (record.captureState !== "recording" || !record.activeCapture) return;

    // Keep state as "stopping" (NOT "idle") until MediaRecorder's async stop fires (#140 Finding 1)
    record.captureState = "stopping";
    this._notifyIfActive(cardId, { demo });
    try {
      record.activeCapture.recorder.stop();
    } catch {
      this._abortActiveCapture(record);
      this._notifyIfActive(cardId, { demo });
    }
  }

  cancelRecording() {
    if (this.activeCardId === null) return;
    const cardId = this.activeCardId;
    const demo = this.demoMode;
    const record = this._getRecord(cardId, { demo });
    this._abortActiveCapture(record);
    this._notifyIfActive(cardId, { demo });
  }

  /* ========================================================================
     Upload Lifecycle (#138, #140, #142, #144, #146, #148, #150, #152, #154, #156, #158)
     ======================================================================== */

  async _uploadRecording(cardId, blob, { mediaType, captureBase }) {
    const key = String(cardId);
    const record = this._getRecord(key, { demo: false });

    const uploadId = this._nextId("upload");
    const startMutationSeq = record.mutationSeq;
    const upload = {
      id: uploadId,
      cardId: key,
      blob,
      mediaType,
      blobHash: "",
      captureBase: { ...captureBase },
      abortController: new AbortController(),
      withdrawn: false,
      canceledByDelete: false,
      phase: "hashing",
      startMutationSeq,
    };

    // Track upload immediately BEFORE async hashing so Delete / setConsent(false)
    // during hashing can invalidate it (#146 Finding 3)
    record.activeUploads.set(uploadId, upload);
    this._notifyIfActive(key, { demo: false });

    const blobHash = await this._hashBlob(blob);
    upload.blobHash = blobHash;

    // Guard: consent withdrawn, Delete occurred, or mutationSeq changed during hashing (#146 Finding 3)
    if (
      upload.withdrawn ||
      upload.canceledByDelete ||
      !this.consentGranted ||
      record.mutationSeq !== startMutationSeq
    ) {
      record.activeUploads.delete(uploadId);
      this._notifyIfActive(key, { demo: false });
      return;
    }

    // Never send POST without a known If-Match precondition (#159 Finding 1)
    if (!upload.captureBase.etag) {
      record.activeUploads.delete(uploadId);
      record.recordingError =
        "No se pudo verificar el estado previo de la grabación. Revisa el estado actual antes de volver a grabar.";
      await this.restoreRecording(key);
      this._notifyIfActive(key, { demo: false });
      return;
    }

    upload.phase = "uploading";
    record.mutationSeq += 1;
    const postStartSeq = record.mutationSeq;

    const res = await this.api.pronunciationRecordingUpload(key, blob, {
      mediaType,
      ifMatch: upload.captureBase.etag,
      signal: upload.abortController.signal,
    });

    // CASE 1: Consent was withdrawn while POST was in flight
    if (upload.withdrawn) {
      record.activeUploads.delete(uploadId);
      if (res.ok) {
        // Late 201 for a withdrawn take: NEVER display as saved; tombstone & delete! (#142)
        if (res.etag) {
          this.storage.addTombstone(key, {
            etag: res.etag,
            blobHash: upload.blobHash,
            reason: "withdrawn",
          });
          await this._cleanupWithdrawnClip(key, res.etag, upload.blobHash);
        } else {
          this._ensureCleanupScheduled(key, { immediate: true });
        }
      } else if (res.aborted || res.status === 0 || res.status >= 500) {
        // AbortError, network status 0, or 5xx: UNCERTAIN commit! (#142, #154)
        // Keep withdrawal marker in storage and keep polling active.
        this.storage.addWithdrawal(key, {
          id: upload.id,
          blobHash: upload.blobHash,
          baseEtag: upload.captureBase.etag,
          createdAt: this._now(),
        });
        this._ensureCleanupScheduled(key, { immediate: true });
      } else if (res.status >= 400 && res.status < 500) {
        // Definite 4xx rejection by server (e.g. 412, 415, 413, 409): server did NOT store it.
        this.storage.resolveWithdrawal(key, upload.id);
        if (!this.storage.hasPendingWithdrawals(key)) {
          this._stopCleanupTimer(record);
          if (record.recordingStatus === "cleanup_pending" || record.recordingStatus === "cleanup_failed") {
            record.recordingStatus = record.displayedEtag ? "saved" : "none";
          }
        }
      }
      this._notifyIfActive(key, { demo: false });
      return;
    }

    // CASE 2: 412 Precondition Failed — definite rejection (never committed on server).
    // Remove from activeUploads BEFORE reconciling so withdrawing consent during the
    // reconciliation GET never marks it as an uncertain commit or deletes another tab's take (#159 Finding 3).
    if (res.status === 412) {
      record.activeUploads.delete(uploadId);
      record.recordingError =
        res.error || "La grabación cambió en otra pestaña. Revisa el audio actual antes de volver a grabar.";
      await this.restoreRecording(key);
      this._notifyIfActive(key, { demo: false });
      return;
    }

    // Remove upload from active set now that POST resolved
    record.activeUploads.delete(uploadId);

    // CASE 3: 201 Created
    if (res.ok) {
      record.mutationSeq += 1;
      record.lastUploadCompletedSeq = record.mutationSeq;
      const etag = res.etag || "";

      // Guard delayed 201 against shared deletion/withdrawal tombstones (#158 Finding 2)
      if (etag && this.storage.isTombstoned(key, etag)) {
        if (record.displayedEtag === etag) {
          this._clearDisplayedClip(record);
          record.recordingStatus = "none";
        }
        this._notifyIfActive(key, { demo: false });
        return;
      }

      // Check if a DELETE overlapped with this upload (#138 Finding 3, #140 Finding 2)
      const overlappedDelete =
        record.activeDeletes.size > 0 || record.lastDeleteCompletedSeq >= postStartSeq;

      if (overlappedDelete) {
        // Reconcile authoritatively with server so UI matches whichever won (#140)
        await this.restoreRecording(key);
        return;
      }

      this._setDisplayedClip(record, {
        blob,
        etag,
        hash: upload.blobHash,
        mediaType,
        markConsented: true,
      });
      record.lastKnownGoodClip = { blob, etag, hash: upload.blobHash, mediaType };
      this._notifyIfActive(key, { demo: false });
      return;
    }

    // CASE 4: Upload failed (503, 413, 415, 409, 0, etc.)
    // Preserve saved take A instead of landing in "none" (#144 Finding 4)
    if (record.displayedEtag && record.recordingUrl) {
      record.recordingStatus = "saved";
      record.recordingError = res.error;
      this._notifyIfActive(key, { demo: false });
      return;
    }
    if (
      record.lastKnownGoodClip &&
      (!record.lastKnownGoodClip.etag ||
        !this.storage.isTombstoned(key, record.lastKnownGoodClip.etag))
    ) {
      this._setDisplayedClip(record, {
        ...record.lastKnownGoodClip,
        markConsented: true,
      });
      record.recordingError = res.error;
      this._notifyIfActive(key, { demo: false });
      return;
    }
    if (upload.captureBase.hasClip || record.recordingStatus === "loading") {
      record.recordingError = res.error;
      await this.restoreRecording(key);
      return;
    }
    record.recordingStatus = "none";
    record.recordingError = res.error;
    this._notifyIfActive(key, { demo: false });
  }

  /* ========================================================================
     Manual Delete (#22, #138, #140, #142, #146, #152, #158)
     ======================================================================== */

  async deleteRecording() {
    if (this.activeCardId === null) return;
    const cardId = this.activeCardId;
    const demo = this.demoMode;
    const record = this._getRecord(cardId, { demo });

    // Abort any active capture (including "stopping"!) immediately (#142 Finding 2)
    this._abortActiveCapture(record);

    // Cancel any upload still in the async blob-hashing phase (#146 Finding 3)
    for (const upload of record.activeUploads.values()) {
      if (upload.phase === "hashing") {
        upload.canceledByDelete = true;
      }
    }

    if (demo) {
      this._clearDisplayedClip(record);
      record.recordingStatus = "none";
      record.recordingError = "";
      this._invalidateCompare(record, { clearRecordedResult: true });
      this._notifyIfActive(cardId, { demo: true });
      return;
    }

    const key = String(cardId);
    // Bind DELETE strictly to the currently displayed take's ETag (if any) (#152 Finding 1)
    const targetEtag = record.displayedEtag || "";
    const targetHash = record.displayedHash || "";
    record.mutationSeq += 1;
    const startMutationSeq = record.mutationSeq;
    const deleteEntry = {
      id: this._nextId("delete"),
      targetEtag,
      isCleanup: false,
      startMutationSeq,
    };
    record.activeDeletes.add(deleteEntry);
    const hadOverlapAtStart = record.activeUploads.size > 0;
    this._notifyIfActive(key, { demo: false });

    const res = await this.api.pronunciationRecordingDelete(key, {
      ifMatch: targetEtag || undefined,
    });
    record.activeDeletes.delete(deleteEntry);

    if (res.ok) {
      record.mutationSeq += 1;
      record.lastDeleteCompletedSeq = record.mutationSeq;
      if (res.etag) record.serverEtag = res.etag;
      if (targetEtag || targetHash) {
        this.storage.addTombstone(key, {
          etag: targetEtag,
          blobHash: targetHash,
          reason: "deleted",
        });
      }

      // Guard delayed manual 204 against a newer take C restored via pageshow (#158 Finding 3)
      if (
        targetEtag &&
        record.displayedEtag &&
        record.displayedEtag !== targetEtag &&
        !this.storage.isTombstoned(key, record.displayedEtag)
      ) {
        this._notifyIfActive(key, { demo: false });
        return;
      }

      // Immediately clear deleted take A's playable URL even if replacement POST is still pending (#146 Finding 4)
      this._clearDisplayedClip(record);
      record.lastKnownGoodClip = null;
      record.recordingStatus = "none";
      record.recordingError = "";
      this._invalidateCompare(record, { clearRecordedResult: true });
      this._notifyIfActive(key, { demo: false });

      // If a POST overlapped with this DELETE and already completed, reconcile with server (#140 Finding 2)
      if (
        (hadOverlapAtStart || record.lastUploadCompletedSeq >= startMutationSeq) &&
        record.activeUploads.size === 0
      ) {
        await this.restoreRecording(key);
      }
      return;
    }

    if (res.status === 412) {
      record.recordingError =
        res.error || "La grabación cambió antes de eliminar. Actualizando estado…";
      await this.restoreRecording(key);
      return;
    }

    // DELETE failed (e.g., 503): if an overlapping POST succeeded with 201, reflect server's active take B (#138 Finding 3)
    if (record.lastUploadCompletedSeq >= startMutationSeq) {
      record.recordingError = res.error;
      await this.restoreRecording(key);
      return;
    }

    record.recordingError = res.error || "No se pudo eliminar la grabación.";
    this._notifyIfActive(key, { demo: false });
  }

  /* ========================================================================
     Withdrawn-Upload Cleanup Poller (#142, #144, #146, #148, #150, #152, #154, #156, #158)
     ======================================================================== */

  _stopCleanupTimer(record) {
    if (record.cleanupTimer !== null) {
      this._clearTimeout(record.cleanupTimer);
      record.cleanupTimer = null;
    }
  }

  _ensureCleanupScheduled(cardId, { immediate = false } = {}) {
    const key = String(cardId);
    const record = this._getRecord(key, { demo: false });
    if (!this.storage.hasPendingWithdrawals(key)) {
      this._stopCleanupTimer(record);
      return;
    }
    if (record.cleanupInFlight) {
      record.cleanupRescheduleNeeded = true;
      if (immediate) record.cleanupImmediateNeeded = true;
      return;
    }
    if (immediate) {
      this._stopCleanupTimer(record);
      void this._runWithdrawalCleanup(key);
      return;
    }
    if (record.cleanupTimer !== null) return;
    record.cleanupTimer = this._setTimeout(() => {
      record.cleanupTimer = null;
      void this._runWithdrawalCleanup(key);
    }, this._pollIntervalMs);
  }

  async _runWithdrawalCleanup(cardId) {
    const key = String(cardId);
    const record = this._getRecord(key, { demo: false });
    if (record.cleanupInFlight) {
      record.cleanupRescheduleNeeded = true;
      return;
    }
    const withdrawals = this.storage.getWithdrawals(key);
    if (withdrawals.length === 0) {
      this._stopCleanupTimer(record);
      return;
    }

    record.cleanupInFlight = true;
    record.cleanupRescheduleNeeded = false;
    record.cleanupImmediateNeeded = false;

    try {
      // ALWAYS verify via GET before deleting — NEVER blind card-wide DELETE (#144, #146)
      const res = await this.api.pronunciationRecordingGet(key);

      if (res.status === 404) {
        if (res.etag) record.serverEtag = res.etag;
        record.lastKnownGoodClip = null;
        // Keep polling while withdrawal is unresolved — NEVER archive after 2 404s (#144, #158 Finding 1)
        if (record.displayedEtag) {
          this._clearDisplayedClip(record);
          record.recordingStatus = "cleanup_pending";
          this._notifyIfActive(key, { demo: false });
        }
        return;
      }

      if (!res.ok || !res.blob) {
        // Transient 503/0 on verification GET: NEVER blind DELETE take A! Reschedule! (#146, #148)
        if (record.recordingStatus !== "saved") {
          record.recordingStatus = "cleanup_failed";
          record.recordingError = res.error || "Reintentando limpieza de grabación cancelada…";
          this._notifyIfActive(key, { demo: false });
        }
        return;
      }

      const serverHash = await this._hashBlob(res.blob);
      const etag = res.etag || "";
      const currentWithdrawals = this.storage.getWithdrawals(key);
      if (currentWithdrawals.length === 0) return;

      const isConsented = this._isConsentedTake(record, currentWithdrawals, etag, serverHash);
      if (isConsented) {
        // Server still holds take A (or newer consented C): DO NOT DELETE!
        // And if unchanged clip is already displayed, DO NOT revoke/recreate URL or notify! (#148 Finding 4)
        if (
          record.recordingStatus === "saved" &&
          record.recordingUrl &&
          record.displayedEtag === etag &&
          record.displayedHash === serverHash
        ) {
          return;
        }
        this._setDisplayedClip(record, {
          blob: res.blob,
          etag,
          hash: serverHash,
          mediaType: res.mediaType || res.blob.type || "audio/webm",
          markConsented: true,
        });
        this._notifyIfActive(key, { demo: false });
        return;
      }

      // Withdrawn clip found on server! Delete ONLY this exact ETag via If-Match!
      await this._cleanupWithdrawnClip(key, etag, serverHash);
    } finally {
      record.cleanupInFlight = false;
      // ALWAYS reschedule if unresolved withdrawals still exist — never drop timers on early return (#156 Finding 2)
      if (this.storage.hasPendingWithdrawals(key)) {
        const shouldImmediate = record.cleanupImmediateNeeded;
        record.cleanupRescheduleNeeded = false;
        record.cleanupImmediateNeeded = false;
        this._ensureCleanupScheduled(key, { immediate: shouldImmediate });
      } else {
        this._stopCleanupTimer(record);
      }
    }
  }

  async _cleanupWithdrawnClip(cardId, etag, blobHash) {
    const key = String(cardId);
    const record = this._getRecord(key, { demo: false });

    // Record tombstone immediately so other tabs/delayed 201s never expose it
    this.storage.addTombstone(key, { etag, blobHash, reason: "withdrawn" });
    if (record.lastKnownGoodClip?.etag === etag) {
      record.lastKnownGoodClip = null;
    }
    if (record.displayedEtag === etag) {
      this._clearDisplayedClip(record);
      record.recordingStatus = "cleanup_pending";
      this._notifyIfActive(key, { demo: false });
    }

    const delRes = await this.api.pronunciationRecordingDelete(key, {
      ifMatch: etag || undefined,
    });

    if (delRes.ok) {
      if (delRes.etag) record.serverEtag = delRes.etag;
      // Resolve matching withdrawals
      if (blobHash) {
        this.storage.resolveWithdrawalsByHash(key, blobHash);
      }
      // Also resolve any withdrawal whose baseEtag !== etag if only one exists
      const remaining = this.storage.getWithdrawals(key);
      if (remaining.length > 0 && !blobHash) {
        for (const w of remaining) {
          this.storage.resolveWithdrawal(key, w.id);
        }
      }

      // Invalidate stale "recorded" Compare results on automatic cleanup (#148 Finding 3)
      this._invalidateCompare(record, { clearRecordedResult: true });

      if (record.displayedEtag === etag || !record.displayedEtag) {
        this._clearDisplayedClip(record);
        record.recordingStatus = this.storage.hasPendingWithdrawals(key)
          ? "cleanup_pending"
          : "none";
        record.recordingError = "";
      }
      this._notifyIfActive(key, { demo: false });

      // Reconcile with server in case another tab saved take C right after DELETE (#148 Finding 2)
      if (!this.storage.hasPendingWithdrawals(key)) {
        await this.restoreRecording(key);
      }
      return;
    }

    if (delRes.status === 412) {
      // Server moved on (e.g., another tab saved take C) — re-verify via GET
      record.cleanupRescheduleNeeded = true;
      await this.restoreRecording(key);
      return;
    }

    // Cleanup DELETE failed (503 / 0): NEVER show as saved; keep cleanup_failed & retry (#142, #144)
    record.recordingStatus = "cleanup_failed";
    record.recordingError = delRes.error || "No se pudo limpiar la grabación cancelada; reintentando…";
    this._notifyIfActive(key, { demo: false });
    this._ensureCleanupScheduled(key, { immediate: false });
  }

  /* ========================================================================
     Compare Workflow (#22, #136, #148)
     ======================================================================== */

  _invalidateCompare(record, { clearRecordedResult = false } = {}) {
    record.compareSeq += 1;
    if (record.compareAbortController) {
      try {
        record.compareAbortController.abort();
      } catch {
        // Ignore abort errors
      }
      record.compareAbortController = null;
    }
    record.comparing = false;
    if (clearRecordedResult && record.compareResult?.recording_status === "recorded") {
      record.compareResult = null;
    }
  }

  async compare() {
    if (this.activeCardId === null) return;
    const cardId = this.activeCardId;
    const demo = this.demoMode;
    const record = this._getRecord(cardId, { demo });

    // Disable Compare while requesting_mic (#136 Finding 2)
    if (record.captureState === "requesting_mic" || record.comparing) {
      return;
    }

    const spoken = record.spokenTranscript.trim() || null;
    const notes = record.learnerNotes.trim() || null;
    const microphoneAvailable = !record.fallbackMode;

    if (demo) {
      const referenceText = this.activeReveal?.back || this.activeCard?.back || "Deploy the service";
      const refWords = [...new Set((referenceText.toLowerCase().match(/[\w']+/g) || []))];
      const spokenWords = [...new Set(((spoken || "").toLowerCase().match(/[\w']+/g) || []))];
      const hasRec = record.recordingStatus === "saved" && Boolean(record.recordingUrl);
      if (microphoneAvailable && !hasRec && !spoken) {
        record.compareError = "Graba un intento o escribe una transcripción para comparar.";
        this._notifyIfActive(cardId, { demo: true });
        return;
      }
      record.compareError = "";
      record.compareResult = {
        card_id: cardId,
        reference_text: referenceText,
        has_recording: hasRec,
        recording_status: microphoneAvailable
          ? hasRec
            ? "recorded"
            : "transcript_only"
          : "microphone_denied_fallback",
        matched_terms: refWords.filter((w) => spokenWords.includes(w)),
        missing_terms: spokenWords.length ? refWords.filter((w) => !spokenWords.includes(w)) : [],
        extra_terms: spokenWords.filter((w) => !refWords.includes(w)),
        intelligibility_focus: "Enfócate en palabras clave claras y pausas naturales entre cláusulas.",
        pronunciation_notes: [
          "Acentúa las palabras que aportan significado y haz pausas entre cláusulas.",
          ...(notes ? [notes] : []),
        ],
        workflow_steps: ["Escuchar", "Shadowing", "Grabar o repetir en voz alta", "Comparar y autocalificar"],
        evaluation_disclaimer:
          "La coincidencia de términos usa tu transcripción. El audio es para autoevaluación (sin puntaje numérico).",
      };
      this._notifyIfActive(cardId, { demo: true });
      return;
    }

    const seq = ++record.compareSeq;
    const controller = new AbortController();
    record.compareAbortController = controller;
    record.comparing = true;
    record.compareError = "";
    this._notifyIfActive(cardId, { demo: false });

    const res = await this.api.pronunciationCompare(
      cardId,
      {
        microphone_available: microphoneAvailable,
        spoken_transcript: spoken,
        learner_notes: notes,
      },
      { signal: controller.signal }
    );

    if (seq !== record.compareSeq || res.aborted) {
      return;
    }
    record.compareAbortController = null;
    record.comparing = false;

    if (res.ok && res.data) {
      // Do not display a "recorded" result if recording was deleted or is pending withdrawal cleanup (#148)
      if (
        res.data.recording_status === "recorded" &&
        (record.recordingStatus === "none" ||
          record.recordingStatus === "cleanup_pending" ||
          record.recordingStatus === "cleanup_failed")
      ) {
        record.compareResult = null;
      } else {
        record.compareResult = res.data;
      }
    } else {
      record.compareError = res.error || "No se pudo completar la comparación.";
    }
    this._notifyIfActive(cardId, { demo: false });
  }

  destroy() {
    for (const record of this.records.values()) {
      this._abortActiveCapture(record);
      this._stopCleanupTimer(record);
      this._revokeUrl(record.recordingUrl);
      this._revokeUrl(record.refAudioUrl);
      for (const upload of record.activeUploads.values()) {
        try {
          upload.abortController.abort();
        } catch {
          // Ignore
        }
      }
    }
    for (const record of this.demoRecords.values()) {
      this._abortActiveCapture(record);
      this._revokeUrl(record.recordingUrl);
      this._revokeUrl(record.refAudioUrl);
    }
  }
}
