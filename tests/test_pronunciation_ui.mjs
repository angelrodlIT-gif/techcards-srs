import assert from "node:assert/strict";
import test from "node:test";

import { api } from "../app/static/ui/api.js";
import {
  computeDemoComparison,
  createPronunciationController,
  createPronunciationSharedStore,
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

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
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

function makeFakeStream() {
  const track = {
    stopped: false,
    stop() {
      this.stopped = true;
    },
  };
  return {
    track,
    getTracks: () => [track],
  };
}

function makeFakeRecorderClass({ autoStop = false, dataText = "audio-bytes" } = {}) {
  const instances = [];
  class FakeMediaRecorder {
    constructor(stream, opts = {}) {
      this.stream = stream;
      this.mimeType = opts.mimeType || "audio/webm";
      this.state = "inactive";
      this.ondataavailable = null;
      this.onstop = null;
      this.onerror = null;
      instances.push(this);
    }
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      if (autoStop) {
        this.emitStop(dataText);
      }
    }
    emitStop(payload = dataText) {
      if (this.ondataavailable) {
        this.ondataavailable({ data: new Blob([payload], { type: this.mimeType }) });
      }
      if (this.onstop) {
        this.onstop();
      }
    }
  }
  return { FakeMediaRecorder, instances };
}

function makeTimerHarness() {
  let nextId = 1;
  const active = new Map();
  return {
    active,
    scheduleTimer(fn, ms) {
      const id = nextId++;
      active.set(id, { fn, ms });
      return id;
    },
    cancelTimer(id) {
      active.delete(id);
    },
    runAll() {
      const entries = Array.from(active.entries());
      active.clear();
      for (const [, entry] of entries) {
        entry.fn();
      }
    },
  };
}

function makeUrlTracker() {
  let seq = 0;
  const created = [];
  const revoked = [];
  return {
    created,
    revoked,
    createObjectUrl: () => {
      const url = `blob:test-${++seq}`;
      created.push(url);
      return url;
    },
    revokeObjectUrl: (url) => {
      revoked.push(url);
    },
  };
}

const SAMPLE_CARD = {
  card_id: "42",
  deck_id: "1",
  kind: "pronunciation",
  front: "Shadow: Explain health checks",
  back: "The load balancer drains unhealthy targets",
  explanation: "Stress content words.",
};

test("#22 core listen, record, playback, compare (no numeric score), delete, and demo mode", async () => {
  const urls = makeUrlTracker();
  const { FakeMediaRecorder } = makeFakeRecorderClass({ autoStop: true, dataText: "take-1" });
  const stream = makeFakeStream();
  let serverClip = null;

  const apiClient = {
    async pronunciationAudio() {
      return { ok: true, status: 200, blob: new Blob(["mp3"], { type: "audio/mpeg" }), error: "" };
    },
    async getPronunciationRecording() {
      if (!serverClip) return { ok: false, status: 404, blob: null, etag: '"r0:none"', takeId: "" };
      return { ok: true, status: 200, blob: serverClip.blob, etag: serverClip.etag, takeId: serverClip.takeId };
    },
    async uploadPronunciationRecording(_cardId, blob, { takeId }) {
      serverClip = { blob, etag: `"r0:${takeId}"`, takeId };
      return { ok: true, status: 201, etag: serverClip.etag, takeId, data: { etag: serverClip.etag, take_id: takeId } };
    },
    async deletePronunciationRecording() {
      serverClip = null;
      return { ok: true, status: 204, etag: '"r1:none"', clipDeleted: true };
    },
    async comparePronunciation(_cardId, payload) {
      return computeDemoComparison(SAMPLE_CARD, payload, Boolean(serverClip));
    },
  };

  let takeCounter = 0;
  const ctrl = createPronunciationController({
    apiClient,
    storage: makeMemoryStorage(),
    getUserMedia: async () => stream,
    MediaRecorderCtor: FakeMediaRecorder,
    createTakeId: () => `t-${++takeCounter}`,
    ...urls,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks();
  assert.equal(ctrl.getState().recordingStatus, "none");

  // Listen (explicit Polly opt-in)
  await ctrl.loadReferenceAudio();
  assert.ok(ctrl.getState().referenceAudio.url.startsWith("blob:test-"));

  // Recording requires explicit consent
  await ctrl.startRecording();
  assert.equal(ctrl.getState().captureState, "idle");
  assert.match(ctrl.getState().captureError, /consentimiento/i);

  // Grant consent -> record -> stop & save
  ctrl.setConsent(true);
  await ctrl.startRecording();
  assert.equal(ctrl.getState().captureState, "recording");
  ctrl.stopRecording();
  await flushMicrotasks(10);

  assert.equal(ctrl.getState().recordingStatus, "saved");
  assert.equal(ctrl.getState().hasRecording, true);
  assert.equal(stream.track.stopped, true);

  // Compare: intelligibility focus, matched/missing/extra, disclaimer, NO numeric score
  await ctrl.compare({ spokenTranscript: "The load balancer drains targets", learnerNotes: "clear pace" });
  const cmp = ctrl.getState().compare.result;
  assert.equal(cmp.recording_status, "recorded");
  assert.deepEqual(cmp.matched_terms, ["the", "load", "balancer", "drains", "targets"]);
  assert.deepEqual(cmp.missing_terms, ["unhealthy"]);
  assert.equal("score" in cmp, false);
  assert.ok(cmp.evaluation_disclaimer.length > 0);

  // Delete removes recording and invalidates recorded compare result
  await ctrl.deleteRecording();
  assert.equal(ctrl.getState().recordingStatus, "none");
  assert.equal(ctrl.getState().hasRecording, false);
  assert.equal(ctrl.getState().compare.result, null);

  // Demo mode comparison works offline without calling API
  ctrl.setDemoMode(true);
  ctrl.openCard(SAMPLE_CARD);
  ctrl.toggleFallbackMode(true);
  await ctrl.compare({ spokenTranscript: "load balancer" });
  assert.equal(ctrl.getState().compare.result.recording_status, "microphone_denied_fallback");
});

test("#136: saved clip A is preserved when revisit starts B before GET resolves; transient GET 503 allows recovery", async () => {
  const urls = makeUrlTracker();
  const { FakeMediaRecorder } = makeFakeRecorderClass();
  const getDef = deferred();
  const stream = makeFakeStream();
  let getCalls = 0;

  const apiClient = {
    getPronunciationRecording() {
      getCalls += 1;
      if (getCalls === 1) return getDef.promise;
      return Promise.resolve({ ok: false, status: 503, blob: null, etag: "", takeId: "", error: "503" });
    },
    uploadPronunciationRecording: async () => ({ ok: true, status: 201, etag: '"r0:b"', takeId: "b" }),
    deletePronunciationRecording: async () => ({ ok: true, status: 204, etag: '"r1:none"', clipDeleted: true }),
    comparePronunciation: async () => ({ ok: true, status: 200, data: {} }),
  };

  const ctrl = createPronunciationController({
    apiClient,
    storage: makeMemoryStorage(),
    getUserMedia: async () => stream,
    MediaRecorderCtor: FakeMediaRecorder,
    ...urls,
  });

  ctrl.setConsent(true);
  ctrl.openCard(SAMPLE_CARD);
  // Start take B BEFORE restore GET resolves
  await ctrl.startRecording();
  assert.equal(ctrl.getState().captureState, "recording");

  // Now restore GET resolves with take A
  getDef.resolve({
    ok: true,
    status: 200,
    blob: new Blob(["clip-A"], { type: "audio/webm" }),
    etag: '"r0:take-A"',
    takeId: "take-A",
  });
  await flushMicrotasks(10);

  // Cancel take B -> take A MUST remain saved with playback URL & Delete available
  ctrl.cancelRecording();
  assert.equal(ctrl.getState().captureState, "idle");
  assert.equal(ctrl.getState().recordingStatus, "saved");
  assert.equal(ctrl.getState().hasRecording, true);
  assert.equal(ctrl.getState().recordingEtag, '"r0:take-A"');

  // Transient 503 on another card enters error state for retry/delete recovery
  ctrl.openCard({ ...SAMPLE_CARD, card_id: "99" });
  await flushMicrotasks(10);
  assert.equal(ctrl.getState().recordingStatus, "error");
});

test("#136: automatic microphone-denied fallback invalidates in-flight recorded Compare", async () => {
  const micDef = deferred();
  const cmpDef = deferred();
  const apiClient = {
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: new Blob(["A"], { type: "audio/webm" }),
      etag: '"r0:A"',
      takeId: "A",
    }),
    comparePronunciation: () => cmpDef.promise,
  };

  const ctrl = createPronunciationController({
    apiClient,
    storage: makeMemoryStorage(),
    getUserMedia: () => micDef.promise,
    ...makeUrlTracker(),
  });

  ctrl.setConsent(true);
  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);

  // Start compare, then request mic -> mic rejects -> auto-fallback invalidates in-flight compare
  const cmpPromise = ctrl.compare({ spokenTranscript: "load balancer" });
  const micPromise = ctrl.startRecording();
  micDef.reject(Object.assign(new Error("Denied"), { name: "NotAllowedError" }));
  await micPromise;

  cmpDef.resolve({
    ok: true,
    status: 200,
    data: { recording_status: "recorded", has_recording: true },
  });
  await cmpPromise;

  assert.equal(ctrl.getState().captureState, "microphone_denied_fallback");
  assert.equal(ctrl.getState().compare.result, null);
});

test("#138: cross-navigation upload 201, bfcache delete 204, and failed delete 503 during upload 201", async () => {
  const urls = makeUrlTracker();
  const { FakeMediaRecorder } = makeFakeRecorderClass({ autoStop: true, dataText: "take-B" });
  const postDef = deferred();
  let serverClip = null;

  const apiClient = {
    getPronunciationRecording: async () => {
      if (!serverClip) return { ok: false, status: 404, blob: null, etag: '"r0:none"', takeId: "" };
      return { ok: true, status: 200, blob: serverClip.blob, etag: serverClip.etag, takeId: serverClip.takeId };
    },
    uploadPronunciationRecording: () => postDef.promise,
    deletePronunciationRecording: async () => ({ ok: true, status: 204, etag: '"r1:none"', clipDeleted: true }),
  };

  const ctrl = createPronunciationController({
    apiClient,
    storage: makeMemoryStorage(),
    getUserMedia: async () => makeFakeStream(),
    MediaRecorderCtor: FakeMediaRecorder,
    createTakeId: () => "take-1",
    ...urls,
  });

  ctrl.setConsent(true);
  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  await ctrl.startRecording();
  ctrl.stopRecording();
  await flushMicrotasks(6);

  // Navigate away while POST is pending, then reopen (GET returns 404)
  ctrl.closeCard();
  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);

  // POST now returns 201 -> UI MUST reflect saved clip with Delete control
  serverClip = { blob: new Blob(["take-B"], { type: "audio/webm" }), etag: '"r0:take-1"', takeId: "take-1" };
  postDef.resolve({ ok: true, status: 201, etag: '"r0:take-1"', takeId: "take-1" });
  await flushMicrotasks(10);

  assert.equal(ctrl.getState().recordingStatus, "saved");
  assert.equal(ctrl.getState().hasRecording, true);

  // Now test #138 finding 2: start Delete, navigate away, reopen before DELETE finishes (GET reads clip), then DELETE 204
  const delDef = deferred();
  apiClient.deletePronunciationRecording = () => delDef.promise;
  const delPromise = ctrl.deleteRecording();
  ctrl.closeCard();
  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  assert.equal(ctrl.getState().hasRecording, true);

  serverClip = null;
  delDef.resolve({ ok: true, status: 204, etag: '"r1:none"', clipDeleted: true });
  await delPromise;
  await flushMicrotasks(8);
  assert.equal(ctrl.getState().hasRecording, false);
  assert.equal(ctrl.getState().recordingStatus, "none");

  // Now test #138 finding 3: Take A saved, upload B, click Delete -> DELETE 503, POST 201 -> UI reconciles to B
  serverClip = { blob: new Blob(["A"], { type: "audio/webm" }), etag: '"r1:A"', takeId: "A" };
  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  assert.equal(ctrl.getState().recordingEtag, '"r1:A"');

  const postB = deferred();
  const delFail = deferred();
  apiClient.uploadPronunciationRecording = () => postB.promise;
  apiClient.deletePronunciationRecording = () => delFail.promise;

  await ctrl.startRecording();
  ctrl.stopRecording();
  await flushMicrotasks(6);

  const delFailPromise = ctrl.deleteRecording();
  delFail.resolve({ ok: false, status: 503, etag: "", error: "503" });
  await delFailPromise;

  serverClip = { blob: new Blob(["B"], { type: "audio/webm" }), etag: '"r1:B"', takeId: "B" };
  postB.resolve({ ok: true, status: 201, etag: '"r1:B"', takeId: "B" });
  await flushMicrotasks(12);

  assert.equal(ctrl.getState().recordingStatus, "saved");
  assert.equal(ctrl.getState().recordingEtag, '"r1:B"');
});

test("#140 & #142: consent withdrawal during stopping prevents upload; Delete aborts stopping; late cancel stop ignores B", async () => {
  const { FakeMediaRecorder, instances } = makeFakeRecorderClass({ autoStop: false });
  let uploadCalls = 0;
  const apiClient = {
    getPronunciationRecording: async () => ({ ok: false, status: 404, blob: null, etag: '"r0:none"', takeId: "" }),
    uploadPronunciationRecording: async () => {
      uploadCalls += 1;
      return { ok: true, status: 201, etag: '"r0:x"', takeId: "x" };
    },
    deletePronunciationRecording: async () => ({ ok: true, status: 204, etag: '"r1:none"', clipDeleted: true }),
  };

  const ctrl = createPronunciationController({
    apiClient,
    storage: makeMemoryStorage(),
    getUserMedia: async () => makeFakeStream(),
    MediaRecorderCtor: FakeMediaRecorder,
    ...makeUrlTracker(),
  });

  ctrl.setConsent(true);
  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(6);

  // #140 finding 1: click stopRecording ("Detener y guardar"), withdraw consent BEFORE async onstop fires
  await ctrl.startRecording();
  const rec1 = instances[0];
  ctrl.stopRecording();
  assert.equal(ctrl.getState().captureState, "stopping");
  ctrl.setConsent(false);
  assert.equal(ctrl.getState().captureState, "idle");
  rec1.emitStop("withdrawn-audio");
  await flushMicrotasks(10);
  assert.equal(uploadCalls, 0);

  // #142 finding 2: Delete while replacement capture is stopping aborts it before onstop
  ctrl.setConsent(true);
  await ctrl.startRecording();
  const rec2 = instances[1];
  ctrl.stopRecording();
  assert.equal(ctrl.getState().captureState, "stopping");
  await ctrl.deleteRecording();
  rec2.emitStop("should-not-upload");
  await flushMicrotasks(10);
  assert.equal(uploadCalls, 0);

  // #142 finding 3: Cancel take A, start take B, then A's late onstop fires -> B remains recording
  await ctrl.startRecording();
  const recA = instances[2];
  ctrl.cancelRecording();
  await ctrl.startRecording();
  const recB = instances[3];
  assert.equal(ctrl.getState().captureState, "recording");
  recA.emitStop("late-A");
  await flushMicrotasks(6);
  assert.equal(ctrl.getState().captureState, "recording");
  assert.equal(recB.state, "recording");
  assert.equal(uploadCalls, 0);
});

test("#140: overlapping POST/DELETE completions reconcile regardless of arrival order", async () => {
  const { FakeMediaRecorder } = makeFakeRecorderClass({ autoStop: true, dataText: "B" });
  const postDef = deferred();
  const delDef = deferred();
  let serverClip = null;

  const apiClient = {
    getPronunciationRecording: async () => {
      if (!serverClip) return { ok: false, status: 404, blob: null, etag: '"r1:none"', takeId: "" };
      return { ok: true, status: 200, blob: serverClip.blob, etag: serverClip.etag, takeId: serverClip.takeId };
    },
    uploadPronunciationRecording: () => postDef.promise,
    deletePronunciationRecording: () => delDef.promise,
  };

  const ctrl = createPronunciationController({
    apiClient,
    storage: makeMemoryStorage(),
    getUserMedia: async () => makeFakeStream(),
    MediaRecorderCtor: FakeMediaRecorder,
    ...makeUrlTracker(),
  });

  ctrl.setConsent(true);
  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(6);

  // Case B: DELETE 204 arrives before POST 201, server actually deleted B (serverClip = null)
  await ctrl.startRecording();
  ctrl.stopRecording();
  await flushMicrotasks(6);
  const delP = ctrl.deleteRecording();
  delDef.resolve({ ok: true, status: 204, etag: '"r1:none"', clipDeleted: true });
  await delP;

  postDef.resolve({ ok: true, status: 201, etag: '"r0:B"', takeId: "B" });
  await flushMicrotasks(12);
  assert.equal(ctrl.getState().hasRecording, false);
  assert.equal(ctrl.getState().recordingStatus, "none");
});

test("#142 & #144: withdrawn AbortError sends targeted takeId DELETE (preserves A), survives Demo mode switch, and 503 replacement restores A", async () => {
  const { FakeMediaRecorder } = makeFakeRecorderClass({ autoStop: true, dataText: "B" });
  const timers = makeTimerHarness();
  const deletedTakeIds = [];
  let serverClip = { blob: new Blob(["A"], { type: "audio/webm" }), etag: '"r0:take-A"', takeId: "take-A" };
  let deleteShouldFail = false;

  const apiClient = {
    getPronunciationRecording: async () => {
      if (!serverClip) return { ok: false, status: 404, blob: null, etag: '"r1:none"', takeId: "" };
      return {
        ok: true,
        status: 200,
        blob: serverClip.blob,
        etag: serverClip.etag,
        takeId: serverClip.takeId,
      };
    },
    uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          resolve({ ok: false, status: -1, etag: "", takeId: "take-B", aborted: true, error: "Aborted" });
        });
      }),
    deletePronunciationRecording: async (_cardId, { takeId }) => {
      deletedTakeIds.push(takeId);
      if (deleteShouldFail) {
        return { ok: false, status: 503, etag: "", clipDeleted: false, error: "503" };
      }
      if (takeId && serverClip && serverClip.takeId !== takeId) {
        return { ok: true, status: 204, etag: serverClip.etag, clipDeleted: false };
      }
      serverClip = null;
      return { ok: true, status: 204, etag: '"r1:none"', clipDeleted: true };
    },
  };

  const ctrl = createPronunciationController({
    apiClient,
    storage: makeMemoryStorage(),
    getUserMedia: async () => makeFakeStream(),
    MediaRecorderCtor: FakeMediaRecorder,
    createTakeId: () => "take-B",
    ...timers,
    ...makeUrlTracker(),
  });

  ctrl.setConsent(true);
  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  assert.equal(ctrl.getState().recordingEtag, '"r0:take-A"');

  // Start replacement B, withdraw consent while fetch aborts -> targeted DELETE for take-B preserves take-A!
  await ctrl.startRecording();
  ctrl.stopRecording();
  await flushMicrotasks(6);
  ctrl.setConsent(false);
  await flushMicrotasks(12);

  assert.ok(deletedTakeIds.includes("take-B"));
  assert.equal(serverClip.takeId, "take-A");
  assert.equal(ctrl.getState().recordingEtag, '"r0:take-A"');

  // #144 finding 3: cleanup 503 state persists across Demo mode switches
  deleteShouldFail = true;
  serverClip = null;
  const card2 = { ...SAMPLE_CARD, card_id: "43" };
  apiClient.getPronunciationRecording = async () => ({
    ok: false,
    status: 404,
    blob: null,
    etag: '"r0:none"',
    takeId: "",
  });
  ctrl.setConsent(true);
  ctrl.openCard(card2);
  await flushMicrotasks(8);
  await ctrl.startRecording();
  ctrl.stopRecording();
  await flushMicrotasks(6);
  ctrl.setConsent(false);
  await flushMicrotasks(12);

  assert.equal(ctrl.getState().hasPendingCleanup, true);
  // Switch to Demo mode and back to real mode -> pending cleanup state MUST NOT be cleared!
  ctrl.setDemoMode(true);
  ctrl.openCard(card2);
  ctrl.setDemoMode(false);
  ctrl.openCard(card2);
  await flushMicrotasks(8);
  assert.equal(ctrl.getState().hasPendingCleanup, true);
  assert.equal(ctrl.getState().hasRecording, false);
});

test("#144 finding 4 & #146 finding 3 & 4: reopen during upload 503 restores A; paused hash aborted on Delete; DELETE 204 clears A immediately", async () => {
  const { FakeMediaRecorder } = makeFakeRecorderClass({ autoStop: true, dataText: "B" });
  const hashDef = deferred();
  let usePausedHash = true;
  let uploadCalls = 0;

  const apiClient = {
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: new Blob(["A"], { type: "audio/webm" }),
      etag: '"r0:A"',
      takeId: "A",
    }),
    uploadPronunciationRecording: async () => {
      uploadCalls += 1;
      return { ok: false, status: 503, etag: "", error: "503" };
    },
    deletePronunciationRecording: async () => ({ ok: true, status: 204, etag: '"r1:none"', clipDeleted: true }),
  };

  const ctrl = createPronunciationController({
    apiClient,
    storage: makeMemoryStorage(),
    getUserMedia: async () => makeFakeStream(),
    MediaRecorderCtor: FakeMediaRecorder,
    hashBlob: () => (usePausedHash ? hashDef.promise : Promise.resolve("hash-val")),
    ...makeUrlTracker(),
  });

  // #146 finding 3: Delete while blob hash is paused prevents upload when hash resolves
  ctrl.setConsent(true);
  usePausedHash = false;
  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  usePausedHash = true;
  await ctrl.startRecording();
  ctrl.stopRecording();
  await flushMicrotasks(4);
  await ctrl.deleteRecording();
  hashDef.resolve("late-hash");
  await flushMicrotasks(10);
  assert.equal(uploadCalls, 0);

  // #144 finding 4: reopen while replacement B is pending, GET returns A, then B fails with 503 -> A is restored
  usePausedHash = false;
  const card44 = { ...SAMPLE_CARD, card_id: "44" };
  const postB = deferred();
  apiClient.uploadPronunciationRecording = () => postB.promise;
  ctrl.openCard(card44);
  await flushMicrotasks(8);
  await ctrl.startRecording();
  ctrl.stopRecording();
  await flushMicrotasks(6);
  // Reopen card while B is pending
  ctrl.openCard(card44);
  await flushMicrotasks(8);
  postB.resolve({ ok: false, status: 503, etag: "", error: "503" });
  await flushMicrotasks(10);
  assert.equal(ctrl.getState().recordingStatus, "saved");
  assert.equal(ctrl.getState().recordingEtag, '"r0:A"');

  // #146 finding 4: DELETE 204 while replacement POST is pending immediately clears A's playable URL
  const postC = deferred();
  apiClient.uploadPronunciationRecording = () => postC.promise;
  await ctrl.startRecording();
  ctrl.stopRecording();
  await flushMicrotasks(6);
  await ctrl.deleteRecording();
  assert.equal(ctrl.getState().hasRecording, false);
  assert.equal(ctrl.getState().recordingUrl, "");
  assert.equal(ctrl.getState().recordingStatus, "uploading");
});

test("#148 & #162: cleanup 204 refreshes open card to show C (even with earlier marker); unchanged poll does not re-render; Compare invalidated on cancel/404", async () => {
  const urls = makeUrlTracker();
  const storage = makeMemoryStorage();
  const sharedStore = createPronunciationSharedStore(storage);
  const timers = makeTimerHarness();

  // Pre-seed two withdrawn markers: an earlier one that fails with 503 and a second that succeeds 204
  sharedStore.markWithdrawn("42", { takeId: "old-stuck" });
  sharedStore.markWithdrawn("42", { takeId: "take-B" });

  let serverClip = { blob: new Blob(["C"], { type: "audio/webm" }), etag: '"r2:take-C"', takeId: "take-C" };
  const apiClient = {
    getPronunciationRecording: async () => {
      if (!serverClip) return { ok: false, status: 404, blob: null, etag: '"r2:none"', takeId: "" };
      return { ok: true, status: 200, blob: serverClip.blob, etag: serverClip.etag, takeId: serverClip.takeId };
    },
    deletePronunciationRecording: async (_cardId, { takeId }) => {
      if (takeId === "old-stuck") {
        return { ok: false, status: 503, etag: "", clipDeleted: false, error: "503" };
      }
      return { ok: true, status: 204, etag: serverClip ? serverClip.etag : '"r2:none"', clipDeleted: false };
    },
    comparePronunciation: async (_cardId, payload) =>
      computeDemoComparison(SAMPLE_CARD, payload, true),
  };

  let renderCount = 0;
  const ctrl = createPronunciationController({
    apiClient,
    sharedStore,
    onChange: () => {
      renderCount += 1;
    },
    ...timers,
    ...urls,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(14);

  // Even though "old-stuck" remains pending, cleanup 204 for take-B refreshed the open card to show take-C!
  assert.equal(ctrl.getState().recordingStatus, "saved");
  assert.equal(ctrl.getState().recordingEtag, '"r2:take-C"');
  assert.equal(ctrl.getState().hasRecording, true);
  assert.ok(timers.active.size > 0, "cleanup retry timer must stay scheduled for remaining marker");

  // #148 finding 4: background poll seeing exact same take-C must NOT revoke URL or trigger re-render
  const rendersBefore = renderCount;
  const createdBefore = urls.created.length;
  const revokedBefore = urls.revoked.length;
  ctrl.handlePageShow();
  await flushMicrotasks(10);
  assert.equal(urls.created.length, createdBefore);
  assert.equal(urls.revoked.length, revokedBefore);
  assert.equal(renderCount, rendersBefore);

  // #162 finding 2: 404 during refresh invalidates recorded Compare even when no clip was displayed
  await ctrl.compare({ spokenTranscript: "load balancer" });
  assert.equal(ctrl.getState().compare.result.recording_status, "recorded");
  serverClip = null;
  ctrl.handlePageShow();
  await flushMicrotasks(10);
  assert.equal(ctrl.getState().compare.result, null);
});

test("#150, #152, #154, #156, #158: 412 never retries over unseen/other-tab clip or delete; fresh tab reads shared tombstones; delayed 201 & manual 204 guarded", async () => {
  const storage = makeMemoryStorage();
  const sharedStore = createPronunciationSharedStore(storage);
  const { FakeMediaRecorder } = makeFakeRecorderClass({ autoStop: true, dataText: "same-bytes" });

  let postCount = 0;
  let serverClip = { blob: new Blob(["same-bytes"], { type: "audio/webm" }), etag: '"r0:tabB-C"', takeId: "tabB-C" };
  const apiClient = {
    getPronunciationRecording: async () => {
      if (!serverClip) return { ok: false, status: 404, blob: null, etag: '"r1:none"', takeId: "" };
      return {
        ok: true,
        status: 200,
        blob: serverClip.blob,
        etag: serverClip.etag,
        takeId: serverClip.takeId,
      };
    },
    uploadPronunciationRecording: async () => {
      postCount += 1;
      return { ok: false, status: 412, etag: '"r0:tabB-C"', error: "412" };
    },
    deletePronunciationRecording: async () => ({ ok: true, status: 204, etag: '"r1:none"', clipDeleted: true }),
  };

  // #154/#156/#158: 412 on byte-identical clip C under different ETag NEVER retries POST to overwrite C
  const ctrl = createPronunciationController({
    apiClient,
    sharedStore,
    getUserMedia: async () => makeFakeStream(),
    MediaRecorderCtor: FakeMediaRecorder,
    createTakeId: () => "tabA-1",
    ...makeUrlTracker(),
  });
  ctrl.setConsent(true);
  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  await ctrl.startRecording();
  ctrl.stopRecording();
  await flushMicrotasks(12);
  assert.equal(postCount, 1, "412 must never silently retry POST to overwrite another tab's clip");
  assert.equal(ctrl.getState().recordingEtag, '"r0:tabB-C"');

  // #154 finding 2: network error (status 0) during withdrawn upload keeps marker for fresh tab
  const postNetErr = deferred();
  apiClient.uploadPronunciationRecording = () => postNetErr.promise;
  apiClient.deletePronunciationRecording = async () => ({ ok: false, status: 503, etag: "", clipDeleted: false });
  await ctrl.startRecording();
  ctrl.stopRecording();
  await flushMicrotasks(6);
  ctrl.setConsent(false);
  postNetErr.resolve({ ok: false, status: 0, etag: "", takeId: "tabA-1", error: "Network error" });
  await flushMicrotasks(10);
  assert.equal(sharedStore.isTakePendingWithdrawn("42", "tabA-1"), true);

  // Fresh controller/tab opens card and sees the persisted withdrawal marker -> suppresses withdrawn clip
  serverClip = { blob: new Blob(["withdrawn"], { type: "audio/webm" }), etag: '"r0:tabA-1"', takeId: "tabA-1" };
  let freshCleanupDeletes = 0;
  const freshCtrl = createPronunciationController({
    apiClient: {
      ...apiClient,
      deletePronunciationRecording: async (_id, { takeId }) => {
        if (takeId === "tabA-1") freshCleanupDeletes += 1;
        serverClip = null;
        return { ok: true, status: 204, etag: '"r1:none"', clipDeleted: true };
      },
    },
    sharedStore,
    ...makeUrlTracker(),
  });
  freshCtrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(12);
  assert.equal(freshCtrl.getState().hasRecording, false);
  assert.ok(freshCleanupDeletes >= 1);

  // #156 finding 3: Tab B hashes stale withdrawn clip while Tab A deletes it -> Tab B rejects stale response
  const tabBHash = deferred();
  sharedStore.markWithdrawn("77", { takeId: "w-77", etag: '"r0:w-77"' });
  const tabBCtrl = createPronunciationController({
    apiClient: {
      getPronunciationRecording: async () => ({
        ok: true,
        status: 200,
        blob: new Blob(["w"], { type: "audio/webm" }),
        etag: '"r0:w-77"',
        takeId: "w-77",
      }),
      deletePronunciationRecording: async () => ({ ok: true, status: 204, etag: '"r1:none"', clipDeleted: true }),
    },
    sharedStore,
    hashBlob: () => tabBHash.promise,
    ...makeUrlTracker(),
  });
  tabBCtrl.openCard({ ...SAMPLE_CARD, card_id: "77" });
  await flushMicrotasks(4);
  // Tab A finishes deleting & marks cleaned (tombstone retained!)
  sharedStore.markWithdrawnCleaned("77", "w-77", { etag: '"r0:w-77"' });
  tabBHash.resolve("hash-w-77");
  await flushMicrotasks(10);
  assert.equal(tabBCtrl.getState().hasRecording, false);
  assert.equal(tabBCtrl.getState().recordingUrl, "");

  // #158 finding 2: delayed 201 checks shared deletion record before making deleted clip playable
  const card88 = { ...SAMPLE_CARD, card_id: "88" };
  const delayed201 = deferred();
  const ctrl88 = createPronunciationController({
    apiClient: {
      getPronunciationRecording: async () => ({ ok: false, status: 404, blob: null, etag: '"r1:none"', takeId: "" }),
      uploadPronunciationRecording: () => delayed201.promise,
    },
    sharedStore,
    getUserMedia: async () => makeFakeStream(),
    MediaRecorderCtor: FakeMediaRecorder,
    createTakeId: () => "t-88",
    ...makeUrlTracker(),
  });
  ctrl88.setConsent(true);
  ctrl88.openCard(card88);
  await flushMicrotasks(6);
  await ctrl88.startRecording();
  ctrl88.stopRecording();
  await flushMicrotasks(6);
  // Tab B deletes t-88 and marks it deleted in shared storage BEFORE Tab A's 201 arrives
  sharedStore.markDeleted("88", { etag: '"r0:t-88"', takeId: "t-88" });
  delayed201.resolve({ ok: true, status: 201, etag: '"r0:t-88"', takeId: "t-88" });
  await flushMicrotasks(10);
  assert.equal(ctrl88.getState().hasRecording, false);

  // #158 finding 3: delayed manual DELETE 204 for A never hides newer take C restored via pageshow
  const delA = deferred();
  let clipOnServer = { blob: new Blob(["A"], { type: "audio/webm" }), etag: '"r0:A"', takeId: "A" };
  const ctrl55 = createPronunciationController({
    apiClient: {
      getPronunciationRecording: async () => ({
        ok: true,
        status: 200,
        blob: clipOnServer.blob,
        etag: clipOnServer.etag,
        takeId: clipOnServer.takeId,
      }),
      deletePronunciationRecording: () => delA.promise,
    },
    sharedStore,
    ...makeUrlTracker(),
  });
  ctrl55.openCard({ ...SAMPLE_CARD, card_id: "55" });
  await flushMicrotasks(8);
  assert.equal(ctrl55.getState().recordingEtag, '"r0:A"');
  const delAPromise = ctrl55.deleteRecording();
  // Another tab saves C and pageshow restores C before delayed 204 arrives
  clipOnServer = { blob: new Blob(["C"], { type: "audio/webm" }), etag: '"r1:C"', takeId: "C" };
  ctrl55.handlePageShow();
  await flushMicrotasks(8);
  assert.equal(ctrl55.getState().recordingEtag, '"r1:C"');
  delA.resolve({ ok: true, status: 204, etag: '"r1:none"', clipDeleted: true });
  await delAPromise;
  await flushMicrotasks(6);
  assert.equal(ctrl55.getState().hasRecording, true);
  assert.equal(ctrl55.getState().recordingEtag, '"r1:C"');
});

test("#160: real api 412 body-read abort preserves 412; 404 during replacement clears evicted clip; pageshow stale guard", async () => {
  // 1) Real api.uploadPronunciationRecording preserves 412 even if body read aborts!
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  globalThis.fetch = async () => ({
    ok: false,
    status: 412,
    headers: new Headers({ etag: '"r0:other-tab"' }),
    text: async () => {
      controller.abort();
      const err = new Error("Body read aborted");
      err.name = "AbortError";
      throw err;
    },
  });
  try {
    const res = await api.uploadPronunciationRecording(
      "42",
      new Blob(["bytes"], { type: "audio/webm" }),
      { takeId: "t-1", ifMatch: '"r0:none"', signal: controller.signal }
    );
    assert.equal(res.status, 412);
    assert.equal(res.etag, '"r0:other-tab"');
    assert.equal(res.aborted, true);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 2) 404 refresh during replacement upload clears evicted take so subsequent 503 never resurrects it
  const { FakeMediaRecorder } = makeFakeRecorderClass({ autoStop: true, dataText: "B" });
  const postB = deferred();
  let clipExists = true;
  const apiClient = {
    getPronunciationRecording: async () => {
      if (!clipExists) return { ok: false, status: 404, blob: null, etag: '"r0:none"', takeId: "" };
      return { ok: true, status: 200, blob: new Blob(["A"], { type: "audio/webm" }), etag: '"r0:A"', takeId: "A" };
    },
    uploadPronunciationRecording: () => postB.promise,
  };
  const ctrl = createPronunciationController({
    apiClient,
    storage: makeMemoryStorage(),
    getUserMedia: async () => makeFakeStream(),
    MediaRecorderCtor: FakeMediaRecorder,
    ...makeUrlTracker(),
  });
  ctrl.setConsent(true);
  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  assert.equal(ctrl.getState().hasRecording, true);

  await ctrl.startRecording();
  ctrl.stopRecording();
  await flushMicrotasks(6);
  // Server evicts A; refresh observes 404 while B is in flight
  clipExists = false;
  ctrl.handlePageShow();
  await flushMicrotasks(8);
  // Now B fails with 503 -> evicted A MUST NOT be resurrected!
  postB.resolve({ ok: false, status: 503, etag: "", error: "503" });
  await flushMicrotasks(8);
  assert.equal(ctrl.getState().hasRecording, false);
  assert.equal(ctrl.getState().recordingUrl, "");

  // 3) pageshow stale-response guard: delayed pageshow GET for A never overwrites newer 201 upload B
  const pageshowGet = deferred();
  let returnDeferredGet = false;
  apiClient.getPronunciationRecording = () => {
    if (returnDeferredGet) return pageshowGet.promise;
    return Promise.resolve({ ok: false, status: 404, blob: null, etag: '"r0:none"', takeId: "" });
  };
  apiClient.uploadPronunciationRecording = async () => ({
    ok: true,
    status: 201,
    etag: '"r0:B"',
    takeId: "B",
  });

  ctrl.openCard({ ...SAMPLE_CARD, card_id: "66" });
  await flushMicrotasks(8);
  returnDeferredGet = true;
  ctrl.handlePageShow(); // starts GET for stale A
  await ctrl.startRecording();
  ctrl.stopRecording(); // uploads B -> 201
  await flushMicrotasks(10);
  assert.equal(ctrl.getState().recordingEtag, '"r0:B"');

  // Now delayed pageshow GET resolves with stale A -> MUST be ignored!
  pageshowGet.resolve({
    ok: true,
    status: 200,
    blob: new Blob(["stale-A"], { type: "audio/webm" }),
    etag: '"r0:A"',
    takeId: "A",
  });
  await flushMicrotasks(10);
  assert.equal(ctrl.getState().recordingEtag, '"r0:B"');
});

test("#162 finding 3: MediaRecorder constructor failure stops acquired stream tracks and enters fallback", async () => {
  const stream = makeFakeStream();
  class ThrowingMediaRecorder {
    constructor() {
      const err = new Error("NotSupportedError");
      err.name = "NotSupportedError";
      throw err;
    }
  }

  const ctrl = createPronunciationController({
    apiClient: {
      getPronunciationRecording: async () => ({ ok: false, status: 404, blob: null, etag: '"r0:none"', takeId: "" }),
    },
    storage: makeMemoryStorage(),
    getUserMedia: async () => stream,
    MediaRecorderCtor: ThrowingMediaRecorder,
    ...makeUrlTracker(),
  });

  ctrl.setConsent(true);
  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(6);

  await ctrl.startRecording();
  assert.equal(stream.track.stopped, true, "acquired microphone track must be stopped immediately");
  assert.equal(ctrl.getState().captureState, "microphone_denied_fallback");
});

test("#163 Sol R1 finding 1: Delete after a 503 restore never sends an unguarded DELETE", async () => {
  const deleteCalls = [];
  let getCalls = 0;
  const apiClient = {
    getPronunciationRecording: async () => {
      getCalls += 1;
      return { ok: false, status: 503, blob: null, etag: "", takeId: "", error: "503" };
    },
    uploadPronunciationRecording: async () => ({ ok: true, status: 201, etag: '"r0:x"', takeId: "x" }),
    deletePronunciationRecording: async (cardId, opts) => {
      deleteCalls.push(opts);
      return { ok: true, status: 204, etag: '"r1:none"', clipDeleted: true };
    },
    comparePronunciation: async () => ({ ok: true, status: 200, data: {} }),
  };
  const ctrl = createPronunciationController({
    apiClient,
    storage: makeMemoryStorage(),
    ...makeUrlTracker(),
  });
  ctrl.setConsent(true);
  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(10);
  assert.equal(ctrl.getState().recordingStatus, "error");
  assert.equal(ctrl.getState().canDeleteRecording, false);

  const pending = ctrl.deleteRecording();
  assert.match(ctrl.getState().recordingError, /Recarga la grabación/);
  await pending;
  await flushMicrotasks(10);
  assert.equal(deleteCalls.length, 0, "no DELETE without a known ETag");
  assert.equal(getCalls, 2, "Delete triggers a refresh instead");
});

test("#163 Sol R1 finding 1: Delete after a 404 restore is guarded by the empty-slot ETag", async () => {
  const deleteCalls = [];
  const apiClient = {
    getPronunciationRecording: async () => ({
      ok: false,
      status: 404,
      blob: null,
      etag: '"r0:none"',
      takeId: "",
      error: "",
    }),
    uploadPronunciationRecording: async () => ({ ok: true, status: 201, etag: '"r0:x"', takeId: "x" }),
    deletePronunciationRecording: async (cardId, opts) => {
      deleteCalls.push(opts);
      return { ok: false, status: 412, etag: '"r0:C"', clipDeleted: false, error: "412" };
    },
    comparePronunciation: async () => ({ ok: true, status: 200, data: {} }),
  };
  const ctrl = createPronunciationController({
    apiClient,
    storage: makeMemoryStorage(),
    ...makeUrlTracker(),
  });
  ctrl.setConsent(true);
  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(10);
  assert.equal(ctrl.getState().canDeleteRecording, true);
  await ctrl.deleteRecording();
  await flushMicrotasks(10);
  assert.equal(deleteCalls.length, 1);
  assert.equal(deleteCalls[0].ifMatch, '"r0:none"');
});

test("#163 Sol R1 finding 2: an older 404 cannot clear take C loaded by a newer pageshow restore", async () => {
  const first = deferred();
  let getCalls = 0;
  const apiClient = {
    getPronunciationRecording() {
      getCalls += 1;
      if (getCalls === 1) return first.promise;
      return Promise.resolve({
        ok: true,
        status: 200,
        blob: new Blob(["clip-C"], { type: "audio/webm" }),
        etag: '"r0:take-C"',
        takeId: "take-C",
      });
    },
    uploadPronunciationRecording: async () => ({ ok: true, status: 201, etag: '"r0:x"', takeId: "x" }),
    deletePronunciationRecording: async () => ({ ok: true, status: 204, etag: '"r1:none"', clipDeleted: true }),
    comparePronunciation: async () => ({ ok: true, status: 200, data: {} }),
  };
  const ctrl = createPronunciationController({
    apiClient,
    storage: makeMemoryStorage(),
    ...makeUrlTracker(),
  });
  ctrl.setConsent(true);
  ctrl.openCard(SAMPLE_CARD);
  ctrl.handlePageShow();
  await flushMicrotasks(10);
  assert.equal(ctrl.getState().recordingStatus, "saved");
  assert.equal(ctrl.getState().recordingTakeId, "take-C");

  first.resolve({ ok: false, status: 404, blob: null, etag: '"r0:none"', takeId: "", error: "" });
  await flushMicrotasks(10);
  const s = ctrl.getState();
  assert.equal(s.recordingStatus, "saved");
  assert.equal(s.hasRecording, true);
  assert.equal(s.recordingTakeId, "take-C");
  assert.ok(s.recordingUrl);
});

test("#163 Sol R1 finding 3: deleting a take in one controller drops it from another sharing storage", async () => {
  const storage = makeMemoryStorage();
  const urlsA = makeUrlTracker();
  const urlsB = makeUrlTracker();
  let serverHasClip = true;
  const makeApi = () => ({
    getPronunciationRecording: async () =>
      serverHasClip
        ? {
            ok: true,
            status: 200,
            blob: new Blob(["clip-A"], { type: "audio/webm" }),
            etag: '"r0:take-A"',
            takeId: "take-A",
          }
        : { ok: false, status: 404, blob: null, etag: '"r1:none"', takeId: "", error: "" },
    uploadPronunciationRecording: async () => ({ ok: true, status: 201, etag: '"r0:x"', takeId: "x" }),
    deletePronunciationRecording: async () => {
      serverHasClip = false;
      return { ok: true, status: 204, etag: '"r1:none"', clipDeleted: true };
    },
    comparePronunciation: async () => ({ ok: true, status: 200, data: {} }),
  });
  const ctrlA = createPronunciationController({ apiClient: makeApi(), storage, ...urlsA });
  const ctrlB = createPronunciationController({ apiClient: makeApi(), storage, ...urlsB });
  for (const ctrl of [ctrlA, ctrlB]) {
    ctrl.setConsent(true);
    ctrl.openCard(SAMPLE_CARD);
  }
  await flushMicrotasks(10);
  assert.equal(ctrlB.getState().hasRecording, true);
  const urlB = ctrlB.getState().recordingUrl;

  await ctrlA.deleteRecording();
  await flushMicrotasks(10);
  assert.equal(ctrlA.getState().hasRecording, false);

  const s = ctrlB.getState();
  assert.equal(s.hasRecording, false);
  assert.equal(s.recordingUrl, "");
  assert.equal(s.recordingStatus, "none");
  assert.ok(urlsB.revoked.includes(urlB), "stale blob URL revoked");

  // storage-event path also reconciles and refreshes without resurrecting A
  ctrlB.handleSharedStoreChange();
  await flushMicrotasks(10);
  assert.equal(ctrlB.getState().hasRecording, false);
});

test("#164: the storage-event handler alone drops a take deleted by another tab", async () => {
  const storage = makeMemoryStorage();
  const urlsA = makeUrlTracker();
  const urlsB = makeUrlTracker();
  let serverHasClip = true;
  const makeApi = () => ({
    getPronunciationRecording: async () =>
      serverHasClip
        ? {
            ok: true,
            status: 200,
            blob: new Blob(["clip-A"], { type: "audio/webm" }),
            etag: '"r0:take-A"',
            takeId: "take-A",
          }
        : { ok: false, status: 404, blob: null, etag: '"r1:none"', takeId: "", error: "" },
    uploadPronunciationRecording: async () => ({ ok: true, status: 201, etag: '"r0:x"', takeId: "x" }),
    deletePronunciationRecording: async () => {
      serverHasClip = false;
      return { ok: true, status: 204, etag: '"r1:none"', clipDeleted: true };
    },
    comparePronunciation: async () => ({ ok: true, status: 200, data: {} }),
  });
  const ctrlA = createPronunciationController({ apiClient: makeApi(), storage, ...urlsA });
  const ctrlB = createPronunciationController({ apiClient: makeApi(), storage, ...urlsB });
  for (const ctrl of [ctrlA, ctrlB]) {
    ctrl.setConsent(true);
    ctrl.openCard(SAMPLE_CARD);
  }
  await flushMicrotasks(10);
  const urlB = ctrlB.getState().recordingUrl;
  assert.ok(urlB);

  const snapshots = [];
  ctrlB.subscribe((snap) => snapshots.push(snap));

  await ctrlA.deleteRecording();
  await flushMicrotasks(10);
  // Nothing has asked B for its state since A deleted the take.
  assert.equal(snapshots.length, 0);
  assert.equal(urlsB.revoked.includes(urlB), false);

  ctrlB.handleSharedStoreChange();
  assert.ok(urlsB.revoked.includes(urlB), "handler itself revokes the stale blob URL");
  assert.ok(snapshots.length >= 1, "handler notifies subscribers");
  assert.equal(snapshots[0].hasRecording, false);
  assert.equal(snapshots[0].recordingUrl, "");
  await flushMicrotasks(10);
  assert.equal(ctrlB.getState().hasRecording, false);
  assert.equal(ctrlB.getState().recordingStatus, "none");
});

test("#164: a cleanup ETag for another tab's take never authorizes a user Delete", async () => {
  const storage = makeMemoryStorage();
  createPronunciationSharedStore(storage).markWithdrawn(SAMPLE_CARD.card_id, {
    takeId: "take-A",
    etag: '"r0:take-A"',
  });
  const deleteCalls = [];
  let getCalls = 0;
  const apiClient = {
    getPronunciationRecording: async () => {
      getCalls += 1;
      return { ok: false, status: 503, blob: null, etag: "", takeId: "", error: "503" };
    },
    uploadPronunciationRecording: async () => ({ ok: true, status: 201, etag: '"r0:x"', takeId: "x" }),
    deletePronunciationRecording: async (cardId, opts) => {
      deleteCalls.push(opts);
      // Targeted cleanup of withdrawn take A leaves another tab's take C in place.
      if (opts?.takeId === "take-A") {
        return { ok: true, status: 204, etag: '"r2:take-C"', clipDeleted: false };
      }
      return { ok: true, status: 204, etag: '"r3:none"', clipDeleted: true };
    },
    comparePronunciation: async () => ({ ok: true, status: 200, data: {} }),
  };
  const timers = makeTimerHarness();
  const ctrl = createPronunciationController({
    apiClient,
    storage,
    scheduleTimer: timers.scheduleTimer,
    cancelTimer: timers.cancelTimer,
    ...makeUrlTracker(),
  });
  ctrl.setConsent(true);
  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(20);

  assert.equal(deleteCalls.length, 1, "only the targeted cleanup DELETE ran");
  assert.equal(deleteCalls[0].takeId, "take-A");
  assert.equal(deleteCalls[0].ifMatch, undefined);
  assert.equal(getCalls, 2, "initial GET and cleanup refresh both failed");
  const s = ctrl.getState();
  assert.equal(s.hasRecording, false);
  assert.equal(s.canDeleteRecording, false, "Delete stays disabled");

  await ctrl.deleteRecording();
  await flushMicrotasks(10);
  assert.equal(deleteCalls.length, 1, "no user DELETE was sent for take C");
  assert.ok(!deleteCalls.some((c) => c?.ifMatch === '"r2:take-C"'));
});

// Minimal in-memory model of the server recording slot per card, including the
// take-id withdrawal tombstones that make a later POST for a withdrawn take fail.
function makeFakeServer() {
  const clips = new Map();
  const withdrawn = new Set();
  const calls = { deletes: [], posts: [] };
  return {
    clips,
    calls,
    api(postGate = null) {
      return {
        async getPronunciationRecording(cardId) {
          const clip = clips.get(String(cardId));
          if (!clip) return { ok: false, status: 404, blob: null, etag: '"r0#empty"', takeId: "" };
          return { ok: true, status: 200, blob: clip.blob, etag: clip.etag, takeId: clip.takeId, expiresIn: 3600 };
        },
        async uploadPronunciationRecording(cardId, blob, { takeId }) {
          calls.posts.push({ cardId: String(cardId), takeId });
          if (postGate) await postGate.promise;
          if (withdrawn.has(`${cardId}/${takeId}`)) {
            return { ok: false, status: 409, etag: "", takeId, error: "withdrawn" };
          }
          const etag = `"r0:${takeId}"`;
          clips.set(String(cardId), { blob, etag, takeId });
          return { ok: true, status: 201, etag, takeId, expiresIn: 3600 };
        },
        async deletePronunciationRecording(cardId, opts = {}) {
          calls.deletes.push({ cardId: String(cardId), ...opts });
          const clip = clips.get(String(cardId));
          if (opts.takeId) {
            withdrawn.add(`${cardId}/${opts.takeId}`);
            const deleted = Boolean(clip && clip.takeId === opts.takeId);
            if (deleted) clips.delete(String(cardId));
            return { ok: true, status: 204, etag: deleted ? '"r1#empty"' : clip?.etag || '"r0#empty"', clipDeleted: deleted };
          }
          clips.delete(String(cardId));
          return { ok: true, status: 204, etag: '"r1#empty"', clipDeleted: Boolean(clip) };
        },
        comparePronunciation: async () => ({ ok: true, status: 200, data: {} }),
      };
    },
  };
}

const OTHER_CARD = { ...SAMPLE_CARD, card_id: "43", back: "Rotate the credentials" };

for (const leaveBy of ["navigating to card B", "switching to Demo mode"]) {
  test(`#165 Sol R1 finding 1: withdrawing consent after ${leaveBy} cancels card A's in-flight upload`, async () => {
    const server = makeFakeServer();
    const postGate = deferred();
    const { FakeMediaRecorder } = makeFakeRecorderClass({ autoStop: true, dataText: "take-A" });
    const urls = makeUrlTracker();
    const ctrl = createPronunciationController({
      apiClient: server.api(postGate),
      storage: makeMemoryStorage(),
      getUserMedia: async () => makeFakeStream(),
      MediaRecorderCtor: FakeMediaRecorder,
      createTakeId: () => "take-A",
      ...urls,
    });
    ctrl.setConsent(true);
    ctrl.openCard(SAMPLE_CARD);
    await flushMicrotasks(10);
    await ctrl.startRecording();
    ctrl.stopRecording();
    await flushMicrotasks(10);
    assert.equal(server.calls.posts.length, 1, "POST A is in flight, not yet committed");

    if (leaveBy === "navigating to card B") {
      ctrl.openCard(OTHER_CARD);
    } else {
      ctrl.setDemoMode(true);
    }
    await flushMicrotasks(10);
    ctrl.setConsent(false);
    await flushMicrotasks(10);
    assert.deepEqual(
      server.calls.deletes.filter((d) => d.cardId === "42").map((d) => d.takeId),
      ["take-A"],
      "targeted cancellation DELETE for card A's take"
    );

    postGate.resolve();
    await flushMicrotasks(20);
    assert.equal(server.clips.has("42"), false, "take A never committed on the server");
    assert.equal(ctrl._getRecord("42").displayedClip, null, "take A never became playable");
    assert.equal(urls.created.length, 0, "no blob URL was ever created for take A");

    if (leaveBy === "switching to Demo mode") ctrl.setDemoMode(false);
    ctrl.openCard(SAMPLE_CARD);
    await flushMicrotasks(20);
    const s = ctrl.getState();
    assert.equal(s.hasRecording, false);
    assert.equal(s.recordingUrl, "");
    assert.equal(s.recordingStatus, "none");
    assert.equal(s.hasPendingCleanup, false);
  });
}

test("#165 Sol R1 finding 1: a withdrawn upload that commits anyway on card A is cleaned up from card B", async () => {
  const server = makeFakeServer();
  const postGate = deferred();
  const { FakeMediaRecorder } = makeFakeRecorderClass({ autoStop: true, dataText: "take-A" });
  const apiClient = server.api(postGate);
  // The cancellation DELETE fails transiently, so the POST still commits.
  let failCancel = true;
  const realDelete = apiClient.deletePronunciationRecording;
  apiClient.deletePronunciationRecording = async (cardId, opts) => {
    if (failCancel) {
      failCancel = false;
      server.calls.deletes.push({ cardId: String(cardId), ...opts, failed: true });
      return { ok: false, status: 503, etag: "", clipDeleted: false, error: "503" };
    }
    return realDelete(cardId, opts);
  };
  const timers = makeTimerHarness();
  const ctrl = createPronunciationController({
    apiClient,
    storage: makeMemoryStorage(),
    getUserMedia: async () => makeFakeStream(),
    MediaRecorderCtor: FakeMediaRecorder,
    createTakeId: () => "take-A",
    scheduleTimer: timers.scheduleTimer,
    cancelTimer: timers.cancelTimer,
    ...makeUrlTracker(),
  });
  ctrl.setConsent(true);
  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(10);
  await ctrl.startRecording();
  ctrl.stopRecording();
  await flushMicrotasks(10);
  ctrl.openCard(OTHER_CARD);
  await flushMicrotasks(10);
  ctrl.setConsent(false);
  postGate.resolve();
  await flushMicrotasks(20);
  // POST committed (the server never saw the tombstone), then cleanup removed it.
  assert.equal(server.clips.has("42"), false, "committed withdrawn take A was deleted");
  assert.equal(ctrl._getRecord("42").displayedClip, null);
  assert.equal(ctrl._sharedStore.getPendingWithdrawn("42").length, 0);
});

test("#165 Sol R1 finding 2: a saved clip is dropped from the browser at the server's expiry", async () => {
  const server = makeFakeServer();
  const { FakeMediaRecorder } = makeFakeRecorderClass({ autoStop: true, dataText: "take-A" });
  const urls = makeUrlTracker();
  const timers = makeTimerHarness();
  let clock = 1_000_000;
  const apiClient = server.api();
  let getCalls = 0;
  const realGet = apiClient.getPronunciationRecording;
  apiClient.getPronunciationRecording = async (cardId) => {
    getCalls += 1;
    return realGet(cardId);
  };
  const ctrl = createPronunciationController({
    apiClient,
    storage: makeMemoryStorage(),
    getUserMedia: async () => makeFakeStream(),
    MediaRecorderCtor: FakeMediaRecorder,
    createTakeId: () => "take-A",
    scheduleTimer: timers.scheduleTimer,
    cancelTimer: timers.cancelTimer,
    now: () => clock,
    ...urls,
  });
  ctrl.setConsent(true);
  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(10);
  await ctrl.startRecording();
  ctrl.stopRecording();
  await flushMicrotasks(10);
  assert.equal(ctrl.getState().hasRecording, true);
  const urlA = ctrl.getState().recordingUrl;
  const expiryTimers = Array.from(timers.active.values()).filter((t) => t.ms === 3600 * 1000);
  assert.equal(expiryTimers.length, 1, "foreground expiry timer armed from server expiresIn");

  // The server expires the clip; the foreground timer fires.
  clock += 3600 * 1000;
  server.clips.delete("42");
  const getsBefore = getCalls;
  timers.runAll();
  const s = ctrl.getState();
  assert.equal(s.hasRecording, false);
  assert.equal(s.recordingUrl, "");
  assert.ok(urls.revoked.includes(urlA), "expired blob URL revoked");
  assert.equal(s.canDeleteRecording, false, "expired take's ETag no longer authorizes Delete");
  assert.match(s.recordingError, /expiró/);
  await flushMicrotasks(10);
  assert.equal(getCalls, getsBefore + 1, "expiry refreshes against the server");
  assert.equal(ctrl.getState().recordingStatus, "none");
  assert.equal(ctrl.getState().canDeleteRecording, true, "empty-slot ETag observed by refresh");
});

test("#165 Sol R1 finding 2: expiry is enforced on wake, pageshow, and navigation when timers never ran", async () => {
  for (const wake of ["getState", "pageshow", "navigation", "storage", "failed-upload"]) {
    const urls = makeUrlTracker();
    const timers = makeTimerHarness();
    let clock = 5_000_000;
    const pendingGet = deferred();
    let getCalls = 0;
    const apiClient = {
      getPronunciationRecording: () => {
        getCalls += 1;
        if (getCalls === 1) {
          return Promise.resolve({
            ok: true,
            status: 200,
            blob: new Blob(["clip-A"], { type: "audio/webm" }),
            etag: '"r0:take-A"',
            takeId: "take-A",
            expiresIn: 10,
          });
        }
        return pendingGet.promise;
      },
      uploadPronunciationRecording: async () => ({ ok: false, status: 503, etag: "", takeId: "", error: "503" }),
      deletePronunciationRecording: async () => ({ ok: true, status: 204, etag: '"r1#empty"', clipDeleted: true }),
      comparePronunciation: async () => ({ ok: true, status: 200, data: {} }),
    };
    const { FakeMediaRecorder } = makeFakeRecorderClass({ autoStop: true, dataText: "take-B" });
    const ctrl = createPronunciationController({
      apiClient,
      storage: makeMemoryStorage(),
      getUserMedia: async () => makeFakeStream(),
      MediaRecorderCtor: FakeMediaRecorder,
      scheduleTimer: timers.scheduleTimer,
      cancelTimer: timers.cancelTimer,
      now: () => clock,
      ...urls,
    });
    ctrl.setConsent(true);
    ctrl.openCard(SAMPLE_CARD);
    await flushMicrotasks(10);
    const urlA = ctrl.getState().recordingUrl;
    assert.ok(urlA, `${wake}: clip A playable before expiry`);

    // Device slept: the 10 s timer never fired, but the deadline has passed.
    clock += 11_000;
    const snapshots = [];
    ctrl.subscribe((snap) => snapshots.push(snap));
    if (wake === "getState") {
      // nothing else: the next render reads state
    } else if (wake === "pageshow") {
      ctrl.handlePageShow();
      assert.equal(snapshots[0]?.hasRecording, false, "pageshow notifies before its refresh resolves");
    } else if (wake === "navigation") {
      ctrl.openCard(OTHER_CARD);
      ctrl.openCard(SAMPLE_CARD);
    } else if (wake === "storage") {
      ctrl.handleSharedStoreChange();
      assert.equal(snapshots[0]?.hasRecording, false);
    } else {
      // A replacement upload fails with 503: expired A must not be restored.
      await ctrl.startRecording();
      ctrl.stopRecording();
      await flushMicrotasks(10);
    }
    const s = ctrl.getState();
    assert.equal(s.hasRecording, false, `${wake}: expired clip not playable`);
    assert.equal(s.recordingUrl, "", `${wake}: no blob URL`);
    assert.ok(urls.revoked.includes(urlA), `${wake}: blob URL revoked`);
    assert.equal(ctrl._getRecord("42").lastKnownGoodClip, null, `${wake}: no resurrectable copy`);
    ctrl.destroy();
  }
});

test("#165 Sol R1 finding 3: Delete 412 followed by a failed refresh leaves a usable retry state", async () => {
  let getCalls = 0;
  const deleteCalls = [];
  const apiClient = {
    getPronunciationRecording: async () => {
      getCalls += 1;
      if (getCalls === 1) {
        return { ok: true, status: 200, blob: new Blob(["A"], { type: "audio/webm" }), etag: '"r0:take-A"', takeId: "take-A", expiresIn: 3600 };
      }
      if (getCalls === 2) {
        return { ok: false, status: 503, blob: null, etag: "", takeId: "", error: "Servicio no disponible (503)" };
      }
      return { ok: true, status: 200, blob: new Blob(["C"], { type: "audio/webm" }), etag: '"r0:take-C"', takeId: "take-C", expiresIn: 3600 };
    },
    uploadPronunciationRecording: async () => ({ ok: true, status: 201, etag: '"r0:x"', takeId: "x" }),
    deletePronunciationRecording: async (cardId, opts) => {
      deleteCalls.push(opts);
      if (deleteCalls.length === 1) {
        return { ok: false, status: 412, etag: '"r0:take-C"', clipDeleted: false, error: "412" };
      }
      return { ok: true, status: 204, etag: '"r1#empty"', clipDeleted: true };
    },
    comparePronunciation: async () => ({ ok: true, status: 200, data: {} }),
  };
  const urls = makeUrlTracker();
  const ctrl = createPronunciationController({ apiClient, storage: makeMemoryStorage(), ...urls });
  ctrl.setConsent(true);
  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(10);
  const urlA = ctrl.getState().recordingUrl;
  assert.ok(urlA);

  await ctrl.deleteRecording();
  await flushMicrotasks(10);
  assert.equal(deleteCalls[0].ifMatch, '"r0:take-A"');
  let s = ctrl.getState();
  assert.notEqual(s.recordingStatus, "deleting", "deleting phase ended");
  assert.equal(s.recordingStatus, "error", "error state shows the Retry action");
  assert.ok(s.recordingError, "error message is visible");
  assert.equal(s.hasRecording, false, "stale take A is no longer shown");
  assert.equal(s.recordingUrl, "");
  assert.ok(urls.revoked.includes(urlA));
  assert.equal(s.canDeleteRecording, false, "the rejected ETag cannot be reused");

  ctrl.retryRecordingLoad();
  await flushMicrotasks(10);
  s = ctrl.getState();
  assert.equal(s.recordingStatus, "saved");
  assert.equal(s.recordingTakeId, "take-C");
  assert.equal(s.canDeleteRecording, true);
  await ctrl.deleteRecording();
  await flushMicrotasks(10);
  assert.equal(deleteCalls[1].ifMatch, '"r0:take-C"', "Delete now targets the observed take C");
  assert.equal(ctrl.getState().recordingStatus, "none");
});

test("#165 Sol R1 finding 2: real api reads X-Pronunciation-Expires-In on GET and POST", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (_url, init) =>
      init.method === "GET"
        ? new Response(new Blob(["A"], { type: "audio/webm" }), {
            status: 200,
            headers: { etag: '"r0:take-A"', "x-pronunciation-take-id": "take-A", "x-pronunciation-expires-in": "42" },
          })
        : new Response(JSON.stringify({ etag: '"r0:take-B"', take_id: "take-B", expires_in_seconds: 3600 }), {
            status: 201,
            headers: { etag: '"r0:take-B"', "x-pronunciation-take-id": "take-B", "x-pronunciation-expires-in": "3599" },
          });
    const got = await api.getPronunciationRecording("42");
    assert.equal(got.expiresIn, 42);
    const posted = await api.uploadPronunciationRecording("42", new Blob(["B"], { type: "audio/webm" }), { takeId: "take-B" });
    assert.equal(posted.expiresIn, 3599);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
