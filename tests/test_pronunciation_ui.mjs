import test from "node:test";
import assert from "node:assert/strict";

import {
  createPronunciationController,
  defaultHashBlob,
  WITHDRAWN_STORAGE_KEY,
} from "../app/static/ui/pronunciation.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(ticks = 6) {
  for (let i = 0; i < Math.max(2, Math.ceil(ticks / 4)); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function makeBlob(text, type = "audio/webm") {
  return new Blob([text], { type });
}

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
    _map: map,
  };
}

function makeFakeTimers() {
  let nextId = 1;
  const scheduled = new Map();
  return {
    setTimeoutFn(fn, ms) {
      const id = nextId++;
      scheduled.set(id, { fn, ms });
      return id;
    },
    clearTimeoutFn(id) {
      scheduled.delete(id);
    },
    runAll() {
      const entries = Array.from(scheduled.entries());
      scheduled.clear();
      for (const [, item] of entries) {
        item.fn();
      }
    },
    get count() {
      return scheduled.size;
    },
  };
}

function makeFakeMedia(autoStop = false) {
  const recorders = [];
  const streams = [];
  class FakeMediaRecorder {
    constructor(stream) {
      this.stream = stream;
      this.mimeType = "audio/webm";
      this.state = "inactive";
      this.ondataavailable = null;
      this.onstop = null;
      this.onerror = null;
      this.chunkText = "recorded-audio";
      recorders.push(this);
    }
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      if (autoStop) {
        this.emitStop(this.chunkText);
      }
    }
    emitStop(text = this.chunkText) {
      if (this.ondataavailable && text) {
        this.ondataavailable({ data: makeBlob(text) });
      }
      if (this.onstop) {
        this.onstop();
      }
    }
  }
  const mediaDevices = {
    getUserMediaImpl: async () => {
      const track = { stopped: false, stop() { this.stopped = true; } };
      const stream = { getTracks: () => [track], _track: track };
      streams.push(stream);
      return stream;
    },
    getUserMedia(constraints) {
      return this.getUserMediaImpl(constraints);
    },
  };
  return { mediaDevices, MediaRecorderCtor: FakeMediaRecorder, recorders, streams };
}

function makeUrlTracker() {
  let seq = 0;
  const created = [];
  const revoked = [];
  return {
    createObjectURL() {
      const url = `blob:test-${++seq}`;
      created.push(url);
      return url;
    },
    revokeObjectURL(url) {
      revoked.push(url);
    },
    created,
    revoked,
  };
}

// ============================================================================
// #22: Core listen, consent, record, compare, delete, and mic-denied fallback
// ============================================================================

test("#22 core workflow: listen, consent, record, compare, and delete", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia(true);
  const calls = [];
  let serverClip = null;
  let serverEtag = '"rev0:none"';

  const api = {
    async pronunciationAudio(cardId) {
      calls.push(["audio", cardId]);
      return { ok: true, status: 200, blob: makeBlob("ref-mp3", "audio/mpeg"), error: "" };
    },
    async pronunciationGetRecording() {
      if (!serverClip) return { ok: false, status: 404, blob: null, etag: serverEtag, error: "Not found" };
      return { ok: true, status: 200, blob: serverClip, mediaType: "audio/webm", etag: serverEtag, error: "" };
    },
    async pronunciationUploadRecording(cardId, blob, { ifMatch }) {
      calls.push(["upload", cardId, ifMatch]);
      serverClip = blob;
      serverEtag = '"rev0:v1"';
      return { ok: true, status: 201, data: { card_id: cardId }, etag: serverEtag, error: "" };
    },
    async pronunciationDeleteRecording(cardId, { ifMatch }) {
      calls.push(["delete", cardId, ifMatch]);
      serverClip = null;
      serverEtag = '"rev1:none"';
      return { ok: true, status: 204, etag: serverEtag, error: "" };
    },
    async pronunciationCompare(cardId, payload) {
      calls.push(["compare", cardId, payload]);
      return {
        ok: true,
        status: 200,
        data: {
          card_id: cardId,
          recording_status: "recorded",
          intelligibility_focus: "Stress content words.",
          matched_terms: ["deploy"],
          missing_terms: [],
          extra_terms: [],
          pronunciation_notes: ["Pause between clauses."],
          evaluation_disclaimer: "Audio is for self-review.",
        },
        error: "",
      };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: makeMemoryStorage(),
  });

  ctrl.openCard("1");
  await flushMicrotasks();
  assert.equal(ctrl.getState("1").hasSavedClip, false);

  await ctrl.loadReferenceAudio("1");
  assert.ok(ctrl.getState("1").refAudioUrl);

  // Cannot start recording without explicit consent
  await ctrl.startRecording("1");
  assert.equal(ctrl.getState("1").captureState, "idle");
  assert.match(ctrl.getState("1").captureError, /consentimiento/i);

  ctrl.setConsent("1", true);
  await ctrl.startRecording("1");
  assert.equal(ctrl.getState("1").captureState, "recording");

  ctrl.stopAndSaveRecording("1");
  await flushMicrotasks(10);
  assert.equal(ctrl.getState("1").hasSavedClip, true);
  assert.equal(ctrl.getState("1").savedClipEtag, '"rev0:v1"');

  ctrl.setTranscript("1", "Deploy");
  await ctrl.compare("1");
  assert.equal(ctrl.getState("1").compareResult.recording_status, "recorded");
  assert.equal("score" in ctrl.getState("1").compareResult, false);

  await ctrl.deleteRecording("1");
  assert.equal(ctrl.getState("1").hasSavedClip, false);
  assert.equal(ctrl.getState("1").compareResult, null);
});

// ============================================================================
// #136: Interleaved cancel during restore GET, restore 503 recovery, mic-denied compare guard
// ============================================================================

test("#136 canceling take B while restore GET is pending preserves take A", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia(false);
  const restoreDef = deferred();

  const api = {
    pronunciationGetRecording: () => restoreDef.promise,
    pronunciationUploadRecording: async () => {
      throw new Error("Should not upload cancelled take B");
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: makeMemoryStorage(),
  });

  ctrl.openCard("10");
  assert.equal(ctrl.getState("10").restoreStatus, "loading");

  ctrl.setConsent("10", true);
  await ctrl.startRecording("10");
  assert.equal(ctrl.getState("10").captureState, "recording");
  ctrl.cancelRecording("10");
  assert.equal(ctrl.getState("10").captureState, "idle");

  restoreDef.resolve({
    ok: true,
    status: 200,
    blob: makeBlob("take-A"),
    mediaType: "audio/webm",
    etag: '"r0:a"',
    error: "",
  });
  await flushMicrotasks(10);

  const st = ctrl.getState("10");
  assert.equal(st.restoreStatus, "ready");
  assert.equal(st.hasSavedClip, true);
  assert.equal(st.savedClipEtag, '"r0:a"');
});

test("#136 transient restore 503 exposes error state for retry/delete recovery", async () => {
  let getCount = 0;
  const api = {
    async pronunciationGetRecording() {
      getCount += 1;
      if (getCount === 1) {
        return { ok: false, status: 503, blob: null, etag: null, error: "503 unavailable" };
      }
      return {
        ok: true,
        status: 200,
        blob: makeBlob("take-A"),
        mediaType: "audio/webm",
        etag: '"r0:a"',
        error: "",
      };
    },
  };

  const ctrl = createPronunciationController({
    api,
    createObjectURL: makeUrlTracker().createObjectURL,
    revokeObjectURL: makeUrlTracker().revokeObjectURL,
    storage: makeMemoryStorage(),
  });

  ctrl.openCard("11");
  await flushMicrotasks();
  assert.equal(ctrl.getState("11").restoreStatus, "error");

  ctrl.retryRestore("11");
  await flushMicrotasks(10);
  assert.equal(ctrl.getState("11").restoreStatus, "ready");
  assert.equal(ctrl.getState("11").hasSavedClip, true);
});

test("#136 mic-denied fallback invalidates in-flight compare and allows fallback compare", async () => {
  const media = makeFakeMedia(false);
  const micDef = deferred();
  media.mediaDevices.getUserMediaImpl = () => micDef.promise;

  const compareDef = deferred();
  const comparePayloads = [];
  let compareCall = 0;
  const api = {
    async pronunciationGetRecording() {
      return { ok: false, status: 404, blob: null, etag: '"r0:none"', error: "404" };
    },
    pronunciationCompare(cardId, payload, { signal }) {
      compareCall += 1;
      comparePayloads.push(payload);
      if (compareCall === 1) {
        signal.addEventListener("abort", () => {
          compareDef.resolve({ ok: false, status: -1, aborted: true, data: null, error: "Aborted" });
        });
        return compareDef.promise;
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        data: { recording_status: "microphone_denied_fallback", matched_terms: ["deploy"] },
        error: "",
      });
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    storage: makeMemoryStorage(),
  });

  ctrl.openCard("12");
  await flushMicrotasks();
  ctrl.setTranscript("12", "Deploy");
  const firstCompare = ctrl.compare("12");

  ctrl.setConsent("12", true);
  const startPromise = ctrl.startRecording("12");
  assert.equal(ctrl.getState("12").captureState, "requesting_mic");

  // Compare is blocked while requesting_mic
  await ctrl.compare("12");
  assert.equal(compareCall, 1);

  // Mic denied triggers automatic fallback and aborts/invalidates the first compare
  micDef.reject(new Error("NotAllowedError"));
  await startPromise;
  await firstCompare;
  await flushMicrotasks();

  assert.equal(ctrl.getState("12").microphoneAvailable, false);
  assert.equal(ctrl.getState("12").compareResult, null);

  // Fallback compare succeeds with microphone_available: false
  await ctrl.compare("12");
  assert.equal(comparePayloads[1].microphone_available, false);
  assert.equal(ctrl.getState("12").compareResult.recording_status, "microphone_denied_fallback");
});

// ============================================================================
// #138: Cross-navigation / bfcache & failed DELETE 503 with succeeding POST 201
// ============================================================================

test("#138 failed DELETE 503 while replacement POST succeeds 201 reflects active take B", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia(true);
  const uploadDef = deferred();
  const deleteDef = deferred();
  let serverClip = makeBlob("take-A");
  let serverEtag = '"r0:a"';

  const api = {
    async pronunciationGetRecording() {
      return { ok: true, status: 200, blob: serverClip, mediaType: "audio/webm", etag: serverEtag, error: "" };
    },
    pronunciationUploadRecording(cardId, blob) {
      return uploadDef.promise.then((res) => {
        if (res.ok) {
          serverClip = blob;
          serverEtag = res.etag;
        }
        return res;
      });
    },
    pronunciationDeleteRecording() {
      return deleteDef.promise;
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: makeMemoryStorage(),
  });

  ctrl.openCard("20");
  await flushMicrotasks(10);
  const hashA = ctrl.getState("20").savedClipHash;

  ctrl.setConsent("20", true);
  await ctrl.startRecording("20");
  media.recorders[0].chunkText = "take-B";
  ctrl.stopAndSaveRecording("20");
  await flushMicrotasks(10);

  // Start DELETE while POST B is still in flight
  const delPromise = ctrl.deleteRecording("20");
  await flushMicrotasks();

  // DELETE fails with 503, then POST B commits with 201
  deleteDef.resolve({ ok: false, status: 503, etag: null, error: "503" });
  await delPromise;
  uploadDef.resolve({ ok: true, status: 201, data: {}, etag: '"r0:b"', error: "" });
  await flushMicrotasks(15);

  const hashB = await defaultHashBlob(makeBlob("take-B"));
  assert.equal(ctrl.getState("20").hasSavedClip, true);
  assert.notEqual(ctrl.getState("20").savedClipHash, hashA);
  assert.equal(ctrl.getState("20").savedClipHash, hashB);
  assert.equal(ctrl.getState("20").savedClipEtag, '"r0:b"');
});

test("#138 bfcache pageshow reconciles active card against server", async () => {
  const urls = makeUrlTracker();
  let getCount = 0;
  const api = {
    async pronunciationGetRecording() {
      getCount += 1;
      if (getCount === 1) {
        return { ok: true, status: 200, blob: makeBlob("take-A"), mediaType: "audio/webm", etag: '"r0:a"', error: "" };
      }
      return { ok: false, status: 404, blob: null, etag: '"r1:none"', error: "404" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: makeMemoryStorage(),
  });

  ctrl.openCard("21");
  await flushMicrotasks(10);
  assert.equal(ctrl.getState("21").hasSavedClip, true);

  ctrl.handlePageShow(true);
  await flushMicrotasks(10);
  assert.equal(ctrl.getState("21").hasSavedClip, false);
});

// ============================================================================
// #140 & #142: Consent withdrawal during async stop, AbortError cleanup,
//              deleting during stopping, stale cancel stop callback
// ============================================================================

test("#140 withdrawing consent between stop click and async onstop prevents upload", async () => {
  const media = makeFakeMedia(false);
  let uploads = 0;
  const api = {
    async pronunciationGetRecording() {
      return { ok: false, status: 404, blob: null, etag: '"r0:none"', error: "404" };
    },
    async pronunciationUploadRecording() {
      uploads += 1;
      return { ok: true, status: 201, etag: '"r0:x"', error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    storage: makeMemoryStorage(),
  });

  ctrl.openCard("30");
  await flushMicrotasks();
  ctrl.setConsent("30", true);
  await ctrl.startRecording("30");
  ctrl.stopAndSaveRecording("30");
  assert.equal(ctrl.getState("30").captureState, "stopping");

  // Withdraw consent BEFORE async onstop fires
  ctrl.setConsent("30", false);
  media.recorders[0].emitStop("withdrawn-take");
  await flushMicrotasks(10);

  assert.equal(uploads, 0);
  assert.equal(ctrl.getState("30").hasSavedClip, false);
});

test("#142 deleting saved clip while replacement capture is stopping prevents upload", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia(false);
  let uploads = 0;
  const api = {
    async pronunciationGetRecording() {
      return { ok: true, status: 200, blob: makeBlob("take-A"), mediaType: "audio/webm", etag: '"r0:a"', error: "" };
    },
    async pronunciationUploadRecording() {
      uploads += 1;
      return { ok: true, status: 201, etag: '"r0:b"', error: "" };
    },
    async pronunciationDeleteRecording() {
      return { ok: true, status: 204, etag: '"r1:none"', error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: makeMemoryStorage(),
  });

  ctrl.openCard("31");
  await flushMicrotasks(10);
  ctrl.setConsent("31", true);
  await ctrl.startRecording("31");
  ctrl.stopAndSaveRecording("31");
  assert.equal(ctrl.getState("31").captureState, "stopping");

  await ctrl.deleteRecording("31");
  assert.equal(ctrl.getState("31").captureState, "idle");

  // Queued onstop fires late
  media.recorders[0].emitStop("take-B");
  await flushMicrotasks(10);
  assert.equal(uploads, 0);
  assert.equal(ctrl.getState("31").hasSavedClip, false);
});

test("#142 canceling take A and starting take B ignores A's late onstop callback", async () => {
  const media = makeFakeMedia(false);
  const api = {
    async pronunciationGetRecording() {
      return { ok: false, status: 404, blob: null, etag: '"r0:none"', error: "404" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    storage: makeMemoryStorage(),
  });

  ctrl.openCard("32");
  await flushMicrotasks();
  ctrl.setConsent("32", true);
  await ctrl.startRecording("32");
  const recorderA = media.recorders[0];
  ctrl.cancelRecording("32");

  await ctrl.startRecording("32");
  assert.equal(ctrl.getState("32").captureState, "recording");

  // A's late stop callback must NOT reset B's active recording state
  recorderA.emitStop("stale-A");
  await flushMicrotasks();
  assert.equal(ctrl.getState("32").captureState, "recording");
});

test("#142/#144 withdrawn-upload AbortError cleans up withdrawn B without deleting saved take A", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia(true);
  const timers = makeFakeTimers();
  const uploadDef = deferred();

  let serverClip = makeBlob("take-A");
  let serverEtag = '"r0:a"';
  const deletedIfMatches = [];

  const api = {
    async pronunciationGetRecording() {
      if (!serverClip) return { ok: false, status: 404, blob: null, etag: serverEtag, error: "404" };
      return { ok: true, status: 200, blob: serverClip, mediaType: "audio/webm", etag: serverEtag, error: "" };
    },
    pronunciationUploadRecording(cardId, blob, { signal }) {
      signal.addEventListener("abort", () => {
        // Server still holds take A (did not commit B)
        uploadDef.resolve({ ok: false, status: -1, aborted: true, etag: null, error: "Aborted" });
      });
      return uploadDef.promise;
    },
    async pronunciationDeleteRecording(cardId, { ifMatch }) {
      deletedIfMatches.push(ifMatch);
      serverClip = null;
      serverEtag = '"r1:none"';
      return { ok: true, status: 204, etag: serverEtag, error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: makeMemoryStorage(),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.openCard("33");
  await flushMicrotasks(10);
  assert.equal(ctrl.getState("33").savedClipEtag, '"r0:a"');

  ctrl.setConsent("33", true);
  await ctrl.startRecording("33");
  media.recorders[0].chunkText = "withdrawn-B";
  ctrl.stopAndSaveRecording("33");
  await flushMicrotasks(10);

  // Withdraw consent while POST B is in flight -> aborts POST B
  ctrl.setConsent("33", false);
  await flushMicrotasks(15);

  // Run follow-up watcher tick
  timers.runAll();
  await flushMicrotasks(15);

  // Take A was NEVER deleted!
  assert.deepEqual(deletedIfMatches, []);
  assert.equal(ctrl.getState("33").hasSavedClip, true);
  assert.equal(ctrl.getState("33").savedClipEtag, '"r0:a"');
});

// ============================================================================
// #144: Demo-mode reset preserves withdrawn cleanup state & reopen after 503 preserves A
// ============================================================================

test("#144 demo-mode switch preserves cleanup_failed withdrawn state", async () => {
  const media = makeFakeMedia(true);
  const timers = makeFakeTimers();
  const uploadDef = deferred();
  let getCount = 0;

  const api = {
    async pronunciationGetRecording() {
      getCount += 1;
      if (getCount === 1) {
        return { ok: false, status: 404, blob: null, etag: '"r0:none"', error: "404" };
      }
      return { ok: false, status: 503, blob: null, etag: null, error: "503" };
    },
    pronunciationUploadRecording(cardId, blob, { signal }) {
      signal.addEventListener("abort", () => {
        uploadDef.resolve({ ok: false, status: -1, aborted: true, etag: null, error: "Aborted" });
      });
      return uploadDef.promise;
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    storage: makeMemoryStorage(),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    maxCleanupAttempts: 2,
  });

  ctrl.openCard("40");
  await flushMicrotasks();
  ctrl.setConsent("40", true);
  await ctrl.startRecording("40");
  media.recorders[0].chunkText = "withdrawn-B";
  ctrl.stopAndSaveRecording("40");
  await flushMicrotasks(10);

  ctrl.setConsent("40", false);
  await flushMicrotasks(10);
  timers.runAll();
  await flushMicrotasks(10);

  assert.equal(ctrl.getState("40").cleanupStatus, "failed");

  // Switch to Demo mode and back to Real mode
  ctrl.setDemoMode(true);
  ctrl.setDemoMode(false);
  assert.equal(ctrl.getState("40").cleanupStatus, "failed");
  assert.equal(ctrl.getState("40").hasSavedClip, false);
});

test("#144 reopening card while replacement POST fails 503 preserves saved take A", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia(true);
  const uploadDef = deferred();

  const api = {
    async pronunciationGetRecording() {
      return { ok: true, status: 200, blob: makeBlob("take-A"), mediaType: "audio/webm", etag: '"r0:a"', error: "" };
    },
    pronunciationUploadRecording() {
      return uploadDef.promise;
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: makeMemoryStorage(),
  });

  ctrl.openCard("41");
  await flushMicrotasks(10);
  ctrl.setConsent("41", true);
  await ctrl.startRecording("41");
  media.recorders[0].chunkText = "take-B";
  ctrl.stopAndSaveRecording("41");
  await flushMicrotasks(10);

  // Navigate away and reopen card while POST B is still pending
  ctrl.openCard("99");
  ctrl.openCard("41");
  uploadDef.resolve({ ok: false, status: 503, etag: null, error: "503" });
  await flushMicrotasks(10);

  assert.equal(ctrl.getState("41").hasSavedClip, true);
  assert.equal(ctrl.getState("41").savedClipEtag, '"r0:a"');
});

// ============================================================================
// #146: Hashing delete race, overlapping DELETE 204 playback clear, 503 no blind delete
// ============================================================================

test("#146 DELETE during async blob hashing prevents B from uploading", async () => {
  const media = makeFakeMedia(true);
  const hashDef = deferred();
  let uploads = 0;

  const api = {
    async pronunciationGetRecording() {
      return { ok: false, status: 404, blob: null, etag: '"r0:none"', error: "404" };
    },
    async pronunciationUploadRecording() {
      uploads += 1;
      return { ok: true, status: 201, etag: '"r0:b"', error: "" };
    },
    async pronunciationDeleteRecording() {
      return { ok: true, status: 204, etag: '"r1:none"', error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    hashBlob: () => hashDef.promise,
    storage: makeMemoryStorage(),
  });

  ctrl.openCard("50");
  await flushMicrotasks();
  ctrl.setConsent("50", true);
  await ctrl.startRecording("50");
  ctrl.stopAndSaveRecording("50");
  await flushMicrotasks();

  // Delete runs while hashBlob is still pending
  await ctrl.deleteRecording("50");
  hashDef.resolve("hash-b");
  await flushMicrotasks(10);

  assert.equal(uploads, 0);
});

test("#146 DELETE 204 immediately clears A's playable URL even while replacement POST is pending", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia(true);
  const uploadDef = deferred();

  const api = {
    async pronunciationGetRecording() {
      return { ok: true, status: 200, blob: makeBlob("take-A"), mediaType: "audio/webm", etag: '"r0:a"', error: "" };
    },
    pronunciationUploadRecording() {
      return uploadDef.promise;
    },
    async pronunciationDeleteRecording() {
      return { ok: true, status: 204, etag: '"r1:none"', error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: makeMemoryStorage(),
  });

  ctrl.openCard("51");
  await flushMicrotasks(10);
  const urlA = ctrl.getState("51").savedClipUrl;
  assert.ok(urlA);

  ctrl.setConsent("51", true);
  await ctrl.startRecording("51");
  media.recorders[0].chunkText = "take-B";
  ctrl.stopAndSaveRecording("51");
  await flushMicrotasks(10);

  // DELETE 204 finishes while POST B is still pending
  await ctrl.deleteRecording("51");
  assert.equal(ctrl.getState("51").hasSavedClip, false);
  assert.equal(ctrl.getState("51").savedClipUrl, "");
  assert.ok(urls.revoked.includes(urlA));
});

// ============================================================================
// #148: Watcher 503 never stops as clean, auto-cleanup invalidates compare,
//       unchanged-clip background poll does not revoke URL or re-render
// ============================================================================

test("#148 automatic cleanup DELETE 204 invalidates stale recorded Compare results", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia(true);
  const uploadDef = deferred();

  let serverClip = null;
  let serverEtag = '"r0:none"';
  const api = {
    async pronunciationGetRecording() {
      if (!serverClip) return { ok: false, status: 404, blob: null, etag: serverEtag, error: "404" };
      return { ok: true, status: 200, blob: serverClip, mediaType: "audio/webm", etag: serverEtag, error: "" };
    },
    pronunciationUploadRecording(cardId, blob) {
      return uploadDef.promise.then((res) => {
        serverClip = blob;
        serverEtag = res.etag;
        return res;
      });
    },
    async pronunciationDeleteRecording(cardId, { ifMatch }) {
      assert.equal(ifMatch, '"r0:b"');
      serverClip = null;
      serverEtag = '"r1:none"';
      return { ok: true, status: 204, etag: serverEtag, error: "" };
    },
    async pronunciationCompare() {
      return { ok: true, status: 200, data: { recording_status: "recorded" }, error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: makeMemoryStorage(),
  });

  ctrl.openCard("60");
  await flushMicrotasks();
  await ctrl.compare("60");
  assert.equal(ctrl.getState("60").compareResult.recording_status, "recorded");

  ctrl.setConsent("60", true);
  await ctrl.startRecording("60");
  media.recorders[0].chunkText = "withdrawn-B";
  ctrl.stopAndSaveRecording("60");
  await flushMicrotasks(10);

  // Withdraw consent, then server resolves late 201 -> auto cleanup DELETE 204 runs
  ctrl.setConsent("60", false);
  uploadDef.resolve({ ok: true, status: 201, etag: '"r0:b"', error: "" });
  await flushMicrotasks(20);

  assert.equal(ctrl.getState("60").hasSavedClip, false);
  assert.equal(ctrl.getState("60").compareResult, null);
});

test("#148 background watcher finding unchanged clip hash does not revoke URL or re-render", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia(true);
  const timers = makeFakeTimers();
  const uploadDef = deferred();
  let renderCount = 0;

  const api = {
    async pronunciationGetRecording() {
      return { ok: true, status: 200, blob: makeBlob("take-A"), mediaType: "audio/webm", etag: '"r0:a"', error: "" };
    },
    pronunciationUploadRecording(cardId, blob, { signal }) {
      signal.addEventListener("abort", () => {
        uploadDef.resolve({ ok: false, status: -1, aborted: true, etag: null, error: "Aborted" });
      });
      return uploadDef.promise;
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: makeMemoryStorage(),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    requiredCleanChecks: 3,
    onStateChange: () => {
      renderCount += 1;
    },
  });

  ctrl.openCard("61");
  await flushMicrotasks(10);
  const urlA = ctrl.getState("61").savedClipUrl;

  ctrl.setConsent("61", true);
  await ctrl.startRecording("61");
  media.recorders[0].chunkText = "withdrawn-B";
  ctrl.stopAndSaveRecording("61");
  await flushMicrotasks(10);
  ctrl.setConsent("61", false);
  await flushMicrotasks(10);

  const rendersBeforeTick = renderCount;
  const createdBeforeTick = urls.created.length;
  const revokedBeforeTick = urls.revoked.length;

  // Background watcher tick finds exact same take-A hash (still < requiredCleanChecks)
  timers.runAll();
  await flushMicrotasks(10);

  assert.equal(ctrl.getState("61").savedClipUrl, urlA);
  assert.equal(urls.created.length, createdBeforeTick);
  assert.equal(urls.revoked.length, revokedBeforeTick);
  assert.equal(renderCount, rendersBeforeTick);
});

// ============================================================================
// #150: Conflict-retry GET guards (withdrawal, concurrent DELETE, consentedEtags)
// ============================================================================

test("#150 withdrawing consent during conflict-retry GET prevents second POST even if regranted", async () => {
  const media = makeFakeMedia(true);
  const conflictGetDef = deferred();
  let postCount = 0;
  let getCount = 0;

  const api = {
    pronunciationGetRecording(cardId, { signal } = {}) {
      getCount += 1;
      if (getCount === 1) {
        return Promise.resolve({
          ok: true,
          status: 200,
          blob: makeBlob("take-A"),
          mediaType: "audio/webm",
          etag: '"r0:a"',
          error: "",
        });
      }
      if (getCount === 2 && signal) {
        signal.addEventListener("abort", () => {
          conflictGetDef.resolve({ ok: false, status: -1, aborted: true, blob: null, etag: null, error: "Aborted" });
        });
        return conflictGetDef.promise;
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        blob: makeBlob("take-A"),
        mediaType: "audio/webm",
        etag: '"r0:a"',
        error: "",
      });
    },
    async pronunciationUploadRecording() {
      postCount += 1;
      return { ok: false, status: 412, etag: null, error: "412" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: makeUrlTracker().createObjectURL,
    revokeObjectURL: makeUrlTracker().revokeObjectURL,
    storage: makeMemoryStorage(),
  });

  ctrl.openCard("70");
  await flushMicrotasks(10);
  ctrl.setConsent("70", true);
  await ctrl.startRecording("70");
  media.recorders[0].chunkText = "take-B";
  ctrl.stopAndSaveRecording("70");
  await flushMicrotasks(10);

  // Now inside conflict_get; withdraw consent and then re-grant consent
  ctrl.setConsent("70", false);
  ctrl.setConsent("70", true);
  await flushMicrotasks(10);

  assert.equal(postCount, 1);
});

test("#150 concurrent DELETE during conflict-retry GET cannot republish deleted clip", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia(true);
  const conflictGetDef = deferred();
  let getCount = 0;
  let postCount = 0;

  const api = {
    pronunciationGetRecording() {
      getCount += 1;
      if (getCount === 1) {
        return Promise.resolve({
          ok: true,
          status: 200,
          blob: makeBlob("take-A"),
          mediaType: "audio/webm",
          etag: '"r0:a"',
          error: "",
        });
      }
      if (getCount === 2) {
        return conflictGetDef.promise;
      }
      return Promise.resolve({ ok: false, status: 404, blob: null, etag: '"r1:none"', error: "404" });
    },
    async pronunciationUploadRecording() {
      postCount += 1;
      return { ok: false, status: 412, etag: null, error: "412" };
    },
    async pronunciationDeleteRecording() {
      return { ok: true, status: 204, etag: '"r1:none"', error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: makeMemoryStorage(),
  });

  ctrl.openCard("71");
  await flushMicrotasks(10);
  ctrl.setConsent("71", true);
  await ctrl.startRecording("71");
  media.recorders[0].chunkText = "take-B";
  ctrl.stopAndSaveRecording("71");
  await flushMicrotasks(10);

  // DELETE succeeds while conflict_get is pending
  await ctrl.deleteRecording("71");
  conflictGetDef.resolve({
    ok: true,
    status: 200,
    blob: makeBlob("take-A"),
    mediaType: "audio/webm",
    etag: '"r0:a"',
    error: "",
  });
  await flushMicrotasks(15);

  assert.equal(postCount, 1);
  assert.equal(ctrl.getState("71").hasSavedClip, false);
});

test("#150 unknown/withdrawn ETag read during conflict-retry GET is never promoted to consentedEtags", async () => {
  const media = makeFakeMedia(true);
  const storage = makeMemoryStorage();
  const withdrawnBlob = makeBlob("withdrawn-X");
  const withdrawnHash = await defaultHashBlob(withdrawnBlob);

  storage.setItem(
    WITHDRAWN_STORAGE_KEY,
    JSON.stringify({
      "72": [
        {
          takeId: "take-72-w",
          clipHash: withdrawnHash,
          etag: null,
          priorClipHash: null,
          priorEtag: null,
          serverConfirmed: false,
          createdAt: Date.now(),
        },
      ],
    })
  );

  let getCount = 0;
  const api = {
    async pronunciationGetRecording() {
      getCount += 1;
      if (getCount <= 2) {
        return { ok: false, status: 404, blob: null, etag: '"r0:none"', error: "404" };
      }
      return { ok: true, status: 200, blob: withdrawnBlob, mediaType: "audio/webm", etag: '"r0:wx"', error: "" };
    },
    async pronunciationUploadRecording() {
      return { ok: false, status: 412, etag: null, error: "412" };
    },
    async pronunciationDeleteRecording() {
      return { ok: true, status: 204, etag: '"r1:none"', error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    storage,
    requiredCleanChecks: 5,
  });

  ctrl.openCard("72");
  await flushMicrotasks(10);
  ctrl.setConsent("72", true);
  await ctrl.startRecording("72");
  media.recorders[0].chunkText = "take-B";
  ctrl.stopAndSaveRecording("72");
  await flushMicrotasks(15);

  assert.equal(ctrl.getState("72").consentedEtags.has('"r0:wx"'), false);
});

// ============================================================================
// #152: Conflict-retry ETag isolation, 412-after-delete no recreate, persisted markers
// ============================================================================

test("#152 conflict-retry GET with take C never overwrites displayed take A's savedClipEtag", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia(true);
  let getCount = 0;
  let deleteIfMatch = null;

  const api = {
    async pronunciationGetRecording() {
      getCount += 1;
      if (getCount === 1) {
        return { ok: true, status: 200, blob: makeBlob("take-A"), mediaType: "audio/webm", etag: '"r0:a"', error: "" };
      }
      // Another tab saved take C
      return { ok: true, status: 200, blob: makeBlob("take-C"), mediaType: "audio/webm", etag: '"r0:c"', error: "" };
    },
    async pronunciationUploadRecording() {
      return { ok: false, status: 412, etag: null, error: "412" };
    },
    async pronunciationDeleteRecording(cardId, { ifMatch }) {
      deleteIfMatch = ifMatch;
      return { ok: false, status: 412, etag: null, error: "412" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: makeMemoryStorage(),
  });

  ctrl.openCard("80");
  await flushMicrotasks(10);
  assert.equal(ctrl.getState("80").savedClipEtag, '"r0:a"');

  ctrl.setConsent("80", true);
  await ctrl.startRecording("80");
  media.recorders[0].chunkText = "take-B";
  ctrl.stopAndSaveRecording("80");
  await flushMicrotasks(15);

  // Displayed take is still A, so savedClipEtag MUST still be A's ETag!
  assert.equal(ctrl.getState("80").savedClipEtag, '"r0:a"');

  // Clicking Delete sends take A's ETag (protecting another tab's take C with 412)
  await ctrl.deleteRecording("80");
  assert.equal(deleteIfMatch, '"r0:a"');
});

test("#152 POST 412 after another tab deleted (GET 404) does not adopt empty ETag to recreate", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia(true);
  let getCount = 0;
  let postCount = 0;

  const api = {
    async pronunciationGetRecording() {
      getCount += 1;
      if (getCount === 1) {
        return { ok: true, status: 200, blob: makeBlob("take-A"), mediaType: "audio/webm", etag: '"r0:a"', error: "" };
      }
      return { ok: false, status: 404, blob: null, etag: '"r1:none"', error: "404" };
    },
    async pronunciationUploadRecording() {
      postCount += 1;
      return { ok: false, status: 412, etag: null, error: "412" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: makeMemoryStorage(),
  });

  ctrl.openCard("81");
  await flushMicrotasks(10);

  ctrl.setConsent("81", true);
  await ctrl.startRecording("81");
  media.recorders[0].chunkText = "take-B";
  ctrl.stopAndSaveRecording("81");
  await flushMicrotasks(15);

  // Must NOT send a second POST adopting "r1:none"
  assert.equal(postCount, 1);
  assert.equal(ctrl.getState("81").hasSavedClip, false);
  assert.match(ctrl.getState("81").uploadError, /otra pestaña/i);
});

test("#152 persisted withdrawn-take markers prevent a fresh controller from exposing withdrawn take", async () => {
  const storage = makeMemoryStorage();
  const withdrawnBlob = makeBlob("late-withdrawn-B");
  const withdrawnHash = await defaultHashBlob(withdrawnBlob);

  storage.setItem(
    WITHDRAWN_STORAGE_KEY,
    JSON.stringify({
      "82": [
        {
          takeId: "take-82-1",
          clipHash: withdrawnHash,
          etag: '"r0:b"',
          priorClipHash: null,
          priorEtag: null,
          serverConfirmed: false,
          createdAt: Date.now(),
        },
      ],
    })
  );

  let serverClip = withdrawnBlob;
  let deletedIfMatch = null;
  const api = {
    async pronunciationGetRecording() {
      if (!serverClip) return { ok: false, status: 404, blob: null, etag: '"r1:none"', error: "404" };
      return { ok: true, status: 200, blob: serverClip, mediaType: "audio/webm", etag: '"r0:b"', error: "" };
    },
    async pronunciationDeleteRecording(cardId, { ifMatch }) {
      deletedIfMatch = ifMatch;
      serverClip = null;
      return { ok: true, status: 204, etag: '"r1:none"', error: "" };
    },
  };

  // Brand-new controller (simulating fresh tab / reload)
  const freshCtrl = createPronunciationController({
    api,
    createObjectURL: makeUrlTracker().createObjectURL,
    revokeObjectURL: makeUrlTracker().revokeObjectURL,
    storage,
  });

  freshCtrl.openCard("82");
  await flushMicrotasks(20);

  assert.equal(freshCtrl.getState("82").hasSavedClip, false);
  assert.equal(deletedIfMatch, '"r0:b"');
  assert.equal(storage.getItem(WITHDRAWN_STORAGE_KEY), null);
});

// ============================================================================
// Sol Round 1 regressions:
// 1. Late-committing withdrawn take after 2 empty GETs is never exposed
// 2. Saving before initial restore establishes ETag never omits If-Match or overwrites unseen clip
// 3. Leaving Study (openCard(null)) or switching cards stops active/pending mic capture
// ============================================================================

test("Sol-R1 #1: late-committing withdrawn take after two empty GETs is never exposed on reopen (same & fresh controller)", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia(true);
  const timers = makeFakeTimers();
  const storage = makeMemoryStorage();
  const uploadDef = deferred();

  let serverClip = null;
  let serverEtag = '"r0:none"';
  const deletedIfMatches = [];

  const api = {
    async pronunciationGetRecording() {
      if (!serverClip) {
        return { ok: false, status: 404, blob: null, etag: serverEtag, error: "404" };
      }
      return {
        ok: true,
        status: 200,
        blob: serverClip,
        mediaType: "audio/webm",
        etag: serverEtag,
        error: "",
      };
    },
    pronunciationUploadRecording(cardId, blob, { signal }) {
      signal.addEventListener("abort", () => {
        uploadDef.resolve({ ok: false, status: -1, aborted: true, etag: null, error: "Aborted" });
      });
      return uploadDef.promise;
    },
    async pronunciationDeleteRecording(cardId, { ifMatch }) {
      deletedIfMatches.push(ifMatch);
      serverClip = null;
      serverEtag = '"r1:none"';
      return { ok: true, status: 204, etag: serverEtag, error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    requiredCleanChecks: 2,
  });

  ctrl.openCard("90");
  await flushMicrotasks(10);

  ctrl.setConsent("90", true);
  await ctrl.startRecording("90");
  media.recorders[0].chunkText = "late-withdrawn-clip";
  ctrl.stopAndSaveRecording("90");
  await flushMicrotasks(10);

  // Abort upload by withdrawing consent; run 2 empty 404 cleanup GETs
  ctrl.setConsent("90", false);
  await flushMicrotasks(15);
  timers.runAll();
  await flushMicrotasks(15);

  // Active polling has stopped (cleanupStatus is idle), zero deletes so far,
  // but the dormant tombstone MUST still be persisted in storage.
  assert.equal(ctrl.getState("90").cleanupStatus, "idle");
  assert.deepEqual(deletedIfMatches, []);
  assert.ok(storage.getItem(WITHDRAWN_STORAGE_KEY));

  // Server commits the aborted withdrawn upload LATE after the two empty GETs!
  serverClip = makeBlob("late-withdrawn-clip");
  serverEtag = '"r0:late-b"';

  // Reopening in a fresh controller (reload) MUST NOT expose the withdrawn clip and MUST delete it with If-Match
  const freshCtrl = createPronunciationController({
    api,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });
  freshCtrl.openCard("90");
  await flushMicrotasks(20);

  assert.equal(freshCtrl.getState("90").hasSavedClip, false);
  assert.equal(freshCtrl.getState("90").savedClipUrl, "");
  assert.deepEqual(deletedIfMatches, ['"r0:late-b"']);
  assert.equal(storage.getItem(WITHDRAWN_STORAGE_KEY), null);
});

test("Sol-R1 #1b: dormant withdrawn tombstone catches late commit on same-controller reopen without deleting newer consented take", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia(true);
  const timers = makeFakeTimers();
  const storage = makeMemoryStorage();
  const uploadDef = deferred();

  let serverClip = null;
  let serverEtag = '"r0:none"';
  const deletedIfMatches = [];

  const api = {
    async pronunciationGetRecording() {
      if (!serverClip) {
        return { ok: false, status: 404, blob: null, etag: serverEtag, error: "404" };
      }
      return {
        ok: true,
        status: 200,
        blob: serverClip,
        mediaType: "audio/webm",
        etag: serverEtag,
        error: "",
      };
    },
    pronunciationUploadRecording(cardId, blob, { signal }) {
      signal.addEventListener("abort", () => {
        uploadDef.resolve({ ok: false, status: -1, aborted: true, etag: null, error: "Aborted" });
      });
      return uploadDef.promise;
    },
    async pronunciationDeleteRecording(cardId, { ifMatch }) {
      deletedIfMatches.push(ifMatch);
      serverClip = null;
      serverEtag = '"r1:none"';
      return { ok: true, status: 204, etag: serverEtag, error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    requiredCleanChecks: 2,
  });

  ctrl.openCard("91");
  await flushMicrotasks(10);

  ctrl.setConsent("91", true);
  await ctrl.startRecording("91");
  media.recorders[0].chunkText = "late-withdrawn-91";
  ctrl.stopAndSaveRecording("91");
  await flushMicrotasks(10);

  ctrl.setConsent("91", false);
  await flushMicrotasks(15);
  timers.runAll();
  await flushMicrotasks(15);
  assert.equal(ctrl.getState("91").cleanupStatus, "idle");

  // Leave card, then server commits a NEWER consented take C from another tab
  ctrl.openCard(null);
  serverClip = makeBlob("consented-take-C");
  serverEtag = '"r0:c"';

  // Reopening exposes take C and does NOT delete it
  ctrl.openCard("91");
  await flushMicrotasks(20);
  assert.equal(ctrl.getState("91").hasSavedClip, true);
  assert.equal(ctrl.getState("91").savedClipEtag, '"r0:c"');
  assert.deepEqual(deletedIfMatches, []);

  // Now leave card again; suppose withdrawn clip somehow lands on server
  ctrl.openCard(null);
  serverClip = makeBlob("late-withdrawn-91");
  serverEtag = '"r0:late-91"';

  // Same-controller reopen catches the dormant tombstone and cleans it up safely
  ctrl.openCard("91");
  await flushMicrotasks(20);
  assert.equal(ctrl.getState("91").hasSavedClip, false);
  assert.deepEqual(deletedIfMatches, ['"r0:late-91"']);
});

test("Sol-R1 #2a: saving while initial restore GET is pending never omits If-Match and preserves another tab's unseen recording", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia(true);
  const restoreDef = deferred();
  const uploadIfMatches = [];

  const api = {
    pronunciationGetRecording: () => restoreDef.promise,
    async pronunciationUploadRecording(cardId, blob, { ifMatch }) {
      uploadIfMatches.push(ifMatch);
      return { ok: true, status: 201, data: {}, etag: '"r0:overwritten"', error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: makeMemoryStorage(),
  });

  ctrl.openCard("92");
  assert.equal(ctrl.getState("92").restoreStatus, "loading");

  // Learner records and saves before initial restore GET resolves
  ctrl.setConsent("92", true);
  await ctrl.startRecording("92");
  media.recorders[0].chunkText = "local-take";
  ctrl.stopAndSaveRecording("92");
  await flushMicrotasks(10);

  // POST must NOT have fired yet while initial GET is pending
  assert.deepEqual(uploadIfMatches, []);

  // Initial GET resolves revealing another tab's unseen recording
  restoreDef.resolve({
    ok: true,
    status: 200,
    blob: makeBlob("other-tab-take"),
    mediaType: "audio/webm",
    etag: '"r0:other-tab"',
    error: "",
  });
  await flushMicrotasks(15);

  // Must NEVER send POST overwriting the unseen recording
  assert.deepEqual(uploadIfMatches, []);
  const st = ctrl.getState("92");
  assert.equal(st.hasSavedClip, true);
  assert.equal(st.savedClipEtag, '"r0:other-tab"');
  assert.match(st.uploadError, /grabación guardada en el servidor/i);
});

test("Sol-R1 #2b: saving while initial restore GET is pending waits for 404 ETag and sends POST with If-Match", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia(true);
  const restoreDef = deferred();
  const uploadIfMatches = [];

  const api = {
    pronunciationGetRecording: () => restoreDef.promise,
    async pronunciationUploadRecording(cardId, blob, { ifMatch }) {
      uploadIfMatches.push(ifMatch);
      return { ok: true, status: 201, data: {}, etag: '"r0:new-v1"', error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: makeMemoryStorage(),
  });

  ctrl.openCard("93");
  ctrl.setConsent("93", true);
  await ctrl.startRecording("93");
  media.recorders[0].chunkText = "first-take";
  ctrl.stopAndSaveRecording("93");
  await flushMicrotasks(10);

  assert.deepEqual(uploadIfMatches, []);

  restoreDef.resolve({
    ok: false,
    status: 404,
    blob: null,
    etag: '"r0:none"',
    error: "404",
  });
  await flushMicrotasks(15);

  assert.deepEqual(uploadIfMatches, ['"r0:none"']);
  assert.equal(ctrl.getState("93").hasSavedClip, true);
  assert.equal(ctrl.getState("93").savedClipEtag, '"r0:new-v1"');
});

test("Sol-R1 #3: leaving Study (openCard(null)) and switching cards tears down active/pending capture and stops mic tracks", async () => {
  const media = makeFakeMedia(false);
  let uploads = 0;
  const api = {
    async pronunciationGetRecording() {
      return { ok: false, status: 404, blob: null, etag: '"r0:none"', error: "404" };
    },
    async pronunciationUploadRecording() {
      uploads += 1;
      return { ok: true, status: 201, etag: '"r0:x"', error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    storage: makeMemoryStorage(),
  });

  // Case A: openCard(null) while recording
  ctrl.openCard("94");
  await flushMicrotasks();
  ctrl.setConsent("94", true);
  await ctrl.startRecording("94");
  assert.equal(ctrl.getState("94").captureState, "recording");
  const streamA = media.streams[0];
  const recorderA = media.recorders[0];
  assert.equal(streamA._track.stopped, false);

  ctrl.openCard(null);
  assert.equal(ctrl.getState("94").captureState, "idle");
  assert.equal(streamA._track.stopped, true);
  assert.equal(recorderA.state, "inactive");
  // Late onstop must NOT trigger an upload
  recorderA.emitStop("should-not-upload");
  await flushMicrotasks(10);
  assert.equal(uploads, 0);

  // Case B: openCard(null) while requesting_mic (getUserMedia resolves late)
  const micDef = deferred();
  const origGetUserMedia = media.mediaDevices.getUserMediaImpl;
  media.mediaDevices.getUserMediaImpl = () => micDef.promise;

  ctrl.openCard("94");
  await flushMicrotasks();
  const pendingStart = ctrl.startRecording("94");
  assert.equal(ctrl.getState("94").captureState, "requesting_mic");

  ctrl.openCard(null);
  assert.equal(ctrl.getState("94").captureState, "idle");

  const lateTrack = { stopped: false, stop() { this.stopped = true; } };
  const lateStream = { getTracks: () => [lateTrack], _track: lateTrack };
  micDef.resolve(lateStream);
  await pendingStart;
  assert.equal(lateTrack.stopped, true);
  assert.equal(ctrl.getState("94").captureState, "idle");

  // Case C: openCard(null) while stopping + switching to another card while recording
  media.mediaDevices.getUserMediaImpl = origGetUserMedia;
  ctrl.openCard("94");
  await flushMicrotasks();
  await ctrl.startRecording("94");
  const streamC = media.streams[1];
  const recorderC = media.recorders[1];
  ctrl.stopAndSaveRecording("94");
  assert.equal(ctrl.getState("94").captureState, "stopping");

  ctrl.openCard("95");
  assert.equal(ctrl.getState("94").captureState, "idle");
  assert.equal(streamC._track.stopped, true);
  recorderC.emitStop("aborted-by-switch");
  await flushMicrotasks(10);
  assert.equal(uploads, 0);
});

// ============================================================================
// #154: Guard 412 conflict retry on unseen clip & network-error withdrawn uploads
// ============================================================================

test("#154a: POST 412 from an initially empty slot never adopts another tab's unseen clip ETag to overwrite it", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia(true);
  let serverClip = null;
  let serverEtag = '"r0:none"';
  const postIfMatches = [];

  const api = {
    async pronunciationGetRecording() {
      if (!serverClip) {
        return { ok: false, status: 404, blob: null, etag: serverEtag, error: "404" };
      }
      return {
        ok: true,
        status: 200,
        blob: serverClip,
        mediaType: "audio/webm",
        etag: serverEtag,
        error: "",
      };
    },
    async pronunciationUploadRecording(cardId, blob, { ifMatch }) {
      postIfMatches.push(ifMatch);
      if (ifMatch !== serverEtag) {
        return { ok: false, status: 412, etag: null, error: "412" };
      }
      serverClip = blob;
      serverEtag = '"r0:overwritten-by-a"';
      return { ok: true, status: 201, data: {}, etag: serverEtag, error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: makeMemoryStorage(),
  });

  // Tab A restores an empty slot
  ctrl.openCard("96");
  await flushMicrotasks(10);
  assert.equal(ctrl.getState("96").hasSavedClip, false);
  assert.equal(ctrl.getState("96").serverEtag, '"r0:none"');

  // Tab B saves a recording on the server before Tab A's POST arrives
  const tabBClip = makeBlob("tab-b-recording");
  serverClip = tabBClip;
  serverEtag = '"r0:tab-b"';

  // Tab A records and saves
  ctrl.setConsent("96", true);
  await ctrl.startRecording("96");
  media.recorders[0].chunkText = "tab-a-recording";
  ctrl.stopAndSaveRecording("96");
  await flushMicrotasks(20);

  // Must NOT retry POST with Tab B's ETag and must preserve Tab B's clip
  assert.deepEqual(postIfMatches, ['"r0:none"']);
  assert.equal(serverClip, tabBClip);
  assert.equal(serverEtag, '"r0:tab-b"');
  assert.equal(ctrl.getState("96").hasSavedClip, false);
  assert.equal(ctrl.getState("96").serverEtag, '"r0:none"');
  assert.match(ctrl.getState("96").uploadError, /otra pestaña/i);

  // Even a second save attempt before syncing must still NOT adopt Tab B's unseen ETag
  await ctrl.startRecording("96");
  media.recorders[1].chunkText = "tab-a-second-try";
  ctrl.stopAndSaveRecording("96");
  await flushMicrotasks(20);
  assert.deepEqual(postIfMatches, ['"r0:none"', '"r0:none"']);
  assert.equal(serverClip, tabBClip);

  // Reopening reconciles and displays Tab B's recording
  ctrl.openCard("96");
  await flushMicrotasks(20);
  assert.equal(ctrl.getState("96").hasSavedClip, true);
  assert.equal(ctrl.getState("96").savedClipEtag, '"r0:tab-b"');
});

test("#154b: withdrawn upload settling with network error (status 0) keeps persisted marker and cleans up committed clip", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia(true);
  const timers = makeFakeTimers();
  const storage = makeMemoryStorage();
  const uploadDef = deferred();

  let serverClip = null;
  let serverEtag = '"r0:none"';
  const deletedIfMatches = [];

  const api = {
    async pronunciationGetRecording() {
      if (!serverClip) {
        return { ok: false, status: 404, blob: null, etag: serverEtag, error: "404" };
      }
      return {
        ok: true,
        status: 200,
        blob: serverClip,
        mediaType: "audio/webm",
        etag: serverEtag,
        error: "",
      };
    },
    pronunciationUploadRecording() {
      return uploadDef.promise;
    },
    async pronunciationDeleteRecording(cardId, { ifMatch }) {
      deletedIfMatches.push(ifMatch);
      serverClip = null;
      serverEtag = '"r1:none"';
      return { ok: true, status: 204, etag: serverEtag, error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.openCard("97");
  await flushMicrotasks(10);

  ctrl.setConsent("97", true);
  await ctrl.startRecording("97");
  media.recorders[0].chunkText = "withdrawn-net-err";
  ctrl.stopAndSaveRecording("97");
  await flushMicrotasks(10);

  // Withdraw consent while POST is in flight; server commits but client receives network error (status 0)
  ctrl.setConsent("97", false);
  serverClip = makeBlob("withdrawn-net-err");
  serverEtag = '"r0:committed-net-err"';
  uploadDef.resolve({ ok: false, status: 0, data: null, etag: null, error: "Network error" });
  await flushMicrotasks(25);

  // Cleanup watcher must have deleted the committed withdrawn clip and never exposed it
  assert.equal(ctrl.getState("97").hasSavedClip, false);
  assert.equal(ctrl.getState("97").savedClipUrl, "");
  assert.deepEqual(deletedIfMatches, ['"r0:committed-net-err"']);
  assert.equal(storage.getItem(WITHDRAWN_STORAGE_KEY), null);
});

test("#154c: fresh controller after network-error (status 0) withdrawn upload never exposes committed clip and deletes it", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia(true);
  const timers = makeFakeTimers();
  const storage = makeMemoryStorage();
  const uploadDef = deferred();

  let serverClip = null;
  let serverEtag = '"r0:none"';
  const deletedIfMatches = [];

  const api = {
    async pronunciationGetRecording() {
      if (!serverClip) {
        return { ok: false, status: 404, blob: null, etag: serverEtag, error: "404" };
      }
      return {
        ok: true,
        status: 200,
        blob: serverClip,
        mediaType: "audio/webm",
        etag: serverEtag,
        error: "",
      };
    },
    pronunciationUploadRecording() {
      return uploadDef.promise;
    },
    async pronunciationDeleteRecording(cardId, { ifMatch }) {
      deletedIfMatches.push(ifMatch);
      serverClip = null;
      serverEtag = '"r1:none"';
      return { ok: true, status: 204, etag: serverEtag, error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    requiredCleanChecks: 2,
  });

  ctrl.openCard("98");
  await flushMicrotasks(10);

  ctrl.setConsent("98", true);
  await ctrl.startRecording("98");
  media.recorders[0].chunkText = "withdrawn-net-err-late";
  ctrl.stopAndSaveRecording("98");
  await flushMicrotasks(10);

  // Withdraw consent; upload fails with network error (status 0) BEFORE server finishes committing
  ctrl.setConsent("98", false);
  uploadDef.resolve({ ok: false, status: 0, data: null, etag: null, error: "Network error" });
  await flushMicrotasks(15);
  timers.runAll();
  await flushMicrotasks(15);

  // Persisted marker MUST still be in storage (as dormant tombstone after clean checks)
  assert.ok(storage.getItem(WITHDRAWN_STORAGE_KEY));
  assert.deepEqual(deletedIfMatches, []);

  // Server commits late; user reopens card in a fresh controller
  serverClip = makeBlob("withdrawn-net-err-late");
  serverEtag = '"r0:late-net-err"';

  const freshCtrl = createPronunciationController({
    api,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });
  freshCtrl.openCard("98");
  await flushMicrotasks(25);

  assert.equal(freshCtrl.getState("98").hasSavedClip, false);
  assert.equal(freshCtrl.getState("98").savedClipUrl, "");
  assert.deepEqual(deletedIfMatches, ['"r0:late-net-err"']);
  assert.equal(storage.getItem(WITHDRAWN_STORAGE_KEY), null);
});

test("#154d: withdrawn upload clears marker on definite 4xx rejection but retains it on uncertain 503", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia(true);
  const timers = makeFakeTimers();
  const storage = makeMemoryStorage();
  const uploadDef412 = deferred();
  const uploadDef503 = deferred();
  let uploadCalls = 0;

  const api = {
    async pronunciationGetRecording() {
      return { ok: false, status: 404, blob: null, etag: '"r0:none"', error: "404" };
    },
    pronunciationUploadRecording() {
      uploadCalls += 1;
      return uploadCalls === 1 ? uploadDef412.promise : uploadDef503.promise;
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  // Case 1: definite 412 rejection clears persisted marker
  ctrl.openCard("99");
  await flushMicrotasks(10);
  ctrl.setConsent("99", true);
  await ctrl.startRecording("99");
  media.recorders[0].chunkText = "rejected-412";
  ctrl.stopAndSaveRecording("99");
  await flushMicrotasks(10);

  ctrl.setConsent("99", false);
  uploadDef412.resolve({ ok: false, status: 412, data: null, etag: null, error: "412" });
  await flushMicrotasks(15);
  assert.equal(storage.getItem(WITHDRAWN_STORAGE_KEY), null);

  // Case 2: uncertain 503 retains persisted marker for verification
  ctrl.setConsent("99", true);
  await ctrl.startRecording("99");
  media.recorders[1].chunkText = "uncertain-503";
  ctrl.stopAndSaveRecording("99");
  await flushMicrotasks(10);

  ctrl.setConsent("99", false);
  uploadDef503.resolve({ ok: false, status: 503, data: null, etag: null, error: "503" });
  await flushMicrotasks(15);
  assert.ok(storage.getItem(WITHDRAWN_STORAGE_KEY));
});

// ============================================================================
// #155 Sol-R1: Hashing/capture unseen-clip guard, cleanup GET vs DELETE 204,
//              and cross-tab localStorage withdrawn markers
// ============================================================================

test("#155 Sol-R1 #1a: initial restore GET resolving during blob hashing never overwrites unseen recording", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia(true);
  const restoreDef = deferred();
  const localHashDef = deferred();
  const uploadIfMatches = [];

  const api = {
    pronunciationGetRecording: () => restoreDef.promise,
    async pronunciationUploadRecording(cardId, blob, { ifMatch }) {
      uploadIfMatches.push(ifMatch);
      return { ok: true, status: 201, data: {}, etag: '"r0:overwritten"', error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: makeMemoryStorage(),
    hashBlob: async (blob) => {
      const text = await blob.text();
      if (text === "local-take-hashing") {
        return localHashDef.promise;
      }
      return defaultHashBlob(blob);
    },
  });

  ctrl.openCard("100");
  assert.equal(ctrl.getState("100").restoreStatus, "loading");

  ctrl.setConsent("100", true);
  await ctrl.startRecording("100");
  media.recorders[0].chunkText = "local-take-hashing";
  ctrl.stopAndSaveRecording("100");
  await flushMicrotasks(10);

  // While local take is still hashing, initial restore GET reveals another tab's clip
  restoreDef.resolve({
    ok: true,
    status: 200,
    blob: makeBlob("other-tab-clip"),
    mediaType: "audio/webm",
    etag: '"r0:other-tab"',
    error: "",
  });
  await flushMicrotasks(15);

  assert.equal(ctrl.getState("100").hasSavedClip, true);
  assert.equal(ctrl.getState("100").savedClipEtag, '"r0:other-tab"');

  // Now local take finishes hashing — must NOT adopt other-tab's ETag or send POST
  localHashDef.resolve("hash-local-take-hashing");
  await flushMicrotasks(15);

  assert.deepEqual(uploadIfMatches, []);
  assert.equal(ctrl.getState("100").hasSavedClip, true);
  assert.equal(ctrl.getState("100").savedClipEtag, '"r0:other-tab"');
  assert.match(ctrl.getState("100").uploadError, /grabación guardada en el servidor/i);
});

test("#155 Sol-R1 #1b: initial restore GET resolving during active recording never overwrites unseen recording", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia(true);
  const restoreDef = deferred();
  const uploadIfMatches = [];

  const api = {
    pronunciationGetRecording: () => restoreDef.promise,
    async pronunciationUploadRecording(cardId, blob, { ifMatch }) {
      uploadIfMatches.push(ifMatch);
      return { ok: true, status: 201, data: {}, etag: '"r0:overwritten"', error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: makeMemoryStorage(),
  });

  ctrl.openCard("101");
  ctrl.setConsent("101", true);
  await ctrl.startRecording("101");
  assert.equal(ctrl.getState("101").captureState, "recording");

  // Initial restore GET resolves while user is still recording
  restoreDef.resolve({
    ok: true,
    status: 200,
    blob: makeBlob("other-tab-clip-2"),
    mediaType: "audio/webm",
    etag: '"r0:other-tab-2"',
    error: "",
  });
  await flushMicrotasks(15);
  assert.equal(ctrl.getState("101").hasSavedClip, true);

  media.recorders[0].chunkText = "local-take-during-restore";
  ctrl.stopAndSaveRecording("101");
  await flushMicrotasks(15);

  assert.deepEqual(uploadIfMatches, []);
  assert.equal(ctrl.getState("101").hasSavedClip, true);
  assert.equal(ctrl.getState("101").savedClipEtag, '"r0:other-tab-2"');
  assert.match(ctrl.getState("101").uploadError, /grabación guardada en el servidor/i);
});

test("#155 Sol-R1 #2: cleanup GET finishing hash after manual DELETE 204 never resurrects deleted clip", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia(true);
  const timers = makeFakeTimers();
  const uploadDef = deferred();
  const cleanupHashDef = deferred();

  let serverClip = makeBlob("take-A-saved");
  let serverEtag = '"r0:a"';
  let getCount = 0;

  const api = {
    async pronunciationGetRecording() {
      getCount += 1;
      if (!serverClip) {
        return { ok: false, status: 404, blob: null, etag: serverEtag, error: "404" };
      }
      return {
        ok: true,
        status: 200,
        blob: serverClip,
        mediaType: "audio/webm",
        etag: serverEtag,
        error: "",
      };
    },
    pronunciationUploadRecording(cardId, blob, { signal }) {
      signal.addEventListener("abort", () => {
        uploadDef.resolve({ ok: false, status: -1, aborted: true, etag: null, error: "Aborted" });
      });
      return uploadDef.promise;
    },
    async pronunciationDeleteRecording() {
      serverClip = null;
      serverEtag = '"r1:none"';
      return { ok: true, status: 204, etag: serverEtag, error: "" };
    },
  };

  let hashACount = 0;
  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: makeMemoryStorage(),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    hashBlob: async (blob) => {
      const text = await blob.text();
      if (text === "take-A-saved") {
        hashACount += 1;
        // Pause on the cleanup GET's hash (2nd time take-A-saved is hashed)
        if (hashACount === 2) {
          return cleanupHashDef.promise;
        }
      }
      return defaultHashBlob(blob);
    },
  });

  // Initial restore loads take A
  ctrl.openCard("102");
  await flushMicrotasks(15);
  assert.equal(ctrl.getState("102").hasSavedClip, true);
  assert.equal(ctrl.getState("102").savedClipEtag, '"r0:a"');

  // Start replacement take B and withdraw consent while POST is in flight -> triggers cleanup GET
  ctrl.setConsent("102", true);
  await ctrl.startRecording("102");
  media.recorders[0].chunkText = "withdrawn-take-B";
  ctrl.stopAndSaveRecording("102");
  await flushMicrotasks(10);

  ctrl.setConsent("102", false);
  await flushMicrotasks(15);
  assert.equal(getCount, 2);
  assert.equal(hashACount, 2);

  // Manual DELETE completes with 204 while cleanup GET is still hashing take A
  await ctrl.deleteRecording("102");
  assert.equal(ctrl.getState("102").hasSavedClip, false);
  assert.equal(ctrl.getState("102").savedClipUrl, "");

  // Stale cleanup GET finishes hashing take A — must NOT reinstall playable URL
  const hashA = await defaultHashBlob(makeBlob("take-A-saved"));
  cleanupHashDef.resolve(hashA);
  await flushMicrotasks(15);

  assert.equal(ctrl.getState("102").hasSavedClip, false);
  assert.equal(ctrl.getState("102").savedClipUrl, "");

  // Rescheduled cleanup pass sees 404 and keeps state deleted
  timers.runAll();
  await flushMicrotasks(15);
  assert.equal(ctrl.getState("102").hasSavedClip, false);
  assert.equal(ctrl.getState("102").savedClipUrl, "");
});

test("#155 Sol-R1 #3: withdrawn marker persists in shared localStorage across tabs with separate sessionStorage (with sessionStorage fallback)", async () => {
  const origLocalDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const origSessionDesc = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");

  const sharedLocalStorage = makeMemoryStorage();
  const tabASessionStorage = makeMemoryStorage();
  const tabBSessionStorage = makeMemoryStorage();

  const restoreGlobals = () => {
    if (origLocalDesc) {
      Object.defineProperty(globalThis, "localStorage", origLocalDesc);
    } else {
      delete globalThis.localStorage;
    }
    if (origSessionDesc) {
      Object.defineProperty(globalThis, "sessionStorage", origSessionDesc);
    } else {
      delete globalThis.sessionStorage;
    }
  };

  try {
    Object.defineProperty(globalThis, "localStorage", {
      value: sharedLocalStorage,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "sessionStorage", {
      value: tabASessionStorage,
      configurable: true,
      writable: true,
    });

    const urls = makeUrlTracker();
    const media = makeFakeMedia(true);
    const timers = makeFakeTimers();
    const uploadDef = deferred();

    let serverClip = null;
    let serverEtag = '"r0:none"';
    const deletedIfMatches = [];

    const api = {
      async pronunciationGetRecording() {
        if (!serverClip) {
          return { ok: false, status: 404, blob: null, etag: serverEtag, error: "404" };
        }
        return {
          ok: true,
          status: 200,
          blob: serverClip,
          mediaType: "audio/webm",
          etag: serverEtag,
          error: "",
        };
      },
      pronunciationUploadRecording() {
        return uploadDef.promise;
      },
      async pronunciationDeleteRecording(cardId, { ifMatch }) {
        deletedIfMatches.push(ifMatch);
        serverClip = null;
        serverEtag = '"r1:none"';
        return { ok: true, status: 204, etag: serverEtag, error: "" };
      },
    };

    // Tab A uses default storage (no storage option passed)
    const tabA = createPronunciationController({
      api,
      mediaDevices: media.mediaDevices,
      MediaRecorderCtor: media.MediaRecorderCtor,
      createObjectURL: urls.createObjectURL,
      revokeObjectURL: urls.revokeObjectURL,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      requiredCleanChecks: 2,
    });

    tabA.openCard("103");
    await flushMicrotasks(10);
    tabA.setConsent("103", true);
    await tabA.startRecording("103");
    media.recorders[0].chunkText = "withdrawn-cross-tab";
    tabA.stopAndSaveRecording("103");
    await flushMicrotasks(10);

    // Tab A withdraws consent; upload settles with network error (status 0) before late commit
    tabA.setConsent("103", false);
    uploadDef.resolve({ ok: false, status: 0, data: null, etag: null, error: "Network error" });
    await flushMicrotasks(15);
    timers.runAll();
    await flushMicrotasks(15);

    // Marker must be persisted in localStorage, NOT isolated to Tab A's sessionStorage
    assert.ok(sharedLocalStorage.getItem(WITHDRAWN_STORAGE_KEY));
    assert.equal(tabASessionStorage.getItem(WITHDRAWN_STORAGE_KEY), null);

    // Server commits late
    serverClip = makeBlob("withdrawn-cross-tab");
    serverEtag = '"r0:late-cross-tab"';

    // Tab B has its own isolated sessionStorage, sharing only localStorage
    Object.defineProperty(globalThis, "sessionStorage", {
      value: tabBSessionStorage,
      configurable: true,
      writable: true,
    });

    const tabB = createPronunciationController({
      api,
      createObjectURL: urls.createObjectURL,
      revokeObjectURL: urls.revokeObjectURL,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    tabB.openCard("103");
    await flushMicrotasks(25);

    // Tab B must NEVER expose the withdrawn clip and must delete it via If-Match
    assert.equal(tabB.getState("103").hasSavedClip, false);
    assert.equal(tabB.getState("103").savedClipUrl, "");
    assert.deepEqual(deletedIfMatches, ['"r0:late-cross-tab"']);
    assert.equal(sharedLocalStorage.getItem(WITHDRAWN_STORAGE_KEY), null);

    // Verify fallback to sessionStorage when localStorage is unavailable (throws)
    const fallbackSession = makeMemoryStorage();
    Object.defineProperty(globalThis, "localStorage", {
      get() {
        throw new Error("SecurityError");
      },
      configurable: true,
    });
    Object.defineProperty(globalThis, "sessionStorage", {
      value: fallbackSession,
      configurable: true,
      writable: true,
    });

    const fallbackUploadDef = deferred();
    const fallbackMedia = makeFakeMedia(true);
    const fallbackCtrl = createPronunciationController({
      api: {
        async pronunciationGetRecording() {
          return { ok: false, status: 404, blob: null, etag: '"r0:none"', error: "404" };
        },
        pronunciationUploadRecording() {
          return fallbackUploadDef.promise;
        },
      },
      mediaDevices: fallbackMedia.mediaDevices,
      MediaRecorderCtor: fallbackMedia.MediaRecorderCtor,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    fallbackCtrl.openCard("104");
    await flushMicrotasks(10);
    fallbackCtrl.setConsent("104", true);
    await fallbackCtrl.startRecording("104");
    fallbackMedia.recorders[0].chunkText = "fallback-session-take";
    fallbackCtrl.stopAndSaveRecording("104");
    await flushMicrotasks(10);

    fallbackCtrl.setConsent("104", false);
    fallbackUploadDef.resolve({ ok: false, status: 0, data: null, etag: null, error: "Network error" });
    await flushMicrotasks(15);

    assert.ok(fallbackSession.getItem(WITHDRAWN_STORAGE_KEY));
  } finally {
    restoreGlobals();
  }
});
