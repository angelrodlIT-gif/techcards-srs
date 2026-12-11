import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  buildDemoComparison,
  computeBlobHash,
  createPronunciationController,
  isPronunciationEligible,
  syncPronunciationForView,
} from "../app/static/ui/pronunciation.js";

async function fastHashBlob(blob) {
  const buf = Buffer.from(await blob.arrayBuffer());
  return createHash("sha256").update(buf).digest("hex");
}

function makeController(opts = {}) {
  return createPronunciationController({
    hashBlob: fastHashBlob,
    ...opts,
  });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks(turns = 8) {
  return (async () => {
    for (let i = 0; i < turns; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  })();
}

function makeBlob(text, type = "audio/webm") {
  return new Blob([text], { type });
}

function createFakeTimers() {
  let nextId = 1;
  const pending = new Map();
  return {
    setTimeoutFn(fn, ms) {
      const id = nextId++;
      pending.set(id, { id, fn, ms });
      return id;
    },
    clearTimeoutFn(id) {
      pending.delete(id);
    },
    count() {
      return pending.size;
    },
    async runNext() {
      const first = pending.values().next().value;
      if (!first) return false;
      pending.delete(first.id);
      await first.fn();
      await flushMicrotasks();
      return true;
    },
  };
}

function createFakeMediaEnv() {
  const recorders = [];
  const streams = [];
  let nextGetUserMedia = null;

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
      this.onerror = null;
      this._autoStop = true;
      recorders.push(this);
    }

    start() {
      this.state = "recording";
    }

    stop() {
      this.state = "inactive";
      if (this._autoStop) {
        queueMicrotask(() => {
          if (this.onstop) this.onstop();
        });
      }
    }

    emitChunk(blob) {
      if (this.ondataavailable) this.ondataavailable({ data: blob });
    }

    triggerStop() {
      this.state = "inactive";
      if (this.onstop) return this.onstop();
      return undefined;
    }
  }

  function makeStream() {
    let stopped = false;
    const track = {
      get stopped() {
        return stopped;
      },
      stop() {
        stopped = true;
      },
    };
    const stream = {
      getTracks: () => [track],
      isStopped: () => stopped,
    };
    streams.push(stream);
    return stream;
  }

  const mediaDevices = {
    getUserMedia() {
      if (nextGetUserMedia) {
        const fn = nextGetUserMedia;
        nextGetUserMedia = null;
        return fn();
      }
      return Promise.resolve(makeStream());
    },
  };

  return {
    recorders,
    streams,
    mediaDevices,
    MediaRecorderCtor: FakeMediaRecorder,
    makeStream,
    setNextGetUserMedia(fn) {
      nextGetUserMedia = fn;
    },
  };
}

function createUrlTracker() {
  let seq = 0;
  const created = [];
  const revoked = [];
  return {
    created,
    revoked,
    createObjectURL(blob) {
      const url = `blob:test-${++seq}-${blob?.size ?? 0}`;
      created.push(url);
      return url;
    },
    revokeObjectURL(url) {
      revoked.push(url);
    },
  };
}

const SAMPLE_CARD = {
  card_id: "42",
  deck_id: "1",
  front: "Pronounce clearly: Deploy the containerized service.",
  back: "Deploy the containerized service.",
  kind: "pronunciation",
  explanation: "Stress 'containerized' and 'service'.",
};

test("#22 eligibility, demo mode isolation, and honest comparison without invented scores", async () => {
  for (const kind of ["pronunciation", "vocabulary", "sentence", "interview_phrase", "listening"]) {
    assert.equal(isPronunciationEligible({ kind }), true);
  }
  for (const kind of ["behavioral", "cloze", "es_en"]) {
    assert.equal(isPronunciationEligible({ kind }), false);
  }

  let apiCalls = 0;
  const api = {
    pronunciationAudio: async () => {
      apiCalls += 1;
      return { ok: true, status: 200, blob: makeBlob("ref") };
    },
    getPronunciationRecording: async () => {
      apiCalls += 1;
      return { ok: false, status: 404, blob: null, etag: "" };
    },
    uploadPronunciationRecording: async () => {
      apiCalls += 1;
      return { ok: true, status: 201, data: { size_bytes: 5 }, etag: '"e1"' };
    },
    deletePronunciationRecording: async () => {
      apiCalls += 1;
      return { ok: true, status: 204 };
    },
    comparePronunciation: async () => {
      apiCalls += 1;
      return { ok: true, status: 200, data: {} };
    },
  };

  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    getDemoCard: () => SAMPLE_CARD,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.setDemoMode(true);
  ctrl.openCard(SAMPLE_CARD, { demoMode: true });
  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitChunk(makeBlob("demo-take"));
  ctrl.stopRecording();
  await flushMicrotasks(10);

  assert.equal(ctrl.getState().recordingStatus, "saved");
  ctrl.setSpokenTranscript("deploy the service");
  await ctrl.compare();
  const res = ctrl.getState().compareResult;
  assert.equal(res.recording_status, "recorded");
  assert.deepEqual(res.matched_terms, ["deploy", "the", "service"]);
  assert.deepEqual(res.missing_terms, ["containerized"]);
  assert.equal("score" in res, false);
  assert.equal("accuracy" in res, false);
  assert.equal(apiCalls, 0, "Demo mode must never call the real API");

  // Switching back to real mode must not leak Demo recording.
  ctrl.setDemoMode(false);
  ctrl.openCard(SAMPLE_CARD, { demoMode: false });
  await flushMicrotasks();
  assert.equal(ctrl.getState().recordingStatus, "none");
  ctrl.destroy();
});

test("#136-1 reopening with take A saved and starting take B before restore GET resolves preserves A on cancel", async () => {
  const getDef = deferred();
  const api = {
    getPronunciationRecording: () => getDef.promise,
    deletePronunciationRecording: async () => ({ ok: true, status: 204 }),
  };
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(SAMPLE_CARD);
  ctrl.setConsent(true);
  await ctrl.startRecording();
  assert.equal(ctrl.getState().captureStatus, "recording");

  // Restore GET resolves with take A while take B is actively recording.
  getDef.resolve({ ok: true, status: 200, blob: makeBlob("take-A"), etag: '"etag-A"', mediaType: "audio/webm" });
  await flushMicrotasks(8);

  // Cancel take B: take A and its Delete control must remain visible!
  ctrl.cancelRecording();
  const st = ctrl.getState();
  assert.equal(st.captureStatus, "idle");
  assert.equal(st.recordingStatus, "saved");
  assert.equal(st.canDeleteRecording, true);
  assert.ok(st.recordingUrl);
  ctrl.destroy();
});

test("#136-1 transient restore GET 503 provides both Retry and Delete recovery controls", async () => {
  const api = {
    getPronunciationRecording: async () => ({
      ok: false,
      status: 503,
      blob: null,
      etag: "",
      error: "Servicio temporalmente no disponible (503).",
    }),
    deletePronunciationRecording: async () => ({ ok: true, status: 204 }),
  };
  const ctrl = makeController({ api });
  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks();

  const st = ctrl.getState();
  assert.equal(st.recordingStatus, "load_error");
  assert.equal(st.canRetryLoad, true);
  assert.equal(st.canDeleteRecording, true);

  await ctrl.deleteRecording();
  assert.equal(ctrl.getState().recordingStatus, "none");
  ctrl.destroy();
});

test("#136-2 automatic microphone-denied fallback invalidates in-flight Compare and disables Compare during requesting_mic", async () => {
  const micDef = deferred();
  const compareDef = deferred();
  const api = {
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: makeBlob("take-A"),
      etag: '"etag-A"',
      mediaType: "audio/webm",
    }),
    comparePronunciation: () => compareDef.promise,
  };
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  assert.equal(ctrl.getState().recordingStatus, "saved");

  // Start Compare while saved take exists, then start recording (requesting_mic) and reject mic.
  const comparePromise = ctrl.compare();
  ctrl.setConsent(true);
  media.setNextGetUserMedia(() => micDef.promise);
  const recPromise = ctrl.startRecording();
  assert.equal(ctrl.getState().captureStatus, "requesting_mic");
  assert.equal(ctrl.getState().compareDisabled, true);

  micDef.reject(Object.assign(new Error("Denied"), { name: "NotAllowedError" }));
  await recPromise;
  assert.equal(ctrl.getState().microphoneAvailable, false);

  // Stale recorded-mode Compare response arrives after automatic fallback: must be discarded!
  compareDef.resolve({
    ok: true,
    status: 200,
    data: { recording_status: "recorded", matched_terms: ["deploy"], missing_terms: [], extra_terms: [] },
  });
  await comparePromise;
  assert.equal(ctrl.getState().compareResult, null);
  ctrl.destroy();
});

test("#138-1 leaving study while upload is pending, reopening (GET 404), then upload 201 shows saved player and Delete", async () => {
  const uploadDef = deferred();
  const api = {
    getPronunciationRecording: async () => ({ ok: false, status: 404, blob: null, etag: "" }),
    uploadPronunciationRecording: () => uploadDef.promise,
  };
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks();
  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitChunk(makeBlob("take-1"));
  ctrl.stopRecording();
  await flushMicrotasks(8);
  assert.equal(ctrl.getState().uploading, true);

  // Leave study and reopen same card before server stores clip (GET returns 404).
  ctrl.leaveStudy();
  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);

  // Upload returns 201: UI must show saved player and Delete control!
  uploadDef.resolve({ ok: true, status: 201, data: { size_bytes: 6 }, etag: '"etag-1"' });
  await flushMicrotasks(8);
  assert.equal(ctrl.getState().recordingStatus, "saved");
  assert.equal(ctrl.getState().canDeleteRecording, true);
  assert.ok(ctrl.getState().recordingUrl);
  ctrl.destroy();
});

test("#138-2 returning through bfcache while DELETE is pending clears deleted audio when DELETE 204 arrives", async () => {
  const delDef = deferred();
  const api = {
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: makeBlob("take-A"),
      etag: '"etag-A"',
      mediaType: "audio/webm",
    }),
    deletePronunciationRecording: () => delDef.promise,
  };
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  assert.equal(ctrl.getState().recordingStatus, "saved");

  // Start Delete, simulate bfcache return (handlePageShow reads clip before delete finishes).
  const delPromise = ctrl.deleteRecording();
  ctrl.handlePageShow();
  await flushMicrotasks(8);

  // DELETE 204 finishes -> deleted clip must NOT remain playable.
  delDef.resolve({ ok: true, status: 204 });
  await delPromise;
  await flushMicrotasks(8);
  assert.equal(ctrl.getState().recordingStatus, "none");
  assert.equal(ctrl.getState().recordingUrl, "");
  ctrl.destroy();
});

test("#138-3 failed DELETE 503 while replacement upload B is in flight and succeeds 201 shows take B, not stale take A", async () => {
  const uploadDef = deferred();
  const delDef = deferred();
  let serverTake = "take-A";
  let serverEtag = '"etag-A"';

  const api = {
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: makeBlob(serverTake),
      etag: serverEtag,
      mediaType: "audio/webm",
    }),
    uploadPronunciationRecording: () => uploadDef.promise,
    deletePronunciationRecording: () => delDef.promise,
  };
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  const hashA = await computeBlobHash(makeBlob("take-A"));
  const hashB = await computeBlobHash(makeBlob("take-B"));
  assert.equal(ctrl._debugGetRecord("42").serverClipHash, hashA);

  // Start uploading B, then click Delete before B finishes.
  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitChunk(makeBlob("take-B"));
  ctrl.stopRecording();
  await flushMicrotasks(8);

  const delPromise = ctrl.deleteRecording();
  delDef.resolve({ ok: false, status: 503, error: "503" });
  await delPromise;

  // Server commits B and POST returns 201 -> reconciliation must display take B!
  serverTake = "take-B";
  serverEtag = '"etag-B"';
  uploadDef.resolve({ ok: true, status: 201, data: { size_bytes: 6 }, etag: '"etag-B"' });
  await flushMicrotasks(10);

  assert.equal(ctrl.getState().recordingStatus, "saved");
  assert.equal(ctrl._debugGetRecord("42").serverClipHash, hashB);
  ctrl.destroy();
});

test("#140-1 withdrawing consent between Stop & Save and async MediaRecorder stop event prevents any POST", async () => {
  let postCount = 0;
  const api = {
    getPronunciationRecording: async () => ({ ok: false, status: 404, blob: null, etag: "" }),
    uploadPronunciationRecording: async () => {
      postCount += 1;
      return { ok: true, status: 201, data: { size_bytes: 6 }, etag: '"e1"' };
    },
  };
  const media = createFakeMediaEnv();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks();
  ctrl.setConsent(true);
  await ctrl.startRecording();
  const rec = media.recorders[0];
  rec._autoStop = false;
  rec.emitChunk(makeBlob("take-withdrawn"));

  // Click Stop & Save -> captureStatus is "stopping", stop event has not fired yet.
  ctrl.stopRecording();
  assert.equal(ctrl.getState().captureStatus, "stopping");

  // Withdraw consent before async stop fires.
  ctrl.setConsent(false);
  assert.equal(ctrl.getState().captureStatus, "idle");

  // Now async stop fires: MUST NOT send POST!
  await rec.triggerStop();
  await flushMicrotasks(8);
  assert.equal(postCount, 0);
  assert.equal(ctrl.getState().recordingStatus, "none");
  ctrl.destroy();
});

test("#140-2 overlapping POST/DELETE completions reconcile authoritatively in both Case A and Case B", async () => {
  // Case A: POST starts first, 201 arrives before 204, server ended with B.
  {
    const uploadDef = deferred();
    const delDef = deferred();
    let getCalls = 0;
    const api = {
      getPronunciationRecording: async () => {
        getCalls += 1;
        if (getCalls === 1) {
          return { ok: true, status: 200, blob: makeBlob("take-A"), etag: '"etag-A"', mediaType: "audio/webm" };
        }
        return { ok: true, status: 200, blob: makeBlob("take-B"), etag: '"etag-B"', mediaType: "audio/webm" };
      },
      uploadPronunciationRecording: () => uploadDef.promise,
      deletePronunciationRecording: () => delDef.promise,
    };
    const media = createFakeMediaEnv();
    const urls = createUrlTracker();
    const ctrl = makeController({
      api,
      mediaDevices: media.mediaDevices,
      MediaRecorderCtor: media.MediaRecorderCtor,
      createObjectURL: urls.createObjectURL,
      revokeObjectURL: urls.revokeObjectURL,
    });
    ctrl.openCard(SAMPLE_CARD);
    await flushMicrotasks(8);
    ctrl.setConsent(true);
    await ctrl.startRecording();
    media.recorders[0].emitChunk(makeBlob("take-B"));
    ctrl.stopRecording();
    await flushMicrotasks(8);

    const delP = ctrl.deleteRecording();
    uploadDef.resolve({ ok: true, status: 201, data: { size_bytes: 6 }, etag: '"etag-B"' });
    await flushMicrotasks(6);
    delDef.resolve({ ok: true, status: 204 });
    await delP;
    await flushMicrotasks(10);

    assert.equal(ctrl.getState().recordingStatus, "saved");
    assert.equal(ctrl._debugGetRecord("42").serverClipHash, await computeBlobHash(makeBlob("take-B")));
    ctrl.destroy();
  }

  // Case B: DELETE starts first, 204 arrives before 201, server ended empty.
  {
    const uploadDef = deferred();
    const delDef = deferred();
    let getCalls = 0;
    const api = {
      getPronunciationRecording: async () => {
        getCalls += 1;
        if (getCalls === 1) {
          return { ok: true, status: 200, blob: makeBlob("take-A"), etag: '"etag-A"', mediaType: "audio/webm" };
        }
        return { ok: false, status: 404, blob: null, etag: "" };
      },
      uploadPronunciationRecording: () => uploadDef.promise,
      deletePronunciationRecording: () => delDef.promise,
    };
    const media = createFakeMediaEnv();
    const urls = createUrlTracker();
    const ctrl = makeController({
      api,
      mediaDevices: media.mediaDevices,
      MediaRecorderCtor: media.MediaRecorderCtor,
      createObjectURL: urls.createObjectURL,
      revokeObjectURL: urls.revokeObjectURL,
    });
    ctrl.openCard(SAMPLE_CARD);
    await flushMicrotasks(8);

    const delP = ctrl.deleteRecording();
    ctrl.setConsent(true);
    await ctrl.startRecording();
    media.recorders[0].emitChunk(makeBlob("take-B"));
    ctrl.stopRecording();
    await flushMicrotasks(8);

    delDef.resolve({ ok: true, status: 204 });
    await delP;
    await flushMicrotasks(6);
    uploadDef.resolve({ ok: true, status: 201, data: { size_bytes: 6 }, etag: '"etag-B"' });
    await flushMicrotasks(10);

    assert.equal(ctrl.getState().recordingStatus, "none");
    assert.equal(ctrl.getState().recordingUrl, "");
    ctrl.destroy();
  }
});

test("#142-1 late 201 on withdrawn upload while concurrent DELETE fails 503 never displays withdrawn take as saved", async () => {
  const uploadDef = deferred();
  const delDef = deferred();
  const timers = createFakeTimers();
  let deleteCalls = 0;
  const api = {
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: makeBlob("withdrawn-B"),
      etag: '"etag-B"',
      mediaType: "audio/webm",
    }),
    uploadPronunciationRecording: () => uploadDef.promise,
    deletePronunciationRecording: () => {
      deleteCalls += 1;
      if (deleteCalls === 1) return delDef.promise;
      return Promise.resolve({ ok: false, status: 503, error: "503" });
    },
  };
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(6);
  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitChunk(makeBlob("withdrawn-B"));
  ctrl.stopRecording();
  await flushMicrotasks(8);

  const manualDel = ctrl.deleteRecording();
  ctrl.setConsent(false);

  // Late 201 arrives while DELETE is still pending, then DELETE fails 503.
  uploadDef.resolve({ ok: true, status: 201, data: { size_bytes: 11 }, etag: '"etag-B"' });
  await flushMicrotasks(8);
  delDef.resolve({ ok: false, status: 503, error: "503" });
  await manualDel;
  await flushMicrotasks(10);

  assert.notEqual(ctrl.getState().recordingStatus, "saved");
  assert.equal(ctrl.getState().recordingStatus, "cleanup_failed");
  assert.equal(ctrl.getState().recordingUrl, "");
  ctrl.destroy();
});

test("#142-2 deleting a saved clip while replacement capture is stopping aborts capture and prevents upload", async () => {
  let postCount = 0;
  const api = {
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: makeBlob("take-A"),
      etag: '"etag-A"',
      mediaType: "audio/webm",
    }),
    uploadPronunciationRecording: async () => {
      postCount += 1;
      return { ok: true, status: 201, data: { size_bytes: 6 }, etag: '"etag-B"' };
    },
    deletePronunciationRecording: async () => ({ ok: true, status: 204 }),
  };
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  ctrl.setConsent(true);
  await ctrl.startRecording();
  const rec = media.recorders[0];
  rec._autoStop = false;
  rec.emitChunk(makeBlob("take-B"));

  // Click Stop & Save -> capture is "stopping".
  ctrl.stopRecording();
  assert.equal(ctrl.getState().captureStatus, "stopping");

  // Click Delete before stop event fires -> tears down stream and invalidates stop callback.
  await ctrl.deleteRecording();
  assert.equal(media.streams[0].isStopped(), true);
  assert.equal(ctrl.getState().recordingStatus, "none");

  // Queued stop callback arrives -> MUST NOT upload!
  await rec.triggerStop();
  await flushMicrotasks(8);
  assert.equal(postCount, 0);
  assert.equal(ctrl.getState().recordingStatus, "none");
  ctrl.destroy();
});

test("#142-3 canceling take A and starting take B ignores A's late stop callback", async () => {
  const api = {
    getPronunciationRecording: async () => ({ ok: false, status: 404, blob: null, etag: "" }),
  };
  const media = createFakeMediaEnv();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks();
  ctrl.setConsent(true);
  await ctrl.startRecording();
  const recA = media.recorders[0];
  recA._autoStop = false;

  ctrl.cancelRecording();
  await ctrl.startRecording();
  const recB = media.recorders[1];
  assert.equal(ctrl.getState().captureStatus, "recording");

  // Late stop callback from A arrives: B must stay in "recording"!
  await recA.triggerStop();
  await flushMicrotasks(6);
  assert.equal(ctrl.getState().captureStatus, "recording");
  assert.equal(recB.state, "recording");
  ctrl.destroy();
});

test("#144-1 withdrawing a replacement upload via real AbortController AbortError NEVER deletes saved take A", async () => {
  let deleteCalls = 0;
  const timers = createFakeTimers();
  const api = {
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: makeBlob("take-A"),
      etag: '"etag-A"',
      mediaType: "audio/webm",
    }),
    uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
      new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            // Simulate real fetch AbortError rejection caught by api.js.
            resolve({ ok: false, status: -1, data: null, etag: "", error: "Solicitud cancelada", aborted: true });
          },
          { once: true }
        );
      }),
    deletePronunciationRecording: async () => {
      deleteCalls += 1;
      return { ok: true, status: 204 };
    },
  };
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  assert.equal(ctrl.getState().recordingStatus, "saved");

  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitChunk(makeBlob("take-B-rejected"));
  ctrl.stopRecording();
  await flushMicrotasks(8);

  // Withdraw consent -> real AbortController aborts upload B!
  ctrl.setConsent(false);
  await flushMicrotasks(10);

  assert.equal(deleteCalls, 0, "Withdrawing an aborted replacement must NEVER delete saved take A");
  assert.equal(ctrl.getState().recordingStatus, "saved");
  assert.equal(ctrl._debugGetRecord("42").serverClipHash, await computeBlobHash(makeBlob("take-A")));
  ctrl.destroy();
});

test("#144-2 & #146-2 late-committing withdrawn take B after early 404 and transient 503 is caught and deleted", async () => {
  const timers = createFakeTimers();
  let getStep = 0;
  let serverClip = null;
  let serverEtag = "";
  const deleteIfMatches = [];

  const api = {
    getPronunciationRecording: async () => {
      getStep += 1;
      if (getStep === 1) return { ok: false, status: 404, blob: null, etag: "" }; // initial open
      if (getStep === 2) return { ok: false, status: 404, blob: null, etag: "" }; // early check before B commits
      if (getStep === 3) return { ok: false, status: 503, blob: null, etag: "", error: "503" }; // transient 503
      if (!serverClip) return { ok: false, status: 404, blob: null, etag: "" };
      return { ok: true, status: 200, blob: makeBlob(serverClip), etag: serverEtag, mediaType: "audio/webm" };
    },
    uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
      new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => resolve({ ok: false, status: -1, data: null, etag: "", error: "Aborted", aborted: true }),
          { once: true }
        );
      }),
    deletePronunciationRecording: async (_cardId, { ifMatch } = {}) => {
      deleteIfMatches.push(ifMatch);
      serverClip = null;
      serverEtag = "";
      return { ok: true, status: 204 };
    },
  };
  const media = createFakeMediaEnv();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(6);
  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitChunk(makeBlob("late-withdrawn-B"));
  ctrl.stopRecording();
  await flushMicrotasks(8);

  ctrl.setConsent(false);
  await flushMicrotasks(10); // runs getStep 2 (404), schedules timer

  assert.equal(timers.count(), 1);
  await timers.runNext(); // runs getStep 3 (503), MUST reschedule timer!
  assert.equal(timers.count(), 1, "Transient 503 must never stop the cleanup watcher");

  // Now withdrawn B commits late on the server!
  serverClip = "late-withdrawn-B";
  serverEtag = '"etag-late-B"';
  await timers.runNext(); // runs getStep 4 (200 with late-withdrawn-B) -> conditional DELETE!

  assert.deepEqual(deleteIfMatches, ['"etag-late-B"']);
  assert.equal(serverClip, null);
  assert.equal(ctrl.getState().recordingStatus, "none");
  ctrl.destroy();
});

test("#144-3 switching through Demo mode preserves per-card cleanup_failed withdrawn state", async () => {
  const timers = createFakeTimers();
  let getCalls = 0;
  const api = {
    getPronunciationRecording: async () => {
      getCalls += 1;
      if (getCalls === 1) return { ok: false, status: 404, blob: null, etag: "" };
      return {
        ok: true,
        status: 200,
        blob: makeBlob("withdrawn-take"),
        etag: '"etag-W"',
        mediaType: "audio/webm",
      };
    },
    uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
      new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => resolve({ ok: false, status: -1, data: null, etag: "", error: "Aborted", aborted: true }),
          { once: true }
        );
      }),
    deletePronunciationRecording: async () => ({ ok: false, status: 503, error: "503" }),
  };
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitChunk(makeBlob("withdrawn-take"));
  ctrl.stopRecording();
  await flushMicrotasks(8);

  ctrl.setConsent(false);
  await flushMicrotasks(10);
  assert.equal(ctrl.getState().recordingStatus, "cleanup_failed");

  // Switch into Demo mode, then back to real mode, and reopen card.
  ctrl.setDemoMode(true);
  ctrl.setDemoMode(false);
  ctrl.openCard(SAMPLE_CARD, { demoMode: false });
  await flushMicrotasks(10);

  // Withdrawn take must NEVER be exposed as saved!
  assert.equal(ctrl.getState().recordingStatus, "cleanup_failed");
  assert.equal(ctrl.getState().recordingUrl, "");
  ctrl.destroy();
});

test("#144-4 reopening card while replacement upload B is pending and fails 503 preserves saved take A", async () => {
  const get1 = deferred();
  const get2 = deferred();
  const uploadDef = deferred();
  let getCalls = 0;
  const api = {
    getPronunciationRecording: () => {
      getCalls += 1;
      if (getCalls === 1) return get1.promise;
      if (getCalls === 2) return get2.promise;
      return Promise.resolve({
        ok: true,
        status: 200,
        blob: makeBlob("take-A"),
        etag: '"etag-A"',
        mediaType: "audio/webm",
      });
    },
    uploadPronunciationRecording: () => uploadDef.promise,
  };
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(SAMPLE_CARD);
  // Start uploading B before initial restore GET #1 resolves.
  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitChunk(makeBlob("take-B"));
  ctrl.stopRecording();
  await flushMicrotasks(8);

  // Reopen card while B is still pending -> triggers GET #2.
  ctrl.leaveStudy();
  ctrl.openCard(SAMPLE_CARD);

  // GET #2 returns take A before B fails with 503.
  get2.resolve({
    ok: true,
    status: 200,
    blob: makeBlob("take-A"),
    etag: '"etag-A"',
    mediaType: "audio/webm",
  });
  await flushMicrotasks(8);

  uploadDef.resolve({ ok: false, status: 503, error: "503" });
  await flushMicrotasks(8);

  assert.equal(ctrl.getState().recordingStatus, "saved");
  assert.ok(ctrl.getState().recordingUrl);
  assert.equal(ctrl._debugGetRecord("42").serverClipHash, await computeBlobHash(makeBlob("take-A")));
  ctrl.destroy();
});

test("#146-1 cleanup retry after verification GET 503 verifies via GET and never blindly deletes take A", async () => {
  const timers = createFakeTimers();
  let getCalls = 0;
  let deleteCalls = 0;
  const api = {
    getPronunciationRecording: async () => {
      getCalls += 1;
      if (getCalls === 1) {
        return { ok: true, status: 200, blob: makeBlob("take-A"), etag: '"etag-A"', mediaType: "audio/webm" };
      }
      if (getCalls === 2) {
        return { ok: false, status: 503, blob: null, etag: "", error: "503" };
      }
      return { ok: true, status: 200, blob: makeBlob("take-A"), etag: '"etag-A"', mediaType: "audio/webm" };
    },
    uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
      new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => resolve({ ok: false, status: -1, data: null, etag: "", error: "Aborted", aborted: true }),
          { once: true }
        );
      }),
    deletePronunciationRecording: async () => {
      deleteCalls += 1;
      return { ok: true, status: 204 };
    },
  };
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitChunk(makeBlob("take-B"));
  ctrl.stopRecording();
  await flushMicrotasks(8);

  ctrl.setConsent(false);
  await flushMicrotasks(10); // GET #2 returns 503 -> must NOT send DELETE!
  assert.equal(deleteCalls, 0);

  // Manual retryCleanup -> runs GET #3, sees take A, MUST NOT delete take A!
  await ctrl.retryCleanup();
  await flushMicrotasks(8);
  assert.equal(deleteCalls, 0);
  assert.equal(ctrl.getState().recordingStatus, "saved");
  ctrl.destroy();
});

test("#146-3 DELETE during async blob hashing invalidates pending stop-to-upload transition", async () => {
  const hashDef = deferred();
  let postCalls = 0;
  let hashCallCount = 0;
  const api = {
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: makeBlob("take-A"),
      etag: '"etag-A"',
      mediaType: "audio/webm",
    }),
    uploadPronunciationRecording: async () => {
      postCalls += 1;
      return { ok: true, status: 201, data: { size_bytes: 6 }, etag: '"etag-B"' };
    },
    deletePronunciationRecording: async () => ({ ok: true, status: 204 }),
  };
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    hashBlob: (blob) => {
      hashCallCount += 1;
      if (hashCallCount === 1) return computeBlobHash(blob); // initial take A
      return hashDef.promise; // pause take B's hash!
    },
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitChunk(makeBlob("take-B"));
  ctrl.stopRecording();
  await flushMicrotasks(8);
  assert.equal(ctrl.getState().captureStatus, "hashing");

  // Delete take A while B is still hashing -> completes 204.
  await ctrl.deleteRecording();
  assert.equal(ctrl.getState().recordingStatus, "none");

  // Now resume B's hash -> MUST NOT send POST!
  hashDef.resolve(await computeBlobHash(makeBlob("take-B")));
  await flushMicrotasks(8);
  assert.equal(postCalls, 0);
  assert.equal(ctrl.getState().recordingStatus, "none");
  ctrl.destroy();
});

test("#146-4 DELETE 204 immediately clears take A's playable state and URL while replacement POST is still pending", async () => {
  const uploadDef = deferred();
  const api = {
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: makeBlob("take-A"),
      etag: '"etag-A"',
      mediaType: "audio/webm",
    }),
    uploadPronunciationRecording: () => uploadDef.promise,
    deletePronunciationRecording: async () => ({ ok: true, status: 204 }),
  };
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  const urlA = ctrl.getState().recordingUrl;
  assert.ok(urlA);

  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitChunk(makeBlob("take-B"));
  ctrl.stopRecording();
  await flushMicrotasks(8);

  // DELETE returns 204 while POST B is still pending -> A must be cleared immediately!
  await ctrl.deleteRecording();
  assert.equal(ctrl.getState().recordingStatus, "none");
  assert.equal(ctrl.getState().recordingUrl, "");
  assert.ok(urls.revoked.includes(urlA));
  ctrl.destroy();
});

test("#148-1 final initial verification 503 never leaves zero timers", async () => {
  const timers = createFakeTimers();
  let getCalls = 0;
  const api = {
    getPronunciationRecording: async () => {
      getCalls += 1;
      if (getCalls === 1) return { ok: false, status: 404, blob: null, etag: "" };
      if (getCalls <= 3) return { ok: false, status: 404, blob: null, etag: "" };
      // Final initial verification returns 503!
      return { ok: false, status: 503, blob: null, etag: "", error: "503" };
    },
    uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
      new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => resolve({ ok: false, status: -1, data: null, etag: "", error: "Aborted", aborted: true }),
          { once: true }
        );
      }),
  };
  const media = createFakeMediaEnv();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    initialVerifyDelaysMs: [10, 20],
    watcherIntervalMs: 3000,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(6);
  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitChunk(makeBlob("take-B"));
  ctrl.stopRecording();
  await flushMicrotasks(8);

  ctrl.setConsent(false);
  await flushMicrotasks(10); // immediate check (getCalls=2, 404) -> schedules delay[0]
  assert.equal(timers.count(), 1);
  await timers.runNext(); // delay[0] (getCalls=3, 404) -> schedules delay[1]
  assert.equal(timers.count(), 1);
  await timers.runNext(); // delay[1] final initial check (getCalls=4, 503) -> MUST still schedule watcher!
  assert.equal(timers.count(), 1, "503 on final initial verification must never leave zero timers");
  ctrl.destroy();
});

test("#148-2 delayed cleanup DELETE 204 reconciles via GET so another tab's take C is not hidden", async () => {
  const delDef = deferred();
  const timers = createFakeTimers();
  let getCalls = 0;
  let serverTake = "withdrawn-B";
  let serverEtag = '"etag-B"';

  const api = {
    getPronunciationRecording: async () => {
      getCalls += 1;
      if (getCalls === 1) return { ok: false, status: 404, blob: null, etag: "" };
      return {
        ok: true,
        status: 200,
        blob: makeBlob(serverTake),
        etag: serverEtag,
        mediaType: "audio/webm",
      };
    },
    uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
      new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => resolve({ ok: false, status: -1, data: null, etag: "", error: "Aborted", aborted: true }),
          { once: true }
        );
      }),
    deletePronunciationRecording: () => delDef.promise,
  };
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitChunk(makeBlob("withdrawn-B"));
  ctrl.stopRecording();
  await flushMicrotasks(8);

  ctrl.setConsent(false);
  await flushMicrotasks(8);

  // Another tab saves take C after conditional DELETE executed on server, before 204 reaches this tab.
  serverTake = "other-tab-C";
  serverEtag = '"etag-C"';
  delDef.resolve({ ok: true, status: 204 });
  await flushMicrotasks(12);

  // Follow-up GET must discover take C and display it as saved with Delete control!
  assert.equal(ctrl.getState().recordingStatus, "saved");
  assert.equal(ctrl.getState().canDeleteRecording, true);
  assert.equal(ctrl._debugGetRecord("42").serverClipHash, await computeBlobHash(makeBlob("other-tab-C")));
  ctrl.destroy();
});

test("#148-3 automatic cleanup DELETE 204 invalidates stale 'recorded' Compare results", async () => {
  const delDef = deferred();
  const timers = createFakeTimers();
  let getCalls = 0;
  let serverClip = "take-A";
  let serverEtag = '"etag-A"';

  const api = {
    getPronunciationRecording: async () => {
      getCalls += 1;
      if (getCalls === 2) {
        serverClip = "withdrawn-B";
        serverEtag = '"etag-B"';
      }
      if (!serverClip) return { ok: false, status: 404, blob: null, etag: "" };
      return { ok: true, status: 200, blob: makeBlob(serverClip), etag: serverEtag, mediaType: "audio/webm" };
    },
    uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
      new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => resolve({ ok: false, status: -1, data: null, etag: "", error: "Aborted", aborted: true }),
          { once: true }
        );
      }),
    deletePronunciationRecording: () => {
      serverClip = null;
      return delDef.promise;
    },
    comparePronunciation: async () => ({
      ok: true,
      status: 200,
      data: {
        recording_status: "recorded",
        matched_terms: ["deploy"],
        missing_terms: [],
        extra_terms: [],
        intelligibility_focus: "Focus",
        pronunciation_notes: [],
        workflow_steps: [],
        evaluation_disclaimer: "Disclaimer",
      },
    }),
  };
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  // Run Compare while clip is saved -> displays "recorded".
  await ctrl.compare();
  assert.equal(ctrl.getState().compareResult?.recording_status, "recorded");

  // Start upload of withdrawn-B, then withdraw consent -> triggers conditional DELETE.
  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitChunk(makeBlob("withdrawn-B"));
  ctrl.stopRecording();
  await flushMicrotasks(8);

  ctrl.setConsent(false);
  await flushMicrotasks(8);

  // Automatic cleanup DELETE returns 204 -> MUST clear stale "recorded" Compare result!
  delDef.resolve({ ok: true, status: 204 });
  await flushMicrotasks(10);

  assert.equal(ctrl.getState().recordingStatus, "none");
  assert.equal(ctrl.getState().compareResult, null);
  ctrl.destroy();
});

test("#148-4 background watcher poll finding unchanged take A does NOT revoke URL or trigger onChange re-render", async () => {
  const timers = createFakeTimers();
  let onChangeCount = 0;
  const api = {
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: makeBlob("take-A"),
      etag: '"etag-A"',
      mediaType: "audio/webm",
    }),
    uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
      new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => resolve({ ok: false, status: -1, data: null, etag: "", error: "Aborted", aborted: true }),
          { once: true }
        );
      }),
  };
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    onChange: () => {
      onChangeCount += 1;
    },
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  const urlBefore = ctrl.getState().recordingUrl;
  assert.ok(urlBefore);

  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitChunk(makeBlob("take-B-never-commits"));
  ctrl.stopRecording();
  await flushMicrotasks(8);

  ctrl.setConsent(false);
  await flushMicrotasks(10);

  // Snapshot counts before background watcher polls run.
  const rendersBefore = onChangeCount;
  const createdBefore = urls.created.length;
  const revokedBefore = urls.revoked.length;

  assert.equal(timers.count(), 1);
  await timers.runNext();
  await timers.runNext();

  assert.equal(ctrl.getState().recordingUrl, urlBefore, "Unchanged clip URL must not be recreated");
  assert.equal(urls.created.length, createdBefore, "Must not allocate new blob URL for unchanged clip");
  assert.equal(urls.revoked.length, revokedBefore, "Must not revoke blob URL for unchanged clip");
  assert.equal(onChangeCount, rendersBefore, "Must not trigger full view re-render for unchanged clip");
  ctrl.destroy();
});

test("computeBlobHash produces a stable SHA-256 hex digest matching Node crypto", async () => {
  const b1 = makeBlob("pronunciation-clip-1");
  const b2 = makeBlob("pronunciation-clip-1");
  const b3 = makeBlob("pronunciation-clip-2");
  const h1 = await computeBlobHash(b1);
  const h2 = await computeBlobHash(b2);
  const h3 = await computeBlobHash(b3);
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
  assert.equal(h1, await fastHashBlob(b1));
});

test("buildDemoComparison produces honest intelligibility feedback with zero invented scores", () => {
  const out = buildDemoComparison(
    SAMPLE_CARD,
    { microphone_available: false, spoken_transcript: "Deploy service extra", learner_notes: "Pause after deploy" },
    false
  );
  assert.equal(out.recording_status, "microphone_denied_fallback");
  assert.deepEqual(out.matched_terms, ["deploy", "service"]);
  assert.deepEqual(out.missing_terms, ["the", "containerized"]);
  assert.deepEqual(out.extra_terms, ["extra"]);
  assert.ok(out.pronunciation_notes.includes("Pause after deploy"));
  assert.equal("score" in out, false);
});

const SECOND_CARD = {
  card_id: "99",
  deck_id: "1",
  front: "Pronounce clearly: Scale the distributed cache.",
  back: "Scale the distributed cache.",
  kind: "pronunciation",
  explanation: "Stress 'distributed' and 'cache'.",
};

test("Finding 1: returning to Study reopens active study card and restores pronunciation panel and Delete control", async () => {
  const api = {
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: makeBlob("take-A"),
      etag: '"etag-A"',
      mediaType: "audio/webm",
    }),
  };
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  assert.equal(ctrl.getState().eligible, true);
  assert.equal(ctrl.getState().recordingStatus, "saved");
  assert.equal(ctrl.getState().canDeleteRecording, true);

  // Leave Study -> clears active card in controller.
  syncPronunciationForView(ctrl, {
    prevView: "study",
    nextView: "dashboard",
    studyCard: SAMPLE_CARD,
    studyLoading: false,
    demoMode: false,
  });
  assert.equal(ctrl.getState().cardId, null);
  assert.equal(ctrl.getState().eligible, false);

  // Return to Study with existing study card -> must reopen card and restore panel + Delete!
  const reopened = syncPronunciationForView(ctrl, {
    prevView: "dashboard",
    nextView: "study",
    studyCard: SAMPLE_CARD,
    studyLoading: false,
    demoMode: false,
  });
  await flushMicrotasks(8);
  assert.equal(reopened, true);
  assert.equal(ctrl.getState().cardId, "42");
  assert.equal(ctrl.getState().eligible, true);
  assert.equal(ctrl.getState().recordingStatus, "saved");
  assert.equal(ctrl.getState().canDeleteRecording, true);
  assert.ok(ctrl.getState().recordingUrl);
  ctrl.destroy();
});

test("Finding 2: upload on card A does not block recording on card B before or after A's POST finishes", async () => {
  const uploadA = deferred();
  const api = {
    getPronunciationRecording: async () => ({ ok: false, status: 404, blob: null, etag: "" }),
    uploadPronunciationRecording: (cardId) => {
      if (String(cardId) === "42") return uploadA.promise;
      return Promise.resolve({ ok: true, status: 201, data: { size_bytes: 6 }, etag: '"etag-B"' });
    },
  };
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(6);
  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitChunk(makeBlob("take-A"));
  ctrl.stopRecording();
  await flushMicrotasks(8);
  assert.equal(ctrl.getState().captureStatus, "uploading");

  // Switch to card B while A's upload is still in flight.
  ctrl.openCard(SECOND_CARD);
  await flushMicrotasks(6);
  assert.equal(ctrl.getState().captureStatus, "idle");
  assert.equal(ctrl.getState().uploading, false);

  // Let A's POST finish while viewing B.
  uploadA.resolve({ ok: true, status: 201, data: { size_bytes: 6 }, etag: '"etag-A"' });
  await flushMicrotasks(8);
  assert.equal(ctrl.getState().captureStatus, "idle");

  // Card B must be able to record immediately!
  await ctrl.startRecording();
  assert.equal(ctrl.getState().captureStatus, "recording");
  ctrl.destroy();
});

test("Finding 3: withdrawing consent on card B aborts in-flight upload on card A and cleans up late 201", async () => {
  const uploadA = deferred();
  let signalA = null;
  let serverClipA = null;
  let serverEtagA = "";
  const deleteIfMatches = [];
  const timers = createFakeTimers();

  const api = {
    getPronunciationRecording: async (cardId) => {
      if (String(cardId) === "42" && serverClipA) {
        return { ok: true, status: 200, blob: makeBlob(serverClipA), etag: serverEtagA, mediaType: "audio/webm" };
      }
      return { ok: false, status: 404, blob: null, etag: "" };
    },
    uploadPronunciationRecording: (cardId, _blob, { signal }) => {
      if (String(cardId) === "42") {
        signalA = signal;
        return uploadA.promise;
      }
      return Promise.resolve({ ok: true, status: 201, data: { size_bytes: 5 }, etag: '"etag-B"' });
    },
    deletePronunciationRecording: async (_cardId, { ifMatch } = {}) => {
      deleteIfMatches.push(ifMatch);
      serverClipA = null;
      serverEtagA = "";
      return { ok: true, status: 204 };
    },
  };
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(6);
  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitChunk(makeBlob("take-A-withdrawn"));
  ctrl.stopRecording();
  await flushMicrotasks(8);
  assert.ok(signalA);
  assert.equal(signalA.aborted, false);

  // Switch to card B and withdraw consent.
  ctrl.openCard(SECOND_CARD);
  await flushMicrotasks(6);
  ctrl.setConsent(false);
  assert.equal(signalA.aborted, true, "Card A upload signal must be aborted when consent is withdrawn on card B");

  // Late 201 arrives for card A after consent withdrawal -> must NOT save A; must clean up!
  serverClipA = "take-A-withdrawn";
  serverEtagA = '"etag-A-late"';
  uploadA.resolve({ ok: true, status: 201, data: { size_bytes: 16 }, etag: '"etag-A-late"' });
  await flushMicrotasks(12);

  assert.deepEqual(deleteIfMatches, ['"etag-A-late"']);
  assert.equal(serverClipA, null);
  assert.notEqual(ctrl._debugGetRecord("42").serverStatus, "saved");
  ctrl.destroy();
});

test("Finding 4 (client): capture started while restore GET is pending always sends preconditions and retries 412 with If-Match", async () => {
  const initialGet = deferred();
  let getCalls = 0;
  const uploadCalls = [];
  const api = {
    getPronunciationRecording: () => {
      getCalls += 1;
      if (getCalls === 1) return initialGet.promise;
      return Promise.resolve({
        ok: true,
        status: 200,
        blob: makeBlob("take-A"),
        etag: '"etag-A"',
        mediaType: "audio/webm",
      });
    },
    uploadPronunciationRecording: async (_cardId, _blob, opts) => {
      uploadCalls.push({ ifMatch: opts.ifMatch, ifNoneMatch: opts.ifNoneMatch });
      if (uploadCalls.length === 1) {
        return { ok: false, status: 412, data: null, etag: "", error: "412" };
      }
      return { ok: true, status: 201, data: { size_bytes: 6 }, etag: '"etag-B"' };
    },
  };
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(SAMPLE_CARD);
  // Start recording while initialGet is still pending!
  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitChunk(makeBlob("take-B"));
  ctrl.stopRecording();
  await flushMicrotasks(12);

  // First POST must send If-None-Match: "*" (never unconditional); after 412, syncs and retries with If-Match: "etag-A".
  assert.deepEqual(uploadCalls, [
    { ifMatch: "", ifNoneMatch: "*" },
    { ifMatch: '"etag-A"', ifNoneMatch: "" },
  ]);
  assert.equal(ctrl.getState().recordingStatus, "saved");
  assert.equal(ctrl._debugGetRecord("42").serverEtag, '"etag-B"');
  ctrl.destroy();
});

test("Finding 5: withdrawing aborted take B with identical bytes to saved take A NEVER deletes take A, but deletes late-committed B with new ETag", async () => {
  let deleteCalls = 0;
  const deleteIfMatches = [];
  let serverEtag = '"etag-A"';
  const timers = createFakeTimers();

  const api = {
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: makeBlob("identical-audio-bytes"),
      etag: serverEtag,
      mediaType: "audio/webm",
    }),
    uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
      new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => resolve({ ok: false, status: -1, data: null, etag: "", error: "Aborted", aborted: true }),
          { once: true }
        );
      }),
    deletePronunciationRecording: async (_cardId, { ifMatch } = {}) => {
      deleteCalls += 1;
      deleteIfMatches.push(ifMatch);
      return { ok: true, status: 204 };
    },
  };
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  assert.equal(ctrl.getState().recordingStatus, "saved");

  // Record take B with IDENTICAL bytes to take A, then withdraw consent (aborted before commit).
  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitChunk(makeBlob("identical-audio-bytes"));
  ctrl.stopRecording();
  await flushMicrotasks(8);

  ctrl.setConsent(false);
  await flushMicrotasks(10);

  // Server still has etag-A -> MUST NOT delete take A!
  assert.equal(deleteCalls, 0, "Cleanup must NEVER delete prior consented take A even when bytes match");
  assert.equal(ctrl.getState().recordingStatus, "saved");
  assert.equal(ctrl._debugGetRecord("42").serverEtag, '"etag-A"');

  // Now simulate B actually committing late with a NEW server ETag (etag-B !== etag-A).
  serverEtag = '"etag-B"';
  await timers.runNext();
  assert.deepEqual(deleteIfMatches, ['"etag-B"']);
  ctrl.destroy();
});

test("Finding 6: stale watcher GET that started before manual DELETE 204 does NOT restore deleted audio", async () => {
  const watcherGet = deferred();
  let getCalls = 0;
  const timers = createFakeTimers();

  const api = {
    getPronunciationRecording: () => {
      getCalls += 1;
      if (getCalls === 1) {
        return Promise.resolve({
          ok: true,
          status: 200,
          blob: makeBlob("take-A"),
          etag: '"etag-A"',
          mediaType: "audio/webm",
        });
      }
      if (getCalls === 2) {
        // Hold watcher GET in flight while manual DELETE completes!
        return watcherGet.promise;
      }
      return Promise.resolve({ ok: false, status: 404, blob: null, etag: "" });
    },
    uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
      new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => resolve({ ok: false, status: -1, data: null, etag: "", error: "Aborted", aborted: true }),
          { once: true }
        );
      }),
    deletePronunciationRecording: async () => ({ ok: true, status: 204 }),
  };
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  assert.equal(ctrl.getState().recordingStatus, "saved");

  // Trigger a withdrawn upload so watcher starts GET #2 (held in flight).
  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitChunk(makeBlob("take-B"));
  ctrl.stopRecording();
  await flushMicrotasks(8);

  ctrl.setConsent(false);
  await flushMicrotasks(8);
  assert.equal(getCalls, 2);

  // User completes manual DELETE -> 204 clears player.
  await ctrl.deleteRecording();
  assert.equal(ctrl.getState().recordingStatus, "none");
  assert.equal(ctrl.getState().recordingUrl, "");

  // Now release the stale watcher GET that had read take-A!
  watcherGet.resolve({
    ok: true,
    status: 200,
    blob: makeBlob("take-A"),
    etag: '"etag-A"',
    mediaType: "audio/webm",
  });
  await flushMicrotasks(10);

  // Deleted audio must NOT be restored!
  assert.equal(ctrl.getState().recordingStatus, "none");
  assert.equal(ctrl.getState().recordingUrl, "");
  ctrl.destroy();
});

test("Finding 7: failed reconciliation GET 503 after DELETE 503 + replacement POST 201 clears stale take A and exposes Retry to recover B", async () => {
  const uploadDef = deferred();
  const delDef = deferred();
  let getCalls = 0;

  const api = {
    getPronunciationRecording: async () => {
      getCalls += 1;
      if (getCalls === 1) {
        return { ok: true, status: 200, blob: makeBlob("take-A"), etag: '"etag-A"', mediaType: "audio/webm" };
      }
      if (getCalls === 2) {
        // Reconciliation GET fails transiently with 503!
        return { ok: false, status: 503, blob: null, etag: "", error: "503" };
      }
      return { ok: true, status: 200, blob: makeBlob("take-B"), etag: '"etag-B"', mediaType: "audio/webm" };
    },
    uploadPronunciationRecording: () => uploadDef.promise,
    deletePronunciationRecording: () => delDef.promise,
  };
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  const urlA = ctrl.getState().recordingUrl;
  assert.ok(urlA);

  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitChunk(makeBlob("take-B"));
  ctrl.stopRecording();
  await flushMicrotasks(8);

  const delP = ctrl.deleteRecording();
  delDef.resolve({ ok: false, status: 503, error: "503" });
  await delP;

  // Replacement POST B returns 201, reconciliation GET #2 returns 503.
  uploadDef.resolve({ ok: true, status: 201, data: { size_bytes: 6 }, etag: '"etag-B"' });
  await flushMicrotasks(12);

  // Stale take A must be cleared immediately and controller must enter load_error with Retry!
  assert.equal(ctrl.getState().recordingStatus, "load_error");
  assert.equal(ctrl.getState().recordingUrl, "");
  assert.equal(ctrl.getState().canRetryLoad, true);
  assert.ok(urls.revoked.includes(urlA));

  // Clicking Retry runs GET #3 and recovers take B!
  await ctrl.retryLoadRecording();
  await flushMicrotasks(8);
  assert.equal(ctrl.getState().recordingStatus, "saved");
  assert.equal(ctrl._debugGetRecord("42").serverClipHash, await computeBlobHash(makeBlob("take-B")));
  ctrl.destroy();
});

test("Finding 8: transient GET 503 after cleanup DELETE 204 enters recoverable retry state with Retry control and timer to discover take C", async () => {
  const delDef = deferred();
  const timers = createFakeTimers();
  let getCalls = 0;

  const api = {
    getPronunciationRecording: async () => {
      getCalls += 1;
      if (getCalls === 1) return { ok: false, status: 404, blob: null, etag: "" };
      if (getCalls === 2) {
        return { ok: true, status: 200, blob: makeBlob("withdrawn-B"), etag: '"etag-B"', mediaType: "audio/webm" };
      }
      if (getCalls === 3) {
        // Post-delete reconciliation GET fails with 503!
        return { ok: false, status: 503, blob: null, etag: "", error: "503" };
      }
      // Another tab saved take C!
      return { ok: true, status: 200, blob: makeBlob("other-tab-C"), etag: '"etag-C"', mediaType: "audio/webm" };
    },
    uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
      new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => resolve({ ok: false, status: -1, data: null, etag: "", error: "Aborted", aborted: true }),
          { once: true }
        );
      }),
    deletePronunciationRecording: () => delDef.promise,
  };
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(6);
  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitChunk(makeBlob("withdrawn-B"));
  ctrl.stopRecording();
  await flushMicrotasks(8);

  ctrl.setConsent(false);
  await flushMicrotasks(8);

  delDef.resolve({ ok: true, status: 204 });
  await flushMicrotasks(12);

  // Must NOT hide C silently: must expose load_error + Retry control + bounded retry timer!
  assert.equal(ctrl.getState().recordingStatus, "load_error");
  assert.equal(ctrl.getState().canRetryLoad, true);
  assert.equal(timers.count(), 1);

  // Bounded retry timer fires and discovers take C!
  await timers.runNext();
  assert.equal(ctrl.getState().recordingStatus, "saved");
  assert.equal(ctrl.getState().canDeleteRecording, true);
  assert.equal(ctrl._debugGetRecord("42").serverClipHash, await computeBlobHash(makeBlob("other-tab-C")));
  ctrl.destroy();
});

test("Finding 9: watcher recovery after 503 finding unchanged take A does NOT trigger onChange re-render or interrupt playback", async () => {
  const timers = createFakeTimers();
  let onChangeCount = 0;
  let getCalls = 0;

  const api = {
    getPronunciationRecording: async () => {
      getCalls += 1;
      if (getCalls === 2) {
        // First watcher poll hits transient 503 while take A is saved and playing.
        return { ok: false, status: 503, blob: null, etag: "", error: "503" };
      }
      return {
        ok: true,
        status: 200,
        blob: makeBlob("take-A"),
        etag: '"etag-A"',
        mediaType: "audio/webm",
      };
    },
    uploadPronunciationRecording: (_cardId, _blob, { signal }) =>
      new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => resolve({ ok: false, status: -1, data: null, etag: "", error: "Aborted", aborted: true }),
          { once: true }
        );
      }),
  };
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const ctrl = makeController({
    api,
    onChange: () => {
      onChangeCount += 1;
    },
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.openCard(SAMPLE_CARD);
  await flushMicrotasks(8);
  const urlBefore = ctrl.getState().recordingUrl;
  assert.ok(urlBefore);

  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitChunk(makeBlob("take-B-never-commits"));
  ctrl.stopRecording();
  await flushMicrotasks(8);

  ctrl.setConsent(false);
  await flushMicrotasks(10); // runs getCalls=2 (503)

  const rendersBefore = onChangeCount;
  const createdBefore = urls.created.length;
  const revokedBefore = urls.revoked.length;

  // Next watcher poll recovers with take A unchanged (getCalls=3 -> 200 take-A).
  await timers.runNext();

  assert.equal(ctrl.getState().recordingUrl, urlBefore);
  assert.equal(urls.created.length, createdBefore);
  assert.equal(urls.revoked.length, revokedBefore);
  assert.equal(onChangeCount, rendersBefore, "Watcher recovery of unchanged clip after 503 must not trigger onChange");
  ctrl.destroy();
});
