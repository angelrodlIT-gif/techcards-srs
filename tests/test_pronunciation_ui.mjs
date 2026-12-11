import test from "node:test";
import assert from "node:assert/strict";

import { api } from "../app/static/ui/api.js";
import {
  computeBlobSha256,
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

async function flushMicrotasks(turns = 3) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 4));
  }
}

function makeBlob(text, type = "audio/webm") {
  return new Blob([text], { type });
}

class FakeTrack {
  constructor() {
    this.stopped = false;
  }
  stop() {
    this.stopped = true;
  }
}

class FakeStream {
  constructor() {
    this.tracks = [new FakeTrack()];
  }
  getTracks() {
    return this.tracks;
  }
}

/**
 * Controllable MediaRecorder double that lets tests trigger `stop` asynchronously
 * at exact moments (e.g. after consent withdrawal, delete, or cancel + restart).
 */
class ControllableMediaRecorder {
  static instances = [];
  static isTypeSupported(mime) {
    return mime === "audio/webm";
  }

  constructor(stream, opts = {}) {
    this.stream = stream;
    this.mimeType = opts.mimeType || "audio/webm";
    this.state = "inactive";
    this.ondataavailable = null;
    this.onstop = null;
    this.onerror = null;
    this.stopCalled = false;
    this._savedOnStop = null;
    this._savedOnData = null;
    ControllableMediaRecorder.instances.push(this);
  }

  start() {
    this.state = "recording";
  }

  stop() {
    this.stopCalled = true;
    this.state = "inactive";
    // Save callbacks before controller detaches them if test wants to simulate
    // an already-queued browser event firing later.
    if (this.onstop && !this._savedOnStop) this._savedOnStop = this.onstop;
    if (this.ondataavailable && !this._savedOnData) this._savedOnData = this.ondataavailable;
  }

  emitData(blob) {
    const fn = this.ondataavailable || this._savedOnData;
    if (fn) fn({ data: blob });
  }

  emitStop({ useQueued = false } = {}) {
    const fn = useQueued ? this._savedOnStop || this.onstop : this.onstop;
    if (fn) fn();
  }
}

function createFakeTimers() {
  let nextId = 1;
  const tasks = new Map();
  return {
    setTimeoutFn(fn, ms) {
      const id = nextId++;
      tasks.set(id, { id, fn, ms });
      return id;
    },
    clearTimeoutFn(id) {
      tasks.delete(id);
    },
    pendingCount() {
      return tasks.size;
    },
    async runNext() {
      const first = tasks.values().next().value;
      if (!first) return false;
      tasks.delete(first.id);
      first.fn();
      await flushMicrotasks();
      return true;
    },
    async runAll(limit = 20) {
      let ran = 0;
      while (tasks.size > 0 && ran < limit) {
        await this.runNext();
        ran += 1;
      }
      return ran;
    },
  };
}

function createUrlTracker() {
  let seq = 1;
  const active = new Map();
  const revoked = [];
  return {
    active,
    revoked,
    createObjectURL(blob) {
      const url = `blob:test/${seq++}`;
      active.set(url, blob);
      return url;
    },
    revokeObjectURL(url) {
      active.delete(url);
      revoked.push(url);
    },
  };
}

function createHarness(apiOverrides = {}, opts = {}) {
  ControllableMediaRecorder.instances = [];
  const timers = createFakeTimers();
  const urls = createUrlTracker();
  const calls = { audio: [], get: [], post: [], delete: [], compare: [] };

  const fakeApi = {
    async pronunciationAudio(cardId, reqOpts) {
      calls.audio.push({ cardId, reqOpts });
      if (apiOverrides.pronunciationAudio) return apiOverrides.pronunciationAudio(cardId, reqOpts);
      return { ok: true, status: 200, blob: makeBlob("ref-audio", "audio/mpeg"), error: "" };
    },
    async getPronunciationRecording(cardId, reqOpts) {
      calls.get.push({ cardId, reqOpts });
      if (apiOverrides.getPronunciationRecording) {
        return apiOverrides.getPronunciationRecording(cardId, reqOpts);
      }
      return { ok: false, status: 404, blob: null, mediaType: "", error: "Not found" };
    },
    async uploadPronunciationRecording(cardId, blob, reqOpts) {
      calls.post.push({ cardId, blob, reqOpts });
      if (apiOverrides.uploadPronunciationRecording) {
        return apiOverrides.uploadPronunciationRecording(cardId, blob, reqOpts);
      }
      return {
        ok: true,
        status: 201,
        data: { card_id: cardId, media_type: "audio/webm", size_bytes: blob.size, expires_in_seconds: 3600 },
        error: "",
      };
    },
    async deletePronunciationRecording(cardId, reqOpts) {
      calls.delete.push({ cardId, reqOpts });
      if (apiOverrides.deletePronunciationRecording) {
        return apiOverrides.deletePronunciationRecording(cardId, reqOpts);
      }
      return { ok: true, status: 204, data: null, error: "" };
    },
    async comparePronunciation(cardId, payload, reqOpts) {
      calls.compare.push({ cardId, payload, reqOpts });
      if (apiOverrides.comparePronunciation) {
        return apiOverrides.comparePronunciation(cardId, payload, reqOpts);
      }
      return {
        ok: true,
        status: 200,
        data: {
          card_id: cardId,
          deck_id: "1",
          kind: "pronunciation",
          reference_text: "Deploy the service",
          card_explanation: null,
          has_recording: true,
          recording_status: payload.microphone_available ? "recorded" : "microphone_denied_fallback",
          matched_terms: ["deploy", "service"],
          missing_terms: ["the"],
          extra_terms: [],
          intelligibility_focus: "Listen for clear content words and natural phrase breaks.",
          pronunciation_notes: ["Stress the words that carry meaning. Pause between clauses."],
          workflow_steps: ["Listen", "Shadow", "Record or repeat aloud", "Compare and self-grade"],
          evaluation_disclaimer: "Term matching uses your transcript. Audio is for self-review.",
        },
        error: "",
      };
    },
  };

  let changes = 0;
  const mediaDevices = opts.mediaDevices ?? {
    async getUserMedia() {
      return new FakeStream();
    },
  };

  const controller = createPronunciationController({
    api: fakeApi,
    onChange: () => {
      changes += 1;
    },
    getDemoCard: opts.getDemoCard,
    mediaDevices,
    MediaRecorderCtor: opts.MediaRecorderCtor ?? ControllableMediaRecorder,
    cryptoObj: opts.cryptoObj ?? globalThis.crypto,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    deferredCheckDelaysMs: opts.deferredCheckDelaysMs ?? [10, 20, 30],
    uncertainPollIntervalMs: opts.uncertainPollIntervalMs ?? 50,
  });

  return {
    controller,
    calls,
    timers,
    urls,
    getChanges: () => changes,
    lastRecorder: () => ControllableMediaRecorder.instances.at(-1),
  };
}

const CARD_1 = { card_id: "42", deck_id: "1", kind: "pronunciation", front: "Repeat", back: "Deploy the service" };
const CARD_2 = { card_id: "43", deck_id: "1", kind: "sentence", front: "Say it", back: "Check the logs" };

/* ==========================================================================
   #22 Core Pronunciation & Shadowing Workflow + Demo Mode + Real Fetch Abort
   ========================================================================== */

test("#22 eligibility checks all five supported kinds and rejects others", () => {
  for (const kind of ["pronunciation", "vocabulary", "sentence", "interview_phrase", "listening"]) {
    assert.equal(isPronunciationEligible({ card_id: "1", kind }), true);
  }
  for (const kind of ["cloze", "behavioral", "es_en", "", null]) {
    assert.equal(isPronunciationEligible({ card_id: "1", kind }), false);
  }
});

test("#22 core Listen -> Shadow -> Consent -> Record -> Compare -> Delete flow", async () => {
  const { controller, calls, lastRecorder } = createHarness();
  controller.activateCard(CARD_1);
  await flushMicrotasks();

  assert.equal(controller.getViewState().serverClipStatus, "none");
  assert.equal(controller.getViewState().canRecord, false);

  // Listen & Shadow
  await controller.loadReferenceAudio();
  assert.equal(calls.audio.length, 1);
  assert.ok(controller.getViewState().refAudioUrl.startsWith("blob:test/"));

  controller.toggleShadowing();
  assert.equal(controller.getViewState().shadowingActive, true);

  // Consent + Record + Stop
  controller.setConsent(true);
  assert.equal(controller.getViewState().canRecord, true);

  await controller.startRecording();
  assert.equal(controller.getViewState().capturePhase, "recording");

  const rec = lastRecorder();
  rec.emitData(makeBlob("take-1-audio"));
  controller.stopRecording();
  assert.equal(controller.getViewState().capturePhase, "stopping");

  rec.emitStop();
  await flushMicrotasks();

  assert.equal(calls.post.length, 1);
  assert.equal(controller.getViewState().serverClipStatus, "saved");
  assert.ok(controller.getViewState().serverClipUrl.startsWith("blob:test/"));

  // Compare
  controller.setTranscript("deploy service");
  controller.setLearnerNotes("stress second syllable");
  await controller.compare();

  assert.equal(calls.compare.length, 1);
  assert.deepEqual(calls.compare[0].payload, {
    microphone_available: true,
    spoken_transcript: "deploy service",
    learner_notes: "stress second syllable",
  });
  const feedback = controller.getViewState().compareResult;
  assert.equal(feedback.intelligibility_focus, "Listen for clear content words and natural phrase breaks.");
  assert.deepEqual(feedback.matched_terms, ["deploy", "service"]);
  assert.deepEqual(feedback.missing_terms, ["the"]);
  assert.ok(feedback.evaluation_disclaimer.length > 0);
  assert.equal("score" in feedback, false);

  // Delete
  await controller.deleteRecording();
  assert.equal(calls.delete.length, 1);
  assert.equal(controller.getViewState().serverClipStatus, "none");
  assert.equal(controller.getViewState().serverClipUrl, "");
});

test("#22 demo mode runs strictly in memory with zero API calls", async () => {
  const { controller, calls, lastRecorder } = createHarness(
    {},
    {
      getDemoCard: () => ({
        id: "1001",
        deck_id: "101",
        kind: "interview_phrase",
        front: "Explain VPC",
        back: "Deploy the service",
        explanation: "Pause before the clause.",
      }),
    }
  );

  controller.setDemoMode(true);
  controller.activateCard({ card_id: "1001", deck_id: "101", kind: "interview_phrase", front: "Explain VPC" });
  await flushMicrotasks();

  await controller.loadReferenceAudio();
  assert.match(controller.getViewState().refAudioError, /Datos demo/i);

  controller.setConsent(true);
  await controller.startRecording();
  const rec = lastRecorder();
  rec.emitData(makeBlob("demo-audio"));
  controller.stopRecording();
  rec.emitStop();
  await flushMicrotasks();

  assert.equal(controller.getViewState().serverClipStatus, "saved");
  controller.setTranscript("deploy service");
  await controller.compare();
  assert.equal(controller.getViewState().compareResult.recording_status, "recorded");
  assert.deepEqual(controller.getViewState().compareResult.matched_terms, ["deploy", "service"]);

  await controller.deleteRecording();
  assert.equal(controller.getViewState().serverClipStatus, "none");

  assert.equal(calls.audio.length, 0);
  assert.equal(calls.get.length, 0);
  assert.equal(calls.post.length, 0);
  assert.equal(calls.delete.length, 0);
  assert.equal(calls.compare.length, 0);
});

test("real api.uploadPronunciationRecording propagates AbortController abort as AbortError", async () => {
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });

    const ac = new AbortController();
    const p = api.uploadPronunciationRecording("42", makeBlob("bytes"), { signal: ac.signal });
    ac.abort();
    const res = await p;
    assert.equal(res.ok, false);
    assert.equal(res.aborted, true);
    assert.equal(res.status, -1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

/* ==========================================================================
   #136 State Preservation & Auto-Fallback Safety
   ========================================================================== */

test("#136 starting replacement take before restore GET resolves preserves saved clip A", async () => {
  const getDef = deferred();
  const { controller } = createHarness({
    getPronunciationRecording: () => getDef.promise,
  });

  controller.activateCard(CARD_1);
  controller.setConsent(true);

  // Start replacement take before restore GET resolves
  await controller.startRecording();
  assert.equal(controller.getViewState().capturePhase, "recording");

  // Restore GET now resolves with saved take A
  getDef.resolve({ ok: true, status: 200, blob: makeBlob("take-A"), mediaType: "audio/webm", error: "" });
  await flushMicrotasks();

  assert.equal(controller.getViewState().serverClipStatus, "saved");
  assert.ok(controller.getViewState().serverClipUrl.startsWith("blob:test/"));

  // Canceling replacement still preserves take A
  controller.cancelCapture();
  assert.equal(controller.getViewState().capturePhase, "idle");
  assert.equal(controller.getViewState().serverClipStatus, "saved");
  assert.ok(controller.getViewState().serverClipUrl.startsWith("blob:test/"));
});

test("#136 transient restore GET failure surfaces error with retry and delete recovery", async () => {
  let getCount = 0;
  const { controller, calls } = createHarness({
    getPronunciationRecording: async () => {
      getCount += 1;
      if (getCount === 1) {
        return { ok: false, status: 503, blob: null, mediaType: "", error: "Service unavailable (503)" };
      }
      return { ok: true, status: 200, blob: makeBlob("recovered-A"), mediaType: "audio/webm", error: "" };
    },
  });

  controller.activateCard(CARD_1);
  await flushMicrotasks();

  assert.equal(controller.getViewState().serverClipStatus, "error");
  assert.match(controller.getViewState().serverClipError, /503/);

  // Retry recovers clip
  await controller.restoreCurrentRecording();
  assert.equal(controller.getViewState().serverClipStatus, "saved");
  assert.ok(controller.getViewState().serverClipUrl.startsWith("blob:test/"));

  // Delete also works from error state
  getCount = 0;
  await controller.restoreCurrentRecording();
  assert.equal(controller.getViewState().serverClipStatus, "saved");
  await controller.deleteRecording();
  assert.equal(calls.delete.length, 1);
  assert.equal(controller.getViewState().serverClipStatus, "none");
});

test("#136 auto mic-denied fallback invalidates in-flight compare and disables compare during requesting_mic", async () => {
  const micDef = deferred();
  const compareDef = deferred();
  let compareAborted = false;

  const { controller } = createHarness(
    {
      comparePronunciation: (_cardId, _payload, { signal }) => {
        signal.addEventListener("abort", () => {
          compareAborted = true;
        });
        return compareDef.promise;
      },
    },
    {
      mediaDevices: {
        getUserMedia: () => micDef.promise,
      },
    }
  );

  controller.activateCard(CARD_1);
  await flushMicrotasks();

  // Start compare in recorded/normal mode
  controller.setTranscript("deploy the service");
  const comparePromise = controller.compare();
  assert.equal(controller.getViewState().compareLoading, true);

  // Start recording -> enters requesting_mic (Compare must be disabled!)
  controller.setConsent(true);
  const recPromise = controller.startRecording();
  assert.equal(controller.getViewState().capturePhase, "requesting_mic");
  assert.equal(controller.getViewState().canCompare, false);

  // Microphone permission denied -> automatic fallback must invalidate in-flight compare
  const deniedErr = new Error("Permission denied");
  deniedErr.name = "NotAllowedError";
  micDef.reject(deniedErr);
  await recPromise;

  assert.equal(controller.getViewState().microphoneAvailable, false);
  assert.equal(controller.getViewState().microphoneDenied, true);
  assert.equal(controller.getViewState().compareLoading, false);
  assert.equal(compareAborted, true);

  // Even if the stale recorded-mode compare resolves late, it MUST NOT render
  compareDef.resolve({
    ok: true,
    status: 200,
    data: { recording_status: "recorded", intelligibility_focus: "stale" },
    error: "",
  });
  await comparePromise;
  await flushMicrotasks();

  assert.equal(controller.getViewState().compareResult, null);
});

/* ==========================================================================
   #138 Cross-Navigation, Reopen & bfcache Reconciliation
   ========================================================================== */

test("#138 take 1 POST 201 after navigate away + reopen (where restore GET got 404) reflects saved clip", async () => {
  const postDef = deferred();
  const { controller, lastRecorder } = createHarness({
    getPronunciationRecording: async () => ({
      ok: false,
      status: 404,
      blob: null,
      mediaType: "",
      error: "Not found",
    }),
    uploadPronunciationRecording: () => postDef.promise,
  });

  controller.activateCard(CARD_1);
  await flushMicrotasks();

  controller.setConsent(true);
  await controller.startRecording();
  const rec = lastRecorder();
  rec.emitData(makeBlob("take-1"));
  controller.stopRecording();
  rec.emitStop();
  await flushMicrotasks();
  assert.equal(controller.getViewState().capturePhase, "uploading");

  // Navigate away and reopen the same card; reopen GET gets 404 while POST is still pending
  controller.deactivateCard();
  controller.activateCard(CARD_1);
  await flushMicrotasks();
  assert.equal(controller.getViewState().serverClipStatus, "none");

  // Take 1 POST now resolves 201
  postDef.resolve({
    ok: true,
    status: 201,
    data: { card_id: "42", media_type: "audio/webm", size_bytes: 6, expires_in_seconds: 3600 },
    error: "",
  });
  await flushMicrotasks();

  assert.equal(controller.getViewState().serverClipStatus, "saved");
  assert.ok(controller.getViewState().serverClipUrl.startsWith("blob:test/"));
});

test("#138 bfcache pageshow restore GET while DELETE is pending is cleared when DELETE 204 finishes", async () => {
  const deleteDef = deferred();
  let serverHasClip = true;

  const { controller, urls } = createHarness({
    getPronunciationRecording: async () =>
      serverHasClip
        ? { ok: true, status: 200, blob: makeBlob("take-A"), mediaType: "audio/webm", error: "" }
        : { ok: false, status: 404, blob: null, mediaType: "", error: "Not found" },
    deletePronunciationRecording: () => deleteDef.promise,
  });

  controller.activateCard(CARD_1);
  await flushMicrotasks();
  assert.equal(controller.getViewState().serverClipStatus, "saved");

  // Start DELETE (still pending)
  const delPromise = controller.deleteRecording();
  assert.equal(controller.getViewState().deleteInFlight, true);

  // Page hides & returns via bfcache; pageshow GET reads clip BEFORE DELETE 204 completes
  controller.handlePageHide();
  controller.handlePageShow();
  await flushMicrotasks();
  const urlBeforeDeleteFinish = controller.getViewState().serverClipUrl;
  assert.ok(urlBeforeDeleteFinish);

  // DELETE 204 completes -> MUST clear player & revoke URL
  serverHasClip = false;
  deleteDef.resolve({ ok: true, status: 204, data: null, error: "" });
  await delPromise;
  await flushMicrotasks();

  assert.equal(controller.getViewState().serverClipStatus, "none");
  assert.equal(controller.getViewState().serverClipUrl, "");
  assert.ok(urls.revoked.includes(urlBeforeDeleteFinish));
});

test("#138 overlapping replacement POST B (201) + DELETE (503) reconciles to active take B in both orders", async () => {
  for (const order of ["delete-first", "post-first"]) {
    const postDef = deferred();
    const deleteDef = deferred();
    let serverBlob = makeBlob("take-A");
    const hashB = await computeBlobSha256(makeBlob("take-B"));

    const { controller } = createHarness({
      getPronunciationRecording: async () => ({
        ok: true,
        status: 200,
        blob: serverBlob,
        mediaType: "audio/webm",
        error: "",
      }),
      uploadPronunciationRecording: (_cardId, blob) => {
        serverBlob = blob;
        return postDef.promise;
      },
      deletePronunciationRecording: () => deleteDef.promise,
    });

    controller.activateCard(CARD_1);
    await flushMicrotasks();
    assert.equal(controller.getViewState().serverClipStatus, "saved");

    // Start replacement upload B
    controller.setConsent(true);
    await controller.startRecording();
    const rec = ControllableMediaRecorder.instances.at(-1);
    rec.emitData(makeBlob("take-B"));
    controller.stopRecording();
    rec.emitStop();
    await flushMicrotasks();

    // Click Delete before B finishes
    const delPromise = controller.deleteRecording();

    if (order === "delete-first") {
      deleteDef.resolve({ ok: false, status: 503, data: null, error: "503" });
      await delPromise;
      postDef.resolve({
        ok: true,
        status: 201,
        data: { card_id: "42", media_type: "audio/webm", size_bytes: 6, expires_in_seconds: 3600 },
        error: "",
      });
    } else {
      postDef.resolve({
        ok: true,
        status: 201,
        data: { card_id: "42", media_type: "audio/webm", size_bytes: 6, expires_in_seconds: 3600 },
        error: "",
      });
      await flushMicrotasks();
      deleteDef.resolve({ ok: false, status: 503, data: null, error: "503" });
      await delPromise;
    }

    await flushMicrotasks();
    assert.equal(controller.getViewState().serverClipStatus, "saved", `order=${order}`);
    assert.equal(controller.getViewState().serverClipHash, hashB, `order=${order} must play B not stale A`);
  }
});

/* ==========================================================================
   #140 Async Stop Consent Guard & Overlapping POST/DELETE Reconciliation
   ========================================================================== */

test("#140 withdrawing consent between stopRecording and async MediaRecorder stop prevents POST", async () => {
  const { controller, calls, lastRecorder } = createHarness();
  controller.activateCard(CARD_1);
  await flushMicrotasks();

  controller.setConsent(true);
  await controller.startRecording();
  const rec = lastRecorder();
  rec.emitData(makeBlob("withdrawn-before-stop"));

  controller.stopRecording();
  assert.equal(controller.getViewState().capturePhase, "stopping");

  // Withdraw consent BEFORE async MediaRecorder stop fires
  controller.setConsent(false);
  assert.equal(controller.getViewState().capturePhase, "idle");

  // Queued MediaRecorder stop event arrives late
  rec.emitStop({ useQueued: true });
  await flushMicrotasks();

  assert.equal(calls.post.length, 0);
  assert.equal(controller.getViewState().serverClipStatus, "none");
});

test("#140 overlapping POST 201 then DELETE 204 reconciles via authoritative GET", async () => {
  const postDef = deferred();
  const deleteDef = deferred();
  let serverHasClip = false;

  const { controller, calls } = createHarness({
    getPronunciationRecording: async () =>
      serverHasClip
        ? { ok: true, status: 200, blob: makeBlob("take-B"), mediaType: "audio/webm", error: "" }
        : { ok: false, status: 404, blob: null, mediaType: "", error: "Not found" },
    uploadPronunciationRecording: () => {
      serverHasClip = true;
      return postDef.promise;
    },
    deletePronunciationRecording: () => {
      serverHasClip = false;
      return deleteDef.promise;
    },
  });

  controller.activateCard(CARD_1);
  await flushMicrotasks();

  controller.setConsent(true);
  await controller.startRecording();
  const rec = ControllableMediaRecorder.instances.at(-1);
  rec.emitData(makeBlob("take-B"));
  controller.stopRecording();
  rec.emitStop();
  await flushMicrotasks();

  const delPromise = controller.deleteRecording();
  postDef.resolve({
    ok: true,
    status: 201,
    data: { card_id: "42", media_type: "audio/webm", size_bytes: 6, expires_in_seconds: 3600 },
    error: "",
  });
  await flushMicrotasks();

  deleteDef.resolve({ ok: true, status: 204, data: null, error: "" });
  await delPromise;
  await flushMicrotasks();

  assert.equal(controller.getViewState().serverClipStatus, "none");
  assert.equal(controller.getViewState().serverClipUrl, "");
  assert.ok(calls.get.length >= 2);
});

/* ==========================================================================
   #142 AbortError Cleanup, Stopping-Capture Delete & Canceled Recorder Isolation
   ========================================================================== */

test("#142 consent withdrawal during upload handles real AbortError and cleans up committed clip", async () => {
  let serverBlob = null;

  const { controller, calls } = createHarness({
    getPronunciationRecording: async () =>
      serverBlob
        ? { ok: true, status: 200, blob: serverBlob, mediaType: "audio/webm", error: "" }
        : { ok: false, status: 404, blob: null, mediaType: "", error: "Not found" },
    uploadPronunciationRecording: (_cardId, blob, { signal }) =>
      new Promise((_resolve, reject) => {
        // Server received & committed the clip right before browser aborted
        serverBlob = blob;
        signal.addEventListener("abort", () => {
          reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
        });
      }).catch((err) => {
        if (err.name === "AbortError") {
          return { ok: false, status: -1, data: null, error: "Solicitud cancelada", aborted: true };
        }
        throw err;
      }),
    deletePronunciationRecording: async () => {
      serverBlob = null;
      return { ok: true, status: 204, data: null, error: "" };
    },
  });

  controller.activateCard(CARD_1);
  await flushMicrotasks();

  controller.setConsent(true);
  await controller.startRecording();
  const rec = ControllableMediaRecorder.instances.at(-1);
  rec.emitData(makeBlob("withdrawn-B"));
  controller.stopRecording();
  rec.emitStop();
  await flushMicrotasks();

  // Withdraw consent mid-upload -> aborts fetch via real AbortController
  controller.setConsent(false);
  await flushMicrotasks();

  assert.equal(calls.delete.length, 1);
  assert.equal(serverBlob, null);
  assert.equal(controller.getViewState().serverClipStatus, "none");
  assert.equal(controller.getViewState().cleanupStatus, "none");
});

test("#142 withdrawn upload late 201 with failing DELETE 503 never displays withdrawn take as saved", async () => {
  const postDef = deferred();
  const blobB = makeBlob("withdrawn-late-201");

  const { controller } = createHarness({
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: blobB,
      mediaType: "audio/webm",
      error: "",
    }),
    uploadPronunciationRecording: () => postDef.promise,
    deletePronunciationRecording: async () => ({
      ok: false,
      status: 503,
      data: null,
      error: "Service unavailable (503)",
    }),
  });

  controller.activateCard(CARD_1);
  await flushMicrotasks();

  controller.setConsent(true);
  await controller.startRecording();
  const rec = ControllableMediaRecorder.instances.at(-1);
  rec.emitData(blobB);
  controller.stopRecording();
  rec.emitStop();
  await flushMicrotasks();

  // Withdraw consent mid-upload; suppose server responds 201 before abort takes effect
  controller.setConsent(false);
  postDef.resolve({
    ok: true,
    status: 201,
    data: { card_id: "42", media_type: "audio/webm", size_bytes: blobB.size, expires_in_seconds: 3600 },
    error: "",
  });
  await flushMicrotasks();

  assert.equal(controller.getViewState().consentGranted, false);
  assert.equal(controller.getViewState().serverClipStatus, "none");
  assert.equal(controller.getViewState().serverClipUrl, "");
  assert.equal(controller.getViewState().cleanupStatus, "failed");
});

test("#142 deleting saved clip while replacement capture is stopping aborts capture and blocks upload", async () => {
  const { controller, calls } = createHarness({
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: makeBlob("saved-A"),
      mediaType: "audio/webm",
      error: "",
    }),
  });

  controller.activateCard(CARD_1);
  await flushMicrotasks();
  assert.equal(controller.getViewState().serverClipStatus, "saved");

  controller.setConsent(true);
  await controller.startRecording();
  const rec = ControllableMediaRecorder.instances.at(-1);
  rec.emitData(makeBlob("replacement-B"));
  controller.stopRecording();
  assert.equal(controller.getViewState().capturePhase, "stopping");

  // Delete while replacement is still stopping
  await controller.deleteRecording();
  assert.equal(controller.getViewState().capturePhase, "idle");
  assert.equal(controller.getViewState().serverClipStatus, "none");

  // Queued stop event from replacement arrives late -> MUST NOT upload
  rec.emitStop({ useQueued: true });
  await flushMicrotasks();
  assert.equal(calls.post.length, 0);
});

test("#142 canceling take A and starting take B before A's queued stop arrives isolates B", async () => {
  const { controller, calls } = createHarness();
  controller.activateCard(CARD_1);
  await flushMicrotasks();

  controller.setConsent(true);
  await controller.startRecording();
  const recA = ControllableMediaRecorder.instances[0];
  recA.emitData(makeBlob("take-A-canceled"));

  // Cancel A (bumps token, stops recA) and immediately start B
  controller.cancelCapture();
  await controller.startRecording();
  const recB = ControllableMediaRecorder.instances[1];
  assert.equal(controller.getViewState().capturePhase, "recording");

  // A's queued stop event arrives late -> MUST be ignored and leave B recording
  recA.emitStop({ useQueued: true });
  await flushMicrotasks();
  assert.equal(controller.getViewState().capturePhase, "recording");
  assert.equal(calls.post.length, 0);

  // B stops normally and uploads
  recB.emitData(makeBlob("take-B-active"));
  controller.stopRecording();
  recB.emitStop();
  await flushMicrotasks();

  assert.equal(calls.post.length, 1);
  assert.equal(await calls.post[0].blob.text(), "take-B-active");
});

/* ==========================================================================
   #144 Safe Signature Verification, Early DELETE, Demo-Mode Reset & Failed Replacement
   ========================================================================== */

test("#144 NEVER blindly deletes saved take A when withdrawn replacement B aborts before server commit", async () => {
  const blobA = makeBlob("saved-take-A");
  const hashA = await computeBlobSha256(blobA);

  const { controller, calls, timers } = createHarness({
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: blobA,
      mediaType: "audio/webm",
      error: "",
    }),
    uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          resolve({ ok: false, status: -1, data: null, error: "Solicitud cancelada", aborted: true });
        });
      }),
  });

  controller.activateCard(CARD_1);
  await flushMicrotasks();
  assert.equal(controller.getViewState().serverClipHash, hashA);

  // Start uploading replacement B, then withdraw consent -> AbortError
  controller.setConsent(true);
  await controller.startRecording();
  const rec = ControllableMediaRecorder.instances.at(-1);
  rec.emitData(makeBlob("withdrawn-take-B"));
  controller.stopRecording();
  rec.emitStop();
  await flushMicrotasks();

  controller.setConsent(false);
  await flushMicrotasks();
  await timers.runAll();

  // MUST NOT have sent DELETE; Take A MUST stay preserved!
  assert.equal(calls.delete.length, 0);
  assert.equal(controller.getViewState().serverClipStatus, "saved");
  assert.equal(controller.getViewState().serverClipHash, hashA);
  assert.equal(controller.getViewState().cleanupStatus, "none");
});

test("#144 early DELETE 204/404 before late-committing withdrawn B does not stop verification", async () => {
  let serverBlob = null;
  const blobB = makeBlob("late-committing-B");
  let getAttempt = 0;

  const { controller, calls, timers } = createHarness({
    getPronunciationRecording: async () => {
      getAttempt += 1;
      // First GET sees 404 (early DELETE already ran); second deferred GET sees late-committed B!
      if (getAttempt === 2) {
        serverBlob = blobB;
      }
      if (!serverBlob) {
        return { ok: false, status: 404, blob: null, mediaType: "", error: "Not found" };
      }
      return { ok: true, status: 200, blob: serverBlob, mediaType: "audio/webm", error: "" };
    },
    uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          resolve({ ok: false, status: -1, data: null, error: "Solicitud cancelada", aborted: true });
        });
      }),
    deletePronunciationRecording: async () => {
      serverBlob = null;
      return { ok: true, status: 204, data: null, error: "" };
    },
  });

  controller.activateCard(CARD_1);
  await flushMicrotasks();
  getAttempt = 0; // reset after initial restore

  controller.setConsent(true);
  await controller.startRecording();
  const rec = ControllableMediaRecorder.instances.at(-1);
  rec.emitData(blobB);
  controller.stopRecording();
  rec.emitStop();
  await flushMicrotasks();

  // Withdraw consent -> AbortError -> first GET sees 404, keeps verifying!
  controller.setConsent(false);
  await flushMicrotasks();
  assert.equal(controller.getViewState().cleanupStatus, "verifying");
  assert.equal(timers.pendingCount(), 1);

  // Deferred check runs -> sees late-committed B -> deletes B!
  await timers.runNext();
  assert.equal(calls.delete.length, 1);
  assert.equal(serverBlob, null);
  assert.equal(controller.getViewState().serverClipStatus, "none");
  assert.equal(controller.getViewState().cleanupStatus, "none");
});

test("#144 switching to Demo mode and back preserves per-card withdrawn-cleanup state", async () => {
  const blobB = makeBlob("withdrawn-B-demo-switch");
  let allowDelete = false;

  const { controller } = createHarness({
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: blobB,
      mediaType: "audio/webm",
      error: "",
    }),
    uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          resolve({ ok: false, status: -1, data: null, error: "Solicitud cancelada", aborted: true });
        });
      }),
    deletePronunciationRecording: async () =>
      allowDelete
        ? { ok: true, status: 204, data: null, error: "" }
        : { ok: false, status: 503, data: null, error: "503" },
  });

  controller.activateCard(CARD_1);
  await flushMicrotasks();

  controller.setConsent(true);
  await controller.startRecording();
  const rec = ControllableMediaRecorder.instances.at(-1);
  rec.emitData(blobB);
  controller.stopRecording();
  rec.emitStop();
  await flushMicrotasks();

  controller.setConsent(false);
  await flushMicrotasks();
  assert.equal(controller.getViewState().cleanupStatus, "failed");
  assert.equal(controller.getViewState().serverClipStatus, "none");

  // Switch to Demo mode, open a demo card, then switch back to Real mode
  controller.setDemoMode(true);
  controller.activateCard({ card_id: "1001", deck_id: "101", kind: "interview_phrase", front: "Demo" });
  controller.setDemoMode(false);

  // Reopen CARD_1 in Real mode -> cleanup state MUST still be preserved and B NEVER shown as saved!
  controller.activateCard(CARD_1);
  await flushMicrotasks();
  assert.equal(controller.getViewState().cleanupStatus, "failed");
  assert.equal(controller.getViewState().serverClipStatus, "none");
  assert.equal(controller.getViewState().serverClipUrl, "");

  // When server recovers, retryCleanup deletes B cleanly
  allowDelete = true;
  await controller.retryCleanup();
  assert.equal(controller.getViewState().cleanupStatus, "none");
  assert.equal(controller.getViewState().serverClipStatus, "none");
});

test("#144 failed replacement after reopen preserves saved take A instead of landing in none", async () => {
  const initialGetDef = deferred();
  const postDef = deferred();
  const blobA = makeBlob("saved-A-reopen");
  const hashA = await computeBlobSha256(blobA);
  let getCalls = 0;

  const { controller } = createHarness({
    getPronunciationRecording: async () => {
      getCalls += 1;
      if (getCalls === 1) return initialGetDef.promise;
      return { ok: true, status: 200, blob: blobA, mediaType: "audio/webm", error: "" };
    },
    uploadPronunciationRecording: () => postDef.promise,
  });

  // Open card -> initial GET pending
  controller.activateCard(CARD_1);

  // Start uploading B before initial GET resolves
  controller.setConsent(true);
  await controller.startRecording();
  const rec = ControllableMediaRecorder.instances.at(-1);
  rec.emitData(makeBlob("failing-B"));
  controller.stopRecording();
  rec.emitStop();
  await flushMicrotasks();

  // Navigate away and reopen while B is still pending -> new GET returns A
  controller.deactivateCard();
  controller.activateCard(CARD_1);
  await flushMicrotasks();
  assert.equal(controller.getViewState().serverClipStatus, "saved");
  assert.equal(controller.getViewState().serverClipHash, hashA);

  // B now fails with 503 -> Take A MUST remain saved!
  postDef.resolve({ ok: false, status: 503, data: null, error: "Service unavailable (503)" });
  await flushMicrotasks();

  assert.equal(controller.getViewState().serverClipStatus, "saved");
  assert.equal(controller.getViewState().serverClipHash, hashA);
  assert.match(controller.getViewState().captureError, /503/);
});

/* ==========================================================================
   #146 Cleanup Retry Safety, Late-Commit Verification, Hashing Delete Race &
        Overlapping Delete Playback
   ========================================================================== */

test("#146 cleanup retry after 503 re-verifies via GET + hash and NEVER blindly deletes saved take A", async () => {
  const blobA = makeBlob("saved-A-protected");
  const hashA = await computeBlobSha256(blobA);
  let getMode = "503";

  const { controller, calls, timers } = createHarness({
    getPronunciationRecording: async () => {
      if (getMode === "A") {
        return { ok: true, status: 200, blob: blobA, mediaType: "audio/webm", error: "" };
      }
      return { ok: false, status: 503, blob: null, mediaType: "", error: "Service unavailable (503)" };
    },
    uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          resolve({ ok: false, status: -1, data: null, error: "Solicitud cancelada", aborted: true });
        });
      }),
  });

  // Load saved take A first
  getMode = "A";
  controller.activateCard(CARD_1);
  await flushMicrotasks();
  assert.equal(controller.getViewState().serverClipHash, hashA);

  // Now GET fails with 503 during withdrawn B verification
  getMode = "503";
  controller.setConsent(true);
  await controller.startRecording();
  const rec = ControllableMediaRecorder.instances.at(-1);
  rec.emitData(makeBlob("withdrawn-B-503"));
  controller.stopRecording();
  rec.emitStop();
  await flushMicrotasks();

  controller.setConsent(false);
  await flushMicrotasks();
  await timers.runAll();

  assert.equal(controller.getViewState().cleanupStatus, "failed");
  assert.equal(calls.delete.length, 0);

  // Manual retry while GET still returns 503 -> STILL never sends blind DELETE!
  await controller.retryCleanup();
  assert.equal(calls.delete.length, 0);
  assert.equal(controller.getViewState().cleanupStatus, "failed");

  // Server GET recovers and returns take A -> preserves A, NEVER deletes A!
  getMode = "A";
  await controller.retryCleanup();
  assert.equal(calls.delete.length, 0);
  assert.equal(controller.getViewState().cleanupStatus, "none");
  assert.equal(controller.getViewState().serverClipStatus, "saved");
  assert.equal(controller.getViewState().serverClipHash, hashA);
});

test("#146 withdrawn B committing after transient 503s and after initial deferred checks is caught and deleted", async () => {
  const blobA = makeBlob("take-A-initial");
  const blobB = makeBlob("take-B-super-late");
  let serverState = "A";

  const { controller, calls, timers } = createHarness(
    {
      getPronunciationRecording: async () => {
        if (serverState === "503") {
          return { ok: false, status: 503, blob: null, mediaType: "", error: "503" };
        }
        if (serverState === "A") {
          return { ok: true, status: 200, blob: blobA, mediaType: "audio/webm", error: "" };
        }
        if (serverState === "B") {
          return { ok: true, status: 200, blob: blobB, mediaType: "audio/webm", error: "" };
        }
        return { ok: false, status: 404, blob: null, mediaType: "", error: "Not found" };
      },
      uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            resolve({ ok: false, status: -1, data: null, error: "Solicitud cancelada", aborted: true });
          });
        }),
      deletePronunciationRecording: async () => {
        serverState = "404";
        return { ok: true, status: 204, data: null, error: "" };
      },
    },
    { deferredCheckDelaysMs: [10, 20] }
  );

  controller.activateCard(CARD_1);
  await flushMicrotasks();

  controller.setConsent(true);
  await controller.startRecording();
  const rec = ControllableMediaRecorder.instances.at(-1);
  rec.emitData(blobB);
  controller.stopRecording();
  rec.emitStop();
  await flushMicrotasks();

  // Check 0 sees A; deferred check 1 sees transient 503; deferred check 2 sees A
  controller.setConsent(false);
  await flushMicrotasks();
  serverState = "503";
  await timers.runNext();
  serverState = "A";
  await timers.runNext();
  assert.equal(calls.delete.length, 0);

  // Even AFTER all deferred timers finished, B commits late on server!
  serverState = "B";
  controller.deactivateCard();
  controller.activateCard(CARD_1);
  await flushMicrotasks();

  // Reopen catches B via withdrawnHashes, deletes B, and NEVER displays B as saved!
  assert.equal(calls.delete.length, 1);
  assert.equal(serverState, "404");
  assert.equal(controller.getViewState().serverClipStatus, "none");
  assert.equal(controller.getViewState().serverClipUrl, "");
});

test("#146 Delete during in-flight blob hashing invalidates stop-to-upload transition", async () => {
  const digestDef = deferred();
  const realDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
  let interceptDigest = false;

  const fakeCrypto = {
    subtle: {
      digest(algo, data) {
        if (interceptDigest) {
          interceptDigest = false;
          return digestDef.promise;
        }
        return realDigest(algo, data);
      },
    },
  };

  const { controller, calls } = createHarness(
    {
      getPronunciationRecording: async () => ({
        ok: true,
        status: 200,
        blob: makeBlob("saved-A"),
        mediaType: "audio/webm",
        error: "",
      }),
    },
    { cryptoObj: fakeCrypto }
  );

  controller.activateCard(CARD_1);
  await flushMicrotasks();
  assert.equal(controller.getViewState().serverClipStatus, "saved");

  controller.setConsent(true);
  await controller.startRecording();
  const rec = ControllableMediaRecorder.instances.at(-1);
  rec.emitData(makeBlob("hashing-B"));
  controller.stopRecording();

  // Intercept crypto.subtle.digest for B
  interceptDigest = true;
  rec.emitStop();
  await flushMicrotasks();
  assert.equal(controller.getViewState().capturePhase, "hashing");

  // User clicks Delete while B is still hashing -> DELETE 204 completes
  await controller.deleteRecording();
  assert.equal(calls.delete.length, 1);
  assert.equal(controller.getViewState().serverClipStatus, "none");
  assert.equal(controller.getViewState().capturePhase, "idle");

  // Digest finally resolves -> MUST NOT send POST B or show B as playable!
  digestDef.resolve(new Uint8Array(32).buffer);
  await flushMicrotasks();

  assert.equal(calls.post.length, 0);
  assert.equal(controller.getViewState().serverClipStatus, "none");
  assert.equal(controller.getViewState().serverClipUrl, "");
});

test("#146 DELETE 204 during overlapping replacement POST B immediately clears A's saved state and URL", async () => {
  const postDef = deferred();
  const blobA = makeBlob("saved-A-overlap");

  const { controller, urls } = createHarness({
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: blobA,
      mediaType: "audio/webm",
      error: "",
    }),
    uploadPronunciationRecording: () => postDef.promise,
    deletePronunciationRecording: async () => ({
      ok: true,
      status: 204,
      data: null,
      error: "",
    }),
  });

  controller.activateCard(CARD_1);
  await flushMicrotasks();
  const urlA = controller.getViewState().serverClipUrl;
  assert.equal(controller.getViewState().serverClipStatus, "saved");
  assert.ok(urlA);

  // Start replacement POST B (still pending)
  controller.setConsent(true);
  await controller.startRecording();
  const rec = ControllableMediaRecorder.instances.at(-1);
  rec.emitData(makeBlob("pending-B"));
  controller.stopRecording();
  rec.emitStop();
  await flushMicrotasks();
  assert.equal(controller.getViewState().capturePhase, "uploading");

  // Click Delete -> DELETE 204 returns while POST B is STILL pending!
  await controller.deleteRecording();

  // IMMEDIATELY (before B resolves!), A's saved state and playback URL MUST be cleared!
  assert.equal(controller.getViewState().serverClipStatus, "none");
  assert.equal(controller.getViewState().serverClipUrl, "");
  assert.ok(urls.revoked.includes(urlA));

  // Finish B cleanly (e.g. 409 because DELETE rotated pronunciation_revision)
  postDef.resolve({ ok: false, status: 409, data: { detail: "Card changed" }, error: "409" });
  await flushMicrotasks();
});

test("switching cards tears down active local capture without leaking state to card 2", async () => {
  const { controller, calls } = createHarness();
  controller.activateCard(CARD_1);
  await flushMicrotasks();

  controller.setConsent(true);
  await controller.startRecording();
  const rec1 = ControllableMediaRecorder.instances[0];
  assert.equal(controller.getViewState().capturePhase, "recording");

  controller.activateCard(CARD_2);
  await flushMicrotasks();

  assert.equal(rec1.stopCalled, true);
  assert.equal(controller.getViewState().cardId, "43");
  assert.equal(controller.getViewState().capturePhase, "idle");
  assert.equal(calls.post.length, 0);
});

/* ==========================================================================
   Sol Round 1 (#147) Blocking Findings Regressions
   ========================================================================== */

test("Sol #147 (1) withdrawn B committing after all initial deferred GETs returned A is cleaned up while staying on card", async () => {
  const blobA = makeBlob("saved-take-A-stay");
  const blobB = makeBlob("late-withdrawn-B-stay");
  const hashA = await computeBlobSha256(blobA);
  const hashB = await computeBlobSha256(blobB);
  let serverState = "A";

  const { controller, calls, timers } = createHarness(
    {
      getPronunciationRecording: async () => {
        if (serverState === "A") {
          return { ok: true, status: 200, blob: blobA, mediaType: "audio/webm", error: "" };
        }
        if (serverState === "B") {
          return { ok: true, status: 200, blob: blobB, mediaType: "audio/webm", error: "" };
        }
        return { ok: false, status: 404, blob: null, mediaType: "", error: "Not found" };
      },
      uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            resolve({ ok: false, status: -1, data: null, error: "Solicitud cancelada", aborted: true });
          });
        }),
      deletePronunciationRecording: async (_cardId, reqOpts) => {
        assert.equal(reqOpts?.ifMatch, hashB);
        serverState = "404";
        return { ok: true, status: 204, data: null, error: "" };
      },
    },
    { deferredCheckDelaysMs: [10, 20], uncertainPollIntervalMs: 50 }
  );

  controller.activateCard(CARD_1);
  await flushMicrotasks();
  assert.equal(controller.getViewState().serverClipHash, hashA);

  // Start upload B and withdraw consent mid-upload -> AbortError
  controller.setConsent(true);
  await controller.startRecording();
  const rec = ControllableMediaRecorder.instances.at(-1);
  rec.emitData(blobB);
  controller.stopRecording();
  rec.emitStop();
  await flushMicrotasks();

  controller.setConsent(false);
  await flushMicrotasks();

  // Exhaust all initial deferred checks while server still returns A
  await timers.runNext(); // deferred check 1 -> A
  await timers.runNext(); // deferred check 2 -> A (transitions to resilient watch)
  assert.equal(calls.delete.length, 0);
  assert.equal(controller.getViewState().serverClipStatus, "saved");
  assert.equal(controller.getViewState().serverClipHash, hashA);
  assert.equal(controller.getViewState().cleanupStatus, "none");
  assert.equal(timers.pendingCount(), 1);

  // Learner STAYS on the card (NO deactivateCard / activateCard!) when B commits late!
  serverState = "B";
  await timers.runNext();

  assert.equal(calls.delete.length, 1);
  assert.equal(calls.delete[0].reqOpts?.ifMatch, hashB);
  assert.equal(serverState, "404");
  assert.equal(controller.getViewState().serverClipStatus, "none");
  assert.equal(controller.getViewState().serverClipUrl, "");
  assert.equal(controller.getViewState().cleanupStatus, "none");
  assert.equal(timers.pendingCount(), 0);
});

test("Sol #147 (2) cleanup sends If-Match and 412 preserves consented take C saved by another tab", async () => {
  const blobB = makeBlob("withdrawn-take-B-race");
  const blobC = makeBlob("other-tab-consented-C");
  const hashB = await computeBlobSha256(blobB);
  const hashC = await computeBlobSha256(blobC);
  const deleteGate = deferred();
  let serverClip = { blob: blobB, hash: hashB };
  let getCount = 0;

  const { controller, calls } = createHarness({
    getPronunciationRecording: async () => {
      getCount += 1;
      if (getCount === 1) {
        return { ok: false, status: 404, blob: null, mediaType: "", error: "Not found" };
      }
      if (!serverClip) {
        return { ok: false, status: 404, blob: null, mediaType: "", error: "Not found" };
      }
      return { ok: true, status: 200, blob: serverClip.blob, mediaType: "audio/webm", error: "" };
    },
    uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          resolve({ ok: false, status: -1, data: null, error: "Solicitud cancelada", aborted: true });
        });
      }),
    deletePronunciationRecording: async (_cardId, reqOpts) => {
      await deleteGate.promise;
      if (reqOpts?.ifMatch && (!serverClip || serverClip.hash !== reqOpts.ifMatch)) {
        return { ok: false, status: 412, data: { detail: "Precondition failed" }, error: "Error 412" };
      }
      serverClip = null;
      return { ok: true, status: 204, data: null, error: "" };
    },
  });

  controller.activateCard(CARD_1);
  await flushMicrotasks();

  controller.setConsent(true);
  await controller.startRecording();
  const rec = ControllableMediaRecorder.instances.at(-1);
  rec.emitData(blobB);
  controller.stopRecording();
  rec.emitStop();
  await flushMicrotasks();

  // Withdraw B -> cleanup GET reads B and dispatches DELETE with If-Match: hashB
  controller.setConsent(false);
  await flushMicrotasks();
  assert.equal(calls.delete.length, 1);
  assert.equal(calls.delete[0].reqOpts?.ifMatch, hashB);

  // Another tab saves consented take C BEFORE the server handles DELETE!
  serverClip = { blob: blobC, hash: hashC };
  deleteGate.resolve();
  await flushMicrotasks();

  // Server returned 412 -> C is preserved, NOT deleted, and reconciled into view state!
  assert.equal(serverClip?.hash, hashC);
  assert.equal(controller.getViewState().cleanupStatus, "none");
  assert.equal(controller.getViewState().serverClipStatus, "saved");
  assert.equal(controller.getViewState().serverClipHash, hashC);
});

test("Sol #147 (2b) real api.deletePronunciationRecording forwards If-Match header", async () => {
  const originalFetch = globalThis.fetch;
  let capturedHeaders = null;
  globalThis.fetch = async (_url, init) => {
    capturedHeaders = init.headers;
    return new Response(null, { status: 204 });
  };

  try {
    const res = await api.deletePronunciationRecording("42", { ifMatch: "abc123" });
    assert.equal(res.ok, true);
    assert.equal(res.status, 204);
    assert.equal(capturedHeaders["If-Match"], "abc123");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Sol #147 (3) delayed restore GET reading stale A cannot overwrite newly saved take B after POST 201", async () => {
  const restoreGetDef = deferred();
  const blobA = makeBlob("stale-take-A");
  const blobB = makeBlob("newly-saved-B");
  const hashB = await computeBlobSha256(blobB);

  const { controller } = createHarness({
    getPronunciationRecording: () => restoreGetDef.promise,
    uploadPronunciationRecording: async (_cardId, blob) => ({
      ok: true,
      status: 201,
      data: { card_id: "42", media_type: "audio/webm", size_bytes: blob.size, expires_in_seconds: 3600 },
      error: "",
    }),
  });

  // Open card -> restore GET (which read A on server) is held in flight
  controller.activateCard(CARD_1);

  // Learner records and saves B -> POST 201 completes
  controller.setConsent(true);
  await controller.startRecording();
  const rec = ControllableMediaRecorder.instances.at(-1);
  rec.emitData(blobB);
  controller.stopRecording();
  rec.emitStop();
  await flushMicrotasks();

  assert.equal(controller.getViewState().serverClipStatus, "saved");
  assert.equal(controller.getViewState().serverClipHash, hashB);

  // Now release the delayed restore GET that read stale A -> MUST NOT overwrite B!
  restoreGetDef.resolve({
    ok: true,
    status: 200,
    blob: blobA,
    mediaType: "audio/webm",
    error: "",
  });
  await flushMicrotasks();

  assert.equal(controller.getViewState().serverClipStatus, "saved");
  assert.equal(controller.getViewState().serverClipHash, hashB);
});

test("Sol #147 (4) delayed withdrawal verification GET reading A cannot resurrect deleted audio after DELETE 204", async () => {
  const verifyGetDef = deferred();
  const blobA = makeBlob("saved-A-before-delete");
  const blobB = makeBlob("withdrawn-B-verify-race");
  const hashA = await computeBlobSha256(blobA);
  let getCount = 0;

  const { controller, calls } = createHarness({
    getPronunciationRecording: () => {
      getCount += 1;
      if (getCount === 1) {
        return Promise.resolve({
          ok: true,
          status: 200,
          blob: blobA,
          mediaType: "audio/webm",
          error: "",
        });
      }
      return verifyGetDef.promise;
    },
    uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          resolve({ ok: false, status: -1, data: null, error: "Solicitud cancelada", aborted: true });
        });
      }),
    deletePronunciationRecording: async () => ({
      ok: true,
      status: 204,
      data: null,
      error: "",
    }),
  });

  controller.activateCard(CARD_1);
  await flushMicrotasks();
  assert.equal(controller.getViewState().serverClipStatus, "saved");
  assert.equal(controller.getViewState().serverClipHash, hashA);

  // Upload B and withdraw consent -> verification GET starts and is held
  controller.setConsent(true);
  await controller.startRecording();
  const rec = ControllableMediaRecorder.instances.at(-1);
  rec.emitData(blobB);
  controller.stopRecording();
  rec.emitStop();
  await flushMicrotasks();

  controller.setConsent(false);
  await flushMicrotasks();
  assert.equal(getCount, 2);

  // User explicitly deletes A -> DELETE 204 completes while verification GET is still held!
  await controller.deleteRecording();
  assert.equal(calls.delete.length, 1);
  assert.equal(controller.getViewState().serverClipStatus, "none");
  assert.equal(controller.getViewState().serverClipUrl, "");

  // Release the stale verification GET that read A -> MUST NOT resurrect A!
  verifyGetDef.resolve({
    ok: true,
    status: 200,
    blob: blobA,
    mediaType: "audio/webm",
    error: "",
  });
  await flushMicrotasks();

  assert.equal(controller.getViewState().serverClipStatus, "none");
  assert.equal(controller.getViewState().serverClipUrl, "");
});

test("Sol #147 (5) DELETE 204 invalidates in-flight Compare so stale recorded feedback is discarded", async () => {
  const compareDef = deferred();
  const blobA = makeBlob("saved-A-compare-race");

  const { controller, calls } = createHarness({
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: blobA,
      mediaType: "audio/webm",
      error: "",
    }),
    comparePronunciation: () => compareDef.promise,
    deletePronunciationRecording: async () => ({
      ok: true,
      status: 204,
      data: null,
      error: "",
    }),
  });

  controller.activateCard(CARD_1);
  await flushMicrotasks();
  assert.equal(controller.getViewState().serverClipStatus, "saved");

  // Start Compare while A exists (response is held in flight)
  controller.setTranscript("deploy service");
  const comparePromise = controller.compare();
  await flushMicrotasks();
  assert.equal(calls.compare.length, 1);
  assert.equal(controller.getViewState().compareLoading, true);

  // Complete Delete (DELETE 204) before Compare responds
  await controller.deleteRecording();
  assert.equal(calls.delete.length, 1);
  assert.equal(controller.getViewState().serverClipStatus, "none");
  assert.equal(controller.getViewState().compareLoading, false);

  // Now deliver the stale Compare response that read A -> MUST be discarded!
  compareDef.resolve({
    ok: true,
    status: 200,
    data: {
      card_id: "42",
      deck_id: "1",
      kind: "pronunciation",
      reference_text: "Deploy the service",
      card_explanation: null,
      has_recording: true,
      recording_status: "recorded",
      matched_terms: ["deploy", "service"],
      missing_terms: ["the"],
      extra_terms: [],
      intelligibility_focus: "Listen for clear content words and natural phrase breaks.",
      pronunciation_notes: ["Stress the words that carry meaning. Pause between clauses."],
      workflow_steps: ["Listen", "Shadow", "Record or repeat aloud", "Compare and self-grade"],
      evaluation_disclaimer: "Term matching uses your transcript. Audio is for self-review.",
    },
    error: "",
  });
  await comparePromise;
  await flushMicrotasks();

  assert.equal(controller.getViewState().serverClipStatus, "none");
  assert.equal(controller.getViewState().compareResult, null);
});
