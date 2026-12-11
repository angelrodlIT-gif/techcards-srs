import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createPronunciationController,
  defaultHashBlob,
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
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

class FakeMediaRecorder {
  constructor(stream, { autoStop = false, blobBytes = "take-audio", mimeType = "audio/webm" } = {}) {
    this.stream = stream;
    this.state = "inactive";
    this.mimeType = mimeType;
    this.autoStop = autoStop;
    this.blobBytes = blobBytes;
    this.ondataavailable = null;
    this.onstop = null;
    this.stopCalls = 0;
  }

  start() {
    this.state = "recording";
  }

  stop() {
    this.stopCalls += 1;
    this.state = "inactive";
    if (this.autoStop) {
      this.emitStop();
    }
  }

  emitStop(bytes = this.blobBytes) {
    if (this.ondataavailable) {
      this.ondataavailable({ data: new Blob([bytes], { type: this.mimeType }) });
    }
    if (this.onstop) {
      this.onstop();
    }
  }
}

function makeFakeStream() {
  let stopped = false;
  return {
    get stopped() {
      return stopped;
    },
    getTracks() {
      return [
        {
          stop() {
            stopped = true;
          },
        },
      ];
    },
  };
}

function makeFakeTimers() {
  let seq = 0;
  const queue = new Map();
  return {
    setTimer(fn) {
      const id = ++seq;
      queue.set(id, fn);
      return id;
    },
    clearTimer(id) {
      queue.delete(id);
    },
    pendingCount() {
      return queue.size;
    },
    async runNext() {
      const first = queue.entries().next();
      if (first.done) return false;
      const [id, fn] = first.value;
      queue.delete(id);
      await fn();
      await flushMicrotasks();
      return true;
    },
    async runAll(limit = 30) {
      let ran = 0;
      while (queue.size > 0 && ran < limit) {
        await this.runNext();
        ran += 1;
      }
      return ran;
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

/* ==========================================================================
   #22 Core Eligibility, Consent, Polly Opt-in & Fallback
   ========================================================================== */

test("#22: eligibility enforces kind and 1 <= back.length <= 280", () => {
  for (const kind of ["pronunciation", "vocabulary", "sentence", "interview_phrase", "listening"]) {
    assert.equal(isPronunciationEligible({ card_id: "1", kind }, { card_id: "1", back: "Hello" }), true);
    assert.equal(
      isPronunciationEligible({ card_id: "1", kind }, { card_id: "1", back: "x".repeat(280) }),
      true
    );
    assert.equal(
      isPronunciationEligible({ card_id: "1", kind }, { card_id: "1", back: "x".repeat(281) }),
      false
    );
    assert.equal(isPronunciationEligible({ card_id: "1", kind }, { card_id: "1", back: "" }), false);
  }
  for (const kind of ["cloze", "behavioral", "es_en"]) {
    assert.equal(isPronunciationEligible({ card_id: "1", kind }, { card_id: "1", back: "Short" }), false);
  }
});

test("#22: Polly opt-in 503 shows informative notice and SpeechSynthesis fallback works", async () => {
  const spoken = [];
  const fakeSpeech = {
    cancel() {},
    speak(u) {
      spoken.push(u.text);
      u.onend?.();
    },
  };
  class FakeUtterance {
    constructor(text) {
      this.text = text;
    }
  }
  const ctrl = createPronunciationController({
    api: {
      pronunciationAudio: async () => ({ ok: false, status: 503, blob: null, error: "503" }),
      getPronunciationRecording: async () => ({ ok: false, status: 404, etag: '"r0"', error: "" }),
      uploadPronunciationRecording: async () => ({ ok: true, status: 201, etag: '"r1"' }),
      deletePronunciationRecording: async () => ({ ok: true, status: 204, etag: '"r2"' }),
      comparePronunciation: async () => ({ ok: true, status: 200, data: {} }),
    },
    speechSynthesis: fakeSpeech,
    SpeechSynthesisUtteranceCtor: FakeUtterance,
  });

  await ctrl.loadReferenceAudio("10", { fallbackText: "Deploy the service" });
  const rec = ctrl.getRecord("10");
  assert.match(rec.refAudioNotice, /Polly/i);
  assert.equal(rec.refAudioUrl, "");

  assert.equal(ctrl.speakWithBrowser("10", "Deploy the service"), true);
  assert.deepEqual(spoken, ["Deploy the service"]);
});

/* ==========================================================================
   #136 Revisit / Transient GET / Fallback Compare
   ========================================================================== */

test("#136: saved clip stays visible if user starts replacement before restore GET resolves", async () => {
  const getDef = deferred();
  const stream = makeFakeStream();
  const recorder = new FakeMediaRecorder(stream);
  const urls = makeUrlTracker();

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: () => getDef.promise,
      uploadPronunciationRecording: async () => ({ ok: true, status: 201, etag: '"r2"' }),
      deletePronunciationRecording: async () => ({ ok: true, status: 204, etag: '"r3"' }),
      comparePronunciation: async () => ({ ok: true, status: 200, data: {} }),
    },
    getUserMedia: async () => stream,
    createMediaRecorder: () => recorder,
    ...urls,
  });

  const openPromise = ctrl.openCard("1");
  ctrl.setConsent("1", true);
  await ctrl.startRecording("1");
  assert.equal(ctrl.getRecord("1").captureState, "recording");

  // Restore GET resolves with existing take A while recording take B
  getDef.resolve({
    ok: true,
    status: 200,
    blob: new Blob(["saved-a"], { type: "audio/webm" }),
    mediaType: "audio/webm",
    etag: '"revA"',
    error: "",
  });
  await openPromise;

  const rec = ctrl.getRecord("1");
  assert.equal(rec.clipState, "saved");
  assert.equal(rec.serverEtag, '"revA"');
  assert.ok(rec.serverClipUrl);
  assert.equal(rec.captureState, "recording");
});

test("#136: transient restore GET 503 enters load_error with retry and delete recovery", async () => {
  let getCalls = 0;
  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => {
        getCalls += 1;
        if (getCalls === 1) {
          return { ok: false, status: 503, blob: null, etag: "", error: "Service unavailable" };
        }
        return {
          ok: true,
          status: 200,
          blob: new Blob(["clip-a"], { type: "audio/webm" }),
          mediaType: "audio/webm",
          etag: '"revA"',
          error: "",
        };
      },
      deletePronunciationRecording: async () => ({ ok: true, status: 204, etag: '"revDel"' }),
    },
    ...makeUrlTracker(),
  });

  await ctrl.openCard("2");
  assert.equal(ctrl.getRecord("2").clipState, "load_error");

  // Retry succeeds
  await ctrl.retryLoad("2");
  assert.equal(ctrl.getRecord("2").clipState, "saved");
  assert.equal(ctrl.getRecord("2").serverEtag, '"revA"');
});

test("#136: automatic mic-denied fallback invalidates in-flight Compare and disables Compare during requesting_mic", async () => {
  const micDef = deferred();
  const cmpDef = deferred();
  let compareCalls = 0;

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => ({ ok: false, status: 404, etag: '"r0"', error: "" }),
      comparePronunciation: () => {
        compareCalls += 1;
        return cmpDef.promise;
      },
    },
    getUserMedia: () => micDef.promise,
    ...makeUrlTracker(),
  });

  ctrl.setConsent("3", true);
  // Start an in-flight recorded-mode Compare
  const cmpPromise = ctrl.compare("3");
  assert.equal(compareCalls, 1);

  // Now request mic; while requesting_mic, Compare must be disabled (no-op)
  const recPromise = ctrl.startRecording("3");
  assert.equal(ctrl.getRecord("3").captureState, "requesting_mic");
  await ctrl.compare("3");
  assert.equal(compareCalls, 1);

  // Mic permission denied -> automatic fallback invalidates in-flight Compare
  micDef.reject(new DOMException("Permission denied", "NotAllowedError"));
  await recPromise;
  assert.equal(ctrl.getRecord("3").micMode, "denied_fallback");

  // Stale recorded-mode compare resolves AFTER fallback -> must be discarded!
  cmpDef.resolve({
    ok: true,
    status: 200,
    data: { recording_status: "recorded", has_recording: true },
  });
  await cmpPromise;
  assert.equal(ctrl.getRecord("3").compareResult, null);
});

/* ==========================================================================
   #138 Cross-Navigation / bfcache / Failed Delete
   ========================================================================== */

test("#138: cross-navigation preserves pending POST 201 after reopen GET 404", async () => {
  const postDef = deferred();
  const stream = makeFakeStream();
  const recorder = new FakeMediaRecorder(stream, { autoStop: true, blobBytes: "take-a" });
  const urls = makeUrlTracker();

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => ({ ok: false, status: 404, etag: '"r0"', error: "" }),
      uploadPronunciationRecording: () => postDef.promise,
    },
    getUserMedia: async () => stream,
    createMediaRecorder: () => recorder,
    ...urls,
  });

  await ctrl.openCard("4");
  ctrl.setConsent("4", true);
  await ctrl.startRecording("4");
  ctrl.stopAndSaveRecording("4");
  await flushMicrotasks();

  // Leave card while upload is pending, then reopen (GET returns 404)
  ctrl.leaveCard("4");
  await ctrl.openCard("4");
  assert.equal(ctrl.getRecord("4").clipState, "none");

  // Pending upload returns 201 -> must NOT be discarded!
  postDef.resolve({ ok: true, status: 201, etag: '"revA"', data: { card_id: 4 } });
  await flushMicrotasks();

  assert.equal(ctrl.getRecord("4").clipState, "saved");
  assert.equal(ctrl.getRecord("4").serverEtag, '"revA"');
  assert.ok(ctrl.getRecord("4").serverClipUrl);
});

test("#138: cross-navigation DELETE 204 is not discarded when reopen GET saw clip first", async () => {
  const delDef = deferred();
  const urls = makeUrlTracker();

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => ({
        ok: true,
        status: 200,
        blob: new Blob(["take-a"], { type: "audio/webm" }),
        mediaType: "audio/webm",
        etag: '"revA"',
      }),
      deletePronunciationRecording: () => delDef.promise,
    },
    ...urls,
  });

  await ctrl.openCard("5");
  assert.equal(ctrl.getRecord("5").clipState, "saved");

  // Start DELETE, navigate away, return (GET returns clip before DELETE finishes)
  const delPromise = ctrl.deleteRecording("5");
  ctrl.leaveCard("5");
  await ctrl.openCard("5");

  // DELETE returns 204 -> deleted audio MUST NOT stay playable
  delDef.resolve({ ok: true, status: 204, etag: '"revDel"' });
  await delPromise;

  assert.equal(ctrl.getRecord("5").clipState, "none");
  assert.equal(ctrl.getRecord("5").serverClipUrl, "");
});

test("#138: DELETE 503 while replacement take B POST returns 201 reflects active take B, never stale take A", async () => {
  const postBDef = deferred();
  const delDef = deferred();
  let serverClip = { bytes: "take-a", etag: '"revA"' };
  const stream = makeFakeStream();
  const recorder = new FakeMediaRecorder(stream, { autoStop: true, blobBytes: "take-b" });

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => ({
        ok: true,
        status: 200,
        blob: new Blob([serverClip.bytes], { type: "audio/webm" }),
        mediaType: "audio/webm",
        etag: serverClip.etag,
      }),
      uploadPronunciationRecording: () => postBDef.promise,
      deletePronunciationRecording: () => delDef.promise,
    },
    getUserMedia: async () => stream,
    createMediaRecorder: () => recorder,
    ...makeUrlTracker(),
  });

  await ctrl.openCard("6");
  assert.equal(ctrl.getRecord("6").serverEtag, '"revA"');

  ctrl.setConsent("6", true);
  await ctrl.startRecording("6");
  ctrl.stopAndSaveRecording("6");
  await flushMicrotasks();

  // Click Delete while B's POST is in flight
  const delPromise = ctrl.deleteRecording("6");

  // B's POST commits on server -> 201
  serverClip = { bytes: "take-b", etag: '"revB"' };
  postBDef.resolve({ ok: true, status: 201, etag: '"revB"', data: { card_id: 6 } });
  await flushMicrotasks();

  // DELETE fails with 503 -> must reconcile to server's take B, never stale take A
  delDef.resolve({ ok: false, status: 503, etag: "", error: "503" });
  await delPromise;
  await flushMicrotasks();

  const hashB = await defaultHashBlob(new Blob(["take-b"], { type: "audio/webm" }));
  assert.equal(ctrl.getRecord("6").clipState, "saved");
  assert.equal(ctrl.getRecord("6").serverEtag, '"revB"');
  assert.equal(ctrl.getRecord("6").serverClipHash, hashB);
});

/* ==========================================================================
   #140 Async Recorder Stop & Overlapping POST/DELETE
   ========================================================================== */

test("#140: withdrawing consent between Stop click and async MediaRecorder stop event never sends POST", async () => {
  let postCalls = 0;
  const stream = makeFakeStream();
  const recorder = new FakeMediaRecorder(stream, { autoStop: false, blobBytes: "secret-take" });

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => ({ ok: false, status: 404, etag: '"r0"', error: "" }),
      uploadPronunciationRecording: async () => {
        postCalls += 1;
        return { ok: true, status: 201, etag: '"r1"' };
      },
    },
    getUserMedia: async () => stream,
    createMediaRecorder: () => recorder,
    ...makeUrlTracker(),
  });

  ctrl.setConsent("7", true);
  await ctrl.startRecording("7");
  ctrl.stopAndSaveRecording("7");
  assert.equal(ctrl.getRecord("7").captureState, "stopping");

  // Withdraw consent BEFORE async recorder.onstop fires
  ctrl.setConsent("7", false);
  assert.equal(ctrl.getRecord("7").captureState, "idle");

  // Queued stop event arrives late
  recorder.emitStop();
  await flushMicrotasks();

  assert.equal(postCalls, 0);
  assert.equal(ctrl.getRecord("7").clipState, "unknown");
});

test("#140: overlapping POST and DELETE reconcile via authoritative GET in both arrival orders", async () => {
  for (const order of ["201_then_204", "204_then_201"]) {
    const postDef = deferred();
    const delDef = deferred();
    let getCalls = 0;
    const serverHasClip = order === "204_then_201";
    const stream = makeFakeStream();
    const recorder = new FakeMediaRecorder(stream, { autoStop: true, blobBytes: "overlap-take" });

    const ctrl = createPronunciationController({
      api: {
        getPronunciationRecording: async () => {
          getCalls += 1;
          if (getCalls === 1) {
            return { ok: false, status: 404, etag: '"r0"', error: "" };
          }
          if (serverHasClip) {
            return {
              ok: true,
              status: 200,
              blob: new Blob(["overlap-take"], { type: "audio/webm" }),
              mediaType: "audio/webm",
              etag: '"revNew"',
            };
          }
          return { ok: false, status: 404, etag: '"revDel"', error: "" };
        },
        uploadPronunciationRecording: () => postDef.promise,
        deletePronunciationRecording: () => delDef.promise,
      },
      getUserMedia: async () => stream,
      createMediaRecorder: () => recorder,
      ...makeUrlTracker(),
    });

    await ctrl.openCard("8");
    ctrl.setConsent("8", true);
    await ctrl.startRecording("8");
    ctrl.stopAndSaveRecording("8");
    await flushMicrotasks();

    const delPromise = ctrl.deleteRecording("8");

    if (order === "201_then_204") {
      postDef.resolve({ ok: true, status: 201, etag: '"revNew"' });
      await flushMicrotasks();
      delDef.resolve({ ok: true, status: 204, etag: '"revDel"' });
    } else {
      delDef.resolve({ ok: true, status: 204, etag: '"revDel"' });
      await flushMicrotasks();
      postDef.resolve({ ok: true, status: 201, etag: '"revNew"' });
    }
    await delPromise;
    await flushMicrotasks();

    assert.equal(ctrl.getRecord("8").clipState, serverHasClip ? "saved" : "none", `order=${order}`);
  }
});

/* ==========================================================================
   #142 Withdrawn AbortError, Stopping-Capture Delete, Stale Cancel Stop
   ========================================================================== */

test("#142: late 201 on withdrawn upload never displays saved even if cleanup DELETE fails with 503", async () => {
  const postDef = deferred();
  const timers = makeFakeTimers();
  const stream = makeFakeStream();
  const recorder = new FakeMediaRecorder(stream, { autoStop: true, blobBytes: "withdrawn-clip" });

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => ({ ok: false, status: 404, etag: '"r0"', error: "" }),
      uploadPronunciationRecording: () => postDef.promise,
      deletePronunciationRecording: async () => ({ ok: false, status: 503, etag: "", error: "503" }),
    },
    getUserMedia: async () => stream,
    createMediaRecorder: () => recorder,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    watcherMaxAttempts: 2,
    ...makeUrlTracker(),
  });

  ctrl.setConsent("9", true);
  await ctrl.startRecording("9");
  ctrl.stopAndSaveRecording("9");
  await flushMicrotasks();

  // Withdraw consent while POST is in flight
  ctrl.setConsent("9", false);
  // Server still commits late 201
  postDef.resolve({ ok: true, status: 201, etag: '"revWithdrawn"' });
  await flushMicrotasks();
  await timers.runAll();

  assert.notEqual(ctrl.getRecord("9").clipState, "saved");
  assert.equal(ctrl.getRecord("9").clipState, "cleanup_failed");
  assert.equal(ctrl.getRecord("9").serverClipUrl, "");
});

test("#142: deleting saved clip while replacement capture is stopping prevents queued stop from uploading", async () => {
  let postCalls = 0;
  const stream = makeFakeStream();
  const recorder = new FakeMediaRecorder(stream, { autoStop: false, blobBytes: "replacement-b" });

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => ({
        ok: true,
        status: 200,
        blob: new Blob(["take-a"], { type: "audio/webm" }),
        mediaType: "audio/webm",
        etag: '"revA"',
      }),
      uploadPronunciationRecording: async () => {
        postCalls += 1;
        return { ok: true, status: 201, etag: '"revB"' };
      },
      deletePronunciationRecording: async () => ({ ok: true, status: 204, etag: '"revDel"' }),
    },
    getUserMedia: async () => stream,
    createMediaRecorder: () => recorder,
    ...makeUrlTracker(),
  });

  await ctrl.openCard("10");
  ctrl.setConsent("10", true);
  await ctrl.startRecording("10");
  ctrl.stopAndSaveRecording("10");
  assert.equal(ctrl.getRecord("10").captureState, "stopping");

  // Delete saved clip A while B is stopping
  await ctrl.deleteRecording("10");
  // Now B's queued stop fires
  recorder.emitStop();
  await flushMicrotasks();

  assert.equal(postCalls, 0);
  assert.equal(ctrl.getRecord("10").clipState, "none");
});

test("#142: canceling take A and starting take B before A stop arrives ignores A late stop", async () => {
  const recorders = [];
  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => ({ ok: false, status: 404, etag: '"r0"', error: "" }),
      uploadPronunciationRecording: async () => ({ ok: true, status: 201, etag: '"revB"' }),
    },
    getUserMedia: async () => makeFakeStream(),
    createMediaRecorder: (stream) => {
      const r = new FakeMediaRecorder(stream, { autoStop: false });
      recorders.push(r);
      return r;
    },
    ...makeUrlTracker(),
  });

  ctrl.setConsent("11", true);
  await ctrl.startRecording("11");
  const recA = recorders[0];
  ctrl.cancelRecording("11");

  // Start take B BEFORE take A's async stop arrives
  await ctrl.startRecording("11");
  assert.equal(ctrl.getRecord("11").captureState, "recording");
  const activeTakeB = ctrl.getRecord("11").activeTakeId;

  // Take A's late stop arrives -> must be completely ignored!
  recA.emitStop("stale-a");
  await flushMicrotasks();

  assert.equal(ctrl.getRecord("11").captureState, "recording");
  assert.equal(ctrl.getRecord("11").activeTakeId, activeTakeB);
});

/* ==========================================================================
   #144 Real AbortController, Safe Cleanup, Early DELETE, Demo Switch, Failed Replacement
   ========================================================================== */

test("#144: withdrawing consent during aborted replacement upload B (real AbortController) NEVER deletes saved take A", async () => {
  const timers = makeFakeTimers();
  const deleteCalls = [];
  const stream = makeFakeStream();
  const recorder = new FakeMediaRecorder(stream, { autoStop: true, blobBytes: "take-b" });

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => ({
        ok: true,
        status: 200,
        blob: new Blob(["take-a"], { type: "audio/webm" }),
        mediaType: "audio/webm",
        etag: '"revA"',
      }),
      uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            resolve({ ok: false, status: -1, etag: "", error: "Aborted", aborted: true });
          });
        }),
      deletePronunciationRecording: async (_cardId, opts) => {
        deleteCalls.push(opts);
        return { ok: true, status: 204, etag: '"revDel"' };
      },
    },
    getUserMedia: async () => stream,
    createMediaRecorder: () => recorder,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    ...makeUrlTracker(),
  });

  await ctrl.openCard("12");
  assert.equal(ctrl.getRecord("12").clipState, "saved");
  assert.equal(ctrl.getRecord("12").serverEtag, '"revA"');

  ctrl.setConsent("12", true);
  await ctrl.startRecording("12");
  ctrl.stopAndSaveRecording("12");
  await flushMicrotasks();

  // Withdraw consent -> real AbortController aborts B's fetch
  ctrl.setConsent("12", false);
  await flushMicrotasks();
  await timers.runAll();

  // Take A must NEVER be deleted!
  assert.equal(deleteCalls.length, 0);
  assert.equal(ctrl.getRecord("12").clipState, "saved");
  assert.equal(ctrl.getRecord("12").serverEtag, '"revA"');
});

test("#144: early DELETE 404/204 does not stop withdrawn-take watcher before late-committing B is cleaned up", async () => {
  const timers = makeFakeTimers();
  let serverClip = null;
  let capturedTakeId = "";
  const deleteIfMatches = [];
  const stream = makeFakeStream();
  const recorder = new FakeMediaRecorder(stream, { autoStop: true, blobBytes: "late-b" });

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => {
        if (!serverClip) return { ok: false, status: 404, etag: '"r0"', clientTakeId: "", error: "" };
        return {
          ok: true,
          status: 200,
          blob: new Blob([serverClip.bytes], { type: "audio/webm" }),
          mediaType: "audio/webm",
          etag: serverClip.etag,
          clientTakeId: serverClip.clientTakeId || "",
        };
      },
      uploadPronunciationRecording: (_cardId, _blob, { clientTakeId, signal }) => {
        capturedTakeId = clientTakeId;
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            resolve({
              ok: false,
              status: -1,
              etag: "",
              clientTakeId,
              error: "Aborted",
              aborted: true,
            });
          });
        });
      },
      deletePronunciationRecording: async (_cardId, opts = {}) => {
        deleteIfMatches.push(opts.ifMatch || "");
        if (serverClip && (!opts.ifMatch || opts.ifMatch === serverClip.etag)) {
          serverClip = null;
          return { ok: true, status: 204, etag: '"revClean"' };
        }
        return { ok: true, status: 204, etag: '"revEarly"' };
      },
    },
    getUserMedia: async () => stream,
    createMediaRecorder: () => recorder,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    watcherMaxCleanChecks: 3,
    ...makeUrlTracker(),
  });

  await ctrl.openCard("13");
  ctrl.setConsent("13", true);
  await ctrl.startRecording("13");
  ctrl.stopAndSaveRecording("13");
  await flushMicrotasks();

  // Withdraw -> aborts B; watcher check #1 sees 404
  ctrl.setConsent("13", false);
  await flushMicrotasks();

  // Early manual DELETE returns 204 while watcher is still watching
  await ctrl.deleteRecording("13");
  assert.ok(timers.pendingCount() > 0, "watcher must remain scheduled after early DELETE");

  // Now withdrawn B commits late on the server with its X-Client-Take-Id!
  serverClip = { bytes: "late-b", etag: '"revLateB"', clientTakeId: capturedTakeId };
  await timers.runAll();

  assert.equal(serverClip, null, "late-committing withdrawn B must be deleted");
  assert.ok(deleteIfMatches.includes('"revLateB"'));
  assert.equal(ctrl.getRecord("13").clipState, "none");
});

test("#144: Demo mode switch preserves real-mode cleanup_failed state so returning never exposes withdrawn take", async () => {
  let demo = false;
  const timers = makeFakeTimers();
  const postDef = deferred();
  const stream = makeFakeStream();
  const recorder = new FakeMediaRecorder(stream, { autoStop: true, blobBytes: "withdrawn-x" });

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => ({
        ok: true,
        status: 200,
        blob: new Blob(["withdrawn-x"], { type: "audio/webm" }),
        mediaType: "audio/webm",
        etag: '"revX"',
      }),
      uploadPronunciationRecording: () => postDef.promise,
      deletePronunciationRecording: async () => ({ ok: false, status: 503, etag: "", error: "503" }),
    },
    getUserMedia: async () => stream,
    createMediaRecorder: () => recorder,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    watcherMaxAttempts: 1,
    isDemoMode: () => demo,
    ...makeUrlTracker(),
  });

  ctrl.setConsent("14", true);
  await ctrl.startRecording("14");
  ctrl.stopAndSaveRecording("14");
  await flushMicrotasks();

  ctrl.setConsent("14", false);
  postDef.resolve({ ok: true, status: 201, etag: '"revX"' });
  await flushMicrotasks();
  await timers.runAll();
  assert.equal(ctrl.getRecord("14").clipState, "cleanup_failed");

  // Switch to Demo mode and back to Real mode
  demo = true;
  ctrl.onDemoModeSwitch(true);
  await ctrl.openCard("14");
  assert.equal(ctrl.getRecord("14").clipState, "none"); // Demo namespace is isolated

  demo = false;
  ctrl.onDemoModeSwitch(false);
  await ctrl.openCard("14");
  await timers.runAll();

  // Returning to real mode must NEVER expose withdrawn take as saved!
  assert.equal(ctrl.getRecord("14").clipState, "cleanup_failed");
  assert.equal(ctrl.getRecord("14").serverClipUrl, "");
});

test("#144: reopening card while replacement B is pending (GET returns A) and B fails 503 preserves saved take A", async () => {
  const postBDef = deferred();
  const stream = makeFakeStream();
  const recorder = new FakeMediaRecorder(stream, { autoStop: true, blobBytes: "take-b" });

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => ({
        ok: true,
        status: 200,
        blob: new Blob(["take-a"], { type: "audio/webm" }),
        mediaType: "audio/webm",
        etag: '"revA"',
      }),
      uploadPronunciationRecording: () => postBDef.promise,
    },
    getUserMedia: async () => stream,
    createMediaRecorder: () => recorder,
    ...makeUrlTracker(),
  });

  await ctrl.openCard("15");
  ctrl.setConsent("15", true);
  await ctrl.startRecording("15");
  ctrl.stopAndSaveRecording("15");
  await flushMicrotasks();

  // Leave and reopen card while B is pending -> GET returns A
  ctrl.leaveCard("15");
  await ctrl.openCard("15");
  assert.equal(ctrl.getRecord("15").clipState, "saved");

  // B fails with 503 -> must preserve saved take A!
  postBDef.resolve({ ok: false, status: 503, etag: "", error: "Upload 503" });
  await flushMicrotasks();

  assert.equal(ctrl.getRecord("15").clipState, "saved");
  assert.equal(ctrl.getRecord("15").serverEtag, '"revA"');
  assert.match(ctrl.getRecord("15").clipError, /503/);
});

/* ==========================================================================
   #146 Cleanup Retry Verification, Transient 503s, Hashing-Phase Delete, Immediate Clear
   ========================================================================== */

test("#146: cleanup retry after verification GET 503 verifies ETag and never blindly deletes saved take A", async () => {
  const timers = makeFakeTimers();
  let getCount = 0;
  let serverFailGet = false;
  let deleteCalls = 0;
  const stream = makeFakeStream();
  const recorder = new FakeMediaRecorder(stream, { autoStop: true, blobBytes: "take-b" });

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => {
        getCount += 1;
        if (serverFailGet) {
          return { ok: false, status: 503, blob: null, etag: "", error: "GET 503" };
        }
        return {
          ok: true,
          status: 200,
          blob: new Blob(["take-a"], { type: "audio/webm" }),
          mediaType: "audio/webm",
          etag: '"revA"',
        };
      },
      uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            resolve({ ok: false, status: -1, etag: "", error: "Aborted", aborted: true });
          });
        }),
      deletePronunciationRecording: async () => {
        deleteCalls += 1;
        return { ok: true, status: 204, etag: '"revDel"' };
      },
    },
    getUserMedia: async () => stream,
    createMediaRecorder: () => recorder,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    watcherMaxAttempts: 1,
    ...makeUrlTracker(),
  });

  await ctrl.openCard("16");
  ctrl.setConsent("16", true);
  await ctrl.startRecording("16");
  ctrl.stopAndSaveRecording("16");
  await flushMicrotasks();

  // Verification GET fails with 503 after consent withdrawal
  serverFailGet = true;
  ctrl.setConsent("16", false);
  await flushMicrotasks();
  await timers.runAll();
  assert.equal(ctrl.getRecord("16").clipState, "cleanup_failed");
  assert.equal(deleteCalls, 0);

  // Server recovers; user clicks manual Retry cleanup -> GET returns take A -> must NOT delete A!
  serverFailGet = false;
  await ctrl.retryCleanup("16");
  await timers.runAll();

  assert.ok(getCount >= 3);
  assert.equal(deleteCalls, 0);
  assert.equal(ctrl.getRecord("16").clipState, "saved");
  assert.equal(ctrl.getRecord("16").serverEtag, '"revA"');
});

test("#146: DELETE 204 during blob hashing invalidates stop-to-upload transition so B never uploads", async () => {
  const hashDef = deferred();
  let postCalls = 0;
  const stream = makeFakeStream();
  const recorder = new FakeMediaRecorder(stream, { autoStop: true, blobBytes: "take-b" });

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => ({
        ok: true,
        status: 200,
        blob: new Blob(["take-a"], { type: "audio/webm" }),
        mediaType: "audio/webm",
        etag: '"revA"',
      }),
      uploadPronunciationRecording: async () => {
        postCalls += 1;
        return { ok: true, status: 201, etag: '"revB"' };
      },
      deletePronunciationRecording: async () => ({ ok: true, status: 204, etag: '"revDel"' }),
    },
    hashBlob: async (blob) => {
      const text = await blob.text();
      if (text === "take-b") return hashDef.promise;
      return defaultHashBlob(blob);
    },
    getUserMedia: async () => stream,
    createMediaRecorder: () => recorder,
    ...makeUrlTracker(),
  });

  await ctrl.openCard("17");
  ctrl.setConsent("17", true);
  await ctrl.startRecording("17");
  ctrl.stopAndSaveRecording("17");
  await flushMicrotasks();
  assert.equal(ctrl.getRecord("17").captureState, "hashing");

  // DELETE succeeds while take B is in hashing phase
  await ctrl.deleteRecording("17");
  assert.equal(ctrl.getRecord("17").clipState, "none");

  // Hash resolves -> must NOT send POST!
  hashDef.resolve("hash-b");
  await flushMicrotasks();

  assert.equal(postCalls, 0);
  assert.equal(ctrl.getRecord("17").clipState, "none");
});

test("#146: DELETE 204 immediately clears A playable URL even while replacement POST is still pending", async () => {
  const postBDef = deferred();
  const stream = makeFakeStream();
  const recorder = new FakeMediaRecorder(stream, { autoStop: true, blobBytes: "take-b" });
  const urls = makeUrlTracker();

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => ({
        ok: true,
        status: 200,
        blob: new Blob(["take-a"], { type: "audio/webm" }),
        mediaType: "audio/webm",
        etag: '"revA"',
      }),
      uploadPronunciationRecording: () => postBDef.promise,
      deletePronunciationRecording: async () => ({ ok: true, status: 204, etag: '"revDel"' }),
    },
    getUserMedia: async () => stream,
    createMediaRecorder: () => recorder,
    ...urls,
  });

  await ctrl.openCard("18");
  const urlA = ctrl.getRecord("18").serverClipUrl;
  assert.ok(urlA);

  ctrl.setConsent("18", true);
  await ctrl.startRecording("18");
  ctrl.stopAndSaveRecording("18");
  await flushMicrotasks();

  // DELETE 204 completes while B's POST is STILL pending
  await ctrl.deleteRecording("18");
  assert.equal(ctrl.getRecord("18").clipState, "none");
  assert.equal(ctrl.getRecord("18").serverClipUrl, "");
  assert.ok(urls.revoked.includes(urlA));
});

/* ==========================================================================
   #148 Watcher 503 Termination, Delayed 204/412 vs Other Tab C, Stale Compare, Unchanged Poll
   ========================================================================== */

test("#148: watcher never stops cleanly on 503 on final check; transitions to cleanup_failed", async () => {
  const timers = makeFakeTimers();
  const stream = makeFakeStream();
  const recorder = new FakeMediaRecorder(stream, { autoStop: true, blobBytes: "take-b" });

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => ({ ok: false, status: 503, blob: null, etag: "", error: "503" }),
      uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            resolve({ ok: false, status: -1, etag: "", error: "Aborted", aborted: true });
          });
        }),
      deletePronunciationRecording: async () => ({ ok: true, status: 204, etag: '"r"' }),
    },
    getUserMedia: async () => stream,
    createMediaRecorder: () => recorder,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    watcherMaxAttempts: 2,
    ...makeUrlTracker(),
  });

  ctrl.setConsent("19", true);
  await ctrl.startRecording("19");
  ctrl.stopAndSaveRecording("19");
  await flushMicrotasks();

  ctrl.setConsent("19", false);
  await flushMicrotasks();
  await timers.runAll();

  assert.equal(ctrl.getRecord("19").clipState, "cleanup_failed");
  assert.equal(ctrl.getRecord("19").withdrawnCleanup.failed, true);
});

test("#148: cleanup DELETE 412 when another tab saved C reconciles and preserves C", async () => {
  const timers = makeFakeTimers();
  const postBDef = deferred();
  const stream = makeFakeStream();
  const recorder = new FakeMediaRecorder(stream, { autoStop: true, blobBytes: "withdrawn-b" });

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => ({
        ok: true,
        status: 200,
        blob: new Blob(["other-tab-c"], { type: "audio/webm" }),
        mediaType: "audio/webm",
        etag: '"revC"',
      }),
      uploadPronunciationRecording: () => postBDef.promise,
      deletePronunciationRecording: async (_cardId, { ifMatch }) => {
        // Tab 2 already saved C ("revC"), so deleting "revB" returns 412!
        assert.equal(ifMatch, '"revB"');
        return { ok: false, status: 412, etag: '"revC"', error: "Precondition failed" };
      },
    },
    getUserMedia: async () => stream,
    createMediaRecorder: () => recorder,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    ...makeUrlTracker(),
  });

  ctrl.setConsent("20", true);
  await ctrl.startRecording("20");
  ctrl.stopAndSaveRecording("20");
  await flushMicrotasks();

  ctrl.setConsent("20", false);
  postBDef.resolve({ ok: true, status: 201, etag: '"revB"' });
  await flushMicrotasks();
  await timers.runAll();

  // Other tab's clip C must be displayed and NOT hidden in "none"!
  assert.equal(ctrl.getRecord("20").clipState, "saved");
  assert.equal(ctrl.getRecord("20").serverEtag, '"revC"');
  assert.ok(ctrl.getRecord("20").serverClipUrl);
});

test("#148: automatic cleanup DELETE 204 clears stale recorded Compare result", async () => {
  const timers = makeFakeTimers();
  const postBDef = deferred();
  const stream = makeFakeStream();
  const recorder = new FakeMediaRecorder(stream, { autoStop: true, blobBytes: "withdrawn-b" });

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => ({ ok: false, status: 404, etag: '"r0"', error: "" }),
      uploadPronunciationRecording: () => postBDef.promise,
      deletePronunciationRecording: async () => ({ ok: true, status: 204, etag: '"revClean"' }),
      comparePronunciation: async () => ({
        ok: true,
        status: 200,
        data: { recording_status: "recorded", has_recording: true },
      }),
    },
    getUserMedia: async () => stream,
    createMediaRecorder: () => recorder,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    ...makeUrlTracker(),
  });

  await ctrl.compare("21");
  assert.equal(ctrl.getRecord("21").compareResult?.recording_status, "recorded");

  ctrl.setConsent("21", true);
  await ctrl.startRecording("21");
  ctrl.stopAndSaveRecording("21");
  await flushMicrotasks();

  ctrl.setConsent("21", false);
  postBDef.resolve({ ok: true, status: 201, etag: '"revB"' });
  await flushMicrotasks();
  await timers.runAll();

  assert.equal(ctrl.getRecord("21").compareResult, null);
});

test("#148: unchanged-clip background watcher poll does not revoke URL or trigger re-render", async () => {
  const timers = makeFakeTimers();
  const urls = makeUrlTracker();
  let renderCount = 0;
  const stream = makeFakeStream();
  const recorder = new FakeMediaRecorder(stream, { autoStop: true, blobBytes: "take-b" });

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => ({
        ok: true,
        status: 200,
        blob: new Blob(["take-a"], { type: "audio/webm" }),
        mediaType: "audio/webm",
        etag: '"revA"',
      }),
      uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            resolve({ ok: false, status: -1, etag: "", error: "Aborted", aborted: true });
          });
        }),
      deletePronunciationRecording: async () => ({ ok: true, status: 204, etag: '"r"' }),
    },
    onChange: () => {
      renderCount += 1;
    },
    getUserMedia: async () => stream,
    createMediaRecorder: () => recorder,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    watcherMaxCleanChecks: 3,
    ...urls,
  });

  await ctrl.openCard("22");
  const initialUrl = ctrl.getRecord("22").serverClipUrl;

  ctrl.setConsent("22", true);
  await ctrl.startRecording("22");
  ctrl.stopAndSaveRecording("22");
  await flushMicrotasks();

  ctrl.setConsent("22", false);
  await flushMicrotasks();

  const rendersBeforePoll = renderCount;
  const createdBeforePoll = urls.created.length;
  const revokedBeforePoll = urls.revoked.length;

  // Run one background watcher poll that sees the exact same clip A hash
  await timers.runNext();

  assert.equal(ctrl.getRecord("22").serverClipUrl, initialUrl);
  assert.equal(urls.created.length, createdBeforePoll);
  assert.equal(urls.revoked.length, revokedBeforePoll);
  assert.equal(renderCount, rendersBeforePoll);
});

/* ==========================================================================
   #150 Conflict-Retry GET Lifecycle & Withdrawn ETag Protection
   ========================================================================== */

test("#150: withdrawing consent during conflict-retry GET (even if regranted before GET resolves) never sends second POST", async () => {
  const conflictGetDef = deferred();
  let postCalls = 0;
  let getCalls = 0;
  let abortedSignal = false;
  const stream = makeFakeStream();
  const recorder = new FakeMediaRecorder(stream, { autoStop: true, blobBytes: "take-b" });

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: (_cardId, { signal } = {}) => {
        getCalls += 1;
        if (getCalls === 1) {
          return Promise.resolve({ ok: false, status: 404, etag: '"r0"', error: "" });
        }
        signal?.addEventListener("abort", () => {
          abortedSignal = true;
        });
        return conflictGetDef.promise;
      },
      uploadPronunciationRecording: async () => {
        postCalls += 1;
        return { ok: false, status: 412, etag: '"r1"', error: "412" };
      },
    },
    getUserMedia: async () => stream,
    createMediaRecorder: () => recorder,
    ...makeUrlTracker(),
  });

  await ctrl.openCard("23");
  ctrl.setConsent("23", true);
  await ctrl.startRecording("23");
  ctrl.stopAndSaveRecording("23");
  await flushMicrotasks();

  assert.equal(postCalls, 1);
  assert.equal(getCalls, 2); // Entered conflict_get phase

  // Withdraw consent, then immediately re-grant BEFORE conflict-retry GET resolves!
  ctrl.setConsent("23", false);
  ctrl.setConsent("23", true);
  assert.equal(abortedSignal, true);

  // Even if conflict GET resolves with 200 instead of AbortError, second POST must NEVER fire
  conflictGetDef.resolve({
    ok: true,
    status: 200,
    blob: new Blob(["other"], { type: "audio/webm" }),
    mediaType: "audio/webm",
    etag: '"r1"',
  });
  await flushMicrotasks();

  assert.equal(postCalls, 1);
});

test("#150: conflict-retry GET guarded against concurrent DELETE never republishes deleted clip or retries POST", async () => {
  const conflictGetDef = deferred();
  let postCalls = 0;
  let getCalls = 0;
  const stream = makeFakeStream();
  const recorder = new FakeMediaRecorder(stream, { autoStop: true, blobBytes: "take-b" });

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: () => {
        getCalls += 1;
        if (getCalls === 1) {
          return Promise.resolve({
            ok: true,
            status: 200,
            blob: new Blob(["take-a"], { type: "audio/webm" }),
            mediaType: "audio/webm",
            etag: '"revA"',
          });
        }
        return conflictGetDef.promise;
      },
      uploadPronunciationRecording: async () => {
        postCalls += 1;
        return { ok: false, status: 412, etag: '"revOther"', error: "412" };
      },
      deletePronunciationRecording: async () => ({ ok: true, status: 204, etag: '"revDel"' }),
    },
    getUserMedia: async () => stream,
    createMediaRecorder: () => recorder,
    ...makeUrlTracker(),
  });

  await ctrl.openCard("24");
  ctrl.setConsent("24", true);
  await ctrl.startRecording("24");
  ctrl.stopAndSaveRecording("24");
  await flushMicrotasks();

  assert.equal(postCalls, 1);
  assert.equal(getCalls, 2);

  // User clicks DELETE while conflict-retry GET is in flight
  await ctrl.deleteRecording("24");
  assert.equal(ctrl.getRecord("24").clipState, "none");

  // Pre-DELETE conflict GET resolves with old clip -> must NOT republish or retry POST!
  conflictGetDef.resolve({
    ok: true,
    status: 200,
    blob: new Blob(["take-a"], { type: "audio/webm" }),
    mediaType: "audio/webm",
    etag: '"revA"',
  });
  await flushMicrotasks();

  assert.equal(postCalls, 1);
  assert.equal(ctrl.getRecord("24").clipState, "none");
  assert.equal(ctrl.getRecord("24").serverClipUrl, "");
});

test("#150: unknown/withdrawn ETag read during conflict-retry GET is never promoted into consentedEtags", async () => {
  let postCalls = 0;
  let getCalls = 0;
  const stream = makeFakeStream();
  const recorder = new FakeMediaRecorder(stream, { autoStop: true, blobBytes: "take-c" });

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => {
        getCalls += 1;
        if (getCalls === 1) {
          return { ok: false, status: 404, etag: '"r0"', error: "" };
        }
        return {
          ok: true,
          status: 200,
          blob: new Blob(["unknown-withdrawn"], { type: "audio/webm" }),
          mediaType: "audio/webm",
          etag: '"revUnknownWithdrawn"',
        };
      },
      uploadPronunciationRecording: async (_cardId, _blob, { ifMatch }) => {
        postCalls += 1;
        if (postCalls === 1) {
          return { ok: false, status: 412, etag: '"revUnknownWithdrawn"', error: "412" };
        }
        assert.equal(ifMatch, '"revUnknownWithdrawn"');
        return { ok: true, status: 201, etag: '"revC"' };
      },
    },
    getUserMedia: async () => stream,
    createMediaRecorder: () => recorder,
    ...makeUrlTracker(),
  });

  await ctrl.openCard("25");
  // Simulate pending withdrawn cleanup state on the card
  ctrl.getRecord("25").withdrawnCleanup.active = true;
  ctrl.setConsent("25", true);
  await ctrl.startRecording("25");
  ctrl.stopAndSaveRecording("25");
  await flushMicrotasks();

  assert.equal(postCalls, 2);
  assert.equal(ctrl.getRecord("25").consentedEtags.has('"revUnknownWithdrawn"'), false);
  assert.equal(ctrl.getRecord("25").consentedEtags.has('"revC"'), true);
});

/* ==========================================================================
   #151 Sol Round 1 Fixes: Demo Isolation, Cross-Client Take Identity,
   Persistent Withdrawn Tracking, and Conditional Manual Delete
   ========================================================================== */

test("#151-F1: Demo audio is NEVER uploaded to the real server if Demo mode exits during hashing or stopping", async () => {
  let demo = true;
  let postCalls = 0;
  const hashDef = deferred();
  const stream1 = makeFakeStream();
  const recorder1 = new FakeMediaRecorder(stream1, { autoStop: true, blobBytes: "demo-audio-1" });
  const stream2 = makeFakeStream();
  const recorder2 = new FakeMediaRecorder(stream2, { autoStop: false, blobBytes: "demo-audio-2" });
  let recorderIdx = 0;

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => ({ ok: false, status: 404, etag: '"r0"', error: "" }),
      uploadPronunciationRecording: async () => {
        postCalls += 1;
        return { ok: true, status: 201, etag: '"revReal"' };
      },
    },
    hashBlob: async (blob) => {
      const text = await blob.text();
      if (text === "demo-audio-1") return hashDef.promise;
      return defaultHashBlob(blob);
    },
    getUserMedia: async () => (recorderIdx === 0 ? stream1 : stream2),
    createMediaRecorder: () => {
      const r = recorderIdx === 0 ? recorder1 : recorder2;
      recorderIdx += 1;
      return r;
    },
    isDemoMode: () => demo,
    ...makeUrlTracker(),
  });

  // Case A: Switch OUT of Demo mode while Demo recording is hashing
  ctrl.setConsent("26", true);
  await ctrl.startRecording("26");
  ctrl.stopAndSaveRecording("26");
  await flushMicrotasks();
  assert.equal(ctrl.getRecord("26", { demo: true }).captureState, "hashing");

  demo = false;
  ctrl.onDemoModeSwitch(false);
  hashDef.resolve("hash-demo-1");
  await flushMicrotasks();

  assert.equal(postCalls, 0, "Demo audio must NEVER be uploaded to real server after mode switch");
  assert.equal(ctrl.getRecord("26", { demo: false }).clipState, "unknown");
  assert.equal(ctrl.getRecord("26", { demo: true }).captureState, "idle");

  // Case B: Switch OUT of Demo mode while Demo recording is stopping (before async onstop fires)
  demo = true;
  ctrl.setConsent("26", true);
  await ctrl.startRecording("26");
  ctrl.stopAndSaveRecording("26");
  demo = false;
  ctrl.onDemoModeSwitch(false);
  recorder2.emitStop("demo-audio-2");
  await flushMicrotasks();

  assert.equal(postCalls, 0, "Late Demo recorder onstop must NEVER upload to real server");
});

test("#151-F2: withdrawal cleanup NEVER deletes another client's recording even with identical audio bytes", async () => {
  const timers = makeFakeTimers();
  let deleteCalls = 0;
  let capturedTakeId = "";
  const identicalBytes = "same-pronunciation-bytes";
  const serverClip = {
    bytes: identicalBytes,
    etag: '"revOtherClient"',
    clientTakeId: "other-client-take-999",
  };
  const stream = makeFakeStream();
  const recorder = new FakeMediaRecorder(stream, { autoStop: true, blobBytes: identicalBytes });

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => ({
        ok: true,
        status: 200,
        blob: new Blob([serverClip.bytes], { type: "audio/webm" }),
        mediaType: "audio/webm",
        etag: serverClip.etag,
        clientTakeId: serverClip.clientTakeId,
      }),
      uploadPronunciationRecording: (_cardId, _blob, { clientTakeId, signal }) => {
        capturedTakeId = clientTakeId;
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            resolve({
              ok: false,
              status: -1,
              etag: "",
              clientTakeId,
              error: "Aborted",
              aborted: true,
            });
          });
        });
      },
      deletePronunciationRecording: async () => {
        deleteCalls += 1;
        return { ok: true, status: 204, etag: '"revDeleted"' };
      },
    },
    getUserMedia: async () => stream,
    createMediaRecorder: () => recorder,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    watcherMaxCleanChecks: 3,
    ...makeUrlTracker(),
  });

  ctrl.setConsent("27", true);
  await ctrl.startRecording("27");
  ctrl.stopAndSaveRecording("27");
  await flushMicrotasks();
  assert.ok(capturedTakeId && capturedTakeId !== serverClip.clientTakeId);

  // Withdraw consent -> aborts upload; cleanup GET sees identical bytes from another client
  ctrl.setConsent("27", false);
  await flushMicrotasks();
  await timers.runAll();

  assert.equal(deleteCalls, 0, "must NEVER delete another client's recording based on byte hash");
  assert.equal(ctrl.getRecord("27").clipState, "saved");
  assert.equal(ctrl.getRecord("27").serverEtag, '"revOtherClient"');
});

test("#151-F3: withdrawn upload committing AFTER 3 empty checks is never shown playable and is deleted on reopen", async () => {
  const timers = makeFakeTimers();
  let serverClip = null;
  let capturedTakeId = "";
  const deleteIfMatches = [];
  let everSavedWithdrawn = false;
  const stream = makeFakeStream();
  const recorder = new FakeMediaRecorder(stream, { autoStop: true, blobBytes: "very-late-b" });

  let ctrl;
  ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => {
        if (!serverClip) {
          return { ok: false, status: 404, etag: '"r0"', clientTakeId: "", error: "" };
        }
        return {
          ok: true,
          status: 200,
          blob: new Blob([serverClip.bytes], { type: "audio/webm" }),
          mediaType: "audio/webm",
          etag: serverClip.etag,
          clientTakeId: serverClip.clientTakeId,
        };
      },
      uploadPronunciationRecording: (_cardId, _blob, { clientTakeId, signal }) => {
        capturedTakeId = clientTakeId;
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            resolve({
              ok: false,
              status: -1,
              etag: "",
              clientTakeId,
              error: "Aborted",
              aborted: true,
            });
          });
        });
      },
      deletePronunciationRecording: async (_cardId, opts = {}) => {
        deleteIfMatches.push(opts.ifMatch || "");
        if (serverClip && opts.ifMatch === serverClip.etag) {
          serverClip = null;
          return { ok: true, status: 204, etag: '"revPurged"' };
        }
        return { ok: false, status: 412, etag: serverClip?.etag || '"r0"', error: "412" };
      },
    },
    onChange: () => {
      const rec = ctrl?.getRecord("28");
      if (rec && rec.clipState === "saved" && rec.serverEtag === '"revVeryLateB"') {
        everSavedWithdrawn = true;
      }
    },
    getUserMedia: async () => stream,
    createMediaRecorder: () => recorder,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    watcherMaxCleanChecks: 3,
    ...makeUrlTracker(),
  });

  await ctrl.openCard("28");
  ctrl.setConsent("28", true);
  await ctrl.startRecording("28");
  ctrl.stopAndSaveRecording("28");
  await flushMicrotasks();

  // Withdraw consent -> 3 empty 404 checks finish the initial polling burst
  ctrl.setConsent("28", false);
  await flushMicrotasks();
  await timers.runAll();
  assert.equal(ctrl.getRecord("28").clipState, "none");
  assert.equal(ctrl.getRecord("28").withdrawnTakeIds.has(capturedTakeId), true);

  // Much later, the aborted POST finally commits on the server!
  serverClip = { bytes: "very-late-b", etag: '"revVeryLateB"', clientTakeId: capturedTakeId };

  // Reopening the card must NEVER expose the withdrawn clip as playable and MUST delete it
  await ctrl.openCard("28");
  await timers.runAll();

  assert.equal(everSavedWithdrawn, false, "withdrawn clip must NEVER become playable");
  assert.equal(serverClip, null, "late-committing withdrawn clip must be deleted on reopen");
  assert.deepEqual(deleteIfMatches, ['"revVeryLateB"']);
  assert.equal(ctrl.getRecord("28").clipState, "none");
  assert.equal(ctrl.getRecord("28").serverClipUrl, "");
});

test("#151-F4: Delete button sends If-Match for displayed take A and re-syncs to newer take C on 412", async () => {
  let serverClip = { bytes: "take-a", etag: '"revA"', clientTakeId: "take-a-id" };
  const deleteIfMatches = [];

  const ctrl = createPronunciationController({
    api: {
      getPronunciationRecording: async () => ({
        ok: true,
        status: 200,
        blob: new Blob([serverClip.bytes], { type: "audio/webm" }),
        mediaType: "audio/webm",
        etag: serverClip.etag,
        clientTakeId: serverClip.clientTakeId,
      }),
      deletePronunciationRecording: async (_cardId, opts = {}) => {
        deleteIfMatches.push(opts.ifMatch || "");
        if (opts.ifMatch && opts.ifMatch !== serverClip.etag) {
          return {
            ok: false,
            status: 412,
            etag: serverClip.etag,
            error: "Precondition failed",
          };
        }
        serverClip = null;
        return { ok: true, status: 204, etag: '"revDel"' };
      },
    },
    ...makeUrlTracker(),
  });

  // Tab 1 displays take A ("revA")
  await ctrl.openCard("29");
  assert.equal(ctrl.getRecord("29").clipState, "saved");
  assert.equal(ctrl.getRecord("29").serverEtag, '"revA"');

  // Tab 2 saves newer take C ("revC") before user clicks Delete in Tab 1
  serverClip = { bytes: "take-c", etag: '"revC"', clientTakeId: "take-c-id" };

  const deleted = await ctrl.deleteRecording("29");
  assert.equal(deleted, false);
  assert.deepEqual(deleteIfMatches, ['"revA"']);
  assert.ok(serverClip, "newer take C must NOT be deleted by stale Delete click");
  assert.equal(serverClip.etag, '"revC"');
  assert.equal(ctrl.getRecord("29").clipState, "saved");
  assert.equal(ctrl.getRecord("29").serverEtag, '"revC"');
});
