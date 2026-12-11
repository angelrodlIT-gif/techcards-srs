import test from "node:test";
import assert from "node:assert/strict";

import {
  PronunciationController,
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

async function flushMicrotasks(rounds = 3) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

function createMemoryStorage() {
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

function createFakeUrlApi() {
  let seq = 0;
  const created = [];
  const revoked = [];
  return {
    createObjectURL(blob) {
      seq += 1;
      const url = `blob:fake-${seq}`;
      created.push({ url, blob });
      return url;
    },
    revokeObjectURL(url) {
      revoked.push(url);
    },
    created,
    revoked,
  };
}

function createFakeTimers() {
  let nextId = 1;
  const timers = new Map();
  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { id, fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    get activeCount() {
      return timers.size;
    },
    async runNext() {
      const first = timers.values().next().value;
      assert.ok(first, "Expected a scheduled timer");
      timers.delete(first.id);
      await first.fn();
      await flushMicrotasks();
    },
  };
}

function createFakeMediaHarness() {
  const recorders = [];
  const streams = [];
  let nextGetUserMedia = null;

  class FakeMediaRecorder {
    constructor(stream) {
      this.stream = stream;
      this.mimeType = "audio/webm";
      this.state = "inactive";
      this._listeners = { dataavailable: [], stop: [] };
      this.autoStop = true;
      recorders.push(this);
    }

    addEventListener(type, fn) {
      if (this._listeners[type]) this._listeners[type].push(fn);
    }

    start() {
      this.state = "recording";
    }

    emitData(text = "audio-bytes") {
      const blob = new Blob([text], { type: this.mimeType });
      for (const fn of this._listeners.dataavailable) fn({ data: blob });
    }

    stop() {
      this.state = "inactive";
      if (this.autoStop) {
        this.emitStop();
      }
    }

    emitStop() {
      for (const fn of this._listeners.stop) fn();
    }
  }

  const mediaDevices = () => ({
    getUserMedia() {
      if (nextGetUserMedia) {
        const fn = nextGetUserMedia;
        nextGetUserMedia = null;
        return fn();
      }
      const track = {
        stopped: false,
        stop() {
          this.stopped = true;
        },
      };
      const stream = {
        tracks: [track],
        getTracks() {
          return this.tracks;
        },
      };
      streams.push(stream);
      return Promise.resolve(stream);
    },
  });

  return {
    recorders,
    streams,
    MediaRecorderCtor: () => FakeMediaRecorder,
    mediaDevices,
    setNextGetUserMedia(fn) {
      nextGetUserMedia = fn;
    },
  };
}

function makeCard(id = "42", kind = "pronunciation", back = "Deploy the service") {
  return { card_id: String(id), id: String(id), kind, front: "Say it", back };
}

function makeBlob(text, type = "audio/webm") {
  return new Blob([text], { type });
}

test("#22 eligibility rules and core listen/shadow/record/compare/fallback workflow", async () => {
  assert.equal(isPronunciationEligible(makeCard("1", "pronunciation")), true);
  assert.equal(isPronunciationEligible(makeCard("2", "vocabulary")), true);
  assert.equal(isPronunciationEligible(makeCard("3", "sentence")), true);
  assert.equal(isPronunciationEligible(makeCard("4", "interview_phrase")), true);
  assert.equal(isPronunciationEligible(makeCard("5", "listening")), true);
  assert.equal(isPronunciationEligible(makeCard("6", "cloze")), false);
  assert.equal(isPronunciationEligible(makeCard("7", "behavioral")), false);
  assert.equal(isPronunciationEligible(makeCard("8", "pronunciation", "x".repeat(1001))), false);

  const media = createFakeMediaHarness();
  const urlApi = createFakeUrlApi();
  let uploadCalls = 0;
  let deleteCalls = 0;
  let lastComparePayload = null;

  const api = {
    async pronunciationAudio() {
      return { ok: false, status: 503, blob: null, error: "Polly disabled", aborted: false };
    },
    async pronunciationRecordingGet() {
      return { ok: false, status: 404, blob: null, etag: '"r0:none"', error: "", aborted: false };
    },
    async pronunciationRecordingUpload(_id, _blob, opts) {
      uploadCalls += 1;
      assert.equal(opts.ifMatch, '"r0:none"');
      return { ok: true, status: 201, data: { card_id: 42 }, etag: '"r0:v1"', error: "", aborted: false };
    },
    async pronunciationRecordingDelete(_id, opts) {
      deleteCalls += 1;
      assert.equal(opts.ifMatch, '"r0:v1"');
      return { ok: true, status: 204, etag: '"r1:none"', error: "", aborted: false };
    },
    async pronunciationCompare(_id, payload) {
      lastComparePayload = payload;
      return {
        ok: true,
        status: 200,
        data: {
          recording_status: payload.microphone_available ? "recorded" : "microphone_denied_fallback",
          matched_terms: ["deploy"],
          missing_terms: ["the", "service"],
          extra_terms: [],
          intelligibility_focus: "Clear content words.",
          pronunciation_notes: ["Stress content words."],
          evaluation_disclaimer: "No numeric scoring.",
        },
        error: "",
      };
    },
  };

  const ctrl = new PronunciationController({
    api,
    storage: createMemoryStorage(),
    urlApi,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
  });

  await ctrl.openCard(makeCard("42"));
  assert.equal(ctrl.getSnapshot().recordingStatus, "none");

  // Reference audio 503 gives honest fallback guidance
  await ctrl.loadReferenceAudio();
  assert.match(ctrl.getSnapshot().refAudioError, /Polly no disponible/i);

  // Shadowing toggle
  ctrl.toggleShadowMode();
  assert.equal(ctrl.getSnapshot().shadowActive, true);

  // Cannot record without explicit consent
  await ctrl.startRecording();
  assert.equal(ctrl.getSnapshot().captureState, "idle");
  assert.match(ctrl.getSnapshot().captureError, /consentimiento/i);

  // Grant consent -> record -> stop -> upload -> compare -> delete
  ctrl.setConsent(true);
  await ctrl.startRecording();
  assert.equal(ctrl.getSnapshot().captureState, "recording");
  media.recorders[0].emitData("take-1");
  ctrl.stopRecording();
  await flushMicrotasks();

  assert.equal(uploadCalls, 1);
  assert.equal(ctrl.getSnapshot().recordingStatus, "saved");
  assert.equal(ctrl.getSnapshot().displayedEtag, '"r0:v1"');

  ctrl.setSpokenTranscript("Deploy");
  await ctrl.compare();
  assert.equal(lastComparePayload.microphone_available, true);
  assert.equal(ctrl.getSnapshot().compareResult.recording_status, "recorded");

  await ctrl.deleteRecording();
  assert.equal(deleteCalls, 1);
  assert.equal(ctrl.getSnapshot().recordingStatus, "none");
  assert.equal(ctrl.getSnapshot().compareResult, null);

  // Microphone-denied fallback
  media.setNextGetUserMedia(() => Promise.reject(new Error("NotAllowedError")));
  await ctrl.startRecording();
  assert.equal(ctrl.getSnapshot().fallbackMode, true);
  await ctrl.compare();
  assert.equal(lastComparePayload.microphone_available, false);
  assert.equal(ctrl.getSnapshot().compareResult.recording_status, "microphone_denied_fallback");
});

test("#136: preserve server clip A when take B starts before refresh restore GET resolves + transient GET recovery", async () => {
  const media = createFakeMediaHarness();
  const restoreGate = deferred();
  let getCount = 0;

  const api = {
    async pronunciationRecordingGet() {
      getCount += 1;
      if (getCount === 1) {
        return { ok: false, status: 404, blob: null, etag: '"r0:none"', error: "", aborted: false };
      }
      if (getCount === 2) return restoreGate.promise;
      return { ok: false, status: 503, blob: null, etag: "", error: "Unavailable", aborted: false };
    },
  };

  const ctrl = new PronunciationController({
    api,
    storage: createMemoryStorage(),
    urlApi: createFakeUrlApi(),
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
  });

  ctrl.setConsent(true);
  await ctrl.openCard(makeCard("10"));

  // Start a refresh restore GET and start recording take B before it resolves
  const refreshPromise = ctrl.restoreRecording("10");
  await ctrl.startRecording();
  assert.equal(ctrl.getSnapshot().captureState, "recording");

  // Now refresh restore GET resolves with take A
  restoreGate.resolve({
    ok: true,
    status: 200,
    blob: makeBlob("take-A"),
    mediaType: "audio/webm",
    etag: '"r0:A"',
    error: "",
    aborted: false,
  });
  await refreshPromise;
  await flushMicrotasks();

  // Cancel B -> A must still be saved and deletable!
  ctrl.cancelRecording();
  assert.equal(ctrl.getSnapshot().captureState, "idle");
  assert.equal(ctrl.getSnapshot().recordingStatus, "saved");
  assert.equal(ctrl.getSnapshot().displayedEtag, '"r0:A"');
  assert.equal(ctrl.getSnapshot().canDelete, true);

  // Transient GET failure on revisit offers BOTH retry and delete
  await ctrl.openCard(makeCard("11"));
  assert.equal(ctrl.getSnapshot().recordingStatus, "error");
  assert.equal(ctrl.getSnapshot().canRetryRestore, true);
  assert.equal(ctrl.getSnapshot().canDelete, true);
});

test("#136: disable Compare during requesting_mic and invalidate in-flight Compare on auto-fallback", async () => {
  const media = createFakeMediaHarness();
  const micGate = deferred();
  const compareGate = deferred();
  let compareAborted = false;

  const api = {
    async pronunciationRecordingGet() {
      return {
        ok: true,
        status: 200,
        blob: makeBlob("saved-A"),
        mediaType: "audio/webm",
        etag: '"r0:A"',
        error: "",
        aborted: false,
      };
    },
    async pronunciationCompare(_id, _payload, { signal }) {
      signal.addEventListener("abort", () => {
        compareAborted = true;
      });
      return compareGate.promise;
    },
  };

  const ctrl = new PronunciationController({
    api,
    storage: createMemoryStorage(),
    urlApi: createFakeUrlApi(),
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
  });

  await ctrl.openCard(makeCard("12"));
  ctrl.setConsent(true);

  // Start Compare while idle, then enter requesting_mic and reject mic -> auto-fallback
  const comparePromise = ctrl.compare();
  media.setNextGetUserMedia(() => micGate.promise);
  const recPromise = ctrl.startRecording();
  assert.equal(ctrl.getSnapshot().captureState, "requesting_mic");
  assert.equal(ctrl.getSnapshot().canCompare, false);

  // Reject mic -> auto-fallback invalidates in-flight Compare!
  micGate.reject(new Error("Permission denied"));
  await recPromise;
  assert.equal(ctrl.getSnapshot().fallbackMode, true);
  assert.equal(compareAborted, true);

  // Late Compare response arrives -> must NOT render recorded feedback in fallback mode
  compareGate.resolve({
    ok: true,
    status: 200,
    data: { recording_status: "recorded" },
    error: "",
  });
  await comparePromise;
  assert.equal(ctrl.getSnapshot().compareResult, null);
});

test("#138: cross-navigation upload 201, bfcache delete 204, and failed delete 503 + upload 201", async () => {
  const media = createFakeMediaHarness();
  const uploadGate = deferred();
  const deleteGate = deferred();
  let serverClip = null;

  const api = {
    async pronunciationRecordingGet() {
      if (!serverClip) {
        return { ok: false, status: 404, blob: null, etag: '"r0:none"', error: "", aborted: false };
      }
      return {
        ok: true,
        status: 200,
        blob: serverClip.blob,
        mediaType: "audio/webm",
        etag: serverClip.etag,
        error: "",
        aborted: false,
      };
    },
    async pronunciationRecordingUpload(_id, blob) {
      const res = await uploadGate.promise;
      if (res.ok) serverClip = { blob, etag: res.etag };
      return res;
    },
    async pronunciationRecordingDelete() {
      return deleteGate.promise;
    },
  };

  const ctrl = new PronunciationController({
    api,
    storage: createMemoryStorage(),
    urlApi: createFakeUrlApi(),
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
  });

  // Scenario 1: Stop first take, leave study while upload pending, reopen (GET 404), then 201 arrives
  await ctrl.openCard(makeCard("20"));
  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitData("first-take");
  ctrl.stopRecording();
  await flushMicrotasks();

  ctrl.leaveCard();
  await ctrl.openCard(makeCard("20")); // restore GET returns 404 while upload still pending

  uploadGate.resolve({ ok: true, status: 201, data: {}, etag: '"r0:v1"', error: "", aborted: false });
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().recordingStatus, "saved");
  assert.equal(ctrl.getSnapshot().canDelete, true);

  // Scenario 2: Start Delete, navigate away, return via pageshow while pending (GET reads v1), then 204 arrives
  const delPromise = ctrl.deleteRecording();
  ctrl.leaveCard();
  await ctrl.openCard(makeCard("20"));
  await ctrl.handlePageShow();
  assert.equal(ctrl.getSnapshot().recordingStatus, "saved");

  serverClip = null;
  deleteGate.resolve({ ok: true, status: 204, etag: '"r1:none"', error: "", aborted: false });
  await delPromise;
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().recordingStatus, "none");
  assert.equal(ctrl.getSnapshot().recordingUrl, "");

  // Scenario 3: With A saved, upload B, click Delete before upload finishes; DELETE 503 + POST 201 -> shows B
  const uploadBGate = deferred();
  const deleteAGate = deferred();
  serverClip = { blob: makeBlob("take-A"), etag: '"r1:A"' };
  api.pronunciationRecordingUpload = async (_id, blob) => {
    const res = await uploadBGate.promise;
    if (res.ok) serverClip = { blob, etag: res.etag };
    return res;
  };
  api.pronunciationRecordingDelete = () => deleteAGate.promise;

  await ctrl.openCard(makeCard("21"));
  assert.equal(ctrl.getSnapshot().displayedEtag, '"r1:A"');
  await ctrl.startRecording();
  media.recorders[1].emitData("take-B");
  ctrl.stopRecording();
  await flushMicrotasks();

  const delA = ctrl.deleteRecording();
  uploadBGate.resolve({ ok: true, status: 201, data: {}, etag: '"r1:B"', error: "", aborted: false });
  await flushMicrotasks();
  deleteAGate.resolve({ ok: false, status: 503, etag: "", error: "Unavailable", aborted: false });
  await delA;
  await flushMicrotasks();

  assert.equal(ctrl.getSnapshot().recordingStatus, "saved");
  assert.equal(ctrl.getSnapshot().displayedEtag, '"r1:B"');
});

test("#140: consent withdrawal between Stop click and async stop event prevents upload + overlapping POST/DELETE reconciliation", async () => {
  const media = createFakeMediaHarness();
  let postCount = 0;

  const api = {
    async pronunciationRecordingGet() {
      return { ok: false, status: 404, blob: null, etag: '"r0:none"', error: "", aborted: false };
    },
    async pronunciationRecordingUpload() {
      postCount += 1;
      return { ok: true, status: 201, data: {}, etag: '"r0:v1"', error: "", aborted: false };
    },
  };

  const ctrl = new PronunciationController({
    api,
    storage: createMemoryStorage(),
    urlApi: createFakeUrlApi(),
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
  });

  await ctrl.openCard(makeCard("30"));
  ctrl.setConsent(true);
  await ctrl.startRecording();
  const rec = media.recorders[0];
  rec.autoStop = false; // Delay async stop event
  rec.emitData("secret-audio");

  ctrl.stopRecording();
  assert.equal(ctrl.getSnapshot().captureState, "stopping");

  // Uncheck consent BEFORE MediaRecorder stop fires
  ctrl.setConsent(false);
  rec.emitStop();
  await flushMicrotasks();
  assert.equal(postCount, 0);

  // Overlapping POST & DELETE: Case A (POST starts first, 201 arrives before 204, server actually has B)
  const postGate = deferred();
  const delGate = deferred();
  let serverHasB = true;
  api.pronunciationRecordingUpload = () => postGate.promise;
  api.pronunciationRecordingDelete = () => delGate.promise;
  api.pronunciationRecordingGet = async () =>
    serverHasB
      ? { ok: true, status: 200, blob: makeBlob("B"), mediaType: "audio/webm", etag: '"r1:B"', error: "", aborted: false }
      : { ok: false, status: 404, blob: null, etag: '"r1:none"', error: "", aborted: false };

  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[1].emitData("B");
  ctrl.stopRecording();
  await flushMicrotasks();

  const delP = ctrl.deleteRecording();
  postGate.resolve({ ok: true, status: 201, data: {}, etag: '"r1:B"', error: "", aborted: false });
  await flushMicrotasks();
  delGate.resolve({ ok: true, status: 204, etag: '"r1:none"', error: "", aborted: false });
  await delP;
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().recordingStatus, "saved");
  assert.equal(ctrl.getSnapshot().displayedEtag, '"r1:B"');

  // Case B (DELETE starts first, 204 arrives before 201, server actually deleted B -> 404)
  serverHasB = false;
  const postGate2 = deferred();
  const delGate2 = deferred();
  api.pronunciationRecordingUpload = () => postGate2.promise;
  api.pronunciationRecordingDelete = () => delGate2.promise;

  await ctrl.startRecording();
  media.recorders[2].emitData("B2");
  ctrl.stopRecording();
  await flushMicrotasks();
  const delP2 = ctrl.deleteRecording();
  delGate2.resolve({ ok: true, status: 204, etag: '"r2:none"', error: "", aborted: false });
  await delP2;
  postGate2.resolve({ ok: true, status: 201, data: {}, etag: '"r1:B2"', error: "", aborted: false });
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().recordingStatus, "none");
  assert.equal(ctrl.getSnapshot().recordingUrl, "");
});

test("#142: delete during stopping capture + canceled take A late stop does not reset live take B", async () => {
  const media = createFakeMediaHarness();
  let postCount = 0;

  const api = {
    async pronunciationRecordingGet() {
      return {
        ok: true,
        status: 200,
        blob: makeBlob("saved-A"),
        mediaType: "audio/webm",
        etag: '"r0:A"',
        error: "",
        aborted: false,
      };
    },
    async pronunciationRecordingUpload() {
      postCount += 1;
      return { ok: true, status: 201, data: {}, etag: '"r0:B"', error: "", aborted: false };
    },
    async pronunciationRecordingDelete() {
      return { ok: true, status: 204, etag: '"r1:none"', error: "", aborted: false };
    },
  };

  const ctrl = new PronunciationController({
    api,
    storage: createMemoryStorage(),
    urlApi: createFakeUrlApi(),
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
  });

  await ctrl.openCard(makeCard("40"));
  ctrl.setConsent(true);

  // Start replacement capture, click Stop (now "stopping"), then Delete before stop event fires
  await ctrl.startRecording();
  const rec1 = media.recorders[0];
  rec1.autoStop = false;
  rec1.emitData("replacement");
  ctrl.stopRecording();
  assert.equal(ctrl.getSnapshot().captureState, "stopping");

  await ctrl.deleteRecording();
  assert.equal(media.streams[0].tracks[0].stopped, true);
  assert.equal(ctrl.getSnapshot().captureState, "idle");

  // Queued stop callback fires -> must NOT upload!
  rec1.emitStop();
  await flushMicrotasks();
  assert.equal(postCount, 0);
  assert.equal(ctrl.getSnapshot().recordingStatus, "none");

  // Cancel take A and start take B before A's queued stop event arrives
  await ctrl.startRecording();
  const recA = media.recorders[1];
  recA.autoStop = false;
  ctrl.cancelRecording();

  await ctrl.startRecording();
  const recB = media.recorders[2];
  assert.equal(ctrl.getSnapshot().captureState, "recording");

  // A's late stop arrives -> B must stay live & recording!
  recA.emitStop();
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().captureState, "recording");

  // Stopping B works normally
  recB.emitData("take-B");
  ctrl.stopRecording();
  await flushMicrotasks();
  assert.equal(postCount, 1);
});

test("#144 & #146 & #158: real AbortController withdrawal never deletes take A, survives 503/404s, Demo mode, and failed replacement", async () => {
  const media = createFakeMediaHarness();
  const timers = createFakeTimers();
  const storage = createMemoryStorage();
  const deleteCalls = [];
  let serverClip = { blob: makeBlob("take-A"), etag: '"r0:A"' };
  let getMode = "normal";

  const api = {
    async pronunciationRecordingGet() {
      if (getMode === "503") {
        return { ok: false, status: 503, blob: null, etag: "", error: "Unavailable", aborted: false };
      }
      if (getMode === "404") {
        return { ok: false, status: 404, blob: null, etag: '"r0:none"', error: "", aborted: false };
      }
      return {
        ok: true,
        status: 200,
        blob: serverClip.blob,
        mediaType: "audio/webm",
        etag: serverClip.etag,
        error: "",
        aborted: false,
      };
    },
    async pronunciationRecordingUpload(_id, _blob, { signal }) {
      // Real AbortController fetch cancellation -> rejects with AbortError!
      return new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          resolve({ ok: false, status: -1, data: null, etag: "", error: "Aborted", aborted: true });
        });
      });
    },
    async pronunciationRecordingDelete(_id, opts) {
      deleteCalls.push(opts.ifMatch || "");
      return { ok: true, status: 204, etag: '"r1:none"', error: "", aborted: false };
    },
  };

  const ctrl = new PronunciationController({
    api,
    storage,
    urlApi: createFakeUrlApi(),
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });

  await ctrl.openCard(makeCard("50"));
  assert.equal(ctrl.getSnapshot().displayedEtag, '"r0:A"');
  ctrl.setConsent(true);

  // Start replacement B, then withdraw consent -> real AbortError
  await ctrl.startRecording();
  media.recorders[0].emitData("take-B-withdrawn");
  ctrl.stopRecording();
  await flushMicrotasks();

  // First verification GET returns 503 (#146 Finding 1): must NOT blind DELETE take A!
  getMode = "503";
  ctrl.setConsent(false);
  await flushMicrotasks();
  assert.equal(deleteCalls.length, 0);
  assert.ok(timers.activeCount >= 1);

  // Next two polls return 404 (#144 Finding 2, #158 Finding 1): must NOT stop polling!
  getMode = "404";
  await timers.runNext();
  assert.ok(timers.activeCount >= 1);
  await timers.runNext();
  assert.ok(timers.activeCount >= 1);

  // Next poll sees take A still on server: must NOT delete A!
  getMode = "normal";
  await timers.runNext();
  assert.equal(deleteCalls.length, 0);
  assert.equal(ctrl.getSnapshot().displayedEtag, '"r0:A"');
  assert.ok(timers.activeCount >= 1);

  // Now withdrawn B commits late on server! Next poll finds B and deletes ONLY B with If-Match!
  serverClip = { blob: makeBlob("take-B-withdrawn"), etag: '"r0:B"' };
  await timers.runNext();
  assert.deepEqual(deleteCalls, ['"r0:B"']);

  // Demo mode switch preserves failed cleanup state (#144 Finding 3)
  const storage2 = createMemoryStorage();
  const timers2 = createFakeTimers();
  let delFail = true;
  const api2 = {
    async pronunciationRecordingGet() {
      return {
        ok: true,
        status: 200,
        blob: makeBlob("withdrawn-X"),
        mediaType: "audio/webm",
        etag: '"r0:X"',
        error: "",
        aborted: false,
      };
    },
    async pronunciationRecordingUpload(_id, _blob, { signal }) {
      return new Promise((resolve) => {
        signal.addEventListener("abort", () =>
          resolve({ ok: false, status: -1, data: null, etag: "", error: "Aborted", aborted: true })
        );
      });
    },
    async pronunciationRecordingDelete() {
      if (delFail) return { ok: false, status: 503, etag: "", error: "503", aborted: false };
      return { ok: true, status: 204, etag: '"r1:none"', error: "", aborted: false };
    },
  };
  const ctrl2 = new PronunciationController({
    api: api2,
    storage: storage2,
    urlApi: createFakeUrlApi(),
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    setTimeout: timers2.setTimeout,
    clearTimeout: timers2.clearTimeout,
  });
  // First open empty, then upload & withdraw
  api2.pronunciationRecordingGet = async () => ({
    ok: false,
    status: 404,
    blob: null,
    etag: '"r0:none"',
    error: "",
    aborted: false,
  });
  await ctrl2.openCard(makeCard("51"));
  ctrl2.setConsent(true);
  await ctrl2.startRecording();
  media.recorders[1].emitData("withdrawn-X");
  ctrl2.stopRecording();
  await flushMicrotasks();

  // Server now has withdrawn-X, cleanup DELETE fails with 503
  api2.pronunciationRecordingGet = async () => ({
    ok: true,
    status: 200,
    blob: makeBlob("withdrawn-X"),
    mediaType: "audio/webm",
    etag: '"r0:X"',
    error: "",
    aborted: false,
  });
  ctrl2.setConsent(false);
  await flushMicrotasks();
  assert.equal(ctrl2.getSnapshot().recordingStatus, "cleanup_failed");

  // Switch to Demo mode and back to real data -> withdrawn-X must NOT be exposed as saved!
  ctrl2.setDemoMode(true);
  await ctrl2.openCard(makeCard("51"));
  ctrl2.setDemoMode(false);
  await ctrl2.openCard(makeCard("51"));
  await flushMicrotasks();
  assert.notEqual(ctrl2.getSnapshot().recordingStatus, "saved");
  assert.equal(ctrl2.getSnapshot().recordingUrl, "");
});

test("#144 Finding 4: reopen while replacement B is pending -> GET returns A before B fails 503 -> preserves A", async () => {
  const media = createFakeMediaHarness();
  const get2 = deferred();
  const postB = deferred();
  let getIdx = 0;

  const api = {
    pronunciationRecordingGet() {
      getIdx += 1;
      if (getIdx === 1) {
        return Promise.resolve({
          ok: true,
          status: 200,
          blob: makeBlob("A"),
          mediaType: "audio/webm",
          etag: '"r0:A"',
          error: "",
          aborted: false,
        });
      }
      return get2.promise;
    },
    pronunciationRecordingUpload() {
      return postB.promise;
    },
  };

  const ctrl = new PronunciationController({
    api,
    storage: createMemoryStorage(),
    urlApi: createFakeUrlApi(),
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
  });

  ctrl.setConsent(true);
  await ctrl.openCard(makeCard("55"));
  await ctrl.startRecording();
  media.recorders[0].emitData("B");
  ctrl.stopRecording();
  await flushMicrotasks();

  // Reopen while B is still pending
  const open2 = ctrl.openCard(makeCard("55"));
  get2.resolve({
    ok: true,
    status: 200,
    blob: makeBlob("A"),
    mediaType: "audio/webm",
    etag: '"r0:A"',
    error: "",
    aborted: false,
  });
  await open2;

  // B now fails with 503 -> A must remain saved and playable!
  postB.resolve({ ok: false, status: 503, data: null, etag: "", error: "503", aborted: false });
  await flushMicrotasks();

  assert.equal(ctrl.getSnapshot().recordingStatus, "saved");
  assert.equal(ctrl.getSnapshot().displayedEtag, '"r0:A"');
  assert.ok(ctrl.getSnapshot().recordingUrl);
});

test("#146 Findings 3 & 4: Delete during async blob hashing cancels upload + Delete 204 immediately clears A during pending POST", async () => {
  const media = createFakeMediaHarness();
  const hashGate = deferred();
  const pendingUploadGate = deferred();
  let postCount = 0;
  let usePausedHash = false;

  const api = {
    async pronunciationRecordingGet() {
      return {
        ok: true,
        status: 200,
        blob: makeBlob("A"),
        mediaType: "audio/webm",
        etag: '"r0:A"',
        error: "",
        aborted: false,
      };
    },
    async pronunciationRecordingUpload() {
      postCount += 1;
      return pendingUploadGate.promise;
    },
    async pronunciationRecordingDelete() {
      return { ok: true, status: 204, etag: '"r1:none"', error: "", aborted: false };
    },
  };

  const ctrl = new PronunciationController({
    api,
    storage: createMemoryStorage(),
    urlApi: createFakeUrlApi(),
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    hashBlob: async (blob) => {
      if (usePausedHash) return hashGate.promise;
      return `hash:${await blob.text()}`;
    },
  });

  await ctrl.openCard(makeCard("60"));
  ctrl.setConsent(true);

  // Finding 3: pause B's blob hash after recorder stop, then Delete A (204), then resume hash -> zero POSTs!
  usePausedHash = true;
  await ctrl.startRecording();
  media.recorders[0].emitData("B-hashed");
  ctrl.stopRecording();
  await flushMicrotasks();

  await ctrl.deleteRecording();
  assert.equal(ctrl.getSnapshot().recordingStatus, "none");

  hashGate.resolve("hash:B-hashed");
  await flushMicrotasks();
  assert.equal(postCount, 0);

  // Finding 4: Delete 204 immediately clears A's playable URL even while replacement POST is still pending
  usePausedHash = false;
  await ctrl.openCard(makeCard("61"));
  assert.equal(ctrl.getSnapshot().recordingStatus, "saved");

  await ctrl.startRecording();
  media.recorders[1].emitData("B-pending");
  ctrl.stopRecording();
  await flushMicrotasks();
  assert.equal(postCount, 1);

  await ctrl.deleteRecording();
  assert.equal(ctrl.getSnapshot().recordingStatus, "none");
  assert.equal(ctrl.getSnapshot().recordingUrl, "");

  pendingUploadGate.resolve({ ok: false, status: 412, data: null, etag: '"r1:none"', error: "412", aborted: false });
  await flushMicrotasks();
});

test("#148 Findings 2, 3 & 4: delayed cleanup 204 restores C, clears recorded Compare, and unchanged poll does not re-render/recreate URL", async () => {
  const media = createFakeMediaHarness();
  const timers = createFakeTimers();
  const urlApi = createFakeUrlApi();
  let changeCount = 0;
  let serverClip = { blob: makeBlob("A"), etag: '"r0:A"' };

  const api = {
    async pronunciationRecordingGet() {
      return {
        ok: true,
        status: 200,
        blob: serverClip.blob,
        mediaType: "audio/webm",
        etag: serverClip.etag,
        error: "",
        aborted: false,
      };
    },
    async pronunciationRecordingUpload(_id, _blob, { signal }) {
      return new Promise((resolve) => {
        signal.addEventListener("abort", () =>
          resolve({ ok: false, status: -1, data: null, etag: "", error: "Aborted", aborted: true })
        );
      });
    },
    async pronunciationRecordingDelete() {
      // Another tab saves C right after cleanup DELETE removes B!
      serverClip = { blob: makeBlob("C-from-other-tab"), etag: '"r2:C"' };
      return { ok: true, status: 204, etag: '"r1:none"', error: "", aborted: false };
    },
    async pronunciationCompare() {
      return { ok: true, status: 200, data: { recording_status: "recorded" }, error: "" };
    },
  };

  const ctrl = new PronunciationController({
    api,
    storage: createMemoryStorage(),
    urlApi,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    onChange: () => {
      changeCount += 1;
    },
  });

  await ctrl.openCard(makeCard("70"));
  const initialUrl = ctrl.getSnapshot().recordingUrl;
  await ctrl.compare();
  assert.equal(ctrl.getSnapshot().compareResult.recording_status, "recorded");

  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitData("B-withdrawn");
  ctrl.stopRecording();
  await flushMicrotasks();

  ctrl.setConsent(false);
  await flushMicrotasks();

  // Finding 4: poll finds exact same unchanged take A -> MUST NOT revoke/recreate URL or call onChange!
  const urlCountBefore = urlApi.created.length;
  const changesBefore = changeCount;
  await timers.runNext();
  assert.equal(ctrl.getSnapshot().recordingUrl, initialUrl);
  assert.equal(urlApi.created.length, urlCountBefore);
  assert.equal(changeCount, changesBefore);

  // Findings 2 & 3: withdrawn B commits -> cleanup DELETE 204 clears recorded Compare AND reconciles to C!
  serverClip = { blob: makeBlob("B-withdrawn"), etag: '"r0:B"' };
  await timers.runNext();
  assert.equal(ctrl.getSnapshot().compareResult, null);
  assert.equal(ctrl.getSnapshot().recordingStatus, "saved");
  assert.equal(ctrl.getSnapshot().displayedEtag, '"r2:C"');
});

test("#150, #152, #154, #156, #158: strict 412 capture-start guard (never auto-retries over unseen/deleted/pageshow/byte-identical clips)", async () => {
  const media = createFakeMediaHarness();
  let postCalls = 0;
  let serverClip = null;

  const api = {
    async pronunciationRecordingGet() {
      if (!serverClip) {
        return { ok: false, status: 404, blob: null, etag: '"r0:none"', error: "", aborted: false };
      }
      return {
        ok: true,
        status: 200,
        blob: serverClip.blob,
        mediaType: "audio/webm",
        etag: serverClip.etag,
        error: "",
        aborted: false,
      };
    },
    async pronunciationRecordingUpload(_id, _blob, opts) {
      postCalls += 1;
      return {
        ok: false,
        status: 412,
        data: { detail: "Precondition failed" },
        etag: serverClip ? serverClip.etag : '"r1:none"',
        error: "412",
        aborted: false,
      };
    },
  };

  const ctrl = new PronunciationController({
    api,
    storage: createMemoryStorage(),
    urlApi: createFakeUrlApi(),
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
  });

  // #154 Finding 1: Tab A restores empty slot, Tab B saves unseen clip -> A gets 412 -> MUST NOT retry!
  await ctrl.openCard(makeCard("80"));
  ctrl.setConsent(true);
  await ctrl.startRecording();
  serverClip = { blob: makeBlob("tab-B"), etag: '"r0:B"' };
  media.recorders[0].emitData("tab-A");
  ctrl.stopRecording();
  await flushMicrotasks();
  assert.equal(postCalls, 1);
  assert.equal(ctrl.getSnapshot().displayedEtag, '"r0:B"');

  // #152 Finding 3: Another tab deletes clip -> POST gets 412 -> MUST NOT retry to recreate deleted clip!
  serverClip = null;
  await ctrl.startRecording();
  media.recorders[1].emitData("tab-A-2");
  ctrl.stopRecording();
  await flushMicrotasks();
  assert.equal(postCalls, 2);
  assert.equal(ctrl.getSnapshot().recordingStatus, "none");

  // #158 Finding 4: Start recording against A, another tab saves byte-identical C under new ETag -> 412 -> MUST NOT adopt C's ETag or retry!
  serverClip = { blob: makeBlob("same-bytes"), etag: '"r2:A"' };
  await ctrl.openCard(makeCard("81"));
  assert.equal(ctrl.getSnapshot().displayedEtag, '"r2:A"');
  await ctrl.startRecording();
  serverClip = { blob: makeBlob("same-bytes"), etag: '"r2:C-identical"' };
  media.recorders[2].emitData("new-take");
  ctrl.stopRecording();
  await flushMicrotasks();
  assert.equal(postCalls, 3);
  assert.equal(ctrl.getSnapshot().displayedEtag, '"r2:C-identical"');

  // #156 Finding 1: pageshow restores another tab's clip while POST is pending -> 412 -> MUST NOT retry with restored ETag!
  const pendingPost = deferred();
  api.pronunciationRecordingUpload = () => {
    postCalls += 1;
    return pendingPost.promise;
  };
  serverClip = null;
  await ctrl.openCard(makeCard("82"));
  await ctrl.startRecording();
  media.recorders[3].emitData("take-1");
  ctrl.stopRecording();
  await flushMicrotasks();
  assert.equal(postCalls, 4);

  serverClip = { blob: makeBlob("other-tab"), etag: '"r0:other-tab"' };
  await ctrl.handlePageShow();
  assert.equal(ctrl.getSnapshot().displayedEtag, '"r0:other-tab"');

  pendingPost.resolve({ ok: false, status: 412, data: null, etag: '"r0:other-tab"', error: "412", aborted: false });
  await flushMicrotasks();
  assert.equal(postCalls, 4); // Still 4 — zero retry!
});

test("#152, #154, #156, #158: cross-tab shared storage (status 0 withdrawal, async hash tombstone, delayed 201, delayed manual 204)", async () => {
  const sharedStorage = createMemoryStorage();
  const media = createFakeMediaHarness();

  // #154 Finding 2 & #152 Finding 2: Status 0 network error during withdrawn upload persists marker -> fresh tab cleans up!
  const deleteCalls = [];
  const post0Gate = deferred();
  const apiTabA = {
    async pronunciationRecordingGet() {
      return { ok: false, status: 404, blob: null, etag: '"r0:none"', error: "", aborted: false };
    },
    pronunciationRecordingUpload() {
      return post0Gate.promise;
    },
    async pronunciationRecordingDelete(_id, opts) {
      deleteCalls.push(opts.ifMatch);
      return { ok: true, status: 204, etag: '"r1:none"', error: "", aborted: false };
    },
  };

  const tabA = new PronunciationController({
    api: apiTabA,
    storage: sharedStorage,
    urlApi: createFakeUrlApi(),
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    setTimeout: createFakeTimers().setTimeout,
    clearTimeout: createFakeTimers().clearTimeout,
  });

  await tabA.openCard(makeCard("90"));
  tabA.setConsent(true);
  await tabA.startRecording();
  media.recorders[0].emitData("withdrawn-lost-response");
  tabA.stopRecording();
  await flushMicrotasks(); // let hashing finish and POST start

  // Withdraw consent while POST is in flight, then POST fails with status 0 (network lost after server commit)
  tabA.setConsent(false);
  post0Gate.resolve({ ok: false, status: 0, data: null, etag: "", error: "Network lost", aborted: false });
  await flushMicrotasks();

  // Fresh Tab B opens card 90 while server actually committed the withdrawn clip -> NEVER playable, sends cleanup DELETE!
  let serverHasWithdrawn = true;
  const apiTabB = {
    async pronunciationRecordingGet() {
      if (!serverHasWithdrawn) {
        return { ok: false, status: 404, blob: null, etag: '"r1:none"', error: "", aborted: false };
      }
      return {
        ok: true,
        status: 200,
        blob: makeBlob("withdrawn-lost-response"),
        mediaType: "audio/webm",
        etag: '"r0:W"',
        error: "",
        aborted: false,
      };
    },
    async pronunciationRecordingDelete(_id, opts) {
      deleteCalls.push(opts.ifMatch);
      serverHasWithdrawn = false;
      return { ok: true, status: 204, etag: '"r1:none"', error: "", aborted: false };
    },
  };

  const tabB = new PronunciationController({
    api: apiTabB,
    storage: sharedStorage,
    urlApi: createFakeUrlApi(),
    setTimeout: createFakeTimers().setTimeout,
    clearTimeout: createFakeTimers().clearTimeout,
  });

  await tabB.openCard(makeCard("90"));
  await flushMicrotasks();
  assert.ok(deleteCalls.includes('"r0:W"'));
  assert.equal(tabB.getSnapshot().recordingUrl, "");
  assert.notEqual(tabB.getSnapshot().recordingStatus, "saved");

  // #156 Finding 3: Cross-tab restore GET + async hash rejects stale clip deleted by Tab A during hashing
  const hashGateB = deferred();
  const sharedStorage2 = createMemoryStorage();
  const urlApiB = createFakeUrlApi();
  const tabB2 = new PronunciationController({
    api: {
      async pronunciationRecordingGet() {
        return {
          ok: true,
          status: 200,
          blob: makeBlob("stale-clip"),
          mediaType: "audio/webm",
          etag: '"r0:S"',
          error: "",
          aborted: false,
        };
      },
    },
    storage: sharedStorage2,
    urlApi: urlApiB,
    hashBlob: () => hashGateB.promise,
  });

  const openB2 = tabB2.openCard(makeCard("91"));
  // While Tab B2 is hashing, Tab A deletes '"r0:S"' (recording tombstone in shared storage)
  sharedStorage2.setItem(
    "techcards.pronunciation.v1:91",
    JSON.stringify({
      epoch: 1,
      withdrawals: [],
      tombstones: [{ etag: '"r0:S"', blobHash: "hash-stale", reason: "withdrawn", at: Date.now() }],
    })
  );
  hashGateB.resolve("hash-stale");
  await openB2;
  assert.equal(urlApiB.created.length, 0);
  assert.equal(tabB2.getSnapshot().recordingUrl, "");

  // #158 Finding 2: Delayed 201 upload response checks shared deletion tombstones before making clip playable
  const delayed201 = deferred();
  const sharedStorage3 = createMemoryStorage();
  const urlApi3 = createFakeUrlApi();
  const tabA3 = new PronunciationController({
    api: {
      async pronunciationRecordingGet() {
        return { ok: false, status: 404, blob: null, etag: '"r0:none"', error: "", aborted: false };
      },
      pronunciationRecordingUpload() {
        return delayed201.promise;
      },
    },
    storage: sharedStorage3,
    urlApi: urlApi3,
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
  });

  await tabA3.openCard(makeCard("92"));
  tabA3.setConsent(true);
  await tabA3.startRecording();
  media.recorders[1].emitData("delayed-clip");
  tabA3.stopRecording();
  await flushMicrotasks();

  // Tab B restores & deletes '"r0:D"' before Tab A3 receives its 201
  tabA3.storage.addTombstone("92", { etag: '"r0:D"', reason: "deleted" });
  delayed201.resolve({ ok: true, status: 201, data: {}, etag: '"r0:D"', error: "", aborted: false });
  await flushMicrotasks();
  assert.equal(urlApi3.created.length, 0);
  assert.equal(tabA3.getSnapshot().recordingUrl, "");

  // #158 Finding 3: Delayed manual DELETE 204 for A arriving after pageshow restored newer C does NOT hide C
  const delayed204 = deferred();
  let serverClip93 = { blob: makeBlob("A"), etag: '"r0:A"' };
  const ctrl93 = new PronunciationController({
    api: {
      async pronunciationRecordingGet() {
        return {
          ok: true,
          status: 200,
          blob: serverClip93.blob,
          mediaType: "audio/webm",
          etag: serverClip93.etag,
          error: "",
          aborted: false,
        };
      },
      pronunciationRecordingDelete() {
        return delayed204.promise;
      },
    },
    storage: createMemoryStorage(),
    urlApi: createFakeUrlApi(),
  });

  await ctrl93.openCard(makeCard("93"));
  assert.equal(ctrl93.getSnapshot().displayedEtag, '"r0:A"');

  const del93 = ctrl93.deleteRecording();
  // Another tab saves C and pageshow restores C while DELETE 204 for A is delayed
  serverClip93 = { blob: makeBlob("C-new"), etag: '"r1:C"' };
  await ctrl93.handlePageShow();
  assert.equal(ctrl93.getSnapshot().displayedEtag, '"r1:C"');
  const urlC = ctrl93.getSnapshot().recordingUrl;

  // Now delayed 204 for A arrives -> MUST NOT revoke C's URL or hide C!
  delayed204.resolve({ ok: true, status: 204, etag: '"r1:none"', error: "", aborted: false });
  await del93;
  assert.equal(ctrl93.getSnapshot().recordingStatus, "saved");
  assert.equal(ctrl93.getSnapshot().displayedEtag, '"r1:C"');
  assert.equal(ctrl93.getSnapshot().recordingUrl, urlC);
  assert.equal(ctrl93.getSnapshot().canDelete, true);
});

test("#150 Findings 2 & 3 + #156 Finding 2: pre-DELETE GET cannot republish, withdrawn ETag never promoted, and stale cleanup GET reschedules", async () => {
  const media = createFakeMediaHarness();
  const timers = createFakeTimers();
  const storage = createMemoryStorage();

  // #150 Finding 2: pre-DELETE GET completing after DELETE 204 cannot republish deleted clip
  const preDeleteGet = deferred();
  let getIdx = 0;
  const ctrl = new PronunciationController({
    api: {
      pronunciationRecordingGet() {
        getIdx += 1;
        if (getIdx === 1) {
          return Promise.resolve({
            ok: true,
            status: 200,
            blob: makeBlob("C"),
            mediaType: "audio/webm",
            etag: '"r0:C"',
            error: "",
            aborted: false,
          });
        }
        return preDeleteGet.promise;
      },
      async pronunciationRecordingDelete() {
        return { ok: true, status: 204, etag: '"r1:none"', error: "", aborted: false };
      },
    },
    storage,
    urlApi: createFakeUrlApi(),
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });

  await ctrl.openCard(makeCard("95"));
  const staleRestore = ctrl.restoreRecording("95");
  await ctrl.deleteRecording();
  assert.equal(ctrl.getSnapshot().recordingStatus, "none");

  preDeleteGet.resolve({
    ok: true,
    status: 200,
    blob: makeBlob("C"),
    mediaType: "audio/webm",
    etag: '"r0:C"',
    error: "",
    aborted: false,
  });
  await staleRestore;
  assert.equal(ctrl.getSnapshot().recordingStatus, "none");
  assert.equal(ctrl.getSnapshot().recordingUrl, "");

  // #156 Finding 2: stale cleanup GET early return still reschedules when another withdrawal remains pending
  const cleanupGetGate = deferred();
  const timers2 = createFakeTimers();
  const storage2 = createMemoryStorage();
  const ctrl2 = new PronunciationController({
    api: {
      pronunciationRecordingGet() {
        return cleanupGetGate.promise;
      },
      async pronunciationRecordingDelete() {
        return { ok: true, status: 204, etag: '"r1:none"', error: "", aborted: false };
      },
    },
    storage: storage2,
    urlApi: createFakeUrlApi(),
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    setTimeout: timers2.setTimeout,
    clearTimeout: timers2.clearTimeout,
  });

  // Seed two withdrawals on card 96
  storage2.setItem(
    "techcards.pronunciation.v1:96",
    JSON.stringify({
      epoch: 1,
      withdrawals: [
        { id: "w1", blobHash: "h1", baseEtag: '"r0:none"', createdAt: Date.now() },
        { id: "w2", blobHash: "h2", baseEtag: '"r0:none"', createdAt: Date.now() },
      ],
      tombstones: [],
    })
  );
  const open96 = ctrl2.openCard(makeCard("96"), { autoRestore: false });
  await open96;
  // Resolve cleanup GET with 404 -> must reschedule timer because withdrawals remain pending!
  cleanupGetGate.resolve({ ok: false, status: 404, blob: null, etag: '"r0:none"', error: "", aborted: false });
  await flushMicrotasks();
  assert.ok(timers2.activeCount >= 1);
});

test("#159 Finding 1: block recording while initial restore is pending/failed, require If-Match, and ignore delayed restore after 201", async () => {
  const media = createFakeMediaHarness();
  const initialGetGate = deferred();
  const retryGetGate = deferred();
  const delayedRefreshGate = deferred();
  let getIdx = 0;
  const uploadIfMatches = [];

  const api = {
    pronunciationRecordingGet() {
      getIdx += 1;
      if (getIdx === 1) return initialGetGate.promise;
      if (getIdx === 2) return retryGetGate.promise;
      return delayedRefreshGate.promise;
    },
    async pronunciationRecordingUpload(_id, _blob, opts) {
      uploadIfMatches.push(opts.ifMatch || "");
      return { ok: true, status: 201, data: {}, etag: '"r0:new"', error: "", aborted: false };
    },
  };

  const ctrl = new PronunciationController({
    api,
    storage: createMemoryStorage(),
    urlApi: createFakeUrlApi(),
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
  });

  ctrl.setConsent(true);
  const openP = ctrl.openCard(makeCard("101"));

  // While initial restore GET is pending, recording must be blocked
  assert.equal(ctrl.getSnapshot().canRecord, false);
  await ctrl.startRecording();
  assert.equal(ctrl.getSnapshot().captureState, "idle");
  assert.equal(media.recorders.length, 0);
  assert.equal(uploadIfMatches.length, 0);

  // If initial restore fails with 503 (unknown server state), recording remains blocked
  initialGetGate.resolve({ ok: false, status: 503, blob: null, etag: "", error: "503", aborted: false });
  await openP;
  assert.equal(ctrl.getSnapshot().recordingStatus, "error");
  assert.equal(ctrl.getSnapshot().canRecord, false);
  await ctrl.startRecording();
  assert.equal(ctrl.getSnapshot().captureState, "idle");
  assert.equal(media.recorders.length, 0);

  // Retry restore succeeds with 404 + ETag -> recording is now allowed with known If-Match
  const retryP = ctrl.restoreRecording("101");
  retryGetGate.resolve({ ok: false, status: 404, blob: null, etag: '"r0:none"', error: "", aborted: false });
  await retryP;
  assert.equal(ctrl.getSnapshot().canRecord, true);

  // Start a slow refresh GET, then record & upload -> POST sends If-Match and wins with 201
  const delayedRefresh = ctrl.restoreRecording("101");
  await ctrl.startRecording();
  media.recorders[0].emitData("new-take");
  ctrl.stopRecording();
  await flushMicrotasks();

  assert.deepEqual(uploadIfMatches, ['"r0:none"']);
  assert.equal(ctrl.getSnapshot().recordingStatus, "saved");
  assert.equal(ctrl.getSnapshot().displayedEtag, '"r0:new"');

  // Delayed refresh GET resolves late with an old take -> MUST NOT overwrite newly saved take!
  delayedRefreshGate.resolve({
    ok: true,
    status: 200,
    blob: makeBlob("old-take"),
    mediaType: "audio/webm",
    etag: '"r0:old"',
    error: "",
    aborted: false,
  });
  await delayedRefresh;
  assert.equal(ctrl.getSnapshot().recordingStatus, "saved");
  assert.equal(ctrl.getSnapshot().displayedEtag, '"r0:new"');
});

test("#159 Finding 2: withdrawing consent in Demo mode aborts real upload, writes cleanup marker, and never exposes late 201", async () => {
  const media = createFakeMediaHarness();
  const timers = createFakeTimers();
  const storage = createMemoryStorage();
  const uploadGate = deferred();
  let uploadAborted = false;
  const deleteCalls = [];
  let serverClip = null;

  const api = {
    async pronunciationRecordingGet() {
      if (!serverClip) {
        return { ok: false, status: 404, blob: null, etag: '"r0:none"', error: "", aborted: false };
      }
      return {
        ok: true,
        status: 200,
        blob: serverClip.blob,
        mediaType: "audio/webm",
        etag: serverClip.etag,
        error: "",
        aborted: false,
      };
    },
    async pronunciationRecordingUpload(_id, _blob, { signal }) {
      signal.addEventListener("abort", () => {
        uploadAborted = true;
      });
      return uploadGate.promise;
    },
    async pronunciationRecordingDelete(_id, opts) {
      deleteCalls.push(opts.ifMatch || "");
      serverClip = null;
      return { ok: true, status: 204, etag: '"r1:none"', error: "", aborted: false };
    },
  };

  const ctrl = new PronunciationController({
    api,
    storage,
    urlApi: createFakeUrlApi(),
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });

  await ctrl.openCard(makeCard("102"));
  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitData("withdrawn-in-demo");
  ctrl.stopRecording();
  await flushMicrotasks();

  // Switch to Demo mode while real upload is in flight, then withdraw consent
  ctrl.setDemoMode(true);
  await ctrl.openCard(makeCard("102"));
  ctrl.setConsent(false);
  await flushMicrotasks();

  assert.equal(uploadAborted, true);
  assert.equal(ctrl.storage.hasPendingWithdrawals("102"), true);

  // Late 201 arrives despite abort -> must tombstone & DELETE, never expose as saved!
  serverClip = { blob: makeBlob("withdrawn-in-demo"), etag: '"r0:late"' };
  uploadGate.resolve({ ok: true, status: 201, data: {}, etag: '"r0:late"', error: "", aborted: false });
  await flushMicrotasks();

  assert.deepEqual(deleteCalls, ['"r0:late"']);

  // Returning to real mode must NOT expose the withdrawn take
  ctrl.setDemoMode(false);
  await ctrl.openCard(makeCard("102"));
  await flushMicrotasks();
  assert.notEqual(ctrl.getSnapshot().recordingStatus, "saved");
  assert.equal(ctrl.getSnapshot().recordingUrl, "");
});

test("#159 Finding 3: withdrawing consent during definitive 412 reconciliation never deletes another tab's byte-identical take", async () => {
  const media = createFakeMediaHarness();
  const storage = createMemoryStorage();
  const reconcileGetGate = deferred();
  const deleteCalls = [];
  let getIdx = 0;

  const api = {
    pronunciationRecordingGet() {
      getIdx += 1;
      if (getIdx === 1) {
        return Promise.resolve({
          ok: false,
          status: 404,
          blob: null,
          etag: '"r0:none"',
          error: "",
          aborted: false,
        });
      }
      return reconcileGetGate.promise;
    },
    async pronunciationRecordingUpload() {
      return {
        ok: false,
        status: 412,
        data: { detail: "Precondition failed" },
        etag: '"r0:tabB"',
        error: "412",
        aborted: false,
      };
    },
    async pronunciationRecordingDelete(_id, opts) {
      deleteCalls.push(opts.ifMatch || "");
      return { ok: true, status: 204, etag: '"r1:none"', error: "", aborted: false };
    },
  };

  const ctrl = new PronunciationController({
    api,
    storage,
    urlApi: createFakeUrlApi(),
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
  });

  await ctrl.openCard(makeCard("103"));
  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitData("same-bytes-as-tab-B");
  ctrl.stopRecording();
  await flushMicrotasks();

  // POST got definitive 412 and reconciliation GET is pending; withdraw consent now
  ctrl.setConsent(false);
  assert.equal(ctrl.storage.hasPendingWithdrawals("103"), false);

  // Reconciliation GET resolves with Tab B's byte-identical consented take
  reconcileGetGate.resolve({
    ok: true,
    status: 200,
    blob: makeBlob("same-bytes-as-tab-B"),
    mediaType: "audio/webm",
    etag: '"r0:tabB"',
    error: "",
    aborted: false,
  });
  await flushMicrotasks();

  assert.equal(deleteCalls.length, 0);
  assert.equal(ctrl.getSnapshot().recordingStatus, "saved");
  assert.equal(ctrl.getSnapshot().displayedEtag, '"r0:tabB"');
});

test("#159 Finding 4: 404 refresh clears lastKnownGoodClip so subsequent 503 upload failure cannot resurrect deleted/evicted audio", async () => {
  const media = createFakeMediaHarness();
  let getIdx = 0;

  const api = {
    async pronunciationRecordingGet() {
      getIdx += 1;
      if (getIdx === 1) {
        return {
          ok: true,
          status: 200,
          blob: makeBlob("evicted-A"),
          mediaType: "audio/webm",
          etag: '"r0:A"',
          error: "",
          aborted: false,
        };
      }
      return { ok: false, status: 404, blob: null, etag: '"r1:none"', error: "", aborted: false };
    },
    async pronunciationRecordingUpload() {
      return { ok: false, status: 503, data: null, etag: "", error: "Unavailable (503)", aborted: false };
    },
  };

  const ctrl = new PronunciationController({
    api,
    storage: createMemoryStorage(),
    urlApi: createFakeUrlApi(),
    mediaDevices: media.mediaDevices,
    MediaRecorderCtor: media.MediaRecorderCtor,
  });

  await ctrl.openCard(makeCard("104"));
  assert.equal(ctrl.getSnapshot().recordingStatus, "saved");
  assert.equal(ctrl.getSnapshot().displayedEtag, '"r0:A"');

  // Refresh receives 404 (A deleted or evicted)
  await ctrl.handlePageShow();
  assert.equal(ctrl.getSnapshot().recordingStatus, "none");
  assert.equal(ctrl.getSnapshot().recordingUrl, "");

  // Next upload fails with 503 -> must NOT resurrect A!
  ctrl.setConsent(true);
  await ctrl.startRecording();
  media.recorders[0].emitData("failed-B");
  ctrl.stopRecording();
  await flushMicrotasks();

  assert.equal(ctrl.getSnapshot().recordingStatus, "none");
  assert.equal(ctrl.getSnapshot().recordingUrl, "");
  assert.equal(ctrl.getSnapshot().displayedEtag, "");
  assert.match(ctrl.getSnapshot().recordingError, /503/);
});

test("#159 Finding 5: typing a transcript notifies snapshot to enable Compare and clearing it disables Compare", async () => {
  const snapshots = [];

  const ctrl = new PronunciationController({
    api: {
      async pronunciationRecordingGet() {
        return { ok: false, status: 404, blob: null, etag: '"r0:none"', error: "", aborted: false };
      },
    },
    storage: createMemoryStorage(),
    urlApi: createFakeUrlApi(),
    onChange: (snap) => {
      snapshots.push(snap);
    },
  });

  await ctrl.openCard(makeCard("105"));
  assert.equal(ctrl.getSnapshot().recordingStatus, "none");
  assert.equal(ctrl.getSnapshot().fallbackMode, false);
  assert.equal(ctrl.getSnapshot().canCompare, false);

  snapshots.length = 0;

  // Whitespace-only does not enable Compare or notify
  ctrl.setSpokenTranscript("   ");
  assert.equal(ctrl.getSnapshot().canCompare, false);
  assert.equal(snapshots.length, 0);

  // Typing non-empty transcript flips canCompare false -> true and notifies once
  ctrl.setSpokenTranscript("D");
  assert.equal(ctrl.getSnapshot().canCompare, true);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].canCompare, true);
  assert.equal(snapshots[0].spokenTranscript, "D");

  // Further keystrokes while canCompare stays true do NOT trigger redundant full re-renders
  ctrl.setSpokenTranscript("Deploy");
  assert.equal(ctrl.getSnapshot().canCompare, true);
  assert.equal(ctrl.getSnapshot().spokenTranscript, "Deploy");
  assert.equal(snapshots.length, 1);

  // Clearing transcript flips canCompare true -> false and notifies once
  ctrl.setSpokenTranscript("");
  assert.equal(ctrl.getSnapshot().canCompare, false);
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots[1].canCompare, false);
});
