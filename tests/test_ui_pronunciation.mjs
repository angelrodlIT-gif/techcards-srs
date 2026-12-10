import assert from "node:assert/strict";
import test from "node:test";

import { parseJsonPreservingIds, serializeJsonWithRawIds } from "../app/static/ui/api.js";
import {
  buildDemoPronunciationCompare,
  classifyMicrophoneError,
  createInitialPronunciationState,
  createPronunciationController,
  formatAudioBytes,
  isPronunciationEligibleKind,
  normalizeRecordingMimeType,
  pickSupportedRecordingMimeType,
  recordingStatusLabel,
} from "../app/static/ui/pronunciation.js";

test("isPronunciationEligibleKind matches backend eligible formats", () => {
  for (const kind of ["pronunciation", "vocabulary", "sentence", "interview_phrase", "listening"]) {
    assert.equal(isPronunciationEligibleKind(kind), true);
  }
  for (const kind of ["behavioral", "cloze", "es_en", "", null, undefined]) {
    assert.equal(isPronunciationEligibleKind(kind), false);
  }
});

test("normalizeRecordingMimeType strips codecs and rejects unsupported formats", () => {
  assert.equal(normalizeRecordingMimeType("audio/webm;codecs=opus"), "audio/webm");
  assert.equal(normalizeRecordingMimeType("AUDIO/OGG; codecs=opus"), "audio/ogg");
  assert.equal(normalizeRecordingMimeType("audio/mp4"), "audio/mp4");
  assert.equal(normalizeRecordingMimeType("audio/x-wav"), "audio/x-wav");
  assert.equal(normalizeRecordingMimeType("video/webm"), "");
  assert.equal(normalizeRecordingMimeType(""), "");
});

test("pickSupportedRecordingMimeType selects first supported backend-compatible format", () => {
  const fakeRecorder = {
    isTypeSupported(type) {
      return type === "audio/ogg;codecs=opus" || type === "audio/mp4";
    },
  };
  assert.equal(pickSupportedRecordingMimeType(fakeRecorder), "audio/ogg;codecs=opus");
  assert.equal(pickSupportedRecordingMimeType(null), "");
});

test("classifyMicrophoneError returns actionable fallback guidance", () => {
  assert.match(classifyMicrophoneError({ name: "NotAllowedError" }), /denegado|bloqueado/i);
  assert.match(classifyMicrophoneError({ name: "NotFoundError" }), /micrófono/i);
  assert.match(classifyMicrophoneError({ name: "UnsupportedRecorderError" }), /navegador/i);
});

test("buildDemoPronunciationCompare requires recording or transcript when mic is available", () => {
  const res = buildDemoPronunciationCompare({
    card: { card_id: "1008", deck_id: "101", kind: "pronunciation" },
    referenceText: "Deploy the service",
    hasRecording: false,
    microphoneAvailable: true,
    spokenTranscript: "",
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 409);
});

test("buildDemoPronunciationCompare supports mic-denied fallback without inventing scores", () => {
  const res = buildDemoPronunciationCompare({
    card: { card_id: "9007199254740993123", deck_id: "101", kind: "pronunciation" },
    referenceText: "Deploy the service cleanly",
    explanation: "Stress 'deploy' and 'cleanly'.",
    hasRecording: false,
    microphoneAvailable: false,
    spokenTranscript: "Deploy the cluster",
    learnerNotes: "Pause before cleanly.",
  });
  assert.equal(res.ok, true);
  assert.equal(res.data.recording_status, "microphone_denied_fallback");
  assert.deepEqual(res.data.matched_terms, ["deploy", "the"]);
  assert.deepEqual(res.data.missing_terms, ["service", "cleanly"]);
  assert.deepEqual(res.data.extra_terms, ["cluster"]);
  assert.equal("score" in res.data, false);
  assert.equal(res.data.pronunciation_notes.includes("Stress 'deploy' and 'cleanly'."), true);
  assert.equal(res.data.pronunciation_notes.includes("Pause before cleanly."), true);
});

test("createInitialPronunciationState and format helpers return clean defaults", () => {
  const st = createInitialPronunciationState({ expanded: true });
  assert.equal(st.expanded, true);
  assert.equal(st.consentGranted, false);
  assert.equal(st.microphoneAvailable, true);
  assert.equal(st.recordingState, "idle");
  assert.equal(formatAudioBytes(512), "512 B");
  assert.equal(formatAudioBytes(2048), "2.0 KiB");
  assert.match(recordingStatusLabel("microphone_denied_fallback"), /sin micrófono/i);
});

test("api.js preserves 64-bit card_id on pronunciation compare responses", () => {
  const parsed = parseJsonPreservingIds(
    '{"card_id":9007199254740993123,"deck_id":9007199254740993124,"has_recording":true}'
  );
  assert.equal(parsed.card_id, "9007199254740993123");
  assert.equal(parsed.deck_id, "9007199254740993124");
  const serialized = serializeJsonWithRawIds({
    microphone_available: false,
    spoken_transcript: "Deploy",
    learner_notes: null,
  });
  assert.equal(
    serialized,
    '{"microphone_available":false,"spoken_transcript":"Deploy","learner_notes":null}'
  );
});

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeStream() {
  const track = {
    stopped: false,
    stop() {
      this.stopped = true;
    },
  };
  return {
    track,
    getTracks() {
      return [track];
    },
  };
}

function createControllerHarness({ cardId = "42", kind = "pronunciation", expanded = true } = {}) {
  const state = {
    demoMode: false,
    demoData: null,
    study: {
      loading: false,
      card: { card_id: cardId, deck_id: "1", kind },
      reveal: null,
      pronunciation: createInitialPronunciationState({ expanded }),
    },
  };

  let studySeq = 1;
  let dataModeEpoch = 1;
  let pronSeq = 1;
  let renderCount = 0;
  let urlSeq = 0;
  const createdUrls = [];
  const revokedUrls = [];
  const toasts = [];
  const recorderInstances = [];

  class FakeMediaRecorder {
    static isTypeSupported(type) {
      return type === "audio/webm";
    }
    constructor(stream, options = {}) {
      this.stream = stream;
      this.mimeType = options.mimeType || "audio/webm";
      this.state = "inactive";
      this.ondataavailable = null;
      this.onerror = null;
      this.onstop = null;
      this.started = false;
      this.stopped = false;
      recorderInstances.push(this);
    }
    start() {
      this.started = true;
      this.state = "recording";
    }
    stop() {
      this.stopped = true;
      this.state = "inactive";
      if (this.onstop) {
        this.onstop();
      }
    }
    emitChunk(bytes = "audio-bytes", type = "audio/webm") {
      if (this.ondataavailable) {
        this.ondataavailable({ data: new Blob([bytes], { type }) });
      }
    }
  }

  let getUserMediaImpl = async () => createFakeStream();
  const api = {
    pronunciationAudio: async () => ({ ok: false, status: 503, blob: null, error: "disabled" }),
    uploadPronunciationRecording: async (_cardId, blob, mediaType) => ({
      ok: true,
      status: 201,
      data: { media_type: mediaType, size_bytes: blob.size, expires_in_seconds: 3600 },
      error: "",
    }),
    getPronunciationRecording: async () => ({ ok: false, status: 404, blob: null, error: "Not found" }),
    deletePronunciationRecording: async () => ({ ok: true, status: 204, data: null, error: "" }),
    comparePronunciation: async () => ({
      ok: true,
      status: 200,
      data: { recording_status: "recorded", matched_terms: ["deploy"], missing_terms: [], extra_terms: [] },
      error: "",
    }),
  };

  const controller = createPronunciationController({
    getState: () => state,
    getStudySeq: () => studySeq,
    getDataModeEpoch: () => dataModeEpoch,
    getPronunciationSeq: () => pronSeq,
    bumpPronunciationSeq: () => {
      pronSeq += 1;
      return pronSeq;
    },
    api,
    toast: {
      show(msg, opts) {
        toasts.push({ msg, opts });
      },
    },
    render: () => {
      renderCount += 1;
    },
    getMediaDevices: () => ({
      getUserMedia: (...args) => getUserMediaImpl(...args),
    }),
    getMediaRecorderCtor: () => FakeMediaRecorder,
    urlApi: {
      createObjectURL() {
        urlSeq += 1;
        const url = `blob:test-${urlSeq}`;
        createdUrls.push(url);
        return url;
      },
      revokeObjectURL(url) {
        revokedUrls.push(url);
      },
    },
  });

  return {
    state,
    api,
    controller,
    recorderInstances,
    createdUrls,
    revokedUrls,
    toasts,
    getRenderCount: () => renderCount,
    setGetUserMedia: (fn) => {
      getUserMediaImpl = fn;
    },
    bumpStudySeq: () => {
      studySeq += 1;
    },
  };
}

test("Finding 1a: stale getUserMedia after switching to fallback stops tracks and never records", async () => {
  const h = createControllerHarness();
  const deferred = createDeferred();
  h.setGetUserMedia(() => deferred.promise);

  h.controller.setPronunciationConsent(true);
  const startPromise = h.controller.startPronunciationRecording();
  assert.equal(h.state.study.pronunciation.recordingState, "requesting_mic");

  h.controller.setPronunciationMicrophoneMode(false);
  assert.equal(h.state.study.pronunciation.microphoneAvailable, false);
  assert.equal(h.state.study.pronunciation.recordingState, "idle");

  const stream = createFakeStream();
  deferred.resolve(stream);
  await startPromise;

  assert.equal(stream.track.stopped, true);
  assert.equal(h.recorderInstances.length, 0);
  assert.equal(h.state.study.pronunciation.recordingState, "idle");
  assert.equal(h.state.study.pronunciation.microphoneAvailable, false);
});

test("Finding 1b: stale getUserMedia after revoking and re-granting consent stops tracks and never records", async () => {
  const h = createControllerHarness();
  const deferred = createDeferred();
  h.setGetUserMedia(() => deferred.promise);

  h.controller.setPronunciationConsent(true);
  const startPromise = h.controller.startPronunciationRecording();
  assert.equal(h.state.study.pronunciation.recordingState, "requesting_mic");

  h.controller.setPronunciationConsent(false);
  h.controller.setPronunciationConsent(true);
  assert.equal(h.state.study.pronunciation.consentGranted, true);

  const stream = createFakeStream();
  deferred.resolve(stream);
  await startPromise;

  assert.equal(stream.track.stopped, true);
  assert.equal(h.recorderInstances.length, 0);
  assert.equal(h.state.study.pronunciation.recordingState, "idle");
});

test("Finding 1c: stale getUserMedia rejection after consent revoke does not force fallback mode", async () => {
  const h = createControllerHarness();
  const deferred = createDeferred();
  h.setGetUserMedia(() => deferred.promise);

  h.controller.setPronunciationConsent(true);
  const startPromise = h.controller.startPronunciationRecording();
  h.controller.setPronunciationConsent(false);
  h.controller.setPronunciationConsent(true);

  deferred.reject({ name: "NotAllowedError" });
  await startPromise;

  assert.equal(h.state.study.pronunciation.microphoneAvailable, true);
  assert.equal(h.state.study.pronunciation.recordingError, "");
  assert.equal(h.state.study.pronunciation.recordingState, "idle");
});

test("Finding 2: collapsing the panel stops active recording and cancels pending mic request", async () => {
  const h = createControllerHarness({ expanded: true });
  const stream = createFakeStream();
  h.setGetUserMedia(async () => stream);

  let uploadCalled = false;
  h.api.uploadPronunciationRecording = async () => {
    uploadCalled = true;
    return { ok: true, status: 201, data: {}, error: "" };
  };

  h.controller.setPronunciationConsent(true);
  await h.controller.startPronunciationRecording();
  assert.equal(h.state.study.pronunciation.recordingState, "recording");
  assert.equal(h.recorderInstances.length, 1);

  h.recorderInstances[0].emitChunk("partial-audio");
  h.controller.togglePronunciationPanel();

  assert.equal(h.state.study.pronunciation.expanded, false);
  assert.equal(h.state.study.pronunciation.recordingState, "idle");
  assert.equal(h.recorderInstances[0].stopped, true);
  assert.equal(stream.track.stopped, true);
  assert.equal(uploadCalled, false);

  // Expand again and collapse while getUserMedia is still pending
  h.controller.togglePronunciationPanel();
  const pendingMic = createDeferred();
  h.setGetUserMedia(() => pendingMic.promise);
  const pendingStart = h.controller.startPronunciationRecording();
  assert.equal(h.state.study.pronunciation.recordingState, "requesting_mic");

  h.controller.togglePronunciationPanel();
  assert.equal(h.state.study.pronunciation.expanded, false);
  assert.equal(h.state.study.pronunciation.recordingState, "idle");

  const lateStream = createFakeStream();
  pendingMic.resolve(lateStream);
  await pendingStart;

  assert.equal(lateStream.track.stopped, true);
  assert.equal(h.recorderInstances.length, 1);
  assert.equal(h.state.study.pronunciation.recordingState, "idle");
});

test("Finding 3a: failed DELETE keeps server clip state for retry, and subsequent success clears it", async () => {
  const h = createControllerHarness();
  const p = h.state.study.pronunciation;
  p.recordingUrl = "blob:saved-1";
  p.recordingMeta = {
    media_type: "audio/webm",
    size_bytes: 256,
    expires_in_seconds: 3600,
    uploaded: true,
  };
  p.hasServerRecording = true;
  p.recordingState = "recorded";

  h.api.deletePronunciationRecording = async () => ({
    ok: false,
    status: 500,
    data: null,
    error: "Error 500 al borrar",
  });

  await h.controller.deletePronunciationRecording();

  assert.equal(p.deletingRecording, false);
  assert.equal(p.recordingUrl, "blob:saved-1");
  assert.equal(p.hasServerRecording, true);
  assert.equal(p.recordingMeta?.uploaded, true);
  assert.equal(p.recordingState, "recorded");
  assert.equal(p.recordingError, "Error 500 al borrar");
  assert.deepEqual(h.revokedUrls, []);

  // Retry succeeds
  h.api.deletePronunciationRecording = async () => ({
    ok: true,
    status: 204,
    data: null,
    error: "",
  });

  await h.controller.deletePronunciationRecording();

  assert.equal(p.recordingUrl, "");
  assert.equal(p.recordingMeta, null);
  assert.equal(p.hasServerRecording, false);
  assert.equal(p.recordingState, "idle");
  assert.equal(p.recordingError, "");
  assert.deepEqual(h.revokedUrls, ["blob:saved-1"]);
});

test("Finding 3b: restorePronunciationRecording restores saved clip, handles 404, and ignores stale cards", async () => {
  const h = createControllerHarness({ cardId: "100" });
  const clipBlob = new Blob(["voice-clip"], { type: "audio/webm" });
  h.api.getPronunciationRecording = async () => ({
    ok: true,
    status: 200,
    blob: clipBlob,
    error: "",
  });

  await h.controller.restorePronunciationRecording(h.state.study, "100");
  assert.equal(h.state.study.pronunciation.hasServerRecording, true);
  assert.equal(h.state.study.pronunciation.recordingState, "recorded");
  assert.equal(h.state.study.pronunciation.recordingMeta?.uploaded, true);
  assert.equal(h.state.study.pronunciation.recordingUrl, "blob:test-1");

  // 404 on a fresh card leaves state idle with no error
  h.controller.clearStudyPronunciation({ expanded: true });
  h.state.study.card = { card_id: "101", deck_id: "1", kind: "pronunciation" };
  h.api.getPronunciationRecording = async () => ({
    ok: false,
    status: 404,
    blob: null,
    error: "Not found",
  });
  await h.controller.restorePronunciationRecording(h.state.study, "101");
  assert.equal(h.state.study.pronunciation.hasServerRecording, false);
  assert.equal(h.state.study.pronunciation.recordingState, "idle");
  assert.equal(h.state.study.pronunciation.recordingError, "");

  // Stale response for card 101 must not leak onto card 102
  const deferredGet = createDeferred();
  h.api.getPronunciationRecording = () => deferredGet.promise;
  const restorePromise = h.controller.restorePronunciationRecording(h.state.study, "101");

  h.bumpStudySeq();
  h.controller.clearStudyPronunciation({ expanded: true });
  h.state.study.card = { card_id: "102", deck_id: "1", kind: "pronunciation" };

  deferredGet.resolve({ ok: true, status: 200, blob: clipBlob, error: "" });
  await restorePromise;

  assert.equal(h.state.study.pronunciation.hasServerRecording, false);
  assert.equal(h.state.study.pronunciation.recordingUrl, "");
  assert.equal(h.state.study.pronunciation.recordingState, "idle");
  assert.equal(h.createdUrls.length, 1);
});

test("Finding 4: delayed comparison for take A cannot attach feedback to replacement take B or fallback mode", async () => {
  const h = createControllerHarness();
  const p = h.state.study.pronunciation;
  p.consentGranted = true;
  p.recordingUrl = "blob:take-a";
  p.hasServerRecording = true;
  p.recordingMeta = { media_type: "audio/webm", size_bytes: 120, expires_in_seconds: 3600, uploaded: true };
  p.recordingState = "recorded";

  const compareTakeA = createDeferred();
  h.api.comparePronunciation = () => compareTakeA.promise;

  const comparePromise = h.controller.comparePronunciation();
  assert.equal(p.comparing, true);

  // User starts and finishes replacement recording (take B) while take A's comparison is in flight
  const streamB = createFakeStream();
  h.setGetUserMedia(async () => streamB);
  await h.controller.startPronunciationRecording();
  assert.equal(p.comparing, false);

  const recorderB = h.recorderInstances[0];
  recorderB.emitChunk("take-b-audio");
  h.controller.stopPronunciationRecording();
  // Allow async upload in onstop to complete
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(p.recordingState, "recorded");
  assert.equal(p.compareResult, null);

  // Now take A's stale comparison resolves
  compareTakeA.resolve({
    ok: true,
    status: 200,
    data: { recording_status: "recorded", matched_terms: ["stale-take-a"], missing_terms: [], extra_terms: [] },
    error: "",
  });
  await comparePromise;

  assert.equal(p.compareResult, null);
  assert.equal(p.compareError, "");
  assert.equal(p.comparing, false);

  // Switching to fallback while a comparison is in flight also invalidates the stale comparison
  const compareBeforeFallback = createDeferred();
  h.api.comparePronunciation = () => compareBeforeFallback.promise;
  const fallbackComparePromise = h.controller.comparePronunciation();
  assert.equal(p.comparing, true);

  h.controller.setPronunciationMicrophoneMode(false);
  assert.equal(p.comparing, false);

  compareBeforeFallback.resolve({
    ok: true,
    status: 200,
    data: { recording_status: "recorded", matched_terms: ["stale-mic"], missing_terms: [], extra_terms: [] },
    error: "",
  });
  await fallbackComparePromise;

  assert.equal(p.compareResult, null);
  assert.equal(p.compareError, "");
});
