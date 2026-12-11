import test from "node:test";
import assert from "node:assert/strict";

import { api } from "../app/static/ui/api.js";
import {
  createPronunciationController,
  hashBlob,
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

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _map: map,
  };
}

function makeUrlTracker() {
  let seq = 0;
  const active = new Set();
  const created = [];
  const revoked = [];
  return {
    createObjectURL() {
      seq += 1;
      const url = `blob:test-${seq}`;
      active.add(url);
      created.push(url);
      return url;
    },
    revokeObjectURL(url) {
      active.delete(url);
      revoked.push(url);
    },
    active,
    created,
    revoked,
  };
}

function makeFakeTimers() {
  let nextId = 1;
  const timers = new Map();
  return {
    setTimeoutFn(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeoutFn(id) {
      timers.delete(id);
    },
    pendingCount() {
      return timers.size;
    },
    async flushNext() {
      const first = timers.entries().next();
      if (first.done) return false;
      const [id, entry] = first.value;
      timers.delete(id);
      await entry.fn();
      return true;
    },
  };
}

function makeFakeMedia({ payload = "audio-take-1", autoStop = true } = {}) {
  const recorders = [];
  let nextPayload = payload;
  let denyError = null;

  class FakeMediaRecorder {
    constructor(stream, opts = {}) {
      this.stream = stream;
      this.mimeType = opts.mimeType || "audio/webm";
      this.state = "inactive";
      this.ondataavailable = null;
      this.onstop = null;
      this.onerror = null;
      this._payload = nextPayload;
      recorders.push(this);
    }
    static isTypeSupported(t) {
      return t === "audio/webm";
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
    emitStop() {
      const blob = new Blob([this._payload], { type: this.mimeType });
      this.ondataavailable?.({ data: blob });
      this.onstop?.();
    }
  }

  const mediaDevices = {
    async getUserMedia() {
      if (denyError) throw denyError;
      return {
        getTracks() {
          return [{ stop() {} }];
        },
      };
    },
  };

  return {
    mediaDevices,
    MediaRecorder: FakeMediaRecorder,
    recorders,
    setPayload(p) {
      nextPayload = p;
    },
    setDenyError(err) {
      denyError = err;
    },
  };
}

function makeStubApi(overrides = {}) {
  return {
    pronunciationAudio: async () => ({
      ok: true,
      status: 200,
      blob: new Blob(["ref-mp3"], { type: "audio/mpeg" }),
      error: "",
    }),
    getPronunciationRecording: async () => ({
      ok: false,
      status: 404,
      blob: null,
      mediaType: "",
      etag: '"rev1:none"',
      error: "Not found",
    }),
    uploadPronunciationRecording: async () => ({
      ok: true,
      status: 201,
      data: { card_id: "1", media_type: "audio/webm", size_bytes: 12, expires_in_seconds: 3600 },
      etag: '"rev1:t1"',
      error: "",
    }),
    deletePronunciationRecording: async () => ({
      ok: true,
      status: 204,
      data: null,
      etag: "",
      error: "",
    }),
    comparePronunciation: async (_cardId, payload) => ({
      ok: true,
      status: 200,
      data: {
        card_id: "1",
        deck_id: "1",
        kind: "pronunciation",
        reference_text: "Deploy the service",
        card_explanation: null,
        has_recording: payload.microphone_available,
        recording_status: payload.microphone_available ? "recorded" : "microphone_denied_fallback",
        matched_terms: ["deploy"],
        missing_terms: ["the", "service"],
        extra_terms: [],
        intelligibility_focus: "Listen for clear content words.",
        pronunciation_notes: ["Stress content words."],
        workflow_steps: ["Listen", "Shadow", "Record or repeat aloud", "Compare and self-grade"],
        evaluation_disclaimer: "Term matching uses your transcript. Audio is for self-review.",
      },
      error: "",
    }),
    ...overrides,
  };
}

async function flushMicrotasks(ticks = 4) {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setTimeout(r, 2));
  }
}

/* ==========================================================================
   Core Issue #22 Workflows
   ========================================================================== */

test("#22 eligibility checks kind and back length bounds", () => {
  for (const kind of ["pronunciation", "vocabulary", "sentence", "interview_phrase", "listening"]) {
    assert.equal(isPronunciationEligible({ kind, back: "Deploy the service" }), true);
  }
  for (const kind of ["cloze", "behavioral", "es_en"]) {
    assert.equal(isPronunciationEligible({ kind, back: "Deploy the service" }), false);
  }
  assert.equal(isPronunciationEligible({ kind: "pronunciation" }, { back: "x".repeat(1001) }), false);
  assert.equal(isPronunciationEligible({ kind: "pronunciation" }, { back: "" }), false);
  assert.equal(isPronunciationEligible({ kind: "pronunciation" }, { back: "x".repeat(1000) }), true);
});

test("#22 Listen (Polly opt-in), Shadow, Record, Playback, Compare, and Delete workflow", async () => {
  const urls = makeUrlTracker();
  const media = makeFakeMedia({ payload: "take-one" });
  const stubApi = makeStubApi();
  const ctrl = createPronunciationController({
    api: stubApi,
    mediaDevices: media.mediaDevices,
    MediaRecorder: media.MediaRecorder,
    URL: urls,
    storage: makeMemoryStorage(),
  });

  ctrl.openCard("1");
  await flushMicrotasks();

  // Listen requires explicit Polly opt-in
  await ctrl.loadReferenceAudio("1");
  assert.equal(ctrl.getViewState("1").refAudioUrl, "");
  assert.match(ctrl.getViewState("1").refAudioError, /opt-in/i);

  ctrl.setPollyOptIn("1", true);
  await ctrl.loadReferenceAudio("1");
  assert.ok(ctrl.getViewState("1").refAudioUrl.startsWith("blob:test-"));

  // Shadowing
  ctrl.toggleShadowing("1", true);
  assert.equal(ctrl.getViewState("1").shadowingActive, true);

  // Record requires consent
  await ctrl.startRecording("1");
  assert.equal(ctrl.getViewState("1").recordingPhase, "idle");

  ctrl.setRecordingConsent("1", true);
  await ctrl.startRecording("1");
  assert.equal(ctrl.getViewState("1").recordingPhase, "recording");

  ctrl.stopRecording("1");
  await flushMicrotasks(10);
  const saved = ctrl.getViewState("1");
  assert.equal(saved.recordingPhase, "saved");
  assert.equal(saved.displayedEtag, '"rev1:t1"');
  assert.ok(saved.displayedClip.url);

  // Compare
  ctrl.setSpokenTranscript("1", "Deploy");
  await ctrl.compare("1");
  assert.equal(ctrl.getViewState("1").compareResult.recording_status, "recorded");
  assert.deepEqual(ctrl.getViewState("1").compareResult.matched_terms, ["deploy"]);

  // Delete
  await ctrl.deleteRecording("1");
  assert.equal(ctrl.getViewState("1").recordingPhase, "idle");
  assert.equal(ctrl.getViewState("1").displayedClip, null);
  assert.equal(ctrl.getViewState("1").compareResult, null);
});

/* ==========================================================================
   Follow-up #136: Transient restore failure recovery & mic-denied invalidates Compare
   ========================================================================== */

test("#136 transient restore GET failure exposes recovery and mic-denied invalidates in-flight Compare", async () => {
  const cmpDef = deferred();
  const media = makeFakeMedia();
  media.setDenyError(new Error("Permission denied"));

  let getCount = 0;
  const stubApi = makeStubApi({
    getPronunciationRecording: async () => {
      getCount += 1;
      if (getCount === 1) {
        return { ok: false, status: 503, blob: null, mediaType: "", etag: "", error: "Unavailable" };
      }
      return {
        ok: true,
        status: 200,
        blob: new Blob(["server-clip"], { type: "audio/webm" }),
        mediaType: "audio/webm",
        etag: '"rev1:existing"',
        error: "",
      };
    },
    comparePronunciation: () => cmpDef.promise,
  });

  const timers = makeFakeTimers();
  const ctrl = createPronunciationController({
    api: stubApi,
    mediaDevices: media.mediaDevices,
    MediaRecorder: media.MediaRecorder,
    URL: makeUrlTracker(),
    storage: makeMemoryStorage(),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.openCard("1");
  await flushMicrotasks();
  assert.equal(ctrl.getViewState("1").restoreState, "error");

  // Retry restore recovers the saved clip
  await ctrl.reconcileCard("1", { reason: "retry" });
  assert.equal(ctrl.getViewState("1").restoreState, "done");
  assert.equal(ctrl.getViewState("1").displayedEtag, '"rev1:existing"');

  // Start recorded-mode Compare, then hit mic-denied fallback before Compare resolves
  const comparePromise = ctrl.compare("1");
  ctrl.setRecordingConsent("1", true);
  await ctrl.startRecording("1");
  assert.equal(ctrl.getViewState("1").micAvailable, false);

  cmpDef.resolve({
    ok: true,
    status: 200,
    data: { recording_status: "recorded", matched_terms: [], missing_terms: [], extra_terms: [] },
    error: "",
  });
  await comparePromise;
  // Stale recorded-mode Compare result MUST NOT render in fallback mode
  assert.equal(ctrl.getViewState("1").compareResult, null);
});

/* ==========================================================================
   Follow-up #138: DELETE 503 while replacement POST 201 succeeds keeps server take
   ========================================================================== */

test("#138 DELETE 503 while replacement POST 201 succeeds preserves newer take", async () => {
  const delDef = deferred();
  const postDef = deferred();
  const media = makeFakeMedia({ payload: "take-b" });

  const stubApi = makeStubApi({
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: new Blob(["take-a"], { type: "audio/webm" }),
      mediaType: "audio/webm",
      etag: '"rev1:takeA"',
      error: "",
    }),
    uploadPronunciationRecording: () => postDef.promise,
    deletePronunciationRecording: () => delDef.promise,
  });

  const timers = makeFakeTimers();
  const ctrl = createPronunciationController({
    api: stubApi,
    mediaDevices: media.mediaDevices,
    MediaRecorder: media.MediaRecorder,
    URL: makeUrlTracker(),
    storage: makeMemoryStorage(),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.openCard("1");
  await flushMicrotasks(8);
  assert.equal(ctrl.getViewState("1").displayedEtag, '"rev1:takeA"');

  // Start replacement upload
  ctrl.setRecordingConsent("1", true);
  await ctrl.startRecording("1");
  ctrl.stopRecording("1");
  await flushMicrotasks(8);
  assert.equal(ctrl.getViewState("1").recordingPhase, "uploading");

  // Trigger manual DELETE while POST is in flight
  const delPromise = ctrl.deleteRecording("1");
  // POST succeeds with 201 for takeB
  postDef.resolve({ ok: true, status: 201, data: {}, etag: '"rev1:takeB"', error: "" });
  await flushMicrotasks(8);
  assert.equal(ctrl.getViewState("1").displayedEtag, '"rev1:takeB"');

  // DELETE fails with 503 -> MUST NOT revert displayedClip back to stale takeA
  delDef.resolve({ ok: false, status: 503, data: null, etag: "", error: "Service unavailable" });
  await delPromise;
  assert.equal(ctrl.getViewState("1").displayedEtag, '"rev1:takeB"');
  assert.equal(ctrl.getViewState("1").recordingPhase, "saved");
});

/* ==========================================================================
   Follow-up #140 & #142: Consent withdrawal between Stop & onstop, late onstop,
   DELETE during stopping, and withdrawn late 201 cleanup after DELETE 503
   ========================================================================== */

test("#140 & #142 consent withdrawal during stopping prevents upload; canceling A ignores A late onstop", async () => {
  let postCalls = 0;
  const media = makeFakeMedia({ payload: "take-a", autoStop: false });
  const stubApi = makeStubApi({
    uploadPronunciationRecording: async () => {
      postCalls += 1;
      return { ok: true, status: 201, data: {}, etag: '"rev1:t1"', error: "" };
    },
  });

  const timers = makeFakeTimers();
  const ctrl = createPronunciationController({
    api: stubApi,
    mediaDevices: media.mediaDevices,
    MediaRecorder: media.MediaRecorder,
    URL: makeUrlTracker(),
    storage: makeMemoryStorage(),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.setRecordingConsent("1", true);
  await ctrl.startRecording("1");
  const recA = media.recorders[0];
  ctrl.stopRecording("1");
  assert.equal(ctrl.getViewState("1").recordingPhase, "stopping");

  // Withdraw consent BEFORE async onstop fires
  ctrl.setRecordingConsent("1", false);
  recA.emitStop();
  await flushMicrotasks(8);
  assert.equal(postCalls, 0);

  // Cancel take A and start take B: late onstop from A is ignored
  ctrl.setRecordingConsent("1", true);
  await ctrl.startRecording("1");
  const recA2 = media.recorders[1];
  ctrl.cancelRecording("1");
  media.setPayload("take-b");
  await ctrl.startRecording("1");
  recA2.emitStop();
  await flushMicrotasks(8);
  assert.equal(postCalls, 0);

  // Manual DELETE while take B is stopping aborts capture and prevents upload
  const recB = media.recorders[2];
  ctrl.stopRecording("1");
  assert.equal(ctrl.getViewState("1").recordingPhase, "stopping");
  await ctrl.deleteRecording("1");
  recB.emitStop();
  await flushMicrotasks(8);
  assert.equal(postCalls, 0);
});

test("#142 & #146 & #148 withdrawn late 201 never displays saved, survives DELETE 503 and GET 503, clears recorded Compare", async () => {
  const postDef = deferred();
  const timers = makeFakeTimers();
  const storage = makeMemoryStorage();
  const media = makeFakeMedia({ payload: "withdrawn-b" });

  let serverClip = null;
  let delAttempts = 0;
  let getAttempts = 0;

  const stubApi = makeStubApi({
    getPronunciationRecording: async () => {
      getAttempts += 1;
      if (getAttempts === 1) {
        return { ok: false, status: 404, blob: null, mediaType: "", etag: '"rev1:none"', error: "Not found" };
      }
      if (getAttempts === 2) {
        // First cleanup verification GET returns 503 -> MUST NOT blindly delete
        return { ok: false, status: 503, blob: null, mediaType: "", etag: "", error: "Unavailable" };
      }
      if (!serverClip) {
        return { ok: false, status: 404, blob: null, mediaType: "", etag: '"rev2:none"', error: "Not found" };
      }
      return {
        ok: true,
        status: 200,
        blob: serverClip.blob,
        mediaType: "audio/webm",
        etag: serverClip.etag,
        error: "",
      };
    },
    uploadPronunciationRecording: () => postDef.promise,
    deletePronunciationRecording: async (_id, { ifMatch }) => {
      delAttempts += 1;
      if (delAttempts === 1) {
        return { ok: false, status: 503, data: null, etag: "", error: "Unavailable" };
      }
      assert.equal(ifMatch, '"rev1:withdrawnB"');
      serverClip = null;
      return { ok: true, status: 204, data: null, etag: "", error: "" };
    },
  });

  const ctrl = createPronunciationController({
    api: stubApi,
    mediaDevices: media.mediaDevices,
    MediaRecorder: media.MediaRecorder,
    URL: makeUrlTracker(),
    storage,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.openCard("1");
  await flushMicrotasks(6);

  // Seed a stale recorded Compare result
  ctrl._getRecord("1").compareResult = { recording_status: "recorded" };

  ctrl.setRecordingConsent("1", true);
  await ctrl.startRecording("1");
  ctrl.stopRecording("1");
  await flushMicrotasks(8);

  // Withdraw consent while POST is in flight
  ctrl.setRecordingConsent("1", false);
  // Late 201 arrives on server
  serverClip = { blob: new Blob(["withdrawn-b"], { type: "audio/webm" }), etag: '"rev1:withdrawnB"' };
  postDef.resolve({ ok: true, status: 201, data: {}, etag: '"rev1:withdrawnB"', error: "" });
  await flushMicrotasks(12);

  // Must NEVER display withdrawn take as saved
  assert.notEqual(ctrl.getViewState("1").recordingPhase, "saved");
  assert.equal(ctrl.getViewState("1").displayedClip, null);
  // First verification GET hit 503 -> zero blind DELETEs
  assert.equal(delAttempts, 0);

  // Next scheduled cleanup sees withdrawnB, attempts DELETE (gets 503), reschedules
  await timers.flushNext();
  await flushMicrotasks(10);
  assert.equal(delAttempts, 1);
  assert.ok(serverClip !== null);

  // Next scheduled cleanup succeeds with DELETE 204 and clears stale recorded Compare result (#148)
  await timers.flushNext();
  await flushMicrotasks(10);
  assert.equal(delAttempts, 2);
  assert.equal(serverClip, null);
  assert.equal(ctrl.getViewState("1").compareResult, null);
});

/* ==========================================================================
   Follow-up #144: Withdrawing replacement never deletes A; Demo switch keeps cleanup;
   failed replacement 503 preserves A
   ========================================================================== */

test("#144 withdrawing aborted replacement never deletes existing take A & Demo switch preserves cleanup", async () => {
  const postDef = deferred();
  const timers = makeFakeTimers();
  const storage = makeMemoryStorage();
  const media = makeFakeMedia({ payload: "take-b" });
  let demoMode = false;
  let deleteCalls = 0;

  const takeABlob = new Blob(["take-a"], { type: "audio/webm" });
  const stubApi = makeStubApi({
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: takeABlob,
      mediaType: "audio/webm",
      etag: '"rev1:takeA"',
      error: "",
    }),
    uploadPronunciationRecording: () => postDef.promise,
    deletePronunciationRecording: async () => {
      deleteCalls += 1;
      return { ok: true, status: 204, data: null, etag: "", error: "" };
    },
  });

  const ctrl = createPronunciationController({
    api: stubApi,
    mediaDevices: media.mediaDevices,
    MediaRecorder: media.MediaRecorder,
    URL: makeUrlTracker(),
    storage,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    isDemoMode: () => demoMode,
  });

  ctrl.openCard("1");
  await flushMicrotasks(8);
  assert.equal(ctrl.getViewState("1").displayedEtag, '"rev1:takeA"');

  ctrl.setRecordingConsent("1", true);
  await ctrl.startRecording("1");
  ctrl.stopRecording("1");
  await flushMicrotasks(8);

  // Withdraw consent -> aborts upload B
  ctrl.setRecordingConsent("1", false);
  postDef.resolve({ ok: false, status: -1, data: null, etag: "", error: "Aborted", aborted: true });
  await flushMicrotasks(8);

  // Switch to Demo mode and back -> withdrawn marker is preserved
  demoMode = true;
  ctrl.leaveCard();
  assert.equal(ctrl._getWithdrawnMarkers("1").length, 1);
  demoMode = false;

  // Cleanup poll sees take A (baseEtag) -> MUST NOT delete take A!
  await timers.flushNext();
  await flushMicrotasks(8);
  assert.equal(deleteCalls, 0);
  assert.equal(ctrl.getViewState("1").displayedEtag, '"rev1:takeA"');
});

/* ==========================================================================
   Follow-up #148: Unchanged poll does NOT revoke URL or re-render
   ========================================================================== */

test("#148 unchanged pageshow/background poll does not revoke URL or trigger re-render", async () => {
  const urls = makeUrlTracker();
  let renderCount = 0;
  const stubApi = makeStubApi({
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: new Blob(["stable-take"], { type: "audio/webm" }),
      mediaType: "audio/webm",
      etag: '"rev1:stable"',
      error: "",
    }),
  });

  const ctrl = createPronunciationController({
    api: stubApi,
    URL: urls,
    storage: makeMemoryStorage(),
    onStateChange: () => {
      renderCount += 1;
    },
  });

  ctrl.openCard("1");
  await flushMicrotasks(8);
  const urlBefore = ctrl.getViewState("1").displayedClip.url;
  const rendersBefore = renderCount;
  const revokesBefore = urls.revoked.length;

  ctrl.handlePageShow();
  await flushMicrotasks(8);

  assert.equal(ctrl.getViewState("1").displayedClip.url, urlBefore);
  assert.equal(renderCount, rendersBefore);
  assert.equal(urls.revoked.length, revokesBefore);
});

/* ==========================================================================
   Follow-up #150: Regranting consent does not retry withdrawn upload; pre-DELETE GET dropped
   ========================================================================== */

test("#150 regranting consent never retries withdrawn upload and pre-DELETE GET never republishes clip", async () => {
  const getDef = deferred();
  const postDef = deferred();
  let postCount = 0;
  const media = makeFakeMedia({ payload: "take-x" });

  const stubApi = makeStubApi({
    getPronunciationRecording: () => getDef.promise,
    uploadPronunciationRecording: () => {
      postCount += 1;
      return postDef.promise;
    },
  });

  const timers = makeFakeTimers();
  const ctrl = createPronunciationController({
    api: stubApi,
    mediaDevices: media.mediaDevices,
    MediaRecorder: media.MediaRecorder,
    URL: makeUrlTracker(),
    storage: makeMemoryStorage(),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  // Start initial GET, then user clicks Delete before GET resolves
  ctrl.openCard("1");
  await ctrl.deleteRecording("1");
  getDef.resolve({
    ok: true,
    status: 200,
    blob: new Blob(["old-clip"], { type: "audio/webm" }),
    mediaType: "audio/webm",
    etag: '"rev1:old"',
    error: "",
  });
  await flushMicrotasks(8);
  assert.equal(ctrl.getViewState("1").displayedClip, null);

  // Start upload, withdraw consent, regrant consent immediately -> MUST NOT retry POST
  ctrl.setRecordingConsent("1", true);
  await ctrl.startRecording("1");
  ctrl.stopRecording("1");
  await flushMicrotasks(8);
  assert.equal(postCount, 1);

  ctrl.setRecordingConsent("1", false);
  ctrl.setRecordingConsent("1", true);
  postDef.resolve({ ok: false, status: -1, data: null, etag: "", error: "Aborted", aborted: true });
  await flushMicrotasks(8);
  assert.equal(postCount, 1);
});

/* ==========================================================================
   Follow-up #152 & #154 & #156 & #158:
   - Never auto-retry POST on 412 (empty or unseen clip)
   - Cross-tab withdrawn marker & tombstone prevent exposing withdrawn take
   - Network error status 0 on withdrawn upload keeps marker as uncertain commit
   - Cleanup keeps polling past 2 404s while on card
   - Manual DELETE 204 does not hide newer restored clip C
   ========================================================================== */

test("#152 & #154 POST 412 never auto-retries to overwrite/recreate and status 0 keeps withdrawal marker", async () => {
  const media = makeFakeMedia({ payload: "new-take" });
  let postCalls = 0;
  let postMode = "412";

  const stubApi = makeStubApi({
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: new Blob(["other-tab-clip"], { type: "audio/webm" }),
      mediaType: "audio/webm",
      etag: '"rev1:otherTab"',
      error: "",
    }),
    uploadPronunciationRecording: async (_id, _blob, opts) => {
      postCalls += 1;
      if (postMode === "412") {
        // First upload from empty slot used If-None-Match: *
        assert.equal(opts.ifNoneMatch, "*");
        return { ok: false, status: 412, data: null, etag: "", error: "Precondition failed" };
      }
      return { ok: false, status: 0, data: null, etag: "", error: "Network error" };
    },
  });

  const storage = makeMemoryStorage();
  const timers = makeFakeTimers();
  const ctrl = createPronunciationController({
    api: stubApi,
    mediaDevices: media.mediaDevices,
    MediaRecorder: media.MediaRecorder,
    URL: makeUrlTracker(),
    storage,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  // Do NOT openCard first (slot is empty locally) -> POST sends If-None-Match: * -> 412
  ctrl.setRecordingConsent("1", true);
  await ctrl.startRecording("1");
  ctrl.stopRecording("1");
  await flushMicrotasks(10);

  // MUST NOT auto-retry POST on 412; instead reconciles to show other tab's clip
  assert.equal(postCalls, 1);
  assert.equal(ctrl.getViewState("1").displayedEtag, '"rev1:otherTab"');
  assert.ok(ctrl.getViewState("1").conflictNotice.length > 0);

  // Network error (status 0) during withdrawn upload persists marker as uncertain commit (#154)
  postMode = "0";
  const netDef = deferred();
  stubApi.uploadPronunciationRecording = () => netDef.promise;
  await ctrl.startRecording("1");
  ctrl.stopRecording("1");
  await flushMicrotasks(8);
  ctrl.setRecordingConsent("1", false);
  netDef.resolve({ ok: false, status: 0, data: null, etag: "", error: "Network error" });
  await flushMicrotasks(8);
  assert.equal(ctrl._getWithdrawnMarkers("1").length, 1);
  assert.ok(timers.pendingCount() >= 1);
});

test("#152 & #156 & #158 fresh tab respects shared withdrawn marker, polls past 2 404s, and DELETE 204 preserves newer C", async () => {
  const storage = makeMemoryStorage();
  const timers = makeFakeTimers();
  const lateBlob = new Blob(["late-withdrawn"], { type: "audio/webm" });
  const lateHash = await hashBlob(lateBlob);

  // Tab 1 persisted a withdrawn marker before closing
  storage.setItem(
    "techcards:pronunciation:v1:withdrawn:1",
    JSON.stringify([{ id: "take-old", hash: lateHash, etag: null, baseEtag: "", createdAt: Date.now() }])
  );

  let getCount = 0;
  let deletedEtag = "";
  const stubApi = makeStubApi({
    getPronunciationRecording: async () => {
      getCount += 1;
      // First 3 polls return 404 (more than 2!), then 4th poll sees the late-committing withdrawn take!
      if (getCount <= 3) {
        return { ok: false, status: 404, blob: null, mediaType: "", etag: '"rev1:none"', error: "Not found" };
      }
      if (deletedEtag) {
        return { ok: false, status: 404, blob: null, mediaType: "", etag: '"rev2:none"', error: "Not found" };
      }
      return {
        ok: true,
        status: 200,
        blob: lateBlob,
        mediaType: "audio/webm",
        etag: '"rev1:lateB"',
        uploadTakeId: "take-old",
        error: "",
      };
    },
    deletePronunciationRecording: async (_id, { ifMatch }) => {
      deletedEtag = ifMatch;
      return { ok: true, status: 204, data: null, etag: "", error: "" };
    },
  });

  const ctrl = createPronunciationController({
    api: stubApi,
    URL: makeUrlTracker(),
    storage,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.openCard("1");
  await flushMicrotasks(8);
  // Flush 3 cleanup polls (all 404 -> must keep polling past 2 404s!)
  await timers.flushNext();
  await flushMicrotasks(8);
  await timers.flushNext();
  await flushMicrotasks(8);
  assert.equal(ctrl._getWithdrawnMarkers("1").length, 1);

  // 4th poll sees lateB -> deletes it conditionally and never exposes it
  await timers.flushNext();
  await flushMicrotasks(10);
  assert.equal(deletedEtag, '"rev1:lateB"');
  assert.equal(ctrl.getViewState("1").displayedClip, null);
  assert.equal(ctrl._getWithdrawnMarkers("1").length, 0);

  // Manual DELETE 204 does NOT revoke/hide a newer clip C restored concurrently (#158)
  const delDef = deferred();
  stubApi.deletePronunciationRecording = () => delDef.promise;
  const rec = ctrl._getRecord("1");
  rec.displayedClip = { url: "blob:oldA", blob: new Blob(["A"]), mediaType: "audio/webm", etag: '"rev1:A"', hash: "hA", sizeBytes: 1 };
  rec.displayedEtag = '"rev1:A"';

  const delPromise = ctrl.deleteRecording("1");
  // Simulate newer clip C already displayed when DELETE 204 resolves
  rec.displayedClip = { url: "blob:newC", blob: new Blob(["C"]), mediaType: "audio/webm", etag: '"rev1:C"', hash: "hC", sizeBytes: 1 };
  rec.displayedEtag = '"rev1:C"';
  delDef.resolve({ ok: true, status: 204, data: null, etag: "", error: "" });
  await delPromise;
  assert.equal(ctrl.getViewState("1").displayedEtag, '"rev1:C"');
});

/* ==========================================================================
   Follow-up #160:
   1. Real AbortController aborting body read on 412 preserves status 412 in api.js
   2. Restore observing 404 while POST is in flight clears lastKnownGoodClip
   3. Delayed pageshow GET for A never overwrites newer POST 201 for B
   ========================================================================== */

test("#160 api.js preserves definite 412 status when AbortController aborts response body read", async () => {
  const originalFetch = globalThis.fetch;
  const ac = new AbortController();
  const bodyDef = deferred();

  globalThis.fetch = async (_url, opts) => {
    opts.signal.addEventListener("abort", () => {
      const err = new Error("The operation was aborted.");
      err.name = "AbortError";
      bodyDef.reject(err);
    });
    return {
      ok: false,
      status: 412,
      headers: new Headers({ etag: '"rev2:other"' }),
      text: () => bodyDef.promise,
    };
  };

  try {
    const reqPromise = api.uploadPronunciationRecording("1", new Blob(["x"], { type: "audio/webm" }), {
      ifMatch: '"rev1:stale"',
      signal: ac.signal,
    });
    await flushMicrotasks(2);
    // Abort AFTER headers arrived, while reading response body
    ac.abort();
    const res = await reqPromise;
    assert.equal(res.status, 412);
    assert.equal(res.ok, false);
    assert.equal(res.aborted, undefined);
    assert.equal(res.bodyAborted, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("#160 restore 404 during in-flight POST clears lastKnownGoodClip & delayed pageshow never overwrites newer 201", async () => {
  const postDef = deferred();
  const pageShowGetDef = deferred();
  const media = makeFakeMedia({ payload: "take-b" });

  let getMode = "takeA";
  const stubApi = makeStubApi({
    getPronunciationRecording: async () => {
      if (getMode === "takeA") {
        return {
          ok: true,
          status: 200,
          blob: new Blob(["take-a"], { type: "audio/webm" }),
          mediaType: "audio/webm",
          etag: '"rev1:takeA"',
          error: "",
        };
      }
      if (getMode === "404") {
        return { ok: false, status: 404, blob: null, mediaType: "", etag: '"rev2:none"', error: "Not found" };
      }
      return pageShowGetDef.promise;
    },
    uploadPronunciationRecording: () => postDef.promise,
  });

  const timers = makeFakeTimers();
  const ctrl = createPronunciationController({
    api: stubApi,
    mediaDevices: media.mediaDevices,
    MediaRecorder: media.MediaRecorder,
    URL: makeUrlTracker(),
    storage: makeMemoryStorage(),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  // Open card -> restores takeA
  ctrl.openCard("1");
  await flushMicrotasks(8);
  assert.equal(ctrl.getViewState("1").displayedEtag, '"rev1:takeA"');

  // Start replacement upload (in flight)
  ctrl.setRecordingConsent("1", true);
  await ctrl.startRecording("1");
  ctrl.stopRecording("1");
  await flushMicrotasks(8);

  // While POST is in flight, pageshow/restore observes 404 -> MUST clear lastKnownGoodClip
  getMode = "404";
  await ctrl.reconcileCard("1", { reason: "pageshow" });
  assert.equal(ctrl._getRecord("1").lastKnownGoodClip, null);

  // Replacement POST now fails with 503 -> MUST NOT resurrect deleted takeA!
  postDef.resolve({ ok: false, status: 503, data: null, etag: "", error: "Unavailable" });
  await flushMicrotasks(8);
  assert.equal(ctrl.getViewState("1").displayedClip, null);
  assert.equal(ctrl.getViewState("1").recordingPhase, "error");

  // Part 2: Delayed pageshow GET for A never overwrites newer POST 201 for B
  getMode = "deferred";
  const post2Def = deferred();
  stubApi.uploadPronunciationRecording = () => post2Def.promise;

  ctrl.handlePageShow(); // Starts delayed GET
  await ctrl.startRecording("1");
  ctrl.stopRecording("1");
  await flushMicrotasks(8);

  // POST 201 for B completes BEFORE delayed pageshow GET resolves
  post2Def.resolve({ ok: true, status: 201, data: {}, etag: '"rev2:takeB"', error: "" });
  await flushMicrotasks(8);
  assert.equal(ctrl.getViewState("1").displayedEtag, '"rev2:takeB"');

  // Now delayed pageshow GET resolves with stale takeA -> MUST BE DROPPED
  pageShowGetDef.resolve({
    ok: true,
    status: 200,
    blob: new Blob(["take-a"], { type: "audio/webm" }),
    mediaType: "audio/webm",
    etag: '"rev1:takeA"',
    error: "",
  });
  await flushMicrotasks(8);
  assert.equal(ctrl.getViewState("1").displayedEtag, '"rev2:takeB"');
});

/* ==========================================================================
   Sol Round 1 Blocking Findings (1–5) Regression Tests
   ========================================================================== */

test("Sol-1: cleanup never deletes another tab's byte-identical clip with a different uploadTakeId", async () => {
  const postDef = deferred();
  const timers = makeFakeTimers();
  const storage = makeMemoryStorage();
  const identicalPayload = "same-audio-bytes";
  const media = makeFakeMedia({ payload: identicalPayload });

  let capturedUploadTakeId = "";
  let deleteCalls = 0;
  let serverClip = null;

  const stubApi = makeStubApi({
    getPronunciationRecording: async () => {
      if (!serverClip) {
        return {
          ok: false,
          status: 404,
          blob: null,
          mediaType: "",
          etag: '"rev1:none"',
          uploadTakeId: "",
          error: "Not found",
        };
      }
      return {
        ok: true,
        status: 200,
        blob: serverClip.blob,
        mediaType: "audio/webm",
        etag: serverClip.etag,
        uploadTakeId: serverClip.uploadTakeId,
        error: "",
      };
    },
    uploadPronunciationRecording: (_id, _blob, opts) => {
      capturedUploadTakeId = opts.uploadTakeId;
      return postDef.promise;
    },
    deletePronunciationRecording: async (_id, { ifMatch, cancelUploadId }) => {
      deleteCalls += 1;
      assert.equal(ifMatch, serverClip?.etag);
      assert.equal(cancelUploadId, capturedUploadTakeId);
      serverClip = null;
      return { ok: true, status: 204, data: null, etag: "", error: "" };
    },
  });

  const ctrl = createPronunciationController({
    api: stubApi,
    mediaDevices: media.mediaDevices,
    MediaRecorder: media.MediaRecorder,
    URL: makeUrlTracker(),
    storage,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.openCard("1");
  await flushMicrotasks(6);

  ctrl.setRecordingConsent("1", true);
  await ctrl.startRecording("1");
  ctrl.stopRecording("1");
  await flushMicrotasks(8);
  assert.ok(capturedUploadTakeId.startsWith("take-"));

  // Tab 1 withdraws consent while upload is in flight (uncertain abort outcome)
  ctrl.setRecordingConsent("1", false);
  postDef.resolve({ ok: false, status: -1, data: null, etag: "", uploadTakeId: "", error: "Aborted", aborted: true });
  await flushMicrotasks(8);

  // Tab 2 saves a byte-identical clip C with a DIFFERENT uploadTakeId and ETag
  serverClip = {
    blob: new Blob([identicalPayload], { type: "audio/webm" }),
    etag: '"rev1:tab2ClipC"',
    uploadTakeId: "take-other-tab-C",
  };

  // Cleanup poll sees clip C -> MUST NOT delete clip C!
  await timers.flushNext();
  await flushMicrotasks(8);
  assert.equal(deleteCalls, 0);
  assert.ok(serverClip !== null);

  // Reconciling displays Tab 2's clip C instead of hiding/deleting it
  await ctrl.reconcileCard("1", { reason: "pageshow" });
  assert.equal(ctrl.getViewState("1").displayedEtag, '"rev1:tab2ClipC"');
  assert.equal(ctrl.getViewState("1").hasSavedRecording, true);
  assert.equal(deleteCalls, 0);

  // If the server actually holds the withdrawn take's uploadTakeId, cleanup DOES delete it
  serverClip = {
    blob: new Blob([identicalPayload], { type: "audio/webm" }),
    etag: '"rev1:withdrawnTake"',
    uploadTakeId: capturedUploadTakeId,
  };
  await ctrl._runWithdrawnCleanup("1");
  await flushMicrotasks(8);
  assert.equal(deleteCalls, 1);
  assert.equal(serverClip, null);
});

test("Sol-2: withdrawal sends server cancel tombstone and persists marker past 40 empty checks", async () => {
  const postDef = deferred();
  const timers = makeFakeTimers();
  const storage = makeMemoryStorage();
  const media = makeFakeMedia({ payload: "late-commit-audio" });

  let canceledUploadIds = [];
  let capturedUploadTakeId = "";
  let lateCommitted = false;
  let deletedEtag = "";

  const stubApi = makeStubApi({
    getPronunciationRecording: async () => {
      if (!lateCommitted || deletedEtag) {
        return {
          ok: false,
          status: 404,
          blob: null,
          mediaType: "",
          etag: '"rev1:none"',
          uploadTakeId: "",
          error: "Not found",
        };
      }
      return {
        ok: true,
        status: 200,
        blob: new Blob(["late-commit-audio"], { type: "audio/webm" }),
        mediaType: "audio/webm",
        etag: '"rev1:lateWithdrawn"',
        uploadTakeId: capturedUploadTakeId,
        error: "",
      };
    },
    uploadPronunciationRecording: (_id, _blob, opts) => {
      capturedUploadTakeId = opts.uploadTakeId;
      return postDef.promise;
    },
    cancelPronunciationUpload: async (_id, uploadTakeId) => {
      canceledUploadIds.push(uploadTakeId);
      return { ok: true, status: 204, data: null, etag: "", error: "" };
    },
    deletePronunciationRecording: async (_id, { ifMatch }) => {
      deletedEtag = ifMatch;
      return { ok: true, status: 204, data: null, etag: "", error: "" };
    },
  });

  const ctrl1 = createPronunciationController({
    api: stubApi,
    mediaDevices: media.mediaDevices,
    MediaRecorder: media.MediaRecorder,
    URL: makeUrlTracker(),
    storage,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    maxActive404Polls: 5,
  });

  ctrl1.openCard("1");
  await flushMicrotasks(6);

  ctrl1.setRecordingConsent("1", true);
  await ctrl1.startRecording("1");
  ctrl1.stopRecording("1");
  await flushMicrotasks(8);

  // Withdraw consent -> immediately sends cancel tombstone AND persists marker
  ctrl1.setRecordingConsent("1", false);
  postDef.resolve({ ok: false, status: -1, data: null, etag: "", uploadTakeId: "", error: "Aborted", aborted: true });
  await flushMicrotasks(8);
  assert.deepEqual(canceledUploadIds, [capturedUploadTakeId]);

  // Exhaust all 5 active 404 poll checks -> timer stops, but marker MUST remain persisted!
  for (let i = 0; i < 6; i += 1) {
    await timers.flushNext();
    await flushMicrotasks(6);
  }
  assert.equal(timers.pendingCount(), 0);
  assert.equal(ctrl1._getWithdrawnMarkers("1").length, 1);

  // Now suppose the delayed upload commits late anyway; a fresh controller opens the card
  lateCommitted = true;
  const ctrl2 = createPronunciationController({
    api: stubApi,
    URL: makeUrlTracker(),
    storage,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl2.openCard("1");
  await flushMicrotasks(12);

  // Fresh controller MUST NEVER expose the late withdrawn take and MUST delete it
  assert.equal(ctrl2.getViewState("1").displayedClip, null);
  assert.notEqual(ctrl2.getViewState("1").recordingPhase, "saved");
  assert.equal(deletedEtag, '"rev1:lateWithdrawn"');
  assert.equal(ctrl2._getWithdrawnMarkers("1").length, 0);
});

test("Sol-3: delayed cleanup DELETE 204 reconciles open card so newer take C from another tab is displayed", async () => {
  const storage = makeMemoryStorage();
  const timers = makeFakeTimers();
  const delDef = deferred();

  storage.setItem(
    "techcards:pronunciation:v1:withdrawn:1",
    JSON.stringify([{ id: "take-withdrawn-B", etag: '"rev1:takeB"', baseEtag: "", createdAt: Date.now() }])
  );

  let serverClip = {
    blob: new Blob(["withdrawn-b"], { type: "audio/webm" }),
    etag: '"rev1:takeB"',
    uploadTakeId: "take-withdrawn-B",
  };

  const stubApi = makeStubApi({
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: serverClip.blob,
      mediaType: "audio/webm",
      etag: serverClip.etag,
      uploadTakeId: serverClip.uploadTakeId,
      error: "",
    }),
    deletePronunciationRecording: () => delDef.promise,
  });

  const ctrl = createPronunciationController({
    api: stubApi,
    URL: makeUrlTracker(),
    storage,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  // Open card -> reconcile detects withdrawn takeB and starts cleanup DELETE
  ctrl.openCard("1");
  await flushMicrotasks(8);
  assert.equal(ctrl.getViewState("1").displayedClip, null);

  // While DELETE 204 response is delayed, another tab saves newer take C on the server
  serverClip = {
    blob: new Blob(["newer-take-c"], { type: "audio/webm" }),
    etag: '"rev2:takeC"',
    uploadTakeId: "take-tab2-C",
  };

  // Delayed DELETE 204 arrives -> even with 0 remaining markers, open card reconciles and displays take C!
  delDef.resolve({ ok: true, status: 204, data: null, etag: "", error: "" });
  await flushMicrotasks(12);

  assert.equal(ctrl._getWithdrawnMarkers("1").length, 0);
  assert.equal(ctrl.getViewState("1").displayedEtag, '"rev2:takeC"');
  assert.equal(ctrl.getViewState("1").hasSavedRecording, true);
  assert.equal(ctrl.getViewState("1").recordingPhase, "saved");
});

test("Sol-4: in-flight Compare arriving after manual DELETE 204 or cleanup DELETE 204 is discarded", async () => {
  // Part A: Manual DELETE 204 while Compare is in flight (before any compareResult exists)
  const compareDefA = deferred();
  const stubApiA = makeStubApi({
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: new Blob(["take-a"], { type: "audio/webm" }),
      mediaType: "audio/webm",
      etag: '"rev1:takeA"',
      uploadTakeId: "take-a",
      error: "",
    }),
    comparePronunciation: () => compareDefA.promise,
  });

  const ctrlA = createPronunciationController({
    api: stubApiA,
    URL: makeUrlTracker(),
    storage: makeMemoryStorage(),
  });

  ctrlA.openCard("1");
  await flushMicrotasks(8);
  assert.equal(ctrlA.getViewState("1").displayedEtag, '"rev1:takeA"');
  assert.equal(ctrlA.getViewState("1").compareResult, null);

  const cmpPromiseA = ctrlA.compare("1");
  assert.equal(ctrlA.getViewState("1").compareLoading, true);

  await ctrlA.deleteRecording("1");
  assert.equal(ctrlA.getViewState("1").displayedClip, null);
  assert.equal(ctrlA.getViewState("1").compareLoading, false);

  compareDefA.resolve({
    ok: true,
    status: 200,
    data: { recording_status: "recorded", has_recording: true },
    error: "",
  });
  await cmpPromiseA;
  assert.equal(ctrlA.getViewState("1").compareResult, null);

  // Part B: Automatic cleanup DELETE 204 while Compare is in flight (before any compareResult exists)
  const compareDefB = deferred();
  const cleanupDelDef = deferred();
  const storageB = makeMemoryStorage();
  storageB.setItem(
    "techcards:pronunciation:v1:withdrawn:2",
    JSON.stringify([{ id: "take-withdrawn", etag: '"rev1:w"', baseEtag: "", createdAt: Date.now() }])
  );

  let deletedB = false;
  const stubApiB = makeStubApi({
    getPronunciationRecording: async () => {
      if (deletedB) {
        return { ok: false, status: 404, blob: null, mediaType: "", etag: '"rev2:none"', uploadTakeId: "", error: "Not found" };
      }
      return {
        ok: true,
        status: 200,
        blob: new Blob(["w"], { type: "audio/webm" }),
        mediaType: "audio/webm",
        etag: '"rev1:w"',
        uploadTakeId: "take-withdrawn",
        error: "",
      };
    },
    deletePronunciationRecording: () => cleanupDelDef.promise,
    comparePronunciation: () => compareDefB.promise,
  });

  const ctrlB = createPronunciationController({
    api: stubApiB,
    URL: makeUrlTracker(),
    storage: storageB,
    setTimeoutFn: makeFakeTimers().setTimeoutFn,
    clearTimeoutFn: makeFakeTimers().clearTimeoutFn,
  });

  ctrlB.openCard("2");
  await flushMicrotasks(6);
  const cmpPromiseB = ctrlB.compare("2");
  assert.equal(ctrlB.getViewState("2").compareLoading, true);

  deletedB = true;
  cleanupDelDef.resolve({ ok: true, status: 204, data: null, etag: "", error: "" });
  await flushMicrotasks(10);

  compareDefB.resolve({
    ok: true,
    status: 200,
    data: { recording_status: "recorded", has_recording: true },
    error: "",
  });
  await cmpPromiseB;
  assert.equal(ctrlB.getViewState("2").compareResult, null);
  assert.equal(ctrlB.getViewState("2").compareLoading, false);
});

test("Sol-5: late rejection of canceled mic request A never enters fallback or stops live capture B", async () => {
  const micDefA = deferred();
  const micDefB = deferred();
  let getUserMediaCalls = 0;
  let trackBStopped = false;

  const media = makeFakeMedia({ payload: "take-b", autoStop: false });
  const customMediaDevices = {
    getUserMedia() {
      getUserMediaCalls += 1;
      if (getUserMediaCalls === 1) return micDefA.promise;
      return micDefB.promise;
    },
  };

  const ctrl = createPronunciationController({
    api: makeStubApi(),
    mediaDevices: customMediaDevices,
    MediaRecorder: media.MediaRecorder,
    URL: makeUrlTracker(),
    storage: makeMemoryStorage(),
  });

  ctrl.openCard("1");
  await flushMicrotasks(4);
  ctrl.setRecordingConsent("1", true);

  // Start mic request A (pending)
  const startA = ctrl.startRecording("1");
  assert.equal(ctrl.getViewState("1").recordingPhase, "requesting_mic");

  // Cancel A, then start live capture B
  ctrl.cancelRecording("1");
  const startB = ctrl.startRecording("1");

  micDefB.resolve({
    getTracks() {
      return [
        {
          stop() {
            trackBStopped = true;
          },
        },
      ];
    },
  });
  await startB;
  assert.equal(ctrl.getViewState("1").recordingPhase, "recording");
  assert.equal(ctrl.getViewState("1").micAvailable, true);
  assert.equal(trackBStopped, false);

  // Now canceled mic request A rejects late -> MUST NOT enter fallback or tear down B!
  micDefA.reject(new Error("Permission denied for stale request A"));
  await startA;
  await flushMicrotasks(6);

  assert.equal(ctrl.getViewState("1").micAvailable, true);
  assert.equal(ctrl.getViewState("1").recordingPhase, "recording");
  assert.equal(trackBStopped, false);
});
