import test from "node:test";
import assert from "node:assert/strict";

import {
  MAX_RECORDING_BYTES,
  buildDemoPronunciationCompare,
  createInitialPronunciationState,
  createPronunciationController,
  getPronunciationUiFlags,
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

function makeFakeStream() {
  const tracks = [
    { stopped: false, stop() { this.stopped = true; } },
    { stopped: false, stop() { this.stopped = true; } },
  ];
  return {
    tracks,
    getTracks() {
      return tracks;
    },
  };
}

function createFakeRecorderFactory() {
  const instances = [];
  class FakeMediaRecorder {
    static isTypeSupported(mime) {
      return mime === "audio/webm;codecs=opus" || mime === "audio/webm";
    }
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
    emitChunk(bytes = new Uint8Array([1, 2, 3, 4])) {
      if (this.ondataavailable) {
        this.ondataavailable({ data: new Blob([bytes], { type: "audio/webm" }) });
      }
    }
    stop() {
      this.state = "inactive";
      if (this.onstop) this.onstop();
    }
  }
  return { FakeMediaRecorder, instances };
}

function createHarness(overrides = {}) {
  const study = { card: null, pronunciation: createInitialPronunciationState(null) };
  const revokedUrls = [];
  let urlCounter = 0;
  const toasts = [];
  let renderCount = 0;

  const defaultApi = {
    getPronunciationRecording: async () => ({ ok: false, status: 404, blob: null, error: "Not found" }),
    uploadPronunciationRecording: async (_id, blob, { mediaType }) => ({
      ok: true,
      status: 201,
      data: { card_id: "42", media_type: mediaType, size_bytes: blob.size, expires_in_seconds: 3600 },
      error: "",
    }),
    deletePronunciationRecording: async () => ({ ok: true, status: 204, data: null, error: "" }),
    comparePronunciation: async () => ({
      ok: true,
      status: 200,
      data: {
        card_id: "42",
        recording_status: "recorded",
        has_recording: true,
        matched_terms: ["deploy"],
        missing_terms: [],
        extra_terms: [],
        intelligibility_focus: "Listen for clear content words and natural phrase breaks.",
        pronunciation_notes: ["Stress the words that carry meaning."],
        workflow_steps: ["Listen", "Shadow", "Record or repeat aloud", "Compare and self-grade"],
        evaluation_disclaimer: "Term matching uses your transcript. Audio is for self-review.",
      },
      error: "",
    }),
    pronunciationAudio: async () => ({ ok: false, status: 503, blob: null, error: "Unavailable" }),
  };

  const api = { ...defaultApi, ...(overrides.api || {}) };
  const { FakeMediaRecorder, instances: recorderInstances } = createFakeRecorderFactory();
  const mediaDevices = overrides.mediaDevices ?? {
    getUserMedia: async () => makeFakeStream(),
  };

  const controller = createPronunciationController({
    getStudy: () => study,
    isDemoMode: () => Boolean(overrides.demoMode),
    getDemoCard: overrides.getDemoCard || (() => null),
    api,
    render: () => {
      renderCount += 1;
    },
    toast: { show: (msg, opts) => toasts.push({ msg, opts }) },
    getMediaDevices: () => mediaDevices,
    getMediaRecorderCtor: () =>
      "MediaRecorderCtor" in overrides ? overrides.MediaRecorderCtor : FakeMediaRecorder,
    createObjectURL: () => `blob:test-${++urlCounter}`,
    revokeObjectURL: (url) => revokedUrls.push(url),
  });

  const load = (card = { card_id: "42", deck_id: "1", kind: "pronunciation", front: "Repeat" }) => {
    study.card = card;
    controller.loadCard(card);
  };

  return {
    study,
    controller,
    api,
    revokedUrls,
    toasts,
    recorderInstances,
    getRenderCount: () => renderCount,
    load,
  };
}

test("eligibility matches backend pronunciation kinds", () => {
  for (const kind of ["pronunciation", "vocabulary", "sentence", "interview_phrase", "listening"]) {
    assert.equal(isPronunciationEligible({ card_id: "1", kind }), true);
  }
  for (const kind of ["cloze", "behavioral", "es_en"]) {
    assert.equal(isPronunciationEligible({ card_id: "1", kind }), false);
  }
});

test("revisit with take A saved: starting take B before restore GET resolves preserves take A when take B is canceled", async () => {
  const getDef = deferred();
  const micDef = deferred();
  const h = createHarness({
    api: { getPronunciationRecording: () => getDef.promise },
    mediaDevices: { getUserMedia: () => micDef.promise },
  });

  h.load();
  assert.equal(h.study.pronunciation.restoreState, "loading");

  // User gives consent and starts take B while restore GET is still in-flight
  h.controller.setRecordingConsent(true);
  const startPromise = h.controller.startRecording();
  assert.equal(h.study.pronunciation.captureState, "requesting_mic");

  // Restore GET for take A resolves while mic is pending
  getDef.resolve({
    ok: true,
    status: 200,
    blob: new Blob([new Uint8Array([9, 8, 7])], { type: "audio/webm" }),
    mediaType: "audio/webm",
    sizeBytes: 3,
    error: "",
  });
  await Promise.resolve();
  await Promise.resolve();

  // Take A MUST be preserved, not discarded!
  assert.equal(h.study.pronunciation.hasServerRecording, true);
  assert.equal(h.study.pronunciation.restoreState, "found");
  assert.ok(h.study.pronunciation.savedClipUrl);

  // User cancels take B (or mic fails); take A remains visible with Delete enabled
  h.controller.cancelCapture();
  const lateStream = makeFakeStream();
  micDef.resolve(lateStream);
  await startPromise;

  assert.equal(h.study.pronunciation.captureState, "idle");
  assert.equal(h.study.pronunciation.hasServerRecording, true);
  assert.ok(h.study.pronunciation.savedClipUrl);
  assert.equal(getPronunciationUiFlags(h.study.pronunciation).canDeleteSavedClip, true);
  assert.ok(lateStream.tracks.every((t) => t.stopped));
});

test("revisit with take A saved: restore GET resolving while actively recording take B preserves take A when take B fails upload", async () => {
  const getDef = deferred();
  const h = createHarness({
    api: {
      getPronunciationRecording: () => getDef.promise,
      uploadPronunciationRecording: async () => ({
        ok: false,
        status: 500,
        data: null,
        error: "Server error",
      }),
    },
  });

  h.load();
  h.controller.setRecordingConsent(true);
  await h.controller.startRecording();
  assert.equal(h.study.pronunciation.captureState, "recording");

  // Restore GET resolves while recording take B
  getDef.resolve({
    ok: true,
    status: 200,
    blob: new Blob([new Uint8Array([1, 2])], { type: "audio/webm" }),
    mediaType: "audio/webm",
    sizeBytes: 2,
    error: "",
  });
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(h.study.pronunciation.hasServerRecording, true);
  const takeAUrl = h.study.pronunciation.savedClipUrl;
  assert.ok(takeAUrl);

  // Finish take B -> upload fails -> take A must still be preserved with Delete enabled
  h.recorderInstances[0].emitChunk(new Uint8Array([5, 6, 7]));
  h.controller.stopRecording();
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(h.study.pronunciation.captureState, "idle");
  assert.equal(h.study.pronunciation.hasServerRecording, true);
  assert.equal(h.study.pronunciation.savedClipUrl, takeAUrl);
  assert.equal(getPronunciationUiFlags(h.study.pronunciation).canDeleteSavedClip, true);
});

test("transient GET failure on revisit exposes retry and delete recovery controls", async () => {
  let attempts = 0;
  const h = createHarness({
    api: {
      getPronunciationRecording: async () => {
        attempts += 1;
        if (attempts === 1) {
          return { ok: false, status: 503, blob: null, error: "Temporary failure" };
        }
        return {
          ok: true,
          status: 200,
          blob: new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }),
          mediaType: "audio/webm",
          sizeBytes: 3,
          error: "",
        };
      },
    },
  });

  h.load();
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(h.study.pronunciation.restoreState, "error");
  assert.match(h.study.pronunciation.restoreError, /Temporary failure/);
  const flags = getPronunciationUiFlags(h.study.pronunciation);
  assert.equal(flags.showRestoreRecovery, true);
  assert.equal(flags.canDeleteSavedClip, true);

  // Retry succeeds and recovers clip
  await h.controller.retryRestoreRecording();
  assert.equal(h.study.pronunciation.restoreState, "found");
  assert.equal(h.study.pronunciation.hasServerRecording, true);
  assert.ok(h.study.pronunciation.savedClipUrl);
});

test("transient GET failure on revisit allows direct server delete recovery", async () => {
  let deleteCalled = false;
  const h = createHarness({
    api: {
      getPronunciationRecording: async () => ({
        ok: false,
        status: 503,
        blob: null,
        error: "Temporary failure",
      }),
      deletePronunciationRecording: async () => {
        deleteCalled = true;
        return { ok: true, status: 204, data: null, error: "" };
      },
    },
  });

  h.load();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(h.study.pronunciation.restoreState, "error");
  assert.equal(getPronunciationUiFlags(h.study.pronunciation).canDeleteSavedClip, true);

  await h.controller.deleteRecording();
  assert.equal(deleteCalled, true);
  assert.equal(h.study.pronunciation.restoreState, "empty");
  assert.equal(h.study.pronunciation.restoreError, "");
  assert.equal(h.study.pronunciation.hasServerRecording, false);
});

test("DELETE failure preserves saved clip URL/metadata and keeps Delete available until DELETE succeeds", async () => {
  let deleteCalls = 0;
  const deleteDef = deferred();
  const h = createHarness({
    api: {
      getPronunciationRecording: async () => ({
        ok: true,
        status: 200,
        blob: new Blob([new Uint8Array([4, 5, 6])], { type: "audio/webm" }),
        mediaType: "audio/webm",
        sizeBytes: 3,
        error: "",
      }),
      deletePronunciationRecording: () => {
        deleteCalls += 1;
        if (deleteCalls === 1) return deleteDef.promise;
        return Promise.resolve({ ok: true, status: 204, data: null, error: "" });
      },
    },
  });

  h.load();
  await new Promise((r) => setTimeout(r, 0));
  const savedUrl = h.study.pronunciation.savedClipUrl;
  assert.ok(savedUrl);

  // Start DELETE: URL and metadata MUST NOT be cleared before DELETE completes
  const del1 = h.controller.deleteRecording();
  assert.equal(h.study.pronunciation.deleting, true);
  assert.equal(h.study.pronunciation.savedClipUrl, savedUrl);
  assert.equal(h.study.pronunciation.hasServerRecording, true);
  assert.deepEqual(h.study.pronunciation.savedClipMeta, { mediaType: "audio/webm", sizeBytes: 3 });

  // DELETE fails: clip state must remain intact and Delete button remains available
  deleteDef.resolve({ ok: false, status: 500, data: null, error: "Delete failed" });
  await del1;

  assert.equal(h.study.pronunciation.deleting, false);
  assert.equal(h.study.pronunciation.savedClipUrl, savedUrl);
  assert.equal(h.study.pronunciation.hasServerRecording, true);
  assert.equal(h.revokedUrls.length, 0);
  assert.equal(getPronunciationUiFlags(h.study.pronunciation).canDeleteSavedClip, true);

  // Retry DELETE succeeds: now clip state is cleared and URL revoked
  await h.controller.deleteRecording();
  assert.equal(h.study.pronunciation.hasServerRecording, false);
  assert.equal(h.study.pronunciation.savedClipUrl, "");
  assert.equal(h.study.pronunciation.savedClipMeta, null);
  assert.deepEqual(h.revokedUrls, [savedUrl]);
});

test("starting or stopping a replacement take invalidates in-flight compare request", async () => {
  const compareDef = deferred();
  const h = createHarness({
    api: {
      getPronunciationRecording: async () => ({
        ok: true,
        status: 200,
        blob: new Blob([new Uint8Array([1, 2])], { type: "audio/webm" }),
        mediaType: "audio/webm",
        sizeBytes: 2,
        error: "",
      }),
      comparePronunciation: () => compareDef.promise,
    },
  });

  h.load();
  await new Promise((r) => setTimeout(r, 0));

  // Kick off compare for take A
  const comparePromise = h.controller.comparePronunciation();
  assert.equal(h.study.pronunciation.compareLoading, true);

  // Start replacement take B -> invalidates in-flight compare
  h.controller.setRecordingConsent(true);
  await h.controller.startRecording();
  assert.equal(h.study.pronunciation.captureState, "recording");
  assert.equal(h.study.pronunciation.compareLoading, false);

  // Late response from take A's compare resolves -> MUST be ignored
  compareDef.resolve({
    ok: true,
    status: 200,
    data: { recording_status: "recorded", intelligibility_focus: "Stale take A feedback" },
    error: "",
  });
  await comparePromise;
  assert.equal(h.study.pronunciation.compareResult, null);

  // Stopping a replacement take also clears any prior compare result and invalidates compare
  h.study.pronunciation.compareResult = { recording_status: "recorded", intelligibility_focus: "Old" };
  h.recorderInstances[0].emitChunk(new Uint8Array([3, 4]));
  h.controller.stopRecording();
  assert.equal(h.study.pronunciation.compareResult, null);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(h.study.pronunciation.compareResult, null);
});

test("Compare is disabled while requesting_mic AND getUserMedia rejection invalidates in-flight compare before automatic fallback", async () => {
  const compareDef = deferred();
  const micDef = deferred();
  const h = createHarness({
    api: {
      getPronunciationRecording: async () => ({
        ok: true,
        status: 200,
        blob: new Blob([new Uint8Array([1, 2])], { type: "audio/webm" }),
        mediaType: "audio/webm",
        sizeBytes: 2,
        error: "",
      }),
      comparePronunciation: () => compareDef.promise,
    },
    mediaDevices: { getUserMedia: () => micDef.promise },
  });

  h.load();
  await new Promise((r) => setTimeout(r, 0));

  // Start compare in recorded mode
  const comparePromise = h.controller.comparePronunciation();
  assert.equal(h.study.pronunciation.compareLoading, true);

  // Request mic -> Compare is disabled while requesting_mic
  h.controller.setRecordingConsent(true);
  const startPromise = h.controller.startRecording();
  assert.equal(h.study.pronunciation.captureState, "requesting_mic");
  assert.equal(getPronunciationUiFlags(h.study.pronunciation).canCompare, false);

  // getUserMedia rejects -> automatic microphone-denied fallback
  micDef.reject(Object.assign(new Error("Denied"), { name: "NotAllowedError" }));
  await startPromise;

  assert.equal(h.study.pronunciation.mode, "fallback");
  assert.equal(h.study.pronunciation.microphoneAvailable, false);
  assert.equal(h.study.pronunciation.captureState, "idle");

  // Stale recorded-mode compare resolves AFTER automatic fallback -> MUST NOT render
  compareDef.resolve({
    ok: true,
    status: 200,
    data: { recording_status: "recorded", intelligibility_focus: "Stale recorded feedback" },
    error: "",
  });
  await comparePromise;
  assert.equal(h.study.pronunciation.compareResult, null);
});

test("manual fallback while getUserMedia() is pending invalidates pending capture session", async () => {
  const micDef = deferred();
  const h = createHarness({
    mediaDevices: { getUserMedia: () => micDef.promise },
  });

  h.load();
  h.controller.setRecordingConsent(true);
  const startPromise = h.controller.startRecording();
  assert.equal(h.study.pronunciation.captureState, "requesting_mic");

  // User clicks "Practicar sin micrófono" while browser permission prompt is open
  h.controller.enterFallbackMode();
  assert.equal(h.study.pronunciation.mode, "fallback");
  assert.equal(h.study.pronunciation.microphoneAvailable, false);
  assert.equal(h.study.pronunciation.captureState, "idle");

  // User later clicks "Allow" on the browser prompt
  const lateStream = makeFakeStream();
  micDef.resolve(lateStream);
  await startPromise;

  // Must NOT start recording or switch back to microphone mode; tracks must be stopped!
  assert.equal(h.study.pronunciation.mode, "fallback");
  assert.equal(h.study.pronunciation.captureState, "idle");
  assert.equal(h.recorderInstances.length, 0);
  assert.ok(lateStream.tracks.every((t) => t.stopped));
});

test("revoking recording consent while getUserMedia() is pending invalidates pending capture session", async () => {
  const micDef = deferred();
  const h = createHarness({
    mediaDevices: { getUserMedia: () => micDef.promise },
  });

  h.load();
  h.controller.setRecordingConsent(true);
  const startPromise = h.controller.startRecording();
  assert.equal(h.study.pronunciation.captureState, "requesting_mic");

  // User revokes recording consent while permission prompt is pending
  h.controller.setRecordingConsent(false);
  assert.equal(h.study.pronunciation.recordingConsent, false);
  assert.equal(h.study.pronunciation.captureState, "idle");

  // Browser permission later resolves -> must stop tracks immediately and NOT record
  const lateStream = makeFakeStream();
  micDef.resolve(lateStream);
  await startPromise;

  assert.equal(h.study.pronunciation.captureState, "idle");
  assert.equal(h.recorderInstances.length, 0);
  assert.ok(lateStream.tracks.every((t) => t.stopped));
});

test("collapsing panel while recording keeps active recording indicator and stop control visible", async () => {
  const h = createHarness();
  h.load();
  assert.equal(h.study.pronunciation.panelOpen, true);

  h.controller.setRecordingConsent(true);
  await h.controller.startRecording();
  assert.equal(h.study.pronunciation.captureState, "recording");

  // Collapse panel while recording
  h.controller.togglePanel();
  assert.equal(h.study.pronunciation.panelOpen, false);
  assert.equal(h.study.pronunciation.captureState, "recording");

  // UI flag MUST remain true so header renders active recording indicator + Stop button
  const flags = getPronunciationUiFlags(h.study.pronunciation);
  assert.equal(flags.showActiveCaptureStrip, true);
  assert.equal(flags.isCapturing, true);
});

test("uploading replacement take B supersedes an older in-flight restore GET and revokes take A URL", async () => {
  const getDef = deferred();
  const h = createHarness({
    api: { getPronunciationRecording: () => getDef.promise },
  });

  h.load();
  h.controller.setRecordingConsent(true);
  await h.controller.startRecording();

  // Finish take B upload BEFORE older restore GET resolves
  h.recorderInstances[0].emitChunk(new Uint8Array([10, 20, 30, 40]));
  h.controller.stopRecording();
  await new Promise((r) => setTimeout(r, 0));

  const takeBUrl = h.study.pronunciation.savedClipUrl;
  assert.ok(takeBUrl);
  assert.equal(h.study.pronunciation.savedClipMeta.sizeBytes, 4);

  // Older restore GET for take A resolves late -> MUST NOT overwrite take B
  getDef.resolve({
    ok: true,
    status: 200,
    blob: new Blob([new Uint8Array([1])], { type: "audio/webm" }),
    mediaType: "audio/webm",
    sizeBytes: 1,
    error: "",
  });
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(h.study.pronunciation.savedClipUrl, takeBUrl);
  assert.equal(h.study.pronunciation.savedClipMeta.sizeBytes, 4);
});

test("oversized recording (> 512 KB) is rejected client-side without losing saved clip A", async () => {
  let uploadCalled = false;
  const h = createHarness({
    api: {
      getPronunciationRecording: async () => ({
        ok: true,
        status: 200,
        blob: new Blob([new Uint8Array([7, 8])], { type: "audio/webm" }),
        mediaType: "audio/webm",
        sizeBytes: 2,
        error: "",
      }),
      uploadPronunciationRecording: async () => {
        uploadCalled = true;
        return { ok: true, status: 201, data: {}, error: "" };
      },
    },
  });

  h.load();
  await new Promise((r) => setTimeout(r, 0));
  const takeAUrl = h.study.pronunciation.savedClipUrl;

  h.controller.setRecordingConsent(true);
  await h.controller.startRecording();
  h.recorderInstances[0].emitChunk(new Uint8Array(MAX_RECORDING_BYTES + 1));
  h.controller.stopRecording();
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(uploadCalled, false);
  assert.equal(h.study.pronunciation.captureState, "idle");
  assert.match(h.study.pronunciation.captureError, /512 KB/);
  assert.equal(h.study.pronunciation.savedClipUrl, takeAUrl);
  assert.equal(h.study.pronunciation.hasServerRecording, true);
});

test("demo mode compare focuses on intelligibility with zero unsupported acoustic/percentage scores", () => {
  const result = buildDemoPronunciationCompare(
    { card_id: "1001", deck_id: "101", kind: "sentence", front: "Repeat" },
    { back: "Deploy the service safely", explanation: "Stress deploy and safely." },
    { microphone_available: false, spoken_transcript: "Deploy service", learner_notes: "Watch /dɪˈplɔɪ/" },
    false
  );
  assert.equal(result.recording_status, "microphone_denied_fallback");
  assert.deepEqual(result.matched_terms, ["deploy", "service"]);
  assert.deepEqual(result.missing_terms, ["the", "safely"]);
  assert.equal("score" in result, false);
  assert.equal("percentage" in result, false);
  assert.match(result.intelligibility_focus, /content words/i);
  assert.match(result.evaluation_disclaimer, /self-review/i);
});

test("clicking Delete while take B is uploading prevents a late upload 201 from resurrecting the deleted clip", async () => {
  const uploadDef = deferred();
  const deleteDef = deferred();
  const h = createHarness({
    api: {
      getPronunciationRecording: async () => ({
        ok: true,
        status: 200,
        blob: new Blob([new Uint8Array([1, 2])], { type: "audio/webm" }),
        mediaType: "audio/webm",
        sizeBytes: 2,
        error: "",
      }),
      uploadPronunciationRecording: () => uploadDef.promise,
      deletePronunciationRecording: () => deleteDef.promise,
    },
  });

  // Load card with take A already saved on server
  h.load();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(h.study.pronunciation.hasServerRecording, true);
  const takeAUrl = h.study.pronunciation.savedClipUrl;
  assert.ok(takeAUrl);

  // Record take B and stop -> upload B is now in-flight
  h.controller.setRecordingConsent(true);
  await h.controller.startRecording();
  h.recorderInstances[0].emitChunk(new Uint8Array([9, 9, 9, 9]));
  h.controller.stopRecording();
  assert.equal(h.study.pronunciation.captureState, "uploading");

  // Click Delete while B is still uploading; server deletes B and DELETE 204 returns first
  const deletePromise = h.controller.deleteRecording();
  deleteDef.resolve({ ok: true, status: 204, data: null, error: "" });
  await deletePromise;

  assert.equal(h.study.pronunciation.hasServerRecording, false);
  assert.equal(h.study.pronunciation.savedClipUrl, "");
  assert.equal(h.study.pronunciation.restoreState, "empty");

  // Late upload 201 for take B arrives AFTER delete completed -> MUST NOT resurrect take B
  uploadDef.resolve({
    ok: true,
    status: 201,
    data: { card_id: "42", media_type: "audio/webm", size_bytes: 4, expires_in_seconds: 3600 },
    error: "",
  });
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(h.study.pronunciation.hasServerRecording, false);
  assert.equal(h.study.pronunciation.savedClipUrl, "");
  assert.equal(h.study.pronunciation.savedClipMeta, null);
  assert.equal(h.study.pronunciation.restoreState, "empty");
  assert.equal(h.study.pronunciation.captureState, "idle");
});

test("returning via bfcache (pageshow after pagehide cleanup) restores pronunciation controls and reloads saved server clip", async () => {
  let getCalls = 0;
  const h = createHarness({
    api: {
      getPronunciationRecording: async () => {
        getCalls += 1;
        return {
          ok: true,
          status: 200,
          blob: new Blob([new Uint8Array([5, 6, 7])], { type: "audio/webm" }),
          mediaType: "audio/webm",
          sizeBytes: 3,
          error: "",
        };
      },
    },
  });

  h.load();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(getCalls, 1);
  assert.equal(h.study.pronunciation.eligible, true);
  assert.equal(h.study.pronunciation.hasServerRecording, true);
  const firstUrl = h.study.pronunciation.savedClipUrl;
  assert.ok(firstUrl);

  // Navigating away fires pagehide -> cleanup() revokes URL and resets pronunciation state
  h.controller.cleanup();
  assert.equal(h.study.pronunciation.eligible, false);
  assert.equal(h.study.pronunciation.savedClipUrl, "");
  assert.ok(h.revokedUrls.includes(firstUrl));

  // Returning via browser back-forward cache fires pageshow (persisted: true)
  h.controller.handlePageShow({ persisted: true });
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(getCalls, 2);
  assert.equal(h.study.pronunciation.eligible, true);
  assert.equal(h.study.pronunciation.cardId, "42");
  assert.equal(h.study.pronunciation.hasServerRecording, true);
  assert.ok(h.study.pronunciation.savedClipUrl);
  assert.notEqual(h.study.pronunciation.savedClipUrl, firstUrl);
  assert.equal(getPronunciationUiFlags(h.study.pronunciation).canCompare, true);
  assert.equal(getPronunciationUiFlags(h.study.pronunciation).canDeleteSavedClip, true);
});

