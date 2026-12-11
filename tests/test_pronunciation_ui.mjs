import assert from "node:assert/strict";
import test from "node:test";

import {
  createPronunciationController,
  isPronunciationEligible,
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

function flushMicrotasks(ticks = 16) {
  let p = Promise.resolve();
  for (let i = 0; i < ticks; i += 1) {
    p = p.then(() => {});
  }
  return p;
}

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem(k) {
      return store.has(k) ? store.get(k) : null;
    },
    setItem(k, v) {
      store.set(k, String(v));
    },
    removeItem(k) {
      store.delete(k);
    },
  };
}

function createFakeTimers() {
  let nextId = 1;
  const timers = new Map();
  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    get size() {
      return timers.size;
    },
    async runAll() {
      const entries = Array.from(timers.entries());
      timers.clear();
      for (const [, { fn }] of entries) {
        await fn();
      }
      await flushMicrotasks();
    },
  };
}

function createFakeMedia({ autoStop = false, chunks = [new Blob(["audio-default"], { type: "audio/webm" })] } = {}) {
  const recorders = [];
  const streams = [];
  let getUserMediaImpl = async () => {
    const track = { stopped: false, stop() { this.stopped = true; } };
    const stream = { tracks: [track], getTracks: () => [track] };
    streams.push(stream);
    return stream;
  };

  class FakeMediaRecorder {
    static isTypeSupported() {
      return true;
    }
    constructor(stream, opts = {}) {
      this.stream = stream;
      this.mimeType = opts.mimeType || "audio/webm";
      this.state = "inactive";
      this.ondataavailable = null;
      this.onstop = null;
      this._chunks = chunks;
      recorders.push(this);
    }
    start() {
      this.state = "recording";
    }
    stop() {
      if (this.state === "inactive") return;
      this.state = "inactive";
      if (autoStop) {
        this.emitStop();
      }
    }
    emitStop(overrideChunks = null) {
      const list = overrideChunks || this._chunks;
      for (const chunk of list) {
        this.ondataavailable?.({ data: chunk });
      }
      this.onstop?.();
    }
  }

  return {
    mediaDevices: {
      getUserMedia: (...args) => getUserMediaImpl(...args),
    },
    setGetUserMedia(fn) {
      getUserMediaImpl = fn;
    },
    MediaRecorder: FakeMediaRecorder,
    recorders,
    streams,
  };
}

function createUrlTracker() {
  let seq = 0;
  const created = [];
  const revoked = [];
  return {
    created,
    revoked,
    createObjectURL() {
      const url = `blob:test-${++seq}`;
      created.push(url);
      return url;
    },
    revokeObjectURL(url) {
      revoked.push(url);
    },
  };
}

async function simpleHashBlob(blob) {
  const text = typeof blob.text === "function" ? await blob.text() : String(blob);
  return `hash:${text}`;
}

test("#22 core workflow: eligibility, listen, record with consent, compare, and manual fallback", async () => {
  assert.equal(isPronunciationEligible({ kind: "pronunciation", back: "Deploy" }), true);
  assert.equal(isPronunciationEligible({ kind: "vocabulary", back: "Deploy" }), true);
  assert.equal(isPronunciationEligible({ kind: "sentence", back: "Deploy" }), true);
  assert.equal(isPronunciationEligible({ kind: "interview_phrase", back: "Deploy" }), true);
  assert.equal(isPronunciationEligible({ kind: "listening", back: "Deploy" }), true);
  assert.equal(isPronunciationEligible({ kind: "cloze", back: "Deploy" }), false);
  assert.equal(isPronunciationEligible({ kind: "pronunciation", back: "x".repeat(1001) }), false);

  const media = createFakeMedia({ autoStop: true, chunks: [new Blob(["take-1"], { type: "audio/webm" })] });
  const urls = createUrlTracker();
  const calls = [];
  const api = {
    async pronunciationAudio(cardId) {
      calls.push(["audio", cardId]);
      return { ok: true, status: 200, blob: new Blob(["mp3"], { type: "audio/mpeg" }), error: "" };
    },
    async getPronunciationRecording() {
      return { ok: false, status: 404, blob: null, etag: '"empty-0"', error: "Not found" };
    },
    async uploadPronunciationRecording(cardId, blob, opts) {
      calls.push(["post", cardId, opts.ifMatch]);
      return { ok: true, status: 201, data: { card_id: cardId }, etag: '"etag-1"', error: "" };
    },
    async deletePronunciationRecording(cardId, opts) {
      calls.push(["delete", cardId, opts.ifMatch]);
      return { ok: true, status: 204, etag: '"empty-1"', error: "" };
    },
    async comparePronunciation(cardId, payload) {
      calls.push(["compare", cardId, payload]);
      return {
        ok: true,
        status: 200,
        data: {
          card_id: cardId,
          recording_status: payload.microphone_available ? "recorded" : "microphone_denied_fallback",
          matched_terms: ["deploy"],
          missing_terms: ["service"],
          extra_terms: [],
          intelligibility_focus: "Clear content words",
          pronunciation_notes: ["Pause between clauses"],
          workflow_steps: ["Listen", "Shadow", "Record or repeat aloud", "Compare and self-grade"],
          evaluation_disclaimer: "Audio is for self-review.",
        },
        error: "",
      };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorder: media.MediaRecorder,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: createMemoryStorage(),
    hashBlob: simpleHashBlob,
  });

  ctrl.openCard("10");
  await flushMicrotasks();
  assert.equal(ctrl.getState("10").savedState, "none");

  // Listen opt-in
  await ctrl.loadReferenceAudio("10");
  assert.ok(ctrl.getState("10").refAudioUrl);

  // Recording requires explicit consent
  assert.equal(await ctrl.startRecording("10"), false);
  ctrl.setRecordingConsent(true, "10");
  assert.equal(await ctrl.startRecording("10"), true);
  ctrl.stopRecording("10");
  await flushMicrotasks();

  assert.equal(ctrl.getState("10").savedState, "saved");
  assert.equal(ctrl.getState("10").displayedEtag, '"etag-1"');

  // Compare
  ctrl.setSpokenTranscript("deploy", "10");
  const cmp = await ctrl.compare("10");
  assert.equal(cmp.recording_status, "recorded");
  assert.deepEqual(cmp.matched_terms, ["deploy"]);

  // Delete
  await ctrl.deleteRecording("10");
  assert.equal(ctrl.getState("10").savedState, "none");
  assert.equal(ctrl.getState("10").compareResult, null);

  // Manual fallback
  ctrl.setManualFallback(true, "10");
  const fb = await ctrl.compare("10");
  assert.equal(fb.recording_status, "microphone_denied_fallback");
});

test("#136a: reopen preserves take A if take B is canceled before restore GET resolves; 503 offers retry/delete", async () => {
  const restoreDef = deferred();
  let getCount = 0;
  const media = createFakeMedia({ autoStop: false });
  const urls = createUrlTracker();
  const api = {
    async getPronunciationRecording() {
      getCount += 1;
      if (getCount === 1) return restoreDef.promise;
      return { ok: false, status: 503, blob: null, etag: null, error: "Service unavailable" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorder: media.MediaRecorder,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: createMemoryStorage(),
    hashBlob: simpleHashBlob,
  });

  ctrl.openCard("1");
  ctrl.setRecordingConsent(true, "1");
  await ctrl.startRecording("1");
  assert.equal(ctrl.getState("1").captureState, "recording");

  // Restore GET resolves with take A while take B is recording
  restoreDef.resolve({
    ok: true,
    status: 200,
    blob: new Blob(["take-A"], { type: "audio/webm" }),
    etag: '"etag-A"',
    error: "",
  });
  await flushMicrotasks();

  // Cancel take B -> take A must still be saved and playable!
  ctrl.cancelRecording("1");
  assert.equal(ctrl.getState("1").captureState, "idle");
  assert.equal(ctrl.getState("1").savedState, "saved");
  assert.equal(ctrl.getState("1").displayedEtag, '"etag-A"');
  assert.ok(ctrl.getState("1").savedAudioUrl);

  // Transient 503 on another card enters error state for retry/delete recovery
  ctrl.openCard("2");
  await flushMicrotasks();
  assert.equal(ctrl.getState("2").savedState, "error");
  assert.ok(ctrl.getState("2").restoreError);
});

test("#136b: auto mic-denied fallback during requesting_mic invalidates in-flight Compare", async () => {
  const micDef = deferred();
  const compareDef = deferred();
  const media = createFakeMedia();
  media.setGetUserMedia(() => micDef.promise);

  const api = {
    async getPronunciationRecording() {
      return { ok: false, status: 404, blob: null, etag: '"empty-0"', error: "" };
    },
    async comparePronunciation() {
      return compareDef.promise;
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorder: media.MediaRecorder,
    createObjectURL: createUrlTracker().createObjectURL,
    revokeObjectURL: createUrlTracker().revokeObjectURL,
    storage: createMemoryStorage(),
    hashBlob: simpleHashBlob,
  });

  ctrl.openCard("3");
  await flushMicrotasks();
  ctrl.setRecordingConsent(true, "3");

  // Start an in-flight Compare BEFORE requesting mic
  const cmpPromise = ctrl.compare("3");
  // Start recording -> requesting_mic
  const recPromise = ctrl.startRecording("3");
  assert.equal(ctrl.getState("3").captureState, "requesting_mic");
  // Compare is blocked while requesting_mic
  assert.equal(await ctrl.compare("3"), null);

  // Reject getUserMedia -> enters fallback and invalidates in-flight Compare
  const deniedErr = new Error("Permission denied");
  deniedErr.name = "NotAllowedError";
  micDef.reject(deniedErr);
  await recPromise;

  assert.equal(ctrl.getState("3").microphoneAvailable, false);
  compareDef.resolve({
    ok: true,
    status: 200,
    data: { recording_status: "recorded", matched_terms: ["stale"] },
    error: "",
  });
  await cmpPromise;
  assert.equal(ctrl.getState("3").compareResult, null);
});

test("#138: failed DELETE 503 while replacement POST is in flight and returns 201 keeps active take B", async () => {
  const postDef = deferred();
  const delDef = deferred();
  const media = createFakeMedia({ autoStop: true, chunks: [new Blob(["take-B"], { type: "audio/webm" })] });
  const urls = createUrlTracker();
  let serverClip = { blob: new Blob(["take-A"], { type: "audio/webm" }), etag: '"etag-A"' };

  const api = {
    async getPronunciationRecording() {
      return { ok: true, status: 200, blob: serverClip.blob, etag: serverClip.etag, error: "" };
    },
    async uploadPronunciationRecording() {
      return postDef.promise;
    },
    async deletePronunciationRecording() {
      return delDef.promise;
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorder: media.MediaRecorder,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: createMemoryStorage(),
    hashBlob: simpleHashBlob,
  });

  ctrl.openCard("4");
  await flushMicrotasks();
  assert.equal(ctrl.getState("4").displayedEtag, '"etag-A"');

  ctrl.setRecordingConsent(true, "4");
  await ctrl.startRecording("4");
  ctrl.stopRecording("4");
  await flushMicrotasks();
  assert.equal(ctrl.getState("4").captureState, "uploading");

  // Trigger overlapping DELETE while replacement POST is in flight
  const delPromise = ctrl.deleteRecording("4");
  delDef.resolve({ ok: false, status: 503, etag: null, error: "Temporary 503" });
  await delPromise;

  // Replacement POST succeeds with 201 -> UI reflects take B!
  serverClip = { blob: new Blob(["take-B"], { type: "audio/webm" }), etag: '"etag-B"' };
  postDef.resolve({ ok: true, status: 201, data: { card_id: "4" }, etag: '"etag-B"', error: "" });
  await flushMicrotasks();

  assert.equal(ctrl.getState("4").savedState, "saved");
  assert.equal(ctrl.getState("4").displayedEtag, '"etag-B"');
  assert.equal(ctrl.getState("4").serverClipHash, "hash:take-B");
});

test("#140: consent withdrawal between Stop and async recorder onstop prevents upload", async () => {
  const media = createFakeMedia({ autoStop: false, chunks: [new Blob(["secret"], { type: "audio/webm" })] });
  let postCount = 0;
  const api = {
    async getPronunciationRecording() {
      return { ok: false, status: 404, blob: null, etag: '"empty-0"', error: "" };
    },
    async uploadPronunciationRecording() {
      postCount += 1;
      return { ok: true, status: 201, etag: '"etag-bad"', error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorder: media.MediaRecorder,
    createObjectURL: createUrlTracker().createObjectURL,
    revokeObjectURL: createUrlTracker().revokeObjectURL,
    storage: createMemoryStorage(),
    hashBlob: simpleHashBlob,
  });

  ctrl.openCard("5");
  await flushMicrotasks();
  ctrl.setRecordingConsent(true, "5");
  await ctrl.startRecording("5");
  ctrl.stopRecording("5");
  assert.equal(ctrl.getState("5").captureState, "stopping");

  // Withdraw consent BEFORE async recorder.onstop fires
  ctrl.setRecordingConsent(false, "5");
  assert.equal(ctrl.getState("5").captureState, "idle");

  // Late async onstop fires
  media.recorders[0].emitStop();
  await flushMicrotasks();
  assert.equal(postCount, 0);
});

test("#142: AbortError withdrawn upload cleanup, delete during stopping, and stale cancel A vs B", async () => {
  const media = createFakeMedia({ autoStop: false, chunks: [new Blob(["take-B"], { type: "audio/webm" })] });
  const timers = createFakeTimers();
  const storage = createMemoryStorage();
  let serverClip = null;
  let deleteCalls = 0;

  const api = {
    async getPronunciationRecording() {
      if (!serverClip) return { ok: false, status: 404, blob: null, etag: '"empty-0"', error: "" };
      return { ok: true, status: 200, blob: serverClip.blob, etag: serverClip.etag, error: "" };
    },
    async uploadPronunciationRecording(_cardId, blob, opts) {
      // Simulate server committing even as client aborts with real AbortController
      return new Promise((resolve) => {
        opts.signal.addEventListener("abort", () => {
          serverClip = { blob, etag: '"etag-withdrawn-B"' };
          resolve({ ok: false, status: -1, aborted: true, etag: null, error: "Aborted" });
        });
      });
    },
    async deletePronunciationRecording(_cardId, opts) {
      deleteCalls += 1;
      if (deleteCalls === 1) {
        // First cleanup DELETE fails with 503
        return { ok: false, status: 503, etag: null, error: "503" };
      }
      if (serverClip && opts.ifMatch === serverClip.etag) {
        serverClip = null;
        return { ok: true, status: 204, etag: '"empty-1"', error: "" };
      }
      return { ok: false, status: 412, etag: null, error: "412" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorder: media.MediaRecorder,
    createObjectURL: createUrlTracker().createObjectURL,
    revokeObjectURL: createUrlTracker().revokeObjectURL,
    storage,
    hashBlob: simpleHashBlob,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });

  ctrl.openCard("6");
  await flushMicrotasks();
  ctrl.setRecordingConsent(true, "6");

  // #142c: Cancel take A, start take B, then A's late onstop fires -> B stays recording!
  await ctrl.startRecording("6");
  const recA = media.recorders[0];
  ctrl.cancelRecording("6");
  await ctrl.startRecording("6");
  const recB = media.recorders[1];
  assert.equal(ctrl.getState("6").captureState, "recording");
  recA.emitStop([new Blob(["take-A-stale"], { type: "audio/webm" })]);
  await flushMicrotasks();
  assert.equal(ctrl.getState("6").captureState, "recording");

  // Stop B and emit stop -> starts uploading -> withdraw consent triggers AbortController!
  ctrl.stopRecording("6");
  recB.emitStop([new Blob(["take-B"], { type: "audio/webm" })]);
  await flushMicrotasks();
  assert.equal(ctrl.getState("6").captureState, "uploading");

  ctrl.setRecordingConsent(false, "6");
  await flushMicrotasks();

  // First cleanup round finds withdrawn B on server, DELETE gets 503 -> never displayed as saved!
  await timers.runAll();
  await timers.runAll();
  assert.notEqual(ctrl.getState("6").savedState, "saved");

  // Retry succeeds with 204 -> serverClip cleaned up!
  await timers.runAll();
  assert.equal(serverClip, null);
  assert.equal(ctrl.getState("6").savedState, "none");

  // #142b: Deleting while capture is stopping aborts stopping capture so queued onstop never uploads
  ctrl.setRecordingConsent(true, "6");
  await ctrl.startRecording("6");
  const recC = media.recorders[2];
  ctrl.stopRecording("6");
  assert.equal(ctrl.getState("6").captureState, "stopping");
  await ctrl.deleteRecording("6");
  recC.emitStop([new Blob(["should-not-upload"], { type: "audio/webm" })]);
  await flushMicrotasks();
  assert.equal(serverClip, null);
});

test("#144: withdrawn-abort never deletes prior take A; Demo mode preserves cleanup_failed; failed 503 replacement preserves A", async () => {
  const media = createFakeMedia({ autoStop: true, chunks: [new Blob(["take-B"], { type: "audio/webm" })] });
  const timers = createFakeTimers();
  const storage = createMemoryStorage();
  const serverClipA = { blob: new Blob(["take-A"], { type: "audio/webm" }), etag: '"etag-A"' };
  let serverClip = serverClipA;
  const deleteIfMatches = [];

  const api = {
    async getPronunciationRecording() {
      return { ok: true, status: 200, blob: serverClip.blob, etag: serverClip.etag, error: "" };
    },
    async uploadPronunciationRecording(_cardId, _blob, opts) {
      return new Promise((resolve) => {
        opts.signal.addEventListener("abort", () => {
          resolve({ ok: false, status: -1, aborted: true, etag: null, error: "Aborted" });
        });
      });
    },
    async deletePronunciationRecording(_cardId, opts) {
      deleteIfMatches.push(opts.ifMatch);
      return { ok: false, status: 503, etag: null, error: "503" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorder: media.MediaRecorder,
    createObjectURL: createUrlTracker().createObjectURL,
    revokeObjectURL: createUrlTracker().revokeObjectURL,
    storage,
    hashBlob: simpleHashBlob,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    maxCleanupRetries: 1,
    requiredCleanChecks: 2,
  });

  ctrl.openCard("7");
  await flushMicrotasks();
  assert.equal(ctrl.getState("7").displayedEtag, '"etag-A"');

  // Start replacement upload B and withdraw consent (server still has A, not B)
  ctrl.setRecordingConsent(true, "7");
  await ctrl.startRecording("7");
  ctrl.stopRecording("7");
  await flushMicrotasks();
  ctrl.setRecordingConsent(false, "7");
  await flushMicrotasks();

  // Cleanup checks see take A (etag === baseEtag) -> NEVER delete A!
  await timers.runAll();
  await timers.runAll();
  assert.deepEqual(deleteIfMatches, []);
  assert.equal(ctrl.getState("7").savedState, "saved");
  assert.equal(ctrl.getState("7").displayedEtag, '"etag-A"');

  // Demo mode switch preserves withdrawn-cleanup markers in real state
  const markerStorage = createMemoryStorage();
  let getMode = "empty";
  const ctrl2 = createPronunciationController({
    api: {
      async getPronunciationRecording() {
        if (getMode === "empty") {
          return { ok: false, status: 404, blob: null, etag: '"empty-8"', error: "" };
        }
        if (getMode === "503") return { ok: false, status: 503, blob: null, etag: null, error: "503" };
        return {
          ok: true,
          status: 200,
          blob: new Blob(["withdrawn-X"], { type: "audio/webm" }),
          etag: '"etag-X"',
          error: "",
        };
      },
      async uploadPronunciationRecording(_c, _b, opts) {
        return new Promise((resolve) => {
          opts.signal.addEventListener("abort", () =>
            resolve({ ok: false, status: -1, aborted: true, etag: null, error: "Aborted" })
          );
        });
      },
      async deletePronunciationRecording() {
        return { ok: false, status: 503, etag: null, error: "503" };
      },
    },
    mediaDevices: createFakeMedia({ autoStop: true, chunks: [new Blob(["withdrawn-X"], { type: "audio/webm" })] }).mediaDevices,
    MediaRecorder: createFakeMedia({ autoStop: true, chunks: [new Blob(["withdrawn-X"], { type: "audio/webm" })] }).MediaRecorder,
    createObjectURL: createUrlTracker().createObjectURL,
    revokeObjectURL: createUrlTracker().revokeObjectURL,
    storage: markerStorage,
    hashBlob: simpleHashBlob,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    maxCleanupRetries: 0,
  });

  ctrl2.openCard("8");
  await flushMicrotasks();
  getMode = "503";
  ctrl2.setRecordingConsent(true, "8");
  await ctrl2.startRecording("8");
  ctrl2.stopRecording("8");
  await flushMicrotasks();
  ctrl2.setRecordingConsent(false, "8");
  await flushMicrotasks();
  await timers.runAll();
  assert.equal(ctrl2.getState("8", false).savedState, "cleanup_failed");

  // Switch to Demo mode and back -> withdrawn-X must NEVER be exposed as saved!
  ctrl2.setDemoMode(true);
  ctrl2.openCard("8", { isDemo: true });
  ctrl2.setDemoMode(false);
  getMode = "withdrawn";
  ctrl2.openCard("8", { isDemo: false });
  await flushMicrotasks();
  assert.notEqual(ctrl2.getState("8", false).savedState, "saved");
});

test("#146: cleanup GET 503 never blindly deletes A; DELETE invalidates in-flight hash; DELETE 204 clears A while POST pending", async () => {
  const hashDef = deferred();
  const postDef = deferred();
  const media = createFakeMedia({ autoStop: true, chunks: [new Blob(["take-B"], { type: "audio/webm" })] });
  const urls = createUrlTracker();
  let postCount = 0;
  let deleteCalls = 0;

  const ctrl = createPronunciationController({
    api: {
      async getPronunciationRecording() {
        return {
          ok: true,
          status: 200,
          blob: new Blob(["take-A"], { type: "audio/webm" }),
          etag: '"etag-A"',
          error: "",
        };
      },
      async uploadPronunciationRecording() {
        postCount += 1;
        return postDef.promise;
      },
      async deletePronunciationRecording() {
        deleteCalls += 1;
        return { ok: true, status: 204, etag: '"empty-1"', error: "" };
      },
    },
    mediaDevices: media.mediaDevices,
    MediaRecorder: media.MediaRecorder,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: createMemoryStorage(),
    hashBlob: async (blob) => {
      const txt = await blob.text();
      if (txt === "take-B") return hashDef.promise;
      return `hash:${txt}`;
    },
  });

  ctrl.openCard("9");
  await flushMicrotasks();
  assert.equal(ctrl.getState("9").savedState, "saved");

  // Start take B -> enters hashing -> DELETE runs before hash resolves -> B must NOT upload!
  ctrl.setRecordingConsent(true, "9");
  await ctrl.startRecording("9");
  ctrl.stopRecording("9");
  await flushMicrotasks();
  assert.equal(ctrl.getState("9").captureState, "hashing");

  await ctrl.deleteRecording("9");
  assert.equal(ctrl.getState("9").savedState, "none");
  assert.equal(ctrl.getState("9").savedAudioUrl, "");

  hashDef.resolve("hash:take-B");
  await flushMicrotasks();
  assert.equal(postCount, 0);
  assert.equal(deleteCalls, 1);
});

test("#148: watcher does not stop on final-check 503; auto-cleanup invalidates Compare; unchanged clip skips re-render", async () => {
  const timers = createFakeTimers();
  const urls = createUrlTracker();
  let onChangeCount = 0;
  let getStep = 0;
  let serverClip = { blob: new Blob(["take-A"], { type: "audio/webm" }), etag: '"etag-A"' };

  const ctrl = createPronunciationController({
    api: {
      async getPronunciationRecording() {
        getStep += 1;
        if (getStep === 1) {
          return { ok: true, status: 200, blob: serverClip.blob, etag: serverClip.etag, error: "" };
        }
        if (getStep === 2) {
          // Background poll finds identical clip -> must NOT revoke URL or call onChange!
          return { ok: true, status: 200, blob: new Blob(["take-A"], { type: "audio/webm" }), etag: '"etag-A"', error: "" };
        }
        if (getStep === 3) {
          return { ok: false, status: 404, blob: null, etag: '"empty-0"', error: "" };
        }
        if (getStep === 4) {
          // 503 on second/final initial check must NOT stop watcher!
          return { ok: false, status: 503, blob: null, etag: null, error: "503" };
        }
        if (getStep === 5) {
          // Late commit of withdrawn take B appears on check 5!
          return {
            ok: true,
            status: 200,
            blob: new Blob(["take-B"], { type: "audio/webm" }),
            etag: '"etag-B"',
            error: "",
          };
        }
        return { ok: false, status: 404, blob: null, etag: '"empty-2"', error: "" };
      },
      async uploadPronunciationRecording(_c, _b, opts) {
        return new Promise((resolve) => {
          opts.signal.addEventListener("abort", () =>
            resolve({ ok: false, status: -1, aborted: true, etag: null, error: "Aborted" })
          );
        });
      },
      async deletePronunciationRecording(_c, opts) {
        if (opts.ifMatch === '"etag-B"') {
          serverClip = null;
          return { ok: true, status: 204, etag: '"empty-2"', error: "" };
        }
        return { ok: false, status: 412, etag: null, error: "412" };
      },
      async comparePronunciation() {
        return { ok: true, status: 200, data: { recording_status: "recorded" }, error: "" };
      },
    },
    mediaDevices: createFakeMedia({ autoStop: true, chunks: [new Blob(["take-B"], { type: "audio/webm" })] }).mediaDevices,
    MediaRecorder: createFakeMedia({ autoStop: true, chunks: [new Blob(["take-B"], { type: "audio/webm" })] }).MediaRecorder,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: createMemoryStorage(),
    hashBlob: simpleHashBlob,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    onChange: () => {
      onChangeCount += 1;
    },
    requiredCleanChecks: 2,
  });

  ctrl.openCard("11");
  await flushMicrotasks();
  assert.equal(ctrl.getState("11").savedState, "saved");
  const initialUrl = ctrl.getState("11").savedAudioUrl;
  const changesBeforePoll = onChangeCount;
  const revokesBeforePoll = urls.revoked.length;

  // Background reconcile (getStep 2) returns identical hash + etag -> zero re-renders & zero URL revoke!
  ctrl.reconcileOnPageShow();
  await flushMicrotasks();
  assert.equal(onChangeCount, changesBeforePoll);
  assert.equal(urls.revoked.length, revokesBeforePoll);
  assert.equal(ctrl.getState("11").savedAudioUrl, initialUrl);

  // Run Compare in recorded mode
  await ctrl.compare("11");
  assert.equal(ctrl.getState("11").compareResult.recording_status, "recorded");

  // Trigger withdrawn upload B; checks: 404 (step 3) -> 503 (step 4, must NOT stop!) -> 200 take B (step 5) -> DELETE 204
  ctrl.setRecordingConsent(true, "11");
  await ctrl.startRecording("11");
  ctrl.stopRecording("11");
  await flushMicrotasks();
  ctrl.setRecordingConsent(false, "11");
  await flushMicrotasks();

  await timers.runAll(); // step 3: 404
  await timers.runAll(); // step 4: 503 -> keeps timer!
  assert.ok(timers.size > 0);
  await timers.runAll(); // step 5: sees take B -> schedules Phase 1 DELETE
  await timers.runAll(); // Phase 1 DELETE 204 -> cleans up B & invalidates recorded Compare!

  assert.equal(serverClip, null);
  assert.equal(ctrl.getState("11").compareResult, null);
});

test("#150: upload stays tracked across conflict-retry GET; withdrawal aborts retry even if consent regranted", async () => {
  const conflictGetDef = deferred();
  let postCount = 0;
  const media = createFakeMedia({ autoStop: true, chunks: [new Blob(["take-B"], { type: "audio/webm" })] });

  const ctrl = createPronunciationController({
    api: {
      async getPronunciationRecording() {
        if (postCount === 0) {
          return {
            ok: true,
            status: 200,
            blob: new Blob(["take-A"], { type: "audio/webm" }),
            etag: '"etag-A"',
            error: "",
          };
        }
        return conflictGetDef.promise;
      },
      async uploadPronunciationRecording() {
        postCount += 1;
        return { ok: false, status: 412, etag: null, error: "412" };
      },
      async deletePronunciationRecording() {
        return { ok: true, status: 204, etag: '"empty-1"', error: "" };
      },
    },
    mediaDevices: media.mediaDevices,
    MediaRecorder: media.MediaRecorder,
    createObjectURL: createUrlTracker().createObjectURL,
    revokeObjectURL: createUrlTracker().revokeObjectURL,
    storage: createMemoryStorage(),
    hashBlob: simpleHashBlob,
  });

  ctrl.openCard("12");
  await flushMicrotasks();
  ctrl.setRecordingConsent(true, "12");
  await ctrl.startRecording("12");
  ctrl.stopRecording("12");
  await flushMicrotasks();
  assert.equal(postCount, 1);

  // Withdraw consent DURING conflict-retry GET, then regrant consent
  ctrl.setRecordingConsent(false, "12");
  ctrl.setRecordingConsent(true, "12");

  conflictGetDef.resolve({
    ok: true,
    status: 200,
    blob: new Blob(["take-A"], { type: "audio/webm" }),
    etag: '"etag-A-refreshed"',
    error: "",
  });
  await flushMicrotasks();

  // Must NEVER send a second POST for the withdrawn take!
  assert.equal(postCount, 1);
  assert.equal(ctrl.getState("12").consentedEtags.has('"etag-A-refreshed"'), false);
});

test("#152 & #154: 412 never adopts empty ETag after delete or unseen clip ETag; status 0 keeps withdrawal marker; fresh tab cleans up", async () => {
  const sharedStorage = createMemoryStorage();
  const timers = createFakeTimers();

  // Scenario 1 (#152c): POST gets 412 after another tab deleted the recording -> must NOT retry!
  let postCount1 = 0;
  const ctrl1 = createPronunciationController({
    api: {
      async getPronunciationRecording() {
        if (postCount1 === 0) {
          return { ok: true, status: 200, blob: new Blob(["take-A"], { type: "audio/webm" }), etag: '"etag-A"', error: "" };
        }
        return { ok: false, status: 404, blob: null, etag: '"empty-after-delete"', error: "" };
      },
      async uploadPronunciationRecording() {
        postCount1 += 1;
        return { ok: false, status: 412, etag: null, error: "412" };
      },
    },
    mediaDevices: createFakeMedia({ autoStop: true, chunks: [new Blob(["take-B"], { type: "audio/webm" })] }).mediaDevices,
    MediaRecorder: createFakeMedia({ autoStop: true, chunks: [new Blob(["take-B"], { type: "audio/webm" })] }).MediaRecorder,
    createObjectURL: createUrlTracker().createObjectURL,
    revokeObjectURL: createUrlTracker().revokeObjectURL,
    storage: sharedStorage,
    hashBlob: simpleHashBlob,
  });

  ctrl1.openCard("13");
  await flushMicrotasks();
  ctrl1.setRecordingConsent(true, "13");
  await ctrl1.startRecording("13");
  ctrl1.stopRecording("13");
  await flushMicrotasks();
  assert.equal(postCount1, 1);
  assert.equal(ctrl1.getState("13").savedState, "none");

  // Scenario 2 (#154a): POST gets 412 when another tab saved unseen clip C (even when tab started empty) -> must NOT overwrite C!
  let postCount2 = 0;
  const ctrl2 = createPronunciationController({
    api: {
      async getPronunciationRecording() {
        if (postCount2 === 0) {
          return { ok: false, status: 404, blob: null, etag: '"empty-0"', error: "" };
        }
        return { ok: true, status: 200, blob: new Blob(["unseen-C"], { type: "audio/webm" }), etag: '"etag-C"', error: "" };
      },
      async uploadPronunciationRecording() {
        postCount2 += 1;
        return { ok: false, status: 412, etag: null, error: "412" };
      },
    },
    mediaDevices: createFakeMedia({ autoStop: true, chunks: [new Blob(["take-B"], { type: "audio/webm" })] }).mediaDevices,
    MediaRecorder: createFakeMedia({ autoStop: true, chunks: [new Blob(["take-B"], { type: "audio/webm" })] }).MediaRecorder,
    createObjectURL: createUrlTracker().createObjectURL,
    revokeObjectURL: createUrlTracker().revokeObjectURL,
    storage: sharedStorage,
    hashBlob: simpleHashBlob,
  });

  ctrl2.openCard("14");
  await flushMicrotasks();
  ctrl2.setRecordingConsent(true, "14");
  await ctrl2.startRecording("14");
  ctrl2.stopRecording("14");
  await flushMicrotasks();
  assert.equal(postCount2, 1);
  assert.equal(ctrl2.getState("14").displayedEtag, '"etag-C"');

  // Scenario 3 (#154b + #152b): Network error status 0 on withdrawn upload persists marker; fresh Tab B refuses to expose & deletes it!
  const netDef = deferred();
  const ctrlTabA = createPronunciationController({
    api: {
      async getPronunciationRecording() {
        return { ok: false, status: 404, blob: null, etag: '"empty-0"', error: "" };
      },
      async uploadPronunciationRecording() {
        return netDef.promise;
      },
      async deletePronunciationRecording() {
        return { ok: false, status: 503, etag: null, error: "503" };
      },
    },
    mediaDevices: createFakeMedia({ autoStop: true, chunks: [new Blob(["withdrawn-net0"], { type: "audio/webm" })] }).mediaDevices,
    MediaRecorder: createFakeMedia({ autoStop: true, chunks: [new Blob(["withdrawn-net0"], { type: "audio/webm" })] }).MediaRecorder,
    createObjectURL: createUrlTracker().createObjectURL,
    revokeObjectURL: createUrlTracker().revokeObjectURL,
    storage: sharedStorage,
    hashBlob: simpleHashBlob,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });

  ctrlTabA.openCard("15");
  await flushMicrotasks();
  ctrlTabA.setRecordingConsent(true, "15");
  await ctrlTabA.startRecording("15");
  ctrlTabA.stopRecording("15");
  await flushMicrotasks();
  ctrlTabA.setRecordingConsent(false, "15");
  netDef.resolve({ ok: false, status: 0, etag: null, error: "Network error" });
  await flushMicrotasks();
  assert.equal(ctrlTabA._getWithdrawnMarkers("15").length, 1);

  // Fresh Tab B opens card 15 while server actually committed withdrawn-net0
  let tabBDeletedEtag = null;
  let tabBServerClip = { blob: new Blob(["withdrawn-net0"], { type: "audio/webm" }), etag: '"etag-net0"' };
  const ctrlTabB = createPronunciationController({
    api: {
      async getPronunciationRecording() {
        if (!tabBServerClip) return { ok: false, status: 404, blob: null, etag: '"empty-2"', error: "" };
        return { ok: true, status: 200, blob: tabBServerClip.blob, etag: tabBServerClip.etag, error: "" };
      },
      async deletePronunciationRecording(_c, opts) {
        tabBDeletedEtag = opts.ifMatch;
        tabBServerClip = null;
        return { ok: true, status: 204, etag: '"empty-2"', error: "" };
      },
    },
    mediaDevices: createFakeMedia().mediaDevices,
    MediaRecorder: createFakeMedia().MediaRecorder,
    createObjectURL: createUrlTracker().createObjectURL,
    revokeObjectURL: createUrlTracker().revokeObjectURL,
    storage: sharedStorage,
    hashBlob: simpleHashBlob,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });

  ctrlTabB.openCard("15");
  await flushMicrotasks();
  assert.notEqual(ctrlTabB.getState("15").savedState, "saved");
  await timers.runAll();
  await timers.runAll();
  assert.equal(tabBDeletedEtag, '"etag-net0"');
  assert.equal(tabBServerClip, null);
});

test("#156: 412 compares captureBase not pageshow clip; stale cleanup GET reschedules; cross-tab restore guards deleted clip", async () => {
  const sharedStorage = createMemoryStorage();
  const timers = createFakeTimers();

  // #156a: POST starts from empty captureBase; while POST pending, pageshow loads unseen clip C; POST gets 412 -> must NOT adopt C's ETag!
  const postDef = deferred();
  let postCount = 0;
  let serverClip = null;
  const ctrl = createPronunciationController({
    api: {
      async getPronunciationRecording() {
        if (!serverClip) return { ok: false, status: 404, blob: null, etag: '"empty-0"', error: "" };
        return { ok: true, status: 200, blob: serverClip.blob, etag: serverClip.etag, error: "" };
      },
      async uploadPronunciationRecording() {
        postCount += 1;
        return postDef.promise;
      },
    },
    mediaDevices: createFakeMedia({ autoStop: true, chunks: [new Blob(["take-B"], { type: "audio/webm" })] }).mediaDevices,
    MediaRecorder: createFakeMedia({ autoStop: true, chunks: [new Blob(["take-B"], { type: "audio/webm" })] }).MediaRecorder,
    createObjectURL: createUrlTracker().createObjectURL,
    revokeObjectURL: createUrlTracker().revokeObjectURL,
    storage: sharedStorage,
    hashBlob: simpleHashBlob,
  });

  ctrl.openCard("16");
  await flushMicrotasks();
  ctrl.setRecordingConsent(true, "16");
  await ctrl.startRecording("16");
  ctrl.stopRecording("16");
  await flushMicrotasks();
  assert.equal(postCount, 1);

  // Another tab saves C and pageshow reconciles C while POST is still pending
  serverClip = { blob: new Blob(["unseen-C"], { type: "audio/webm" }), etag: '"etag-C"' };
  ctrl.reconcileOnPageShow();
  await flushMicrotasks();
  assert.equal(ctrl.getState("16").displayedEtag, '"etag-C"');

  // Pending POST receives 412 -> compares against captureBase ("none"), NOT pageshow's C -> NO retry!
  postDef.resolve({ ok: false, status: 412, etag: null, error: "412" });
  await flushMicrotasks();
  assert.equal(postCount, 1);

  // #156b: Stale cleanup GET early return after DELETE 204 still reschedules pending withdrawal cleanup
  const cleanupGetDef = deferred();
  let getCalls17 = 0;
  const ctrl17 = createPronunciationController({
    api: {
      async getPronunciationRecording() {
        getCalls17 += 1;
        if (getCalls17 === 1) return { ok: false, status: 404, blob: null, etag: '"empty-0"', error: "" };
        if (getCalls17 === 2) return cleanupGetDef.promise;
        return { ok: false, status: 404, blob: null, etag: '"empty-2"', error: "" };
      },
      async uploadPronunciationRecording(_c, _b, opts) {
        return new Promise((resolve) => {
          opts.signal.addEventListener("abort", () =>
            resolve({ ok: false, status: -1, aborted: true, etag: null, error: "Aborted" })
          );
        });
      },
      async deletePronunciationRecording() {
        return { ok: true, status: 204, etag: '"empty-1"', error: "" };
      },
    },
    mediaDevices: createFakeMedia({ autoStop: true, chunks: [new Blob(["w-17"], { type: "audio/webm" })] }).mediaDevices,
    MediaRecorder: createFakeMedia({ autoStop: true, chunks: [new Blob(["w-17"], { type: "audio/webm" })] }).MediaRecorder,
    createObjectURL: createUrlTracker().createObjectURL,
    revokeObjectURL: createUrlTracker().revokeObjectURL,
    storage: sharedStorage,
    hashBlob: simpleHashBlob,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });

  ctrl17.openCard("17");
  await flushMicrotasks();
  ctrl17.setRecordingConsent(true, "17");
  await ctrl17.startRecording("17");
  ctrl17.stopRecording("17");
  await flushMicrotasks();
  ctrl17.setRecordingConsent(false, "17");
  await flushMicrotasks();
  // Start cleanup GET (getCalls17 === 2)
  const runPromise = timers.runAll();
  // Concurrent DELETE 204 bumps mutationSeq while cleanup GET is in flight
  await ctrl17.deleteRecording("17");
  cleanupGetDef.resolve({ ok: false, status: 404, blob: null, etag: '"empty-0"', error: "" });
  await runPromise;
  // Must reschedule rather than dropping all timers!
  assert.ok(timers.size > 0);

  // #156c: Cross-tab restore GET + async hash guards against pre-delete response after Tab A deleted clip
  const tabBHashDef = deferred();
  const tabBUrls = createUrlTracker();
  let tabBGetCalls = 0;

  const ctrlA18 = createPronunciationController({
    api: {
      async getPronunciationRecording() {
        return { ok: true, status: 200, blob: new Blob(["clip-18"], { type: "audio/webm" }), etag: '"etag-18"', error: "" };
      },
      async deletePronunciationRecording() {
        return { ok: true, status: 204, etag: '"empty-18"', error: "" };
      },
    },
    mediaDevices: createFakeMedia().mediaDevices,
    MediaRecorder: createFakeMedia().MediaRecorder,
    createObjectURL: createUrlTracker().createObjectURL,
    revokeObjectURL: createUrlTracker().revokeObjectURL,
    storage: sharedStorage,
    hashBlob: simpleHashBlob,
  });

  const ctrlB18 = createPronunciationController({
    api: {
      async getPronunciationRecording() {
        tabBGetCalls += 1;
        if (tabBGetCalls === 1) {
          // Stale pre-delete 200 response
          return { ok: true, status: 200, blob: new Blob(["clip-18"], { type: "audio/webm" }), etag: '"etag-18"', error: "" };
        }
        return { ok: false, status: 404, blob: null, etag: '"empty-18"', error: "" };
      },
    },
    mediaDevices: createFakeMedia().mediaDevices,
    MediaRecorder: createFakeMedia().MediaRecorder,
    createObjectURL: tabBUrls.createObjectURL,
    revokeObjectURL: tabBUrls.revokeObjectURL,
    storage: sharedStorage,
    hashBlob: () => tabBHashDef.promise,
  });

  ctrlA18.openCard("18");
  ctrlB18.openCard("18");
  await flushMicrotasks();

  // Tab A deletes clip-18 while Tab B is still hashing its pre-delete GET response
  await ctrlA18.deleteRecording("18");
  tabBHashDef.resolve("hash:clip-18");
  await flushMicrotasks();

  // Tab B must NEVER create a playable URL for the deleted clip and must settle to "none"!
  assert.equal(tabBUrls.created.length, 0);
  assert.equal(ctrlB18.getState("18").savedState, "none");
});

test("Sol R1 #1 (#154): never sends unconditional POST while initial restore GET is pending", async () => {
  // Case A: Another tab saved unseen clip C while initial restore GET is pending -> abort with conflict, 0 POSTs.
  const initialGetDef = deferred();
  let getCallsA = 0;
  const postIfMatchesA = [];
  const mediaA = createFakeMedia({ autoStop: true, chunks: [new Blob(["take-local"], { type: "audio/webm" })] });
  const urlsA = createUrlTracker();

  const ctrlA = createPronunciationController({
    api: {
      async getPronunciationRecording() {
        getCallsA += 1;
        if (getCallsA === 1) return initialGetDef.promise;
        return {
          ok: true,
          status: 200,
          blob: new Blob(["unseen-C"], { type: "audio/webm" }),
          etag: '"etag-C"',
          error: "",
        };
      },
      async uploadPronunciationRecording(_c, _b, opts) {
        postIfMatchesA.push(opts.ifMatch);
        return { ok: true, status: 201, etag: '"etag-overwrite"', error: "" };
      },
    },
    mediaDevices: mediaA.mediaDevices,
    MediaRecorder: mediaA.MediaRecorder,
    createObjectURL: urlsA.createObjectURL,
    revokeObjectURL: urlsA.revokeObjectURL,
    storage: createMemoryStorage(),
    hashBlob: simpleHashBlob,
  });

  ctrlA.openCard("101");
  assert.equal(ctrlA.getState("101").savedState, "loading");
  ctrlA.setRecordingConsent(true, "101");
  await ctrlA.startRecording("101");
  ctrlA.stopRecording("101");
  await flushMicrotasks();

  assert.equal(postIfMatchesA.length, 0);
  assert.equal(ctrlA.getState("101").savedState, "saved");
  assert.equal(ctrlA.getState("101").displayedEtag, '"etag-C"');
  assert.ok(ctrlA.getState("101").captureError);
  initialGetDef.resolve({ ok: false, status: 404, blob: null, etag: '"empty-0"', error: "" });
  await flushMicrotasks();

  // Case B: Server is empty -> pre-upload GET obtains empty ETag and sends conditional POST with If-Match.
  const initialGetDefB = deferred();
  let getCallsB = 0;
  const postIfMatchesB = [];
  const mediaB = createFakeMedia({ autoStop: true, chunks: [new Blob(["take-empty-base"], { type: "audio/webm" })] });

  const ctrlB = createPronunciationController({
    api: {
      async getPronunciationRecording() {
        getCallsB += 1;
        if (getCallsB === 1) return initialGetDefB.promise;
        return { ok: false, status: 404, blob: null, etag: '"empty-authoritative"', error: "" };
      },
      async uploadPronunciationRecording(_c, _b, opts) {
        postIfMatchesB.push(opts.ifMatch);
        return { ok: true, status: 201, etag: '"etag-new"', error: "" };
      },
    },
    mediaDevices: mediaB.mediaDevices,
    MediaRecorder: mediaB.MediaRecorder,
    createObjectURL: createUrlTracker().createObjectURL,
    revokeObjectURL: createUrlTracker().revokeObjectURL,
    storage: createMemoryStorage(),
    hashBlob: simpleHashBlob,
  });

  ctrlB.openCard("102");
  ctrlB.setRecordingConsent(true, "102");
  await ctrlB.startRecording("102");
  ctrlB.stopRecording("102");
  await flushMicrotasks();

  assert.deepEqual(postIfMatchesB, ['"empty-authoritative"']);
  assert.equal(ctrlB.getState("102").savedState, "saved");
  assert.equal(ctrlB.getState("102").displayedEtag, '"etag-new"');
  initialGetDefB.resolve({ ok: false, status: 404, blob: null, etag: '"empty-0"', error: "" });
  await flushMicrotasks();
});

test("Sol R1 #2 (#152): withdrawn audio stays blocked and is deleted on fresh tab after 2 404s + late commit", async () => {
  const sharedStorage = createMemoryStorage();
  const timersA = createFakeTimers();
  const timersB = createFakeTimers();
  let serverClip = null;

  const ctrlA = createPronunciationController({
    api: {
      async getPronunciationRecording() {
        if (!serverClip) return { ok: false, status: 404, blob: null, etag: '"empty-0"', error: "" };
        return { ok: true, status: 200, blob: serverClip.blob, etag: serverClip.etag, error: "" };
      },
      async uploadPronunciationRecording(_c, _b, opts) {
        return new Promise((resolve) => {
          opts.signal.addEventListener("abort", () =>
            resolve({ ok: false, status: -1, aborted: true, etag: null, error: "Aborted" })
          );
        });
      },
      async deletePronunciationRecording() {
        return { ok: true, status: 204, etag: '"empty-1"', error: "" };
      },
    },
    mediaDevices: createFakeMedia({ autoStop: true, chunks: [new Blob(["withdrawn-late"], { type: "audio/webm" })] }).mediaDevices,
    MediaRecorder: createFakeMedia({ autoStop: true, chunks: [new Blob(["withdrawn-late"], { type: "audio/webm" })] }).MediaRecorder,
    createObjectURL: createUrlTracker().createObjectURL,
    revokeObjectURL: createUrlTracker().revokeObjectURL,
    storage: sharedStorage,
    hashBlob: simpleHashBlob,
    setTimeout: timersA.setTimeout,
    clearTimeout: timersA.clearTimeout,
    requiredCleanChecks: 2,
  });

  ctrlA.openCard("103");
  await flushMicrotasks();
  ctrlA.setRecordingConsent(true, "103");
  await ctrlA.startRecording("103");
  ctrlA.stopRecording("103");
  await flushMicrotasks();

  // Withdraw consent -> AbortError
  ctrlA.setRecordingConsent(false, "103");
  await flushMicrotasks();

  // 2 cleanup GETs return 404 BEFORE the late upload commits on the server
  await timersA.runAll();
  await timersA.runAll();
  assert.equal(ctrlA._getWithdrawnMarkers("103").length, 0);
  assert.equal(ctrlA._getSharedCardEntry("103").withdrawnArchive.length, 1);

  // Now the late upload commits on the server!
  serverClip = {
    blob: new Blob(["withdrawn-late"], { type: "audio/webm" }),
    etag: '"etag-late-withdrawn"',
  };

  // Fresh Tab B opens card 103 -> must NOT expose playable URL and MUST delete withdrawn take!
  const tabBUrls = createUrlTracker();
  const tabBDeletes = [];
  const ctrlB = createPronunciationController({
    api: {
      async getPronunciationRecording() {
        if (!serverClip) return { ok: false, status: 404, blob: null, etag: '"empty-2"', error: "" };
        return { ok: true, status: 200, blob: serverClip.blob, etag: serverClip.etag, error: "" };
      },
      async deletePronunciationRecording(_c, opts) {
        tabBDeletes.push(opts.ifMatch);
        serverClip = null;
        return { ok: true, status: 204, etag: '"empty-2"', error: "" };
      },
    },
    mediaDevices: createFakeMedia().mediaDevices,
    MediaRecorder: createFakeMedia().MediaRecorder,
    createObjectURL: tabBUrls.createObjectURL,
    revokeObjectURL: tabBUrls.revokeObjectURL,
    storage: sharedStorage,
    hashBlob: simpleHashBlob,
    setTimeout: timersB.setTimeout,
    clearTimeout: timersB.clearTimeout,
  });

  ctrlB.openCard("103");
  await flushMicrotasks();
  assert.equal(tabBUrls.created.length, 0);
  assert.equal(ctrlB.getState("103").savedState, "cleanup_pending");

  await timersB.runAll();
  assert.deepEqual(tabBDeletes, ['"etag-late-withdrawn"']);
  assert.equal(serverClip, null);
  assert.equal(tabBUrls.created.length, 0);
  assert.equal(ctrlB.getState("103").savedState, "none");
});

test("Sol R1 #3 (#148): delayed cleanup 204 reconciles and displays newer saved take C from another tab", async () => {
  const timers = createFakeTimers();
  const delDef = deferred();
  const urls = createUrlTracker();
  let serverClip = null;

  const ctrl = createPronunciationController({
    api: {
      async getPronunciationRecording() {
        if (!serverClip) return { ok: false, status: 404, blob: null, etag: '"empty-0"', error: "" };
        return { ok: true, status: 200, blob: serverClip.blob, etag: serverClip.etag, error: "" };
      },
      async uploadPronunciationRecording(_c, blob, opts) {
        return new Promise((resolve) => {
          opts.signal.addEventListener("abort", () => {
            serverClip = { blob, etag: '"etag-B"' };
            resolve({ ok: false, status: -1, aborted: true, etag: null, error: "Aborted" });
          });
        });
      },
      async deletePronunciationRecording() {
        return delDef.promise;
      },
    },
    mediaDevices: createFakeMedia({ autoStop: true, chunks: [new Blob(["take-B"], { type: "audio/webm" })] }).mediaDevices,
    MediaRecorder: createFakeMedia({ autoStop: true, chunks: [new Blob(["take-B"], { type: "audio/webm" })] }).MediaRecorder,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    storage: createMemoryStorage(),
    hashBlob: simpleHashBlob,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });

  ctrl.openCard("104");
  await flushMicrotasks();
  ctrl.setRecordingConsent(true, "104");
  await ctrl.startRecording("104");
  ctrl.stopRecording("104");
  await flushMicrotasks();

  // Withdraw take B -> cleanup GET finds B -> schedules Phase 1 DELETE
  ctrl.setRecordingConsent(false, "104");
  await flushMicrotasks();
  await timers.runAll(); // Phase 2 GET finds B
  const deleteRun = timers.runAll(); // Phase 1 DELETE in flight (delDef)

  // Another tab saves newer take C before B's delayed 204 arrives!
  serverClip = { blob: new Blob(["take-C"], { type: "audio/webm" }), etag: '"etag-C"' };
  delDef.resolve({ ok: true, status: 204, etag: '"empty-after-B"', error: "" });
  await deleteRun;
  await flushMicrotasks();

  // Tab 1 must reconcile and display take C with playback URL & displayedEtag (enabling Delete)!
  assert.equal(ctrl.getState("104").savedState, "saved");
  assert.equal(ctrl.getState("104").displayedEtag, '"etag-C"');
  assert.ok(ctrl.getState("104").savedAudioUrl);
});

test("Sol R1 #4: rejected 412 upload after consent withdrawal exits cleanup_pending and re-enables recording", async () => {
  const postDef = deferred();
  const timers = createFakeTimers();
  const media = createFakeMedia({ autoStop: true, chunks: [new Blob(["take-B"], { type: "audio/webm" })] });

  const ctrl = createPronunciationController({
    api: {
      async getPronunciationRecording() {
        return { ok: false, status: 404, blob: null, etag: '"empty-0"', error: "" };
      },
      async uploadPronunciationRecording() {
        return postDef.promise;
      },
    },
    mediaDevices: media.mediaDevices,
    MediaRecorder: media.MediaRecorder,
    createObjectURL: createUrlTracker().createObjectURL,
    revokeObjectURL: createUrlTracker().revokeObjectURL,
    storage: createMemoryStorage(),
    hashBlob: simpleHashBlob,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });

  ctrl.openCard("105");
  await flushMicrotasks();
  assert.equal(ctrl.getState("105").savedState, "none");

  ctrl.setRecordingConsent(true, "105");
  await ctrl.startRecording("105");
  ctrl.stopRecording("105");
  await flushMicrotasks();

  // Withdraw consent right before the in-flight upload settles with 412
  ctrl.setRecordingConsent(false, "105");
  assert.equal(ctrl.getState("105").savedState, "cleanup_pending");

  postDef.resolve({ ok: false, status: 412, etag: null, error: "Precondition failed" });
  await flushMicrotasks();

  assert.equal(ctrl._getWithdrawnMarkers("105").length, 0);
  assert.equal(timers.size, 0);
  assert.equal(ctrl.getState("105").savedState, "none");

  // Regranting consent allows starting a new recording immediately
  ctrl.setRecordingConsent(true, "105");
  assert.equal(await ctrl.startRecording("105"), true);
});

test("Sol R1 #5: MediaRecorder.start() or constructor failure stops mic tracks and enters fallback cleanly", async () => {
  const tracks = [];
  const mediaDevices = {
    async getUserMedia() {
      const track = { stopped: false, stop() { this.stopped = true; } };
      tracks.push(track);
      return { tracks: [track], getTracks: () => [track] };
    },
  };

  class ThrowingStartRecorder {
    static isTypeSupported() {
      return true;
    }
    constructor(stream) {
      this.stream = stream;
      this.state = "inactive";
    }
    start() {
      const err = new Error("Unsupported format");
      err.name = "NotSupportedError";
      throw err;
    }
  }

  const ctrl = createPronunciationController({
    api: {
      async getPronunciationRecording() {
        return { ok: false, status: 404, blob: null, etag: '"empty-0"', error: "" };
      },
    },
    mediaDevices,
    MediaRecorder: ThrowingStartRecorder,
    createObjectURL: createUrlTracker().createObjectURL,
    revokeObjectURL: createUrlTracker().revokeObjectURL,
    storage: createMemoryStorage(),
    hashBlob: simpleHashBlob,
  });

  ctrl.openCard("106");
  await flushMicrotasks();
  ctrl.setRecordingConsent(true, "106");

  const started = await ctrl.startRecording("106");
  assert.equal(started, false);
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].stopped, true);
  assert.equal(ctrl.getState("106").captureState, "idle");
  assert.equal(ctrl.getState("106").activeCapture, null);
  assert.equal(ctrl.getState("106").microphoneAvailable, false);
  assert.ok(ctrl.getState("106").micFallbackReason);

  // Also verify constructor failure stops mic tracks and enters fallback
  class ThrowingCtorRecorder {
    static isTypeSupported() {
      return true;
    }
    constructor() {
      throw new Error("Constructor failed");
    }
  }

  const ctrl2 = createPronunciationController({
    api: {
      async getPronunciationRecording() {
        return { ok: false, status: 404, blob: null, etag: '"empty-0"', error: "" };
      },
    },
    mediaDevices,
    MediaRecorder: ThrowingCtorRecorder,
    createObjectURL: createUrlTracker().createObjectURL,
    revokeObjectURL: createUrlTracker().revokeObjectURL,
    storage: createMemoryStorage(),
    hashBlob: simpleHashBlob,
  });

  ctrl2.openCard("107");
  await flushMicrotasks();
  ctrl2.setRecordingConsent(true, "107");

  const started2 = await ctrl2.startRecording("107");
  assert.equal(started2, false);
  assert.equal(tracks.length, 2);
  assert.equal(tracks[1].stopped, true);
  assert.equal(ctrl2.getState("107").captureState, "idle");
  assert.equal(ctrl2.getState("107").microphoneAvailable, false);
});
