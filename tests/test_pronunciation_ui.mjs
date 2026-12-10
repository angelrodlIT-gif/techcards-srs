import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_RECORDING_BYTES,
  buildDemoComparison,
  createPronunciationController,
  isPronunciationEligible,
  normalizeMediaType,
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
    await Promise.resolve();
  }
}

function makeBlob(text = "audio-bytes", type = "audio/webm;codecs=opus") {
  return new Blob([text], { type });
}

function createFakeMediaEnv() {
  const streams = [];
  const recorders = [];
  let nextGetUserMedia = null;

  function createFakeStream() {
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
    return stream;
  }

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
      this.stopCalls = 0;
      recorders.push(this);
    }

    start() {
      this.state = "recording";
    }

    stop() {
      this.stopCalls += 1;
      this.state = "inactive";
      // Intentionally do NOT fire onstop synchronously; tests trigger emitStop() deterministically.
    }

    emitData(blob) {
      if (this.ondataavailable) this.ondataavailable({ data: blob });
    }

    emitStop() {
      if (this.onstop) this.onstop();
    }
  }

  const getUserMedia = async () => {
    if (nextGetUserMedia) {
      const fn = nextGetUserMedia;
      nextGetUserMedia = null;
      return fn(createFakeStream);
    }
    return createFakeStream();
  };

  return {
    streams,
    recorders,
    getUserMedia,
    MediaRecorderCtor: FakeMediaRecorder,
    setNextGetUserMedia(fn) {
      nextGetUserMedia = fn;
    },
  };
}

function createUrlTracker() {
  let seq = 0;
  const created = new Map();
  const revoked = [];
  return {
    created,
    revoked,
    createObjectURL(blob) {
      seq += 1;
      const url = `blob:test-${seq}`;
      created.set(url, blob);
      return url;
    },
    revokeObjectURL(url) {
      revoked.push(url);
    },
  };
}

function makeCard(overrides = {}) {
  return {
    card_id: "42",
    deck_id: "1",
    front: "Repeat: We isolated the failing deployment.",
    back: "We isolated the failing deployment.",
    kind: "pronunciation",
    explanation: "Stress isolated and deployment.",
    ...overrides,
  };
}

function makeCompareResponse(overrides = {}) {
  return {
    card_id: "42",
    deck_id: "1",
    kind: "pronunciation",
    reference_text: "We isolated the failing deployment.",
    card_explanation: "Stress isolated and deployment.",
    has_recording: true,
    recording_status: "recorded",
    matched_terms: ["we", "isolated"],
    missing_terms: ["the", "failing", "deployment"],
    extra_terms: [],
    intelligibility_focus: "Listen for clear content words and natural phrase breaks.",
    pronunciation_notes: ["Stress the words that carry meaning. Pause between clauses."],
    workflow_steps: ["Listen", "Shadow", "Record or repeat aloud", "Compare and self-grade"],
    evaluation_disclaimer: "Term matching uses your transcript. Audio is for self-review.",
    ...overrides,
  };
}

/* ==========================================================================
   Issue #22: Core Pronunciation & Shadowing Workflows
   ========================================================================== */

test("Issue #22: eligibility checks kinds and 1000-char reference limit", () => {
  for (const kind of ["pronunciation", "vocabulary", "sentence", "interview_phrase", "listening"]) {
    assert.equal(isPronunciationEligible({ card_id: "1", kind }), true);
  }
  for (const kind of ["behavioral", "cloze", "es_en"]) {
    assert.equal(isPronunciationEligible({ card_id: "1", kind }), false);
  }
  assert.equal(
    isPronunciationEligible({ card_id: "1", kind: "vocabulary" }, { back: "a".repeat(1001) }),
    false
  );
  assert.equal(
    isPronunciationEligible({ card_id: "1", kind: "vocabulary" }, { back: "a".repeat(1000) }),
    true
  );
  assert.equal(normalizeMediaType("audio/webm;codecs=opus"), "audio/webm");
  assert.equal(normalizeMediaType("audio/ogg; codecs=opus"), "audio/ogg");
  assert.equal(normalizeMediaType("application/octet-stream"), "audio/webm");
});

test("Issue #22: Listen, Record with explicit consent, Compare, and Delete lifecycle", async () => {
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const calls = [];

  const apiClient = {
    async pronunciationAudio(cardId) {
      calls.push(["audio", cardId]);
      return { ok: true, status: 200, blob: makeBlob("ref-mp3", "audio/mpeg"), error: "" };
    },
    async getPronunciationRecording(cardId) {
      calls.push(["get", cardId]);
      return { ok: false, status: 404, blob: null, mediaType: "", error: "Not found" };
    },
    async uploadPronunciationRecording(cardId, blob, opts) {
      calls.push(["post", cardId, opts.mediaType, blob.size]);
      return {
        ok: true,
        status: 201,
        data: { card_id: cardId, media_type: opts.mediaType, size_bytes: blob.size, expires_in_seconds: 3600 },
        error: "",
      };
    },
    async deletePronunciationRecording(cardId) {
      calls.push(["delete", cardId]);
      return { ok: true, status: 204, data: null, error: "" };
    },
    async comparePronunciation(cardId, payload) {
      calls.push(["compare", cardId, payload]);
      return { ok: true, status: 200, data: makeCompareResponse(), error: "" };
    },
  };

  const ctrl = createPronunciationController({
    apiClient,
    getUserMedia: media.getUserMedia,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(makeCard());
  await flushMicrotasks();

  // Listen opt-in
  await ctrl.loadReferenceAudio();
  assert.ok(ctrl.getSnapshot().refAudioUrl.startsWith("blob:test-"));

  // Cannot record without consent
  assert.equal(ctrl.getSnapshot().canRecord, false);
  await ctrl.startRecording();
  assert.equal(ctrl.getSnapshot().captureState, "idle");

  // Grant consent and record
  ctrl.setConsent(true);
  assert.equal(ctrl.getSnapshot().canRecord, true);
  await ctrl.startRecording();
  assert.equal(ctrl.getSnapshot().captureState, "recording");

  const rec = media.recorders[0];
  rec.emitData(makeBlob("take-1"));
  ctrl.stopAndSaveRecording();
  assert.equal(ctrl.getSnapshot().captureState, "stopping");
  rec.emitStop();
  await flushMicrotasks();

  const savedSnap = ctrl.getSnapshot();
  assert.equal(savedSnap.serverStatus, "saved");
  assert.equal(savedSnap.hasSavedClip, true);
  assert.ok(savedSnap.serverClipUrl.startsWith("blob:test-"));
  assert.equal(calls.some((c) => c[0] === "post" && c[2] === "audio/webm"), true);

  // Compare with transcript + notes
  ctrl.setSpokenTranscript("We isolated");
  ctrl.setLearnerNotes("Pause after deployment");
  await ctrl.compare();
  const cmpSnap = ctrl.getSnapshot();
  assert.equal(cmpSnap.compareResult.recording_status, "recorded");
  assert.deepEqual(cmpSnap.compareResult.matched_terms, ["we", "isolated"]);
  assert.equal("score" in cmpSnap.compareResult, false);

  // Delete saved clip
  const clipUrl = savedSnap.serverClipUrl;
  await ctrl.deleteRecording();
  assert.equal(ctrl.getSnapshot().serverStatus, "none");
  assert.equal(ctrl.getSnapshot().hasSavedClip, false);
  assert.ok(urls.revoked.includes(clipUrl));
});

test("Issue #22: oversized recording (> 512 KiB) is rejected client-side without POST", async () => {
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  let postCount = 0;

  const ctrl = createPronunciationController({
    apiClient: {
      async getPronunciationRecording() {
        return { ok: false, status: 404, blob: null, mediaType: "", error: "" };
      },
      async uploadPronunciationRecording() {
        postCount += 1;
        return { ok: true, status: 201, data: {}, error: "" };
      },
    },
    getUserMedia: media.getUserMedia,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(makeCard());
  await flushMicrotasks();
  ctrl.setConsent(true);
  await ctrl.startRecording();

  const big = new Blob([new Uint8Array(MAX_RECORDING_BYTES + 1)], { type: "audio/webm" });
  media.recorders[0].emitData(big);
  ctrl.stopAndSaveRecording();
  media.recorders[0].emitStop();
  await flushMicrotasks();

  assert.equal(postCount, 0);
  assert.match(ctrl.getSnapshot().captureError, /512 KiB/);
});

test("Issue #22: demo mode never calls real API and supports local compare/recording", async () => {
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  let apiCalls = 0;
  const failApi = {
    async pronunciationAudio() { apiCalls += 1; throw new Error("should not call"); },
    async getPronunciationRecording() { apiCalls += 1; throw new Error("should not call"); },
    async uploadPronunciationRecording() { apiCalls += 1; throw new Error("should not call"); },
    async deletePronunciationRecording() { apiCalls += 1; throw new Error("should not call"); },
    async comparePronunciation() { apiCalls += 1; throw new Error("should not call"); },
  };

  const ctrl = createPronunciationController({
    apiClient: failApi,
    getUserMedia: media.getUserMedia,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  const card = makeCard();
  ctrl.openCard(card, { demoMode: true, demoFullCard: card });
  await ctrl.loadReferenceAudio();
  assert.match(ctrl.getSnapshot().refAudioError, /Datos demo/);

  // Fallback compare in demo mode
  ctrl.setMicrophoneFallback(true);
  ctrl.setSpokenTranscript("We isolated");
  await ctrl.compare();
  assert.equal(ctrl.getSnapshot().compareResult.recording_status, "microphone_denied_fallback");
  assert.deepEqual(ctrl.getSnapshot().compareResult.matched_terms, ["we", "isolated"]);
  assert.equal(apiCalls, 0);

  // Verify demo comparison 409 when mic available, no recording, no transcript
  const emptyRes = buildDemoComparison(card, null, { microphone_available: true }, false);
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.status, 409);
});

/* ==========================================================================
   Issue #136: Preserve server clip state & invalidate in-flight compare
   ========================================================================== */

test("Issue #136: starting take B before restore GET resolves preserves take A when B is canceled", async () => {
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const getDef = deferred();

  const ctrl = createPronunciationController({
    apiClient: {
      getPronunciationRecording: () => getDef.promise,
    },
    getUserMedia: media.getUserMedia,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.setConsent(true);
  ctrl.openCard(makeCard());
  // Start take B BEFORE restore GET resolves
  await ctrl.startRecording();
  assert.equal(ctrl.getSnapshot().captureState, "recording");

  // Restore GET resolves with take A while take B is actively recording
  getDef.resolve({ ok: true, status: 200, blob: makeBlob("take-A"), mediaType: "audio/webm", error: "" });
  await flushMicrotasks();

  // Take B is still recording, and take A is preserved
  assert.equal(ctrl.getSnapshot().captureState, "recording");
  assert.equal(ctrl.getSnapshot().serverStatus, "saved");
  assert.equal(ctrl.getSnapshot().hasSavedClip, true);

  // Cancel take B -> take A remains visible, playable, and deletable
  ctrl.cancelRecording();
  media.recorders[0].emitStop();
  await flushMicrotasks();

  const snap = ctrl.getSnapshot();
  assert.equal(snap.captureState, "idle");
  assert.equal(snap.serverStatus, "saved");
  assert.equal(snap.hasSavedClip, true);
  assert.ok(snap.serverClipUrl.startsWith("blob:test-"));
});

test("Issue #136: transient restore GET failure surfaces retry and delete recovery controls", async () => {
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  let getAttempt = 0;
  let deleteCalls = 0;

  const ctrl = createPronunciationController({
    apiClient: {
      async getPronunciationRecording() {
        getAttempt += 1;
        if (getAttempt === 1) {
          return { ok: false, status: 503, blob: null, mediaType: "", error: "Service unavailable" };
        }
        return { ok: true, status: 200, blob: makeBlob("take-A"), mediaType: "audio/webm", error: "" };
      },
      async deletePronunciationRecording() {
        deleteCalls += 1;
        return { ok: true, status: 204, data: null, error: "" };
      },
    },
    getUserMedia: media.getUserMedia,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.openCard(makeCard());
  await flushMicrotasks();

  assert.equal(ctrl.getSnapshot().serverStatus, "restore_error");
  assert.match(ctrl.getSnapshot().serverError, /Service unavailable/);

  // Retry succeeds and restores take A
  ctrl.retryRestore();
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().serverStatus, "saved");
  assert.equal(ctrl.getSnapshot().hasSavedClip, true);

  // Also verify delete works directly from restore_error state
  getAttempt = 0;
  ctrl.openCard(makeCard({ card_id: "99" }));
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().serverStatus, "restore_error");
  await ctrl.deleteRecording();
  assert.equal(deleteCalls, 1);
  assert.equal(ctrl.getSnapshot().serverStatus, "none");
});

test("Issue #136: auto mic-denied fallback invalidates in-flight recorded-mode compare", async () => {
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const compareDef = deferred();
  const micDef = deferred();

  const ctrl = createPronunciationController({
    apiClient: {
      async getPronunciationRecording() {
        return { ok: true, status: 200, blob: makeBlob("take-A"), mediaType: "audio/webm", error: "" };
      },
      comparePronunciation: () => compareDef.promise,
    },
    getUserMedia: media.getUserMedia,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.setConsent(true);
  ctrl.openCard(makeCard());
  await flushMicrotasks();

  // Start recorded-mode compare (in-flight)
  const comparePromise = ctrl.compare();
  assert.equal(ctrl.getSnapshot().compareLoading, true);

  // Start recording -> requesting_mic (compare is disabled while requesting_mic)
  media.setNextGetUserMedia(() => micDef.promise);
  const recPromise = ctrl.startRecording();
  assert.equal(ctrl.getSnapshot().captureState, "requesting_mic");
  assert.equal(ctrl.getSnapshot().canCompare, false);

  // getUserMedia rejects -> automatic microphone-denied fallback
  micDef.reject(Object.assign(new Error("Permission denied"), { name: "NotAllowedError" }));
  await recPromise;

  assert.equal(ctrl.getSnapshot().microphoneAvailable, false);
  assert.equal(ctrl.getSnapshot().compareLoading, false);

  // Stale recorded-mode compare now resolves -> MUST NOT render in fallback mode
  compareDef.resolve({ ok: true, status: 200, data: makeCompareResponse({ recording_status: "recorded" }), error: "" });
  await comparePromise;
  await flushMicrotasks();

  assert.equal(ctrl.getSnapshot().compareResult, null);
});

/* ==========================================================================
   Issue #138: Cross-navigation upload/delete/bfcache races
   ========================================================================== */

test("Issue #138: cross-navigation pending POST 201 after reopen GET 404 still shows saved clip", async () => {
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const postDef = deferred();
  let getCalls = 0;

  const ctrl = createPronunciationController({
    apiClient: {
      async getPronunciationRecording() {
        getCalls += 1;
        return { ok: false, status: 404, blob: null, mediaType: "", error: "Not found" };
      },
      uploadPronunciationRecording: () => postDef.promise,
    },
    getUserMedia: media.getUserMedia,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  const card = makeCard();
  ctrl.setConsent(true);
  ctrl.openCard(card);
  await flushMicrotasks();

  // Record take 1 and stop -> POST is now pending
  await ctrl.startRecording();
  media.recorders[0].emitData(makeBlob("take-1"));
  ctrl.stopAndSaveRecording();
  media.recorders[0].emitStop();
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().uploading, true);

  // Navigate away while POST is pending
  ctrl.leaveCard();

  // Reopen same card before server stores clip -> restore GET returns 404
  ctrl.openCard(card);
  await flushMicrotasks();
  assert.equal(getCalls, 2);
  assert.equal(ctrl.getSnapshot().uploading, true);

  // Now POST resolves with 201 -> MUST NOT be discarded!
  postDef.resolve({
    ok: true,
    status: 201,
    data: { card_id: "42", media_type: "audio/webm", size_bytes: 6, expires_in_seconds: 3600 },
    error: "",
  });
  await flushMicrotasks();

  const snap = ctrl.getSnapshot();
  assert.equal(snap.uploading, false);
  assert.equal(snap.serverStatus, "saved");
  assert.equal(snap.hasSavedClip, true);
  assert.ok(snap.serverClipUrl.startsWith("blob:test-"));
});

test("Issue #138: cross-navigation/bfcache pending DELETE 204 clears clip even after reopen GET 200", async () => {
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const deleteDef = deferred();

  const ctrl = createPronunciationController({
    apiClient: {
      async getPronunciationRecording() {
        return { ok: true, status: 200, blob: makeBlob("take-A"), mediaType: "audio/webm", error: "" };
      },
      deletePronunciationRecording: () => deleteDef.promise,
    },
    getUserMedia: media.getUserMedia,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  const card = makeCard();
  ctrl.openCard(card);
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().hasSavedClip, true);

  // Start DELETE
  const delPromise = ctrl.deleteRecording();
  assert.equal(ctrl.getSnapshot().deleting, true);

  // Navigate away and return (reopen + bfcache pageshow) while DELETE is still pending
  ctrl.leaveCard();
  ctrl.openCard(card);
  ctrl.handlePageShow({ persisted: true });
  await flushMicrotasks();

  // Now DELETE finishes with 204 -> MUST NOT be discarded by card epoch
  deleteDef.resolve({ ok: true, status: 204, data: null, error: "" });
  await delPromise;
  await flushMicrotasks();

  const snap = ctrl.getSnapshot();
  assert.equal(snap.deleting, false);
  assert.equal(snap.serverStatus, "none");
  assert.equal(snap.hasSavedClip, false);
  assert.equal(snap.serverClipUrl, "");
});

test("Issue #138: replacement POST 201 with overlapping failed DELETE 503 reconciles to take B, not stale take A", async () => {
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const postDef = deferred();
  const delDef = deferred();
  let getCount = 0;

  const ctrl = createPronunciationController({
    apiClient: {
      async getPronunciationRecording() {
        getCount += 1;
        const payload = getCount === 1 ? "take-A" : "take-B";
        return { ok: true, status: 200, blob: makeBlob(payload), mediaType: "audio/webm", error: "" };
      },
      uploadPronunciationRecording: () => postDef.promise,
      deletePronunciationRecording: () => delDef.promise,
    },
    getUserMedia: media.getUserMedia,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.setConsent(true);
  ctrl.openCard(makeCard());
  await flushMicrotasks();
  const urlA = ctrl.getSnapshot().serverClipUrl;
  assert.ok(urlA);

  // Start replacement take B upload
  await ctrl.startRecording();
  media.recorders[0].emitData(makeBlob("take-B"));
  ctrl.stopAndSaveRecording();
  media.recorders[0].emitStop();
  await flushMicrotasks();

  // Click Delete before POST finishes
  const delPromise = ctrl.deleteRecording();

  // DELETE fails 503, POST succeeds 201
  delDef.resolve({ ok: false, status: 503, data: null, error: "Service unavailable" });
  postDef.resolve({ ok: true, status: 201, data: { card_id: "42", media_type: "audio/webm", size_bytes: 6, expires_in_seconds: 3600 }, error: "" });
  await delPromise;
  await flushMicrotasks();

  const snap = ctrl.getSnapshot();
  assert.equal(snap.serverStatus, "saved");
  assert.notEqual(snap.serverClipUrl, urlA);
  assert.ok(urls.revoked.includes(urlA));
  assert.equal(await urls.created.get(snap.serverClipUrl).text(), "take-B");
});

/* ==========================================================================
   Issue #140: Consent withdrawal in stopping state & overlapping POST/DELETE
   ========================================================================== */

test("Issue #140: withdrawing consent between Stop & Save and async onstop never sends POST", async () => {
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  let postCalls = 0;

  const ctrl = createPronunciationController({
    apiClient: {
      async getPronunciationRecording() {
        return { ok: false, status: 404, blob: null, mediaType: "", error: "" };
      },
      async uploadPronunciationRecording() {
        postCalls += 1;
        return { ok: true, status: 201, data: {}, error: "" };
      },
    },
    getUserMedia: media.getUserMedia,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.setConsent(true);
  ctrl.openCard(makeCard());
  await flushMicrotasks();

  await ctrl.startRecording();
  const rec = media.recorders[0];
  rec.emitData(makeBlob("take-1"));
  ctrl.stopAndSaveRecording();
  assert.equal(ctrl.getSnapshot().captureState, "stopping");

  // Withdraw consent BEFORE async onstop fires
  ctrl.setConsent(false);
  assert.equal(ctrl.getSnapshot().consentGranted, false);
  assert.equal(ctrl.getSnapshot().captureState, "idle");
  assert.equal(media.streams[0].tracks[0].stopped, true);

  // Now async onstop arrives
  rec.emitStop();
  await flushMicrotasks();

  assert.equal(postCalls, 0);
  assert.equal(ctrl.getSnapshot().serverStatus, "none");
});

for (const scenario of [
  {
    name: "POST first, DELETE second; server kept B; client gets 201 then 204",
    startOrder: "post-first",
    finishOrder: "201-then-204",
    serverFinal: "saved-B",
  },
  {
    name: "POST first, DELETE second; server deleted B; client gets 201 then 204",
    startOrder: "post-first",
    finishOrder: "201-then-204",
    serverFinal: "deleted",
  },
  {
    name: "DELETE first, POST second; server deleted B; client gets 204 then 201",
    startOrder: "delete-first",
    finishOrder: "204-then-201",
    serverFinal: "deleted",
  },
  {
    name: "DELETE first, POST second; server kept B; client gets 204 then 201",
    startOrder: "delete-first",
    finishOrder: "204-then-201",
    serverFinal: "saved-B",
  },
]) {
  test(`Issue #140: overlapping POST/DELETE reconciliation (${scenario.name})`, async () => {
    const media = createFakeMediaEnv();
    const urls = createUrlTracker();
    const postDef = deferred();
    const delDef = deferred();
    let getCount = 0;

    const ctrl = createPronunciationController({
      apiClient: {
        async getPronunciationRecording() {
          getCount += 1;
          if (getCount === 1) {
            return { ok: true, status: 200, blob: makeBlob("take-A"), mediaType: "audio/webm", error: "" };
          }
          if (scenario.serverFinal === "saved-B") {
            return { ok: true, status: 200, blob: makeBlob("take-B"), mediaType: "audio/webm", error: "" };
          }
          return { ok: false, status: 404, blob: null, mediaType: "", error: "Not found" };
        },
        uploadPronunciationRecording: () => postDef.promise,
        deletePronunciationRecording: () => delDef.promise,
      },
      getUserMedia: media.getUserMedia,
      MediaRecorderCtor: media.MediaRecorderCtor,
      createObjectURL: urls.createObjectURL,
      revokeObjectURL: urls.revokeObjectURL,
    });

    ctrl.setConsent(true);
    ctrl.openCard(makeCard());
    await flushMicrotasks();

    let delPromise;
    if (scenario.startOrder === "post-first") {
      await ctrl.startRecording();
      media.recorders[0].emitData(makeBlob("take-B"));
      ctrl.stopAndSaveRecording();
      media.recorders[0].emitStop();
      await flushMicrotasks();
      delPromise = ctrl.deleteRecording();
    } else {
      // Record take B first while delete starts before POST fires
      await ctrl.startRecording();
      const rec = media.recorders[0];
      rec.emitData(makeBlob("take-B"));
      // Start DELETE on another tick? To overlap DELETE-first with POST-second, start DELETE
      // then start and stop a new take while DELETE is still in flight.
      ctrl.cancelRecording();
      rec.emitStop();
      delPromise = ctrl.deleteRecording();
      // Start a new capture and finish it while DELETE is still in flight:
      // Note canRecord is false in UI while deleting, but controller still guards overlap if triggered.
      // Force direct recording while delete is in flight by starting capture right before delete resolves:
      await ctrl.startRecording();
      media.recorders[1].emitData(makeBlob("take-B"));
      ctrl.stopAndSaveRecording();
      media.recorders[1].emitStop();
      await flushMicrotasks();
    }

    if (scenario.finishOrder === "201-then-204") {
      postDef.resolve({ ok: true, status: 201, data: { card_id: "42", media_type: "audio/webm", size_bytes: 6, expires_in_seconds: 3600 }, error: "" });
      await flushMicrotasks();
      delDef.resolve({ ok: true, status: 204, data: null, error: "" });
    } else {
      delDef.resolve({ ok: true, status: 204, data: null, error: "" });
      await flushMicrotasks();
      postDef.resolve({ ok: true, status: 201, data: { card_id: "42", media_type: "audio/webm", size_bytes: 6, expires_in_seconds: 3600 }, error: "" });
    }
    await delPromise;
    await flushMicrotasks(10);

    const snap = ctrl.getSnapshot();
    if (scenario.serverFinal === "saved-B") {
      assert.equal(snap.serverStatus, "saved");
      assert.equal(snap.hasSavedClip, true);
      assert.equal(await urls.created.get(snap.serverClipUrl).text(), "take-B");
    } else {
      assert.equal(snap.serverStatus, "none");
      assert.equal(snap.hasSavedClip, false);
      assert.equal(snap.serverClipUrl, "");
    }
  });
}

/* ==========================================================================
   Issue #142: Withdrawn-upload AbortError cleanup, stopping-capture delete,
   and stale cancel stop callbacks
   ========================================================================== */

test("Issue #142: consent withdrawal AbortError still triggers server DELETE cleanup", async () => {
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  let deleteCalls = 0;

  const ctrl = createPronunciationController({
    apiClient: {
      async getPronunciationRecording() {
        return { ok: false, status: 404, blob: null, mediaType: "", error: "" };
      },
      uploadPronunciationRecording(_cardId, _blob, { signal }) {
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
          });
        });
      },
      async deletePronunciationRecording() {
        deleteCalls += 1;
        return { ok: true, status: 204, data: null, error: "" };
      },
    },
    getUserMedia: media.getUserMedia,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.setConsent(true);
  ctrl.openCard(makeCard());
  await flushMicrotasks();

  await ctrl.startRecording();
  media.recorders[0].emitData(makeBlob("take-1"));
  ctrl.stopAndSaveRecording();
  media.recorders[0].emitStop();
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().uploading, true);

  // Withdraw consent -> aborts upload fetch -> AbortError -> MUST still run DELETE cleanup!
  ctrl.setConsent(false);
  await flushMicrotasks(10);

  assert.equal(deleteCalls, 1);
  assert.equal(ctrl.getSnapshot().consentGranted, false);
  assert.equal(ctrl.getSnapshot().serverStatus, "none");
  assert.equal(ctrl.getSnapshot().hasSavedClip, false);
});

test("Issue #142: late 201 during pending DELETE that fails 503 never displays withdrawn take as saved", async () => {
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const postDef = deferred();
  const delDef = deferred();
  let deleteCalls = 0;

  const ctrl = createPronunciationController({
    apiClient: {
      async getPronunciationRecording() {
        return { ok: false, status: 404, blob: null, mediaType: "", error: "" };
      },
      uploadPronunciationRecording: () => postDef.promise,
      deletePronunciationRecording() {
        deleteCalls += 1;
        if (deleteCalls === 1) return delDef.promise;
        return Promise.resolve({ ok: true, status: 204, data: null, error: "" });
      },
    },
    getUserMedia: media.getUserMedia,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.setConsent(true);
  ctrl.openCard(makeCard());
  await flushMicrotasks();

  await ctrl.startRecording();
  media.recorders[0].emitData(makeBlob("withdrawn-take"));
  ctrl.stopAndSaveRecording();
  media.recorders[0].emitStop();
  await flushMicrotasks();

  // Start DELETE while upload is in-flight, and withdraw consent
  const delPromise = ctrl.deleteRecording();
  ctrl.setConsent(false);

  // Late 201 arrives while DELETE is still pending
  postDef.resolve({
    ok: true,
    status: 201,
    data: { card_id: "42", media_type: "audio/webm", size_bytes: 14, expires_in_seconds: 3600 },
    error: "",
  });
  await flushMicrotasks();

  // DELETE fails with 503
  delDef.resolve({ ok: false, status: 503, data: null, error: "Service unavailable" });
  await delPromise;
  await flushMicrotasks(10);

  const failedSnap = ctrl.getSnapshot();
  assert.equal(failedSnap.consentGranted, false);
  assert.equal(failedSnap.hasSavedClip, false);
  assert.equal(failedSnap.serverClipUrl, "");
  assert.equal(failedSnap.serverStatus, "cleanup_failed");
  assert.equal(failedSnap.withdrawnCleanupRequired, true);

  // User clicks Retry Delete -> succeeds and clears cleanup_failed
  ctrl.retryCleanupDelete();
  await flushMicrotasks(10);
  assert.equal(deleteCalls, 2);
  assert.equal(ctrl.getSnapshot().serverStatus, "none");
  assert.equal(ctrl.getSnapshot().withdrawnCleanupRequired, false);
});

test("Issue #142: deleting saved clip while replacement capture is stopping aborts capture and blocks upload", async () => {
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  let postCalls = 0;
  let deleteCalls = 0;

  const ctrl = createPronunciationController({
    apiClient: {
      async getPronunciationRecording() {
        return { ok: true, status: 200, blob: makeBlob("take-A"), mediaType: "audio/webm", error: "" };
      },
      async uploadPronunciationRecording() {
        postCalls += 1;
        return { ok: true, status: 201, data: {}, error: "" };
      },
      async deletePronunciationRecording() {
        deleteCalls += 1;
        return { ok: true, status: 204, data: null, error: "" };
      },
    },
    getUserMedia: media.getUserMedia,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.setConsent(true);
  ctrl.openCard(makeCard());
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().hasSavedClip, true);

  // Start replacement take B and click Stop & Save -> captureState === "stopping"
  await ctrl.startRecording();
  const rec = media.recorders[0];
  rec.emitData(makeBlob("take-B"));
  ctrl.stopAndSaveRecording();
  assert.equal(ctrl.getSnapshot().captureState, "stopping");

  // Click Delete while take B is in stopping state
  await ctrl.deleteRecording();
  assert.equal(deleteCalls, 1);
  assert.equal(ctrl.getSnapshot().captureState, "idle");
  assert.equal(media.streams[0].tracks[0].stopped, true);

  // Queued onstop for take B arrives -> MUST NOT upload!
  rec.emitStop();
  await flushMicrotasks();

  assert.equal(postCalls, 0);
  assert.equal(ctrl.getSnapshot().serverStatus, "none");
});

test("Issue #142: canceling take A and starting take B ignores A's late onstop callback", async () => {
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const uploadedTexts = [];

  const ctrl = createPronunciationController({
    apiClient: {
      async getPronunciationRecording() {
        return { ok: false, status: 404, blob: null, mediaType: "", error: "" };
      },
      async uploadPronunciationRecording(_cardId, blob) {
        uploadedTexts.push(await blob.text());
        return {
          ok: true,
          status: 201,
          data: { card_id: "42", media_type: "audio/webm", size_bytes: blob.size, expires_in_seconds: 3600 },
          error: "",
        };
      },
    },
    getUserMedia: media.getUserMedia,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.setConsent(true);
  ctrl.openCard(makeCard());
  await flushMicrotasks();

  // Start take A and cancel (onstop queued asynchronously)
  await ctrl.startRecording();
  const recA = media.recorders[0];
  recA.emitData(makeBlob("take-A"));
  ctrl.cancelRecording();
  assert.equal(ctrl.getSnapshot().captureState, "idle");

  // Immediately start take B BEFORE take A's onstop fires
  await ctrl.startRecording();
  const recB = media.recorders[1];
  assert.equal(ctrl.getSnapshot().captureState, "recording");

  // Now take A's stale onstop arrives -> MUST NOT reset take B's recording state or upload A
  recA.emitStop();
  await flushMicrotasks();

  assert.equal(ctrl.getSnapshot().captureState, "recording");
  assert.deepEqual(uploadedTexts, []);

  // Stop & save take B -> uploads take B cleanly
  recB.emitData(makeBlob("take-B"));
  ctrl.stopAndSaveRecording();
  recB.emitStop();
  await flushMicrotasks();

  assert.deepEqual(uploadedTexts, ["take-B"]);
  assert.equal(ctrl.getSnapshot().serverStatus, "saved");
});

/* ==========================================================================
   Sol Round 1 regression tests (Findings 1-5)
   ========================================================================== */

test("Issue #142: AbortError + early DELETE 404 still cleans up late-committed take on reopen", async () => {
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  let serverClip = null;
  let deleteCalls = 0;

  const ctrl = createPronunciationController({
    apiClient: {
      async getPronunciationRecording() {
        if (!serverClip) {
          return { ok: false, status: 404, blob: null, mediaType: "", error: "Not found" };
        }
        return { ok: true, status: 200, blob: makeBlob(serverClip), mediaType: "audio/webm", error: "" };
      },
      uploadPronunciationRecording(_cardId, _blob, { signal }) {
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
          });
        });
      },
      async deletePronunciationRecording() {
        deleteCalls += 1;
        if (!serverClip) {
          return { ok: false, status: 404, data: null, error: "Not found" };
        }
        serverClip = null;
        return { ok: true, status: 204, data: null, error: "" };
      },
    },
    getUserMedia: media.getUserMedia,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  const card = makeCard();
  ctrl.setConsent(true);
  ctrl.openCard(card);
  await flushMicrotasks();

  // Start upload, then withdraw consent -> local AbortError -> early DELETE returns 404
  await ctrl.startRecording();
  media.recorders[0].emitData(makeBlob("withdrawn-take"));
  ctrl.stopAndSaveRecording();
  media.recorders[0].emitStop();
  await flushMicrotasks();

  ctrl.setConsent(false);
  await flushMicrotasks(10);
  assert.equal(deleteCalls, 1);
  assert.equal(ctrl.getSnapshot().hasSavedClip, false);

  // Server finishes committing the aborted POST AFTER the early DELETE 404
  serverClip = "withdrawn-take";

  // Reopen card while consent is still off -> MUST NOT expose withdrawn clip; MUST clean it up
  ctrl.leaveCard();
  ctrl.openCard(card);
  await flushMicrotasks(12);

  assert.equal(deleteCalls, 2);
  assert.equal(serverClip, null);
  const snap = ctrl.getSnapshot();
  assert.equal(snap.consentGranted, false);
  assert.equal(snap.hasSavedClip, false);
  assert.equal(snap.serverClipUrl, "");
  assert.equal(snap.serverStatus, "none");
});

test("Issue #142: re-enabling consent and reopening after cleanup_failed never exposes withdrawn take", async () => {
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const postDef = deferred();
  let deleteCalls = 0;
  let serverClip = null;

  const ctrl = createPronunciationController({
    apiClient: {
      async getPronunciationRecording() {
        if (!serverClip) {
          return { ok: false, status: 404, blob: null, mediaType: "", error: "Not found" };
        }
        return { ok: true, status: 200, blob: makeBlob(serverClip), mediaType: "audio/webm", error: "" };
      },
      uploadPronunciationRecording(_cardId, blob) {
        if (deleteCalls === 0) return postDef.promise;
        serverClip = "new-consented-take";
        return Promise.resolve({
          ok: true,
          status: 201,
          data: { card_id: "42", media_type: "audio/webm", size_bytes: blob.size, expires_in_seconds: 3600 },
          error: "",
        });
      },
      async deletePronunciationRecording() {
        deleteCalls += 1;
        return { ok: false, status: 503, data: null, error: "Service unavailable" };
      },
    },
    getUserMedia: media.getUserMedia,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  const card = makeCard();
  ctrl.setConsent(true);
  ctrl.openCard(card);
  await flushMicrotasks();

  await ctrl.startRecording();
  media.recorders[0].emitData(makeBlob("withdrawn-take"));
  ctrl.stopAndSaveRecording();
  media.recorders[0].emitStop();
  await flushMicrotasks();

  // Withdraw consent -> late POST 201 -> cleanup DELETE 503 -> cleanup_failed
  ctrl.setConsent(false);
  serverClip = "withdrawn-take";
  postDef.resolve({
    ok: true,
    status: 201,
    data: { card_id: "42", media_type: "audio/webm", size_bytes: 14, expires_in_seconds: 3600 },
    error: "",
  });
  await flushMicrotasks(10);

  assert.equal(deleteCalls, 1);
  assert.equal(ctrl.getSnapshot().serverStatus, "cleanup_failed");
  assert.equal(ctrl.getSnapshot().withdrawnCleanupRequired, true);
  assert.equal(ctrl.getSnapshot().hasSavedClip, false);

  // Re-enable consent and reopen card -> GET 200 MUST NOT expose withdrawn take or clear cleanup_failed
  ctrl.setConsent(true);
  ctrl.leaveCard();
  ctrl.openCard(card);
  await flushMicrotasks(10);

  const reopenedSnap = ctrl.getSnapshot();
  assert.equal(reopenedSnap.consentGranted, true);
  assert.equal(reopenedSnap.hasSavedClip, false);
  assert.equal(reopenedSnap.serverClipUrl, "");
  assert.equal(reopenedSnap.serverStatus, "cleanup_failed");
  assert.equal(reopenedSnap.withdrawnCleanupRequired, true);

  // Recording a brand-new consented take that succeeds (201) replaces the quarantined clip
  await ctrl.startRecording();
  media.recorders[1].emitData(makeBlob("new-consented-take"));
  ctrl.stopAndSaveRecording();
  media.recorders[1].emitStop();
  await flushMicrotasks(10);

  const replacedSnap = ctrl.getSnapshot();
  assert.equal(replacedSnap.serverStatus, "saved");
  assert.equal(replacedSnap.hasSavedClip, true);
  assert.equal(replacedSnap.withdrawnCleanupRequired, false);
  assert.equal(await urls.created.get(replacedSnap.serverClipUrl).text(), "new-consented-take");
});

test("Issue #136/#142: withdrawn replacement upload rejected with 415 does NOT delete previously saved take A", async () => {
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const postDef = deferred();
  let deleteCalls = 0;

  const ctrl = createPronunciationController({
    apiClient: {
      async getPronunciationRecording() {
        return { ok: true, status: 200, blob: makeBlob("take-A"), mediaType: "audio/webm", error: "" };
      },
      uploadPronunciationRecording: () => postDef.promise,
      async deletePronunciationRecording() {
        deleteCalls += 1;
        return { ok: true, status: 204, data: null, error: "" };
      },
    },
    getUserMedia: media.getUserMedia,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.setConsent(true);
  ctrl.openCard(makeCard());
  await flushMicrotasks();

  const urlA = ctrl.getSnapshot().serverClipUrl;
  assert.equal(ctrl.getSnapshot().hasSavedClip, true);
  assert.ok(urlA);

  // Start replacement take B upload, then withdraw consent before B settles
  await ctrl.startRecording();
  media.recorders[0].emitData(makeBlob("take-B"));
  ctrl.stopAndSaveRecording();
  media.recorders[0].emitStop();
  await flushMicrotasks();

  ctrl.setConsent(false);

  // Replacement B settles with 415 (definitively never stored on server)
  postDef.resolve({ ok: false, status: 415, data: null, error: "Unsupported media type" });
  await flushMicrotasks(10);

  assert.equal(deleteCalls, 0);
  const snap = ctrl.getSnapshot();
  assert.equal(snap.consentGranted, false);
  assert.equal(snap.withdrawnCleanupRequired, false);
  assert.equal(snap.serverStatus, "saved");
  assert.equal(snap.hasSavedClip, true);
  assert.equal(snap.serverClipUrl, urlA);
  assert.equal(urls.revoked.includes(urlA), false);
});

test("Issue #136: upload 503 after invalidating restore GET recovers instead of sticking in loading", async () => {
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const firstGetDef = deferred();
  const postDef = deferred();
  let getCalls = 0;

  const ctrl = createPronunciationController({
    apiClient: {
      getPronunciationRecording(_cardId, { signal }) {
        getCalls += 1;
        if (getCalls === 1) {
          signal.addEventListener("abort", () => {
            firstGetDef.reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
          });
          return firstGetDef.promise;
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          blob: makeBlob("take-A"),
          mediaType: "audio/webm",
          error: "",
        });
      },
      uploadPronunciationRecording: () => postDef.promise,
    },
    getUserMedia: media.getUserMedia,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.setConsent(true);
  ctrl.openCard(makeCard());
  assert.equal(ctrl.getSnapshot().serverStatus, "loading");

  // Save replacement B BEFORE restore GET resolves -> invalidates restore GET
  await ctrl.startRecording();
  media.recorders[0].emitData(makeBlob("take-B"));
  ctrl.stopAndSaveRecording();
  media.recorders[0].emitStop();
  await flushMicrotasks();
  assert.equal(ctrl.getSnapshot().uploading, true);

  // Replacement B fails with 503 -> MUST re-sync via GET rather than staying stuck in loading
  postDef.resolve({ ok: false, status: 503, data: null, error: "Service unavailable" });
  await flushMicrotasks(10);

  assert.equal(getCalls, 2);
  const snap = ctrl.getSnapshot();
  assert.equal(snap.uploading, false);
  assert.equal(snap.serverStatus, "saved");
  assert.equal(snap.hasSavedClip, true);
  assert.match(snap.captureError, /Service unavailable/);
  assert.equal(await urls.created.get(snap.serverClipUrl).text(), "take-A");
});

test("Issue #136: overlapping POSTs delivering 201 out of order reconcile to server's active take", async () => {
  const media = createFakeMediaEnv();
  const urls = createUrlTracker();
  const postADef = deferred();
  const postBDef = deferred();
  let postCalls = 0;
  let getCalls = 0;

  const ctrl = createPronunciationController({
    apiClient: {
      async getPronunciationRecording() {
        getCalls += 1;
        if (getCalls === 1) {
          return { ok: false, status: 404, blob: null, mediaType: "", error: "Not found" };
        }
        // Authoritative server state: take A stored first, take B stored second
        return { ok: true, status: 200, blob: makeBlob("take-B"), mediaType: "audio/webm", error: "" };
      },
      uploadPronunciationRecording() {
        postCalls += 1;
        return postCalls === 1 ? postADef.promise : postBDef.promise;
      },
    },
    getUserMedia: media.getUserMedia,
    MediaRecorderCtor: media.MediaRecorderCtor,
    createObjectURL: urls.createObjectURL,
    revokeObjectURL: urls.revokeObjectURL,
  });

  ctrl.setConsent(true);
  ctrl.openCard(makeCard());
  await flushMicrotasks();

  // Start take A upload (still pending)
  await ctrl.startRecording();
  media.recorders[0].emitData(makeBlob("take-A"));
  ctrl.stopAndSaveRecording();
  media.recorders[0].emitStop();
  await flushMicrotasks();

  // Start take B upload while take A is still pending
  await ctrl.startRecording();
  media.recorders[1].emitData(makeBlob("take-B"));
  ctrl.stopAndSaveRecording();
  media.recorders[1].emitStop();
  await flushMicrotasks();
  assert.equal(postCalls, 2);

  // Deliver B's 201 BEFORE A's 201 (out of order)
  postBDef.resolve({
    ok: true,
    status: 201,
    data: { card_id: "42", media_type: "audio/webm", size_bytes: 6, expires_in_seconds: 3600 },
    error: "",
  });
  await flushMicrotasks();
  postADef.resolve({
    ok: true,
    status: 201,
    data: { card_id: "42", media_type: "audio/webm", size_bytes: 6, expires_in_seconds: 3600 },
    error: "",
  });
  await flushMicrotasks(12);

  assert.equal(getCalls, 2);
  const snap = ctrl.getSnapshot();
  assert.equal(snap.uploading, false);
  assert.equal(snap.serverStatus, "saved");
  assert.equal(snap.hasSavedClip, true);
  assert.equal(await urls.created.get(snap.serverClipUrl).text(), "take-B");
});
