import assert from "node:assert/strict";
import test from "node:test";

import {
  buildDemoComparison,
  computeBlobSignature,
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

function makeBlob(label, type = "audio/webm") {
  return new Blob([new TextEncoder().encode(label)], { type });
}

function makeFakeStream() {
  const tracks = [{ stopped: false, stop() { this.stopped = true; } }];
  return {
    tracks,
    getTracks() {
      return tracks;
    },
  };
}

class FakeMediaRecorder {
  static instances = [];
  static isTypeSupported() {
    return true;
  }

  constructor(stream, options = {}) {
    this.stream = stream;
    this.mimeType = options.mimeType || "audio/webm";
    this.state = "inactive";
    this.ondataavailable = null;
    this.onstop = null;
    this.onerror = null;
    this.stopCalled = false;
    FakeMediaRecorder.instances.push(this);
  }

  start() {
    this.state = "recording";
  }

  stop() {
    this.stopCalled = true;
    this.state = "inactive";
  }

  emitData(blob) {
    if (this.ondataavailable) {
      this.ondataavailable({ data: blob });
    }
  }

  emitStop() {
    if (this.onstop) {
      this.onstop();
    }
  }
}

function createFakeTimers() {
  const queue = [];
  let nextId = 1;
  return {
    setTimeoutFn(fn, ms) {
      const id = nextId++;
      queue.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeoutFn(id) {
      const item = queue.find((x) => x.id === id);
      if (item) item.cleared = true;
    },
    async flushNext() {
      while (queue.length > 0) {
        const item = queue.shift();
        if (!item.cleared) {
          item.fn();
          await flushMicrotasks();
          return true;
        }
      }
      return false;
    },
    async flushAll() {
      while (queue.length > 0) {
        const item = queue.shift();
        if (!item.cleared) {
          item.fn();
          await flushMicrotasks();
        }
      }
    },
    pendingCount() {
      return queue.filter((x) => !x.cleared).length;
    },
  };
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function createUrlTracker() {
  let seq = 0;
  const created = new Map();
  const revoked = new Set();
  return {
    createObjectURL(blob) {
      const url = `blob:test-${++seq}`;
      created.set(url, blob);
      return url;
    },
    revokeObjectURL(url) {
      revoked.add(url);
    },
    created,
    revoked,
  };
}

function createAbortAwareUploadMock(handler) {
  return (cardId, blob, { consent, signal } = {}) => {
    if (signal?.aborted) {
      return Promise.resolve({ ok: false, status: -1, data: null, error: "Solicitud cancelada", aborted: true });
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      if (signal) {
        signal.addEventListener(
          "abort",
          () => {
            finish({ ok: false, status: -1, data: null, error: "Solicitud cancelada", aborted: true });
          },
          { once: true }
        );
      }
      handler({ cardId, blob, consent, signal, finish });
    });
  };
}

const CARD_1 = {
  card_id: "101",
  deck_id: "1",
  front: "Say the deployment sentence clearly.",
  kind: "pronunciation",
};

const CARD_2 = {
  card_id: "102",
  deck_id: "1",
  front: "Explain VPC route tables.",
  kind: "interview_phrase",
};

/* ==========================================================================
   Core #22: Eligibility, Listen, Shadow, Record, Compare, Delete, Demo
   ========================================================================== */

test("#22 eligibility rules match backend kinds and max length", () => {
  for (const kind of ["pronunciation", "vocabulary", "sentence", "interview_phrase", "listening"]) {
    assert.equal(isPronunciationEligible({ kind }, "Short reference"), true);
  }
  for (const kind of ["cloze", "behavioral", "es_en"]) {
    assert.equal(isPronunciationEligible({ kind }, "Short reference"), false);
  }
  assert.equal(isPronunciationEligible({ kind: "pronunciation" }, "a".repeat(1000)), true);
  assert.equal(isPronunciationEligible({ kind: "pronunciation" }, "a".repeat(1001)), false);
});

test("#22 full listen, record with consent, compare, and delete lifecycle", async () => {
  FakeMediaRecorder.instances = [];
  const urls = createUrlTracker();
  const refBlob = makeBlob("polly-ref", "audio/mpeg");
  const takeBlob = makeBlob("take-one", "audio/webm");
  let serverClip = null;
  let uploadHeadersConsent = null;

  const api = {
    async pronunciationAudio() {
      return { ok: true, status: 200, blob: refBlob, error: "" };
    },
    async getPronunciationRecording() {
      if (!serverClip) return { ok: false, status: 404, blob: null, mediaType: "", error: "404" };
      return { ok: true, status: 200, blob: serverClip, mediaType: "audio/webm", error: "" };
    },
    async uploadPronunciationRecording(_id, blob, { consent }) {
      uploadHeadersConsent = consent;
      serverClip = blob;
      return {
        ok: true,
        status: 201,
        data: { card_id: "101", media_type: "audio/webm", size_bytes: blob.size, expires_in_seconds: 3600 },
        error: "",
      };
    },
    async deletePronunciationRecording() {
      serverClip = null;
      return { ok: true, status: 204, data: null, error: "" };
    },
    async comparePronunciation(_id, payload) {
      return {
        ok: true,
        status: 200,
        data: {
          card_id: "101",
          deck_id: "1",
          kind: "pronunciation",
          reference_text: "Deploy the service",
          card_explanation: null,
          has_recording: Boolean(serverClip),
          recording_status: payload.microphone_available ? "recorded" : "microphone_denied_fallback",
          matched_terms: ["deploy", "service"],
          missing_terms: ["the"],
          extra_terms: [],
          intelligibility_focus: "Listen for clear content words and natural phrase breaks.",
          pronunciation_notes: ["Stress the words that carry meaning."],
          workflow_steps: ["Listen", "Shadow", "Record or repeat aloud", "Compare and self-grade"],
          evaluation_disclaimer: "Term matching uses your transcript. Audio is for self-review.",
        },
        error: "",
      };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: { async getUserMedia() { return makeFakeStream(); } },
    MediaRecorderCtor: FakeMediaRecorder,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(CARD_1);
  await flushMicrotasks();

  // Reference audio
  await ctrl.loadReferenceAudio();
  assert.ok(ctrl.getSnapshot().refAudioUrl.startsWith("blob:"));

  // Cannot record without explicit consent
  await ctrl.startRecording();
  assert.equal(ctrl.getSnapshot().captureState, "idle");
  assert.match(ctrl.getSnapshot().captureError, /consentimiento/i);

  // Grant consent and record
  ctrl.setConsent(true);
  await ctrl.startRecording();
  assert.equal(ctrl.getSnapshot().captureState, "recording");

  const rec = FakeMediaRecorder.instances.at(-1);
  rec.emitData(takeBlob);
  ctrl.stopAndSaveRecording();
  assert.equal(ctrl.getSnapshot().captureState, "stopping");
  rec.emitStop();
  await flushMicrotasks();

  assert.equal(uploadHeadersConsent, true);
  assert.equal(ctrl.getSnapshot().serverState, "saved");
  assert.equal(ctrl.getSnapshot().hasSavedRecording, true);
  const savedUrl = ctrl.getSnapshot().savedUrl;
  assert.ok(savedUrl.startsWith("blob:"));

  // Compare
  ctrl.setSpokenTranscript("Deploy service");
  await ctrl.compareAttempt();
  assert.equal(ctrl.getSnapshot().compareResult.recording_status, "recorded");
  assert.deepEqual(ctrl.getSnapshot().compareResult.matched_terms, ["deploy", "service"]);
  assert.ok(ctrl.getSnapshot().compareResult.evaluation_disclaimer);

  // Delete
  await ctrl.deleteRecording();
  assert.equal(ctrl.getSnapshot().serverState, "none");
  assert.equal(ctrl.getSnapshot().hasSavedRecording, false);
  assert.equal(urls.revoked.has(savedUrl), true);
});

test("#22 demo mode works in memory without calling backend API", async () => {
  let apiCalls = 0;
  const api = {
    getPronunciationRecording() { apiCalls += 1; throw new Error("unexpected"); },
    uploadPronunciationRecording() { apiCalls += 1; throw new Error("unexpected"); },
    deletePronunciationRecording() { apiCalls += 1; throw new Error("unexpected"); },
    comparePronunciation() { apiCalls += 1; throw new Error("unexpected"); },
    pronunciationAudio() { apiCalls += 1; throw new Error("unexpected"); },
  };
  const urls = createUrlTracker();
  const ctrl = createPronunciationController({
    api,
    demoLookup: () => ({ id: "101", back: "Deploy the service", explanation: "Stress deploy." }),
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.setDemoMode(true, { resetDemo: true });
  ctrl.openCard(CARD_1, { demoMode: true });
  ctrl.setMicFallback(true);
  ctrl.setSpokenTranscript("Deploy");
  await ctrl.compareAttempt();

  assert.equal(apiCalls, 0);
  const res = ctrl.getSnapshot().compareResult;
  assert.equal(res.recording_status, "microphone_denied_fallback");
  assert.deepEqual(res.matched_terms, ["deploy"]);
  assert.deepEqual(res.missing_terms, ["the", "service"]);

  const direct = buildDemoComparison(CARD_1, "Deploy the service", { microphone_available: false, spoken_transcript: "Deploy" }, false);
  assert.deepEqual(direct.matched_terms, ["deploy"]);
});

/* ==========================================================================
   #136: Preserve server clip on early capture, GET failure recovery,
         invalidate in-flight compare on automatic mic-denied fallback
   ========================================================================== */

test("#136-1 starting take B before restore GET resolves preserves take A after canceling B", async () => {
  FakeMediaRecorder.instances = [];
  const urls = createUrlTracker();
  const getDef = deferred();
  const takeA = makeBlob("take-A");

  const api = {
    getPronunciationRecording: () => getDef.promise,
    uploadPronunciationRecording: async () => ({ ok: true, status: 201, data: {}, error: "" }),
    deletePronunciationRecording: async () => ({ ok: true, status: 204, data: null, error: "" }),
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: { async getUserMedia() { return makeFakeStream(); } },
    MediaRecorderCtor: FakeMediaRecorder,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(CARD_1);
  assert.equal(ctrl.getSnapshot().serverState, "loading");

  // User enables consent and starts recording take B BEFORE restore GET resolves
  ctrl.setConsent(true);
  await ctrl.startRecording();
  assert.equal(ctrl.getSnapshot().captureState, "recording");

  // Restore GET resolves with take A while take B is actively recording
  getDef.resolve({ ok: true, status: 200, blob: takeA, mediaType: "audio/webm", error: "" });
  await flushMicrotasks();

  assert.equal(ctrl.getSnapshot().captureState, "recording");
  assert.equal(ctrl.getSnapshot().serverState, "saved");

  // Canceling take B still shows saved clip A + Delete control
  ctrl.cancelRecording();
  assert.equal(ctrl.getSnapshot().captureState, "idle");
  assert.equal(ctrl.getSnapshot().serverState, "saved");
  assert.equal(ctrl.getSnapshot().hasSavedRecording, true);
  assert.ok(ctrl.getSnapshot().savedUrl.startsWith("blob:"));
});

test("#136-2 transient GET failure on revisit exposes load_error with retry and delete recovery", async () => {
  const urls = createUrlTracker();
  const takeA = makeBlob("take-A");
  let failGet = true;

  const api = {
    async getPronunciationRecording() {
      if (failGet) return { ok: false, status: 503, blob: null, mediaType: "", error: "503" };
      return { ok: true, status: 200, blob: takeA, mediaType: "audio/webm", error: "" };
    },
    async deletePronunciationRecording() {
      return { ok: true, status: 204, data: null, error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(CARD_1);
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().serverState, "load_error");
  assert.ok(ctrl.getSnapshot().serverError);

  // Retry succeeds and restores take A
  failGet = false;
  ctrl.retryRestore();
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().serverState, "saved");
  assert.equal(ctrl.getSnapshot().hasSavedRecording, true);
});

test("#136-3 automatic mic-denied fallback invalidates in-flight compare and disables compare while requesting_mic", async () => {
  const micDef = deferred();
  const compareDef = deferred();

  const api = {
    getPronunciationRecording: async () => ({ ok: false, status: 404, blob: null, mediaType: "", error: "404" }),
    comparePronunciation: () => compareDef.promise,
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: { getUserMedia: () => micDef.promise },
    MediaRecorderCtor: FakeMediaRecorder,
  });

  ctrl.openCard(CARD_1);
  await flushMicrotasks();

  // Start an in-flight recorded-mode compare
  ctrl.setSpokenTranscript("Deploy");
  const comparePromise = ctrl.compareAttempt();
  assert.equal(ctrl.getSnapshot().comparing, true);

  // Start recording -> requesting_mic (compareDisabled must be true)
  ctrl.setConsent(true);
  const recPromise = ctrl.startRecording();
  assert.equal(ctrl.getSnapshot().captureState, "requesting_mic");
  assert.equal(ctrl.getSnapshot().compareDisabled, true);

  // getUserMedia rejects -> transitions to micFallback and invalidates in-flight compare
  const deniedErr = new Error("Permission denied");
  deniedErr.name = "NotAllowedError";
  micDef.reject(deniedErr);
  await recPromise;

  assert.equal(ctrl.getSnapshot().micFallback, true);
  assert.equal(ctrl.getSnapshot().comparing, false);

  // Stale compare now resolves with recorded-mode feedback -> MUST NOT render
  compareDef.resolve({
    ok: true,
    status: 200,
    data: { recording_status: "recorded", matched_terms: ["deploy"] },
    error: "",
  });
  await comparePromise;
  assert.equal(ctrl.getSnapshot().compareResult, null);
});

/* ==========================================================================
   #138: Cross-navigation upload/delete/bfcache reconciliation
   ========================================================================== */

test("#138-1 first take upload completing 201 after leave + reopen (404) shows saved clip", async () => {
  FakeMediaRecorder.instances = [];
  const urls = createUrlTracker();
  const uploadDef = deferred();
  const take1 = makeBlob("first-take");
  let serverClip = null;

  const api = {
    async getPronunciationRecording() {
      if (!serverClip) return { ok: false, status: 404, blob: null, mediaType: "", error: "404" };
      return { ok: true, status: 200, blob: serverClip, mediaType: "audio/webm", error: "" };
    },
    uploadPronunciationRecording: () => uploadDef.promise,
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: { async getUserMedia() { return makeFakeStream(); } },
    MediaRecorderCtor: FakeMediaRecorder,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(CARD_1);
  await flushMicrotasks();
  ctrl.setConsent(true);
  await ctrl.startRecording();
  const rec = FakeMediaRecorder.instances.at(-1);
  rec.emitData(take1);
  ctrl.stopAndSaveRecording();
  rec.emitStop();
  await flushMicrotasks();

  assert.equal(ctrl.getSnapshot().uploading, true);

  // Leave card and reopen while upload is still in flight -> restore GET sees 404
  ctrl.openCard(CARD_2);
  ctrl.openCard(CARD_1);
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().serverState, "none");

  // Upload resolves 201 -> card 1 immediately reflects saved clip
  serverClip = take1;
  uploadDef.resolve({
    ok: true,
    status: 201,
    data: { card_id: "101", media_type: "audio/webm", size_bytes: take1.size, expires_in_seconds: 3600 },
    error: "",
  });
  await flushMicrotasks();

  assert.equal(ctrl.getSnapshot().serverState, "saved");
  assert.equal(ctrl.getSnapshot().hasSavedRecording, true);
  assert.ok(ctrl.getSnapshot().savedUrl.startsWith("blob:"));
});

test("#138-2 pending DELETE 204 after leave + reopen (GET 200) tears down playback URL", async () => {
  const urls = createUrlTracker();
  const deleteDef = deferred();
  const takeA = makeBlob("take-A");
  let serverClip = takeA;

  const api = {
    async getPronunciationRecording() {
      if (!serverClip) return { ok: false, status: 404, blob: null, mediaType: "", error: "404" };
      return { ok: true, status: 200, blob: serverClip, mediaType: "audio/webm", error: "" };
    },
    deletePronunciationRecording: () => deleteDef.promise,
  };

  const ctrl = createPronunciationController({
    api,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(CARD_1);
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().serverState, "saved");

  // Start DELETE, then leave and reopen while DELETE is still pending
  const delPromise = ctrl.deleteRecording();
  ctrl.openCard(CARD_2);
  ctrl.openCard(CARD_1);
  await flushMicrotasks();
  const urlFromRestore = ctrl.getSnapshot().savedUrl;

  // DELETE 204 finishes -> must NOT be discarded; revokes URL and sets state to none
  serverClip = null;
  deleteDef.resolve({ ok: true, status: 204, data: null, error: "" });
  await delPromise;
  await flushMicrotasks();

  assert.equal(ctrl.getSnapshot().serverState, "none");
  assert.equal(ctrl.getSnapshot().savedUrl, "");
  if (urlFromRestore) {
    assert.equal(urls.revoked.has(urlFromRestore), true);
  }
});

test("#138-3 DELETE 503 overlapping with POST B 201 reconciles via GET to active take B", async () => {
  FakeMediaRecorder.instances = [];
  const urls = createUrlTracker();
  const takeA = makeBlob("take-A");
  const takeB = makeBlob("take-B");
  const uploadDef = deferred();
  const deleteDef = deferred();
  let serverClip = takeA;
  let getCount = 0;

  const api = {
    async getPronunciationRecording() {
      getCount += 1;
      return { ok: true, status: 200, blob: serverClip, mediaType: "audio/webm", error: "" };
    },
    uploadPronunciationRecording: () => uploadDef.promise,
    deletePronunciationRecording: () => deleteDef.promise,
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: { async getUserMedia() { return makeFakeStream(); } },
    MediaRecorderCtor: FakeMediaRecorder,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(CARD_1);
  await flushMicrotasks();
  const sigA = await computeBlobSignature(takeA);
  const sigB = await computeBlobSignature(takeB);
  assert.equal(ctrl.getSnapshot().savedSignature, sigA);

  // Start uploading take B
  ctrl.setConsent(true);
  await ctrl.startRecording();
  const rec = FakeMediaRecorder.instances.at(-1);
  rec.emitData(takeB);
  ctrl.stopAndSaveRecording();
  rec.emitStop();
  await flushMicrotasks();

  // Click Delete before B's upload finishes
  const delPromise = ctrl.deleteRecording();
  const getsBefore = getCount;

  // DELETE fails 503, POST B returns 201 (server now has B)
  deleteDef.resolve({ ok: false, status: 503, data: null, error: "503" });
  await delPromise;
  serverClip = takeB;
  uploadDef.resolve({
    ok: true,
    status: 201,
    data: { card_id: "101", media_type: "audio/webm", size_bytes: takeB.size, expires_in_seconds: 3600 },
    error: "",
  });
  await flushMicrotasks();

  assert.ok(getCount > getsBefore, "reconciliation GET must run");
  assert.equal(ctrl.getSnapshot().serverState, "saved");
  assert.equal(ctrl.getSnapshot().savedSignature, sigB);
});

/* ==========================================================================
   #140: Consent withdrawal during async stop & overlapping POST/DELETE orders
   ========================================================================== */

test("#140-1 withdrawing consent between Stop click and async MediaRecorder stop prevents POST", async () => {
  FakeMediaRecorder.instances = [];
  let postCount = 0;

  const api = {
    getPronunciationRecording: async () => ({ ok: false, status: 404, blob: null, mediaType: "", error: "404" }),
    uploadPronunciationRecording: async () => {
      postCount += 1;
      return { ok: true, status: 201, data: {}, error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: { async getUserMedia() { return makeFakeStream(); } },
    MediaRecorderCtor: FakeMediaRecorder,
  });

  ctrl.openCard(CARD_1);
  await flushMicrotasks();

  ctrl.setConsent(true);
  await ctrl.startRecording();
  const rec = FakeMediaRecorder.instances.at(-1);
  rec.emitData(makeBlob("withdrawn-before-stop"));

  // Click Stop & Save -> enters stopping
  ctrl.stopAndSaveRecording();
  assert.equal(ctrl.getSnapshot().captureState, "stopping");

  // Withdraw consent BEFORE async stop event fires
  ctrl.setConsent(false);
  assert.equal(ctrl.getSnapshot().captureState, "idle");

  // Async stop event fires now -> MUST NOT call POST
  rec.emitStop();
  await flushMicrotasks();
  assert.equal(postCount, 0);
});

test("#140-2 overlapping DELETE then POST (204 before 201) reconciles via authoritative GET", async () => {
  FakeMediaRecorder.instances = [];
  const urls = createUrlTracker();
  const takeA = makeBlob("take-A");
  const takeB = makeBlob("take-B");
  const deleteDef = deferred();
  const uploadDef = deferred();
  let serverClip = takeA;
  let getCount = 0;

  const api = {
    async getPronunciationRecording() {
      getCount += 1;
      if (!serverClip) return { ok: false, status: 404, blob: null, mediaType: "", error: "404" };
      return { ok: true, status: 200, blob: serverClip, mediaType: "audio/webm", error: "" };
    },
    deletePronunciationRecording: () => deleteDef.promise,
    uploadPronunciationRecording: () => uploadDef.promise,
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: { async getUserMedia() { return makeFakeStream(); } },
    MediaRecorderCtor: FakeMediaRecorder,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(CARD_1);
  await flushMicrotasks();

  // Start DELETE first
  const delPromise = ctrl.deleteRecording();

  // Start POST B while DELETE is still in flight
  ctrl.setConsent(true);
  await ctrl.startRecording();
  const rec = FakeMediaRecorder.instances.at(-1);
  rec.emitData(takeB);
  ctrl.stopAndSaveRecording();
  rec.emitStop();
  await flushMicrotasks();

  const getsBefore = getCount;
  // DELETE 204 arrives first, then POST 201 arrives (server has take B)
  deleteDef.resolve({ ok: true, status: 204, data: null, error: "" });
  await delPromise;
  serverClip = takeB;
  uploadDef.resolve({ ok: true, status: 201, data: {}, error: "" });
  await flushMicrotasks();

  assert.ok(getCount > getsBefore);
  assert.equal(ctrl.getSnapshot().serverState, "saved");
  assert.equal(ctrl.getSnapshot().savedSignature, await computeBlobSignature(takeB));
});

test("#140-2b overlapping POST then DELETE (204 after 201) reconciles via GET and bfcache pageshow reconciles", async () => {
  FakeMediaRecorder.instances = [];
  const urls = createUrlTracker();
  const takeB = makeBlob("take-B-overlap");
  const uploadDef = deferred();
  const deleteDef = deferred();
  let serverClip = null;
  let getCount = 0;

  const api = {
    async getPronunciationRecording() {
      getCount += 1;
      if (!serverClip) return { ok: false, status: 404, blob: null, mediaType: "", error: "404" };
      return { ok: true, status: 200, blob: serverClip, mediaType: "audio/webm", error: "" };
    },
    uploadPronunciationRecording: () => uploadDef.promise,
    deletePronunciationRecording: () => deleteDef.promise,
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: { async getUserMedia() { return makeFakeStream(); } },
    MediaRecorderCtor: FakeMediaRecorder,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(CARD_1);
  await flushMicrotasks();

  // Start POST first
  ctrl.setConsent(true);
  await ctrl.startRecording();
  const rec = FakeMediaRecorder.instances.at(-1);
  rec.emitData(takeB);
  ctrl.stopAndSaveRecording();
  rec.emitStop();
  await flushMicrotasks();

  // Start DELETE before POST finishes
  const delPromise = ctrl.deleteRecording();
  const getsBefore = getCount;

  // POST 201 arrives first, DELETE 204 arrives second (server is empty)
  uploadDef.resolve({ ok: true, status: 201, data: {}, error: "" });
  await flushMicrotasks();
  serverClip = null;
  deleteDef.resolve({ ok: true, status: 204, data: null, error: "" });
  await delPromise;
  await flushMicrotasks();

  assert.ok(getCount > getsBefore, "reconciliation GET must run after overlapping POST+DELETE");
  assert.equal(ctrl.getSnapshot().serverState, "none");

  // Simulate bfcache restoration (pageshow persisted=true) when server clip changed externally
  serverClip = takeB;
  ctrl.handlePageShow(true);
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().serverState, "saved");
});

/* ==========================================================================
   #142: Delete during stopping capture & stale cancel stop callback
   ========================================================================== */

test("#142-2 deleting saved clip while replacement capture is stopping prevents queued stop upload", async () => {
  FakeMediaRecorder.instances = [];
  const urls = createUrlTracker();
  let postCount = 0;
  let serverClip = makeBlob("take-A");

  const api = {
    async getPronunciationRecording() {
      if (!serverClip) return { ok: false, status: 404, blob: null, mediaType: "", error: "404" };
      return { ok: true, status: 200, blob: serverClip, mediaType: "audio/webm", error: "" };
    },
    async uploadPronunciationRecording() {
      postCount += 1;
      return { ok: true, status: 201, data: {}, error: "" };
    },
    async deletePronunciationRecording() {
      serverClip = null;
      return { ok: true, status: 204, data: null, error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: { async getUserMedia() { return makeFakeStream(); } },
    MediaRecorderCtor: FakeMediaRecorder,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(CARD_1);
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().serverState, "saved");

  // Start replacement capture and click Stop & Save -> stopping state
  ctrl.setConsent(true);
  await ctrl.startRecording();
  const rec = FakeMediaRecorder.instances.at(-1);
  rec.emitData(makeBlob("take-B"));
  ctrl.stopAndSaveRecording();
  assert.equal(ctrl.getSnapshot().captureState, "stopping");

  // Delete saved clip while replacement is in stopping state
  await ctrl.deleteRecording();
  assert.equal(ctrl.getSnapshot().captureState, "idle");
  assert.equal(ctrl.getSnapshot().serverState, "none");

  // Queued stop callback fires -> MUST NOT upload
  rec.emitStop();
  await flushMicrotasks();
  assert.equal(postCount, 0);
});

test("#142-3 canceling take A and starting take B ignores A's late stop callback", async () => {
  FakeMediaRecorder.instances = [];
  const api = {
    getPronunciationRecording: async () => ({ ok: false, status: 404, blob: null, mediaType: "", error: "404" }),
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: { async getUserMedia() { return makeFakeStream(); } },
    MediaRecorderCtor: FakeMediaRecorder,
  });

  ctrl.openCard(CARD_1);
  await flushMicrotasks();
  ctrl.setConsent(true);

  // Start take A, cancel it (queued stop hasn't fired yet)
  await ctrl.startRecording();
  const recA = FakeMediaRecorder.instances.at(-1);
  ctrl.cancelRecording();
  assert.equal(ctrl.getSnapshot().captureState, "idle");

  // Immediately start take B
  await ctrl.startRecording();
  assert.equal(ctrl.getSnapshot().captureState, "recording");

  // Take A's late stop callback arrives -> MUST NOT reset take B
  recA.emitStop();
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().captureState, "recording");
});

/* ==========================================================================
   #144: Withdrawn-abort cleanup races, late commit, demo switch, failed reopen
   ========================================================================== */

test("#144-1a withdrawing aborted replacement B never deletes existing saved take A", async () => {
  FakeMediaRecorder.instances = [];
  const urls = createUrlTracker();
  const timers = createFakeTimers();
  const takeA = makeBlob("take-A");
  const takeB = makeBlob("take-B");
  let serverClip = takeA;
  let deleteCalls = 0;

  const api = {
    async getPronunciationRecording() {
      if (!serverClip) return { ok: false, status: 404, blob: null, mediaType: "", error: "404" };
      return { ok: true, status: 200, blob: serverClip, mediaType: "audio/webm", error: "" };
    },
    // Real AbortController signal-aware upload that hangs until aborted
    uploadPronunciationRecording: createAbortAwareUploadMock(() => {
      // Server never committed B (e.g. rejected 415 or aborted in transit)
    }),
    async deletePronunciationRecording() {
      deleteCalls += 1;
      serverClip = null;
      return { ok: true, status: 204, data: null, error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: { async getUserMedia() { return makeFakeStream(); } },
    MediaRecorderCtor: FakeMediaRecorder,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.openCard(CARD_1);
  await flushMicrotasks();
  const sigA = await computeBlobSignature(takeA);
  assert.equal(ctrl.getSnapshot().serverState, "saved");
  assert.equal(ctrl.getSnapshot().savedSignature, sigA);

  // Start replacement take B upload
  ctrl.setConsent(true);
  await ctrl.startRecording();
  const rec = FakeMediaRecorder.instances.at(-1);
  rec.emitData(takeB);
  ctrl.stopAndSaveRecording();
  rec.emitStop();
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().uploading, true);

  // Withdraw consent -> real AbortController aborts upload -> AbortError
  ctrl.setConsent(false);
  await flushMicrotasks();
  await timers.flushAll();

  assert.equal(deleteCalls, 0, "must NOT blindly DELETE prior saved take A");
  assert.equal(ctrl.getSnapshot().serverState, "saved");
  assert.equal(ctrl.getSnapshot().savedSignature, sigA);
});

test("#144-1b withdrawing aborted replacement B DOES delete newly stored take B", async () => {
  FakeMediaRecorder.instances = [];
  const urls = createUrlTracker();
  const timers = createFakeTimers();
  const takeA = makeBlob("take-A");
  const takeB = makeBlob("take-B");
  let serverClip = takeA;
  let deleteCalls = 0;

  const api = {
    async getPronunciationRecording() {
      if (!serverClip) return { ok: false, status: 404, blob: null, mediaType: "", error: "404" };
      return { ok: true, status: 200, blob: serverClip, mediaType: "audio/webm", error: "" };
    },
    uploadPronunciationRecording: createAbortAwareUploadMock(({ blob }) => {
      // Server committed take B right before client aborted
      serverClip = blob;
    }),
    async deletePronunciationRecording() {
      deleteCalls += 1;
      serverClip = null;
      return { ok: true, status: 204, data: null, error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: { async getUserMedia() { return makeFakeStream(); } },
    MediaRecorderCtor: FakeMediaRecorder,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.openCard(CARD_1);
  await flushMicrotasks();

  ctrl.setConsent(true);
  await ctrl.startRecording();
  const rec = FakeMediaRecorder.instances.at(-1);
  rec.emitData(takeB);
  ctrl.stopAndSaveRecording();
  rec.emitStop();
  await flushMicrotasks();

  ctrl.setConsent(false);
  await flushMicrotasks();
  await timers.flushAll();

  assert.equal(deleteCalls, 1, "must DELETE newly stored withdrawn take B");
  assert.equal(serverClip, null);
  assert.equal(ctrl.getSnapshot().serverState, "none");
  assert.equal(ctrl.getSnapshot().savedUrl, "");
});

test("#144-2 early DELETE 404 cannot leave late-committing withdrawn take B stored or exposed (staying on card & reopen)", async () => {
  FakeMediaRecorder.instances = [];
  const urls = createUrlTracker();
  const timers = createFakeTimers();
  const takeB = makeBlob("late-commit-B");
  let serverClip = null;
  let deleteCalls = 0;

  const api = {
    async getPronunciationRecording() {
      if (!serverClip) return { ok: false, status: 404, blob: null, mediaType: "", error: "404" };
      return { ok: true, status: 200, blob: serverClip, mediaType: "audio/webm", error: "" };
    },
    uploadPronunciationRecording: createAbortAwareUploadMock(() => {
      // Stays pending until aborted; we simulate late server commit AFTER early DELETE 404
    }),
    async deletePronunciationRecording() {
      deleteCalls += 1;
      if (!serverClip) {
        return { ok: false, status: 404, data: null, error: "404" };
      }
      serverClip = null;
      return { ok: true, status: 204, data: null, error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: { async getUserMedia() { return makeFakeStream(); } },
    MediaRecorderCtor: FakeMediaRecorder,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.openCard(CARD_1);
  await flushMicrotasks();

  // Upload take B (no prior clip) and withdraw consent -> AbortError -> early DELETE returns 404
  ctrl.setConsent(true);
  await ctrl.startRecording();
  const rec = FakeMediaRecorder.instances.at(-1);
  rec.emitData(takeB);
  ctrl.stopAndSaveRecording();
  rec.emitStop();
  await flushMicrotasks();

  ctrl.setConsent(false);
  await flushMicrotasks();
  assert.equal(deleteCalls, 1);

  // Server commits take B LATE while learner STAYS on card
  serverClip = takeB;
  assert.ok(timers.pendingCount() >= 1, "deferred check must be scheduled");
  await timers.flushAll();

  assert.equal(deleteCalls, 2, "deferred verification must DELETE late-committing withdrawn take B");
  assert.equal(serverClip, null);
  assert.equal(ctrl.getSnapshot().serverState, "none");
  assert.equal(ctrl.getSnapshot().savedUrl, "");

  // Also verify reopen path if take B were ever observed again on server
  serverClip = takeB;
  ctrl.openCard(CARD_2);
  ctrl.openCard(CARD_1);
  await flushMicrotasks();
  assert.equal(deleteCalls, 3, "reopen GET must also DELETE withdrawn take B without exposing it");
  assert.equal(serverClip, null);
  assert.equal(ctrl.getSnapshot().serverState, "none");
  assert.equal(ctrl.getSnapshot().savedUrl, "");
});

test("#144-3 Demo mode switch preserves per-card cleanup_failed withdrawn state on return to real data", async () => {
  FakeMediaRecorder.instances = [];
  const urls = createUrlTracker();
  const takeB = makeBlob("withdrawn-cleanup-fail-B");
  let serverClip = null;

  const api = {
    async getPronunciationRecording() {
      if (!serverClip) return { ok: false, status: 404, blob: null, mediaType: "", error: "404" };
      return { ok: true, status: 200, blob: serverClip, mediaType: "audio/webm", error: "" };
    },
    uploadPronunciationRecording: createAbortAwareUploadMock(({ blob }) => {
      serverClip = blob;
    }),
    async deletePronunciationRecording() {
      // Cleanup DELETE fails 503
      return { ok: false, status: 503, data: null, error: "503" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: { async getUserMedia() { return makeFakeStream(); } },
    MediaRecorderCtor: FakeMediaRecorder,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(CARD_1);
  await flushMicrotasks();
  ctrl.setConsent(true);
  await ctrl.startRecording();
  const rec = FakeMediaRecorder.instances.at(-1);
  rec.emitData(takeB);
  ctrl.stopAndSaveRecording();
  rec.emitStop();
  await flushMicrotasks();

  // Withdraw consent -> abort -> cleanup DELETE fails 503 -> cleanup_failed
  ctrl.setConsent(false);
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().serverState, "cleanup_failed");
  assert.equal(ctrl.getSnapshot().savedUrl, "");

  // Switch to Demo mode and back to real mode
  ctrl.setDemoMode(true, { resetDemo: true });
  ctrl.openCard(CARD_1, { demoMode: true });
  ctrl.setDemoMode(false);
  ctrl.openCard(CARD_1, { demoMode: false });
  await flushMicrotasks();

  // Returning to real data must STILL NOT expose withdrawn take B and stays cleanup_failed
  assert.equal(ctrl.getSnapshot().serverState, "cleanup_failed");
  assert.equal(ctrl.getSnapshot().hasSavedRecording, false);
  assert.equal(ctrl.getSnapshot().savedUrl, "");
});

test("#144-4 reopening card while replacement upload is pending and then fails 503 preserves take A", async () => {
  FakeMediaRecorder.instances = [];
  const urls = createUrlTracker();
  const takeA = makeBlob("take-A");
  const takeB = makeBlob("take-B");
  const uploadDef = deferred();
  const serverClip = takeA;

  const api = {
    async getPronunciationRecording() {
      return { ok: true, status: 200, blob: serverClip, mediaType: "audio/webm", error: "" };
    },
    uploadPronunciationRecording: () => uploadDef.promise,
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: { async getUserMedia() { return makeFakeStream(); } },
    MediaRecorderCtor: FakeMediaRecorder,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(CARD_1);
  await flushMicrotasks();
  const sigA = await computeBlobSignature(takeA);
  assert.equal(ctrl.getSnapshot().serverState, "saved");

  // Start replacement upload B
  ctrl.setConsent(true);
  await ctrl.startRecording();
  const rec = FakeMediaRecorder.instances.at(-1);
  rec.emitData(takeB);
  ctrl.stopAndSaveRecording();
  rec.emitStop();
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().uploading, true);

  // Leave and reopen card while replacement upload B is still pending
  ctrl.openCard(CARD_2);
  ctrl.openCard(CARD_1);
  await flushMicrotasks();

  // Replacement upload B fails with 503
  uploadDef.resolve({ ok: false, status: 503, data: null, error: "Servicio no disponible (503)" });
  await flushMicrotasks();

  // Must preserve saved take A instead of landing in none
  assert.equal(ctrl.getSnapshot().serverState, "saved");
  assert.equal(ctrl.getSnapshot().hasSavedRecording, true);
  assert.equal(ctrl.getSnapshot().savedSignature, sigA);
  assert.ok(ctrl.getSnapshot().savedUrl.startsWith("blob:"));
  assert.match(ctrl.getSnapshot().serverError, /503/);
});

/* ==========================================================================
   Sol Round 1 regression tests (5 blocking findings)
   ========================================================================== */

test("#144-sol1 withdrawing take B while initial restore GET is still pending never deletes saved take A", async () => {
  FakeMediaRecorder.instances = [];
  const urls = createUrlTracker();
  const timers = createFakeTimers();
  const takeA = makeBlob("take-A-initial-pending");
  const takeB = makeBlob("take-B-withdrawn-abort");
  const initialGetDef = deferred();
  let getCalls = 0;
  let deleteCalls = 0;
  let serverClip = takeA;

  const api = {
    getPronunciationRecording() {
      getCalls += 1;
      if (getCalls === 1) {
        // Initial restore GET stays pending while take B is recorded and withdrawn
        return initialGetDef.promise;
      }
      if (!serverClip) {
        return Promise.resolve({ ok: false, status: 404, blob: null, mediaType: "", error: "404" });
      }
      return Promise.resolve({ ok: true, status: 200, blob: serverClip, mediaType: "audio/webm", error: "" });
    },
    uploadPronunciationRecording: createAbortAwareUploadMock(() => {
      // Server never committed B before abort
    }),
    async deletePronunciationRecording() {
      deleteCalls += 1;
      serverClip = null;
      return { ok: true, status: 204, data: null, error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: { async getUserMedia() { return makeFakeStream(); } },
    MediaRecorderCtor: FakeMediaRecorder,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  // Open card -> initial restore GET is pending (serverState === "loading")
  ctrl.openCard(CARD_1);
  assert.equal(ctrl.getSnapshot().serverState, "loading");

  // Grant consent, record and upload take B before initial GET resolves
  ctrl.setConsent(true);
  await ctrl.startRecording();
  const rec = FakeMediaRecorder.instances.at(-1);
  rec.emitData(takeB);
  ctrl.stopAndSaveRecording();
  rec.emitStop();
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().uploading, true);

  // Withdraw consent -> AbortError -> MUST inspect server via GET, NEVER blindly DELETE take A
  ctrl.setConsent(false);
  await flushMicrotasks();
  await timers.flushAll();

  const sigA = await computeBlobSignature(takeA);
  assert.equal(deleteCalls, 0, "must NOT send card-wide DELETE when prior server state was unknown");
  assert.equal(serverClip, takeA);
  assert.equal(ctrl.getSnapshot().serverState, "saved");
  assert.equal(ctrl.getSnapshot().savedSignature, sigA);

  // Late resolution of the superseded initial GET has no adverse effect
  initialGetDef.resolve({ ok: true, status: 200, blob: takeA, mediaType: "audio/webm", error: "" });
  await flushMicrotasks();
  assert.equal(deleteCalls, 0);
  assert.equal(ctrl.getSnapshot().serverState, "saved");
  assert.equal(ctrl.getSnapshot().savedSignature, sigA);
});

test("#140-sol2 granting consent on card 2 while card 1 blob hashing is paused cannot authorize withdrawn card 1 recording", async () => {
  FakeMediaRecorder.instances = [];
  const hashDef = deferred();
  let postCalls = 0;

  const api = {
    getPronunciationRecording: async () => ({ ok: false, status: 404, blob: null, mediaType: "", error: "404" }),
    async uploadPronunciationRecording() {
      postCalls += 1;
      return { ok: true, status: 201, data: {}, error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: { async getUserMedia() { return makeFakeStream(); } },
    MediaRecorderCtor: FakeMediaRecorder,
    computeBlobSignature: () => hashDef.promise,
  });

  // Card 1: grant consent, record, stop -> pauses inside computeBlobSignature
  ctrl.openCard(CARD_1);
  await flushMicrotasks();
  ctrl.setConsent(true);
  await ctrl.startRecording();
  const rec = FakeMediaRecorder.instances.at(-1);
  rec.emitData(makeBlob("card1-withdrawn-during-hash"));
  ctrl.stopAndSaveRecording();
  rec.emitStop();
  await flushMicrotasks();
  assert.equal(postCalls, 0);

  // Withdraw consent on card 1, switch to card 2, and grant consent on card 2
  ctrl.setConsent(false);
  ctrl.openCard(CARD_2);
  await flushMicrotasks();
  ctrl.setConsent(true);

  // Resume hashing of card 1's withdrawn recording -> MUST NOT upload to card 1
  hashDef.resolve("audio/webm:27:deadbeef12345678");
  await flushMicrotasks();

  assert.equal(postCalls, 0, "consent on card 2 must NEVER authorize withdrawn recording for card 1");
});

test("#138-sol3 bfcache restore GET paused in hashing cannot bring back audio deleted by DELETE 204", async () => {
  const urls = createUrlTracker();
  const takeA = makeBlob("take-A-bfcache");
  let serverClip = takeA;
  let hashCallCount = 0;
  let bfcacheHashDef = null;

  const api = {
    async getPronunciationRecording() {
      if (!serverClip) return { ok: false, status: 404, blob: null, mediaType: "", error: "404" };
      return { ok: true, status: 200, blob: serverClip, mediaType: "audio/webm", error: "" };
    },
    async deletePronunciationRecording() {
      serverClip = null;
      return { ok: true, status: 204, data: null, error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    computeBlobSignature(blob) {
      hashCallCount += 1;
      if (hashCallCount === 2) {
        // Pause hashing for the bfcache restore GET
        bfcacheHashDef = deferred();
        return bfcacheHashDef.promise;
      }
      return computeBlobSignature(blob);
    },
  });

  // Initial open restores take A
  ctrl.openCard(CARD_1);
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().serverState, "saved");
  const initialUrl = ctrl.getSnapshot().savedUrl;
  assert.ok(initialUrl.startsWith("blob:"));

  // Trigger bfcache restore GET -> GET 200 returns take A and pauses in computeBlobSignature
  ctrl.handlePageShow(true);
  await flushMicrotasks();
  assert.ok(bfcacheHashDef, "bfcache restore GET must have entered computeBlobSignature");

  // Complete DELETE 204 while bfcache restore hashing is still paused
  await ctrl.deleteRecording();
  assert.equal(ctrl.getSnapshot().serverState, "none");
  assert.equal(ctrl.getSnapshot().savedUrl, "");
  assert.equal(urls.revoked.has(initialUrl), true);
  const createdBeforeResume = urls.created.size;

  // Resume stale bfcache restore hashing -> MUST NOT recreate playback URL or restore deleted audio
  bfcacheHashDef.resolve(await computeBlobSignature(takeA));
  await flushMicrotasks();

  assert.equal(ctrl.getSnapshot().serverState, "none");
  assert.equal(ctrl.getSnapshot().hasSavedRecording, false);
  assert.equal(ctrl.getSnapshot().savedUrl, "");
  assert.equal(urls.created.size, createdBeforeResume, "stale GET must not create a new object URL after DELETE 204");
});

test("#144-sol4 replacement upload 503 after initial GET 503 does not discard reopen GET restoring take A", async () => {
  FakeMediaRecorder.instances = [];
  const urls = createUrlTracker();
  const takeA = makeBlob("take-A-after-503");
  const takeB = makeBlob("take-B-fails-503");
  const uploadDef = deferred();
  const reopenGetDef = deferred();
  let card1GetCalls = 0;

  const api = {
    getPronunciationRecording(cardId) {
      if (String(cardId) !== CARD_1.card_id) {
        return Promise.resolve({ ok: false, status: 404, blob: null, mediaType: "", error: "404" });
      }
      card1GetCalls += 1;
      if (card1GetCalls === 1) {
        // Initial GET fails 503 -> card enters load_error
        return Promise.resolve({ ok: false, status: 503, blob: null, mediaType: "", error: "503" });
      }
      if (card1GetCalls === 2) {
        // Reopen GET stays pending until AFTER B fails 503
        return reopenGetDef.promise;
      }
      return Promise.resolve({ ok: true, status: 200, blob: takeA, mediaType: "audio/webm", error: "" });
    },
    uploadPronunciationRecording: () => uploadDef.promise,
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: { async getUserMedia() { return makeFakeStream(); } },
    MediaRecorderCtor: FakeMediaRecorder,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  // Initial GET fails 503 -> load_error
  ctrl.openCard(CARD_1);
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().serverState, "load_error");

  // User starts uploading replacement take B
  ctrl.setConsent(true);
  await ctrl.startRecording();
  const rec = FakeMediaRecorder.instances.at(-1);
  rec.emitData(takeB);
  ctrl.stopAndSaveRecording();
  rec.emitStop();
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().uploading, true);

  // Leave and reopen card 1 while B is still uploading -> reopen GET is in flight
  ctrl.openCard(CARD_2);
  ctrl.openCard(CARD_1);
  await flushMicrotasks();
  assert.equal(card1GetCalls, 2);

  // B fails with 503 BEFORE reopen GET returns take A
  uploadDef.resolve({ ok: false, status: 503, data: null, error: "Servicio no disponible (503)" });
  await flushMicrotasks();

  // Reopen GET now returns take A -> MUST NOT be discarded into load_error
  reopenGetDef.resolve({ ok: true, status: 200, blob: takeA, mediaType: "audio/webm", error: "" });
  await flushMicrotasks();

  const sigA = await computeBlobSignature(takeA);
  assert.equal(ctrl.getSnapshot().serverState, "saved");
  assert.equal(ctrl.getSnapshot().hasSavedRecording, true);
  assert.equal(ctrl.getSnapshot().savedSignature, sigA);
  assert.ok(ctrl.getSnapshot().savedUrl.startsWith("blob:"));
});

test("#144-sol5 bounded deferred cleanup catches late commit after early DELETE 204 and first GET 404 while staying on card", async () => {
  FakeMediaRecorder.instances = [];
  const urls = createUrlTracker();
  const timers = createFakeTimers();
  const takeB = makeBlob("take-B-very-late-commit");
  let serverClip = null;
  let deleteCalls = 0;
  let getCalls = 0;

  const api = {
    async getPronunciationRecording() {
      getCalls += 1;
      if (!serverClip) return { ok: false, status: 404, blob: null, mediaType: "", error: "404" };
      return { ok: true, status: 200, blob: serverClip, mediaType: "audio/webm", error: "" };
    },
    uploadPronunciationRecording: createAbortAwareUploadMock(() => {
      // Aborts on client while server commits much later (after 1st deferred GET 404)
    }),
    async deletePronunciationRecording() {
      deleteCalls += 1;
      serverClip = null;
      return { ok: true, status: 204, data: null, error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    mediaDevices: { async getUserMedia() { return makeFakeStream(); } },
    MediaRecorderCtor: FakeMediaRecorder,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    deferredCheckDelaysMs: [10, 20, 40],
  });

  // Open empty card (GET 404 -> authoritatively empty)
  ctrl.openCard(CARD_1);
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().serverState, "none");

  // Upload take B and withdraw consent -> AbortError -> early DELETE 204
  ctrl.setConsent(true);
  await ctrl.startRecording();
  const rec = FakeMediaRecorder.instances.at(-1);
  rec.emitData(takeB);
  ctrl.stopAndSaveRecording();
  rec.emitStop();
  await flushMicrotasks();

  ctrl.setConsent(false);
  await flushMicrotasks();
  assert.equal(deleteCalls, 1);

  // 1st deferred check fires -> GET 404 (B has NOT committed yet)
  const getCallsBeforeFirstCheck = getCalls;
  assert.equal(await timers.flushNext(), true);
  assert.equal(getCalls, getCallsBeforeFirstCheck + 1);
  assert.equal(deleteCalls, 1);
  assert.ok(timers.pendingCount() >= 1, "must schedule bounded follow-up check after first GET 404");

  // Server commits B LATE *after* the first deferred GET 404 while learner stays on card
  serverClip = takeB;

  // 2nd deferred check fires -> sees B -> deletes it cleanly!
  assert.equal(await timers.flushNext(), true);
  assert.equal(deleteCalls, 2, "follow-up check must DELETE late-committing withdrawn take B");
  assert.equal(serverClip, null);
  assert.equal(ctrl.getSnapshot().serverState, "none");
  assert.equal(ctrl.getSnapshot().savedUrl, "");
  assert.equal(timers.pendingCount(), 0, "no lingering timers after withdrawn take is caught and deleted");
});
