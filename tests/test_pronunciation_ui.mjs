import test from "node:test";
import assert from "node:assert/strict";

import {
  buildDemoComparison,
  canComparePronunciation,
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
  const bytes = new TextEncoder().encode(label);
  const blob = new Blob([bytes], { type });
  blob._label = label;
  return blob;
}

function createFakeHarness({ mediaSupported = true, demoMode = false } = {}) {
  const calls = {
    audio: [],
    get: [],
    upload: [],
    del: [],
    compare: [],
    getUserMedia: 0,
  };

  let urlCounter = 0;
  const activeUrls = new Map();
  const revokedUrls = new Set();

  const queues = {
    audio: [],
    get: [],
    upload: [],
    del: [],
    compare: [],
    gum: [],
  };

  function nextFrom(queue, fallbackFn) {
    if (queue.length > 0) {
      const item = queue.shift();
      return typeof item === "function" ? item() : item;
    }
    return fallbackFn();
  }

  const api = {
    pronunciationAudio(cardId) {
      calls.audio.push({ cardId });
      return nextFrom(queues.audio, () =>
        Promise.resolve({ ok: true, status: 200, blob: makeBlob("ref-audio", "audio/mpeg"), error: "" })
      );
    },
    getPronunciationRecording(cardId) {
      calls.get.push({ cardId });
      return nextFrom(queues.get, () =>
        Promise.resolve({ ok: false, status: 404, blob: null, mediaType: "", sizeBytes: 0, error: "Not found" })
      );
    },
    uploadPronunciationRecording(cardId, blob, opts) {
      calls.upload.push({ cardId, blob, opts });
      return nextFrom(queues.upload, () =>
        Promise.resolve({
          ok: true,
          status: 201,
          data: { card_id: cardId, media_type: opts.mediaType, size_bytes: blob.size, expires_in_seconds: 3600 },
          error: "",
        })
      );
    },
    deletePronunciationRecording(cardId) {
      calls.del.push({ cardId });
      return nextFrom(queues.del, () => Promise.resolve({ ok: true, status: 204, data: null, error: "" }));
    },
    comparePronunciation(cardId, payload) {
      calls.compare.push({ cardId, payload });
      return nextFrom(queues.compare, () =>
        Promise.resolve({
          ok: true,
          status: 200,
          data: {
            card_id: cardId,
            deck_id: "1",
            kind: "pronunciation",
            reference_text: "Route tables direct subnet traffic.",
            card_explanation: "Stress content words.",
            has_recording: Boolean(payload.microphone_available),
            recording_status: payload.microphone_available ? "recorded" : "microphone_denied_fallback",
            matched_terms: ["route", "tables"],
            missing_terms: ["direct", "subnet", "traffic"],
            extra_terms: [],
            intelligibility_focus: "Listen for clear content words and natural phrase breaks.",
            pronunciation_notes: ["Stress the words that carry meaning. Pause between clauses."],
            workflow_steps: ["Listen", "Shadow", "Record or repeat aloud", "Compare and self-grade"],
            evaluation_disclaimer: "Term matching uses your transcript. Audio is for self-review.",
          },
          error: "",
        })
      );
    },
  };

  const recorders = [];
  const streams = [];

  class FakeMediaRecorder {
    static isTypeSupported(mime) {
      return mime === "audio/webm;codecs=opus" || mime === "audio/webm";
    }
    constructor(stream, opts = {}) {
      this.stream = stream;
      this.mimeType = opts.mimeType || "audio/webm";
      this.state = "inactive";
      this._listeners = new Map();
      this.autoStop = true;
      this.chunkLabel = `take-${recorders.length + 1}`;
      recorders.push(this);
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    emit(type, event = {}) {
      for (const fn of this._listeners.get(type) || []) {
        fn(event);
      }
    }
    start() {
      this.state = "recording";
    }
    stop() {
      if (this.state === "inactive") return;
      this.state = "inactive";
      if (this.autoStop) {
        this.emit("dataavailable", { data: makeBlob(this.chunkLabel, "audio/webm") });
        this.emit("stop", {});
      }
    }
    finishAsyncStop(label = this.chunkLabel) {
      this.emit("dataavailable", { data: makeBlob(label, "audio/webm") });
      this.emit("stop", {});
    }
  }

  function makeStream() {
    const track = {
      stopped: false,
      stop() {
        this.stopped = true;
      },
    };
    const stream = {
      track,
      getTracks() {
        return [track];
      },
    };
    streams.push(stream);
    return stream;
  }

  const mediaDevices = mediaSupported
    ? {
        getUserMedia() {
          calls.getUserMedia += 1;
          return nextFrom(queues.gum, () => Promise.resolve(makeStream()));
        },
      }
    : null;

  let changeCount = 0;
  const controller = createPronunciationController({
    api,
    onChange: () => {
      changeCount += 1;
    },
    getMediaDevices: () => mediaDevices,
    getMediaRecorder: () => (mediaSupported ? FakeMediaRecorder : null),
    createObjectURL: (blob) => {
      urlCounter += 1;
      const url = `blob:test-${urlCounter}:${blob._label || "raw"}`;
      activeUrls.set(url, blob);
      return url;
    },
    revokeObjectURL: (url) => {
      activeUrls.delete(url);
      revokedUrls.add(url);
    },
    createBlob: (chunks, opts) => {
      const label = chunks.map((c) => c._label || "chunk").join("+");
      return makeBlob(label, opts?.type || "audio/webm");
    },
    isDemoMode: () => demoMode,
  });

  return {
    controller,
    calls,
    queues,
    recorders,
    streams,
    activeUrls,
    revokedUrls,
    makeStream,
    getChangeCount: () => changeCount,
  };
}

const SAMPLE_CARD = {
  card_id: "42",
  deck_id: "1",
  kind: "pronunciation",
  front: "Pronounce the sentence clearly.",
};

test("#22 eligibility rules match backend kinds and back length bounds", () => {
  for (const kind of ["pronunciation", "vocabulary", "sentence", "interview_phrase", "listening"]) {
    assert.equal(isPronunciationEligible({ card_id: "1", kind }), true);
    assert.equal(
      isPronunciationEligible({ card_id: "1", kind }, { card_id: "1", back: "Valid text." }),
      true
    );
    assert.equal(
      isPronunciationEligible({ card_id: "1", kind }, { card_id: "1", back: "x".repeat(1001) }),
      false
    );
    assert.equal(
      isPronunciationEligible({ card_id: "1", kind }, { card_id: "1", back: "" }),
      false
    );
  }
  for (const kind of ["behavioral", "cloze", "es_en"]) {
    assert.equal(isPronunciationEligible({ card_id: "1", kind }), false);
  }
});

test("#22 core listen, consent-gated record, compare (no fake scores), and delete workflow", async () => {
  const h = createFakeHarness();
  h.controller.openCard(SAMPLE_CARD);
  await Promise.resolve();
  await Promise.resolve();

  // Reference audio
  await h.controller.loadReferenceAudio();
  assert.equal(h.calls.audio.length, 1);
  assert.match(h.controller.state.refAudioUrl, /^blob:test-/);
  h.controller.setPlaybackRate(0.75);
  assert.equal(h.controller.state.playbackRate, 0.75);

  // Recording blocked without explicit consent
  await h.controller.startRecording();
  assert.equal(h.calls.getUserMedia, 0);
  assert.equal(h.calls.upload.length, 0);
  assert.ok(h.controller.state.captureError.length > 0);

  // Grant consent, record, stop, and save
  h.controller.setConsent(true);
  await h.controller.startRecording();
  assert.equal(h.controller.state.captureState, "recording");
  h.controller.stopRecording();
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(h.calls.upload.length, 1);
  assert.equal(h.calls.upload[0].opts.consent, true);
  assert.equal(h.calls.upload[0].opts.mediaType, "audio/webm");
  assert.equal(h.controller.state.serverClip.status, "saved");
  const savedUrl = h.controller.state.serverClip.objectUrl;
  assert.ok(h.activeUrls.has(savedUrl));

  // Compare with transcript + learner notes
  h.controller.setSpokenTranscript("route tables");
  h.controller.setLearnerNotes("stressed route");
  assert.equal(canComparePronunciation(h.controller.state), true);
  await h.controller.compare();
  assert.equal(h.calls.compare.length, 1);
  assert.deepEqual(h.calls.compare[0].payload, {
    microphone_available: true,
    spoken_transcript: "route tables",
    learner_notes: "stressed route",
  });
  assert.equal(h.controller.state.compareResult.recording_status, "recorded");
  assert.ok(h.controller.state.compareResult.intelligibility_focus);
  assert.ok(h.controller.state.compareResult.evaluation_disclaimer);
  assert.equal("score" in h.controller.state.compareResult, false);

  // Delete saved clip revokes local object URL
  await h.controller.deleteRecording();
  assert.equal(h.calls.del.length, 1);
  assert.equal(h.controller.state.serverClip.status, "none");
  assert.equal(h.controller.state.serverClip.objectUrl, "");
  assert.equal(h.activeUrls.has(savedUrl), false);
  assert.equal(h.revokedUrls.has(savedUrl), true);
});

test("#136-1a reopening card with saved take A and starting take B before restore GET resolves preserves A on cancel", async () => {
  const h = createFakeHarness();
  const restoreGet = deferred();
  h.queues.get.push(restoreGet.promise);

  h.controller.openCard(SAMPLE_CARD);
  assert.equal(h.controller.state.serverClip.status, "loading");

  // User starts take B while restore GET is still pending
  h.controller.setConsent(true);
  const gum = deferred();
  h.queues.gum.push(gum.promise);
  const startPromise = h.controller.startRecording();
  assert.equal(h.controller.state.captureState, "requesting_mic");

  // Restore GET resolves with take A while mic is pending
  restoreGet.resolve({
    ok: true,
    status: 200,
    blob: makeBlob("take-A"),
    mediaType: "audio/webm",
    sizeBytes: 6,
    error: "",
  });
  await Promise.resolve();
  await Promise.resolve();

  // Take A must be preserved, not discarded!
  assert.equal(h.controller.state.serverClip.status, "saved");
  assert.match(h.controller.state.serverClip.objectUrl, /take-A/);
  assert.equal(h.controller.state.captureState, "requesting_mic");

  // Mic resolves and enters recording, then user cancels take B
  gum.resolve(h.makeStream());
  await startPromise;
  assert.equal(h.controller.state.captureState, "recording");

  h.controller.cancelRecording();
  assert.equal(h.controller.state.captureState, "idle");
  assert.equal(h.controller.state.serverClip.status, "saved");
  assert.match(h.controller.state.serverClip.objectUrl, /take-A/);

  // Delete control still works for take A
  await h.controller.deleteRecording();
  assert.equal(h.controller.state.serverClip.status, "none");
});

test("#136-1b transient restore GET failure provides retry and delete recovery controls", async () => {
  const h = createFakeHarness();
  h.queues.get.push(
    Promise.resolve({
      ok: false,
      status: 503,
      blob: null,
      mediaType: "",
      sizeBytes: 0,
      error: "Service unavailable (503)",
    })
  );

  h.controller.openCard(SAMPLE_CARD);
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(h.controller.state.serverClip.status, "restore_error");
  assert.match(h.controller.state.serverClip.error, /503/);

  // Retry succeeds and recovers clip
  h.queues.get.push(
    Promise.resolve({
      ok: true,
      status: 200,
      blob: makeBlob("recovered-A"),
      mediaType: "audio/webm",
      sizeBytes: 11,
      error: "",
    })
  );
  await h.controller.retryRestore();
  assert.equal(h.controller.state.serverClip.status, "saved");
  assert.match(h.controller.state.serverClip.objectUrl, /recovered-A/);

  // Also verify delete works directly from restore_error
  h.controller.deactivate();
  h.queues.get.push(
    Promise.resolve({
      ok: false,
      status: 0,
      blob: null,
      mediaType: "",
      sizeBytes: 0,
      error: "Network error",
    })
  );
  h.controller.openCard(SAMPLE_CARD);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(h.controller.state.serverClip.status, "restore_error");

  await h.controller.deleteRecording();
  assert.equal(h.controller.state.serverClip.status, "none");
});

test("#136-2 Compare is disabled while requesting_mic and in-flight Compare is invalidated on auto-fallback", async () => {
  const h = createFakeHarness();
  h.queues.get.push(
    Promise.resolve({
      ok: true,
      status: 200,
      blob: makeBlob("take-A"),
      mediaType: "audio/webm",
      sizeBytes: 6,
      error: "",
    })
  );

  h.controller.openCard(SAMPLE_CARD);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(h.controller.state.serverClip.status, "saved");

  // Start an in-flight compare before mic denial
  const compareDef = deferred();
  h.queues.compare.push(compareDef.promise);
  const comparePromise = h.controller.compare();
  assert.equal(h.controller.state.compareLoading, true);

  // User clicks Record -> requesting_mic (Compare disabled in UI)
  h.controller.setConsent(true);
  const gumDef = deferred();
  h.queues.gum.push(gumDef.promise);
  const recPromise = h.controller.startRecording();
  assert.equal(h.controller.state.captureState, "requesting_mic");
  assert.equal(canComparePronunciation(h.controller.state), false);

  // getUserMedia rejects -> automatic fallback invalidates in-flight compare
  gumDef.reject(new Error("NotAllowedError"));
  await recPromise;
  assert.equal(h.controller.state.fallbackMode, true);
  assert.equal(h.controller.state.compareLoading, false);

  // Stale recorded-mode compare resolves AFTER auto-fallback -> must be ignored!
  compareDef.resolve({
    ok: true,
    status: 200,
    data: {
      card_id: "42",
      recording_status: "recorded",
      has_recording: true,
      intelligibility_focus: "Stale recorded feedback",
      pronunciation_notes: [],
      matched_terms: [],
      missing_terms: [],
      extra_terms: [],
      workflow_steps: [],
      evaluation_disclaimer: "",
    },
    error: "",
  });
  await comparePromise;
  assert.equal(h.controller.state.compareResult, null);
  assert.equal(h.controller.state.fallbackMode, true);

  // New compare in fallback mode sends microphone_available: false
  await h.controller.compare();
  assert.equal(h.calls.compare.at(-1).payload.microphone_available, false);
  assert.equal(h.controller.state.compareResult.recording_status, "microphone_denied_fallback");
});

test("#138-1 pending upload POST 201 after navigating away and reopening same card reconciles saved clip", async () => {
  const h = createFakeHarness();
  h.controller.openCard(SAMPLE_CARD);
  await Promise.resolve();
  await Promise.resolve();

  // Start take A and stop -> POST is pending
  const uploadDef = deferred();
  h.queues.upload.push(uploadDef.promise);
  h.controller.setConsent(true);
  await h.controller.startRecording();
  h.controller.stopRecording();
  assert.equal(h.controller.state.captureState, "uploading");

  // Navigate away while POST is still pending
  h.controller.deactivate();
  assert.equal(h.controller.state.cardId, null);

  // Reopen the same card BEFORE server finishes storing clip -> restore GET returns 404
  const reopenGetDef = deferred();
  h.queues.get.push(reopenGetDef.promise);
  h.controller.openCard(SAMPLE_CARD);
  assert.equal(h.controller.state.captureState, "uploading");

  reopenGetDef.resolve({
    ok: false,
    status: 404,
    blob: null,
    mediaType: "",
    sizeBytes: 0,
    error: "Not found",
  });
  await Promise.resolve();
  await Promise.resolve();

  // Now pending POST resolves 201 -> UI must reflect the saved clip with active URL & Delete control!
  uploadDef.resolve({
    ok: true,
    status: 201,
    data: { card_id: "42", media_type: "audio/webm", size_bytes: 6, expires_in_seconds: 3600 },
    error: "",
  });
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(h.controller.state.captureState, "idle");
  assert.equal(h.controller.state.serverClip.status, "saved");
  assert.ok(h.controller.state.serverClip.objectUrl.length > 0);
  assert.equal(h.activeUrls.has(h.controller.state.serverClip.objectUrl), true);
});

test("#138-2 returning via bfcache or reopen while DELETE is pending revokes restored clip when DELETE 204 finishes", async () => {
  const h = createFakeHarness();
  h.queues.get.push(
    Promise.resolve({
      ok: true,
      status: 200,
      blob: makeBlob("take-A"),
      mediaType: "audio/webm",
      sizeBytes: 6,
      error: "",
    })
  );

  h.controller.openCard(SAMPLE_CARD);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(h.controller.state.serverClip.status, "saved");

  // Start DELETE (pending)
  const deleteDef = deferred();
  h.queues.del.push(deleteDef.promise);
  const deletePromise = h.controller.deleteRecording();
  assert.equal(h.controller.state.captureState, "deleting");

  // Navigate away into bfcache and return via pageshow while DELETE is still pending
  h.controller.handlePageHide();
  const bfcacheGetDef = deferred();
  h.queues.get.push(bfcacheGetDef.promise);
  h.controller.handlePageShow(true);

  // Restore GET reads take-A before server completes DELETE
  bfcacheGetDef.resolve({
    ok: true,
    status: 200,
    blob: makeBlob("take-A-bfcache"),
    mediaType: "audio/webm",
    sizeBytes: 14,
    error: "",
  });
  await Promise.resolve();
  await Promise.resolve();
  const bfcacheUrl = h.controller.state.serverClip.objectUrl;
  assert.equal(h.controller.state.serverClip.status, "saved");
  assert.equal(h.activeUrls.has(bfcacheUrl), true);

  // Pending DELETE finishes 204 -> must revoke the local URL and clear clip!
  deleteDef.resolve({ ok: true, status: 204, data: null, error: "" });
  await deletePromise;

  assert.equal(h.controller.state.serverClip.status, "none");
  assert.equal(h.controller.state.serverClip.objectUrl, "");
  assert.equal(h.activeUrls.has(bfcacheUrl), false);
  assert.equal(h.revokedUrls.has(bfcacheUrl), true);
});

test("#138-3 take A saved, upload take B + click Delete -> DELETE 503 and POST 201 reconciles to take B", async () => {
  const h = createFakeHarness();
  h.queues.get.push(
    Promise.resolve({
      ok: true,
      status: 200,
      blob: makeBlob("take-A"),
      mediaType: "audio/webm",
      sizeBytes: 6,
      error: "",
    })
  );

  h.controller.openCard(SAMPLE_CARD);
  await Promise.resolve();
  await Promise.resolve();
  const urlA = h.controller.state.serverClip.objectUrl;
  assert.match(urlA, /take-A/);

  // Upload take B (pending)
  const uploadB = deferred();
  h.queues.upload.push(uploadB.promise);
  h.controller.setConsent(true);
  await h.controller.startRecording();
  h.recorders.at(-1).chunkLabel = "take-B";
  h.controller.stopRecording();
  assert.equal(h.controller.state.captureState, "uploading");

  // Click Delete before upload B finishes
  const deleteDef = deferred();
  h.queues.del.push(deleteDef.promise);
  const deletePromise = h.controller.deleteRecording();

  // Queue authoritative reconciliation GET returning take B
  h.queues.get.push(
    Promise.resolve({
      ok: true,
      status: 200,
      blob: makeBlob("take-B-server"),
      mediaType: "audio/webm",
      sizeBytes: 13,
      error: "",
    })
  );

  // DELETE returns 503 first, then POST returns 201
  deleteDef.resolve({ ok: false, status: 503, data: null, error: "Service unavailable (503)" });
  await deletePromise;
  uploadB.resolve({
    ok: true,
    status: 201,
    data: { card_id: "42", media_type: "audio/webm", size_bytes: 6, expires_in_seconds: 3600 },
    error: "",
  });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  // Stale take A URL revoked; UI now plays authoritative take B from server!
  assert.equal(h.revokedUrls.has(urlA), true);
  assert.equal(h.controller.state.serverClip.status, "saved");
  assert.match(h.controller.state.serverClip.objectUrl, /take-B-server/);
});

test("#140-1 withdrawing consent between clicking Detener y guardar and async MediaRecorder stop prevents upload", async () => {
  const h = createFakeHarness();
  h.controller.openCard(SAMPLE_CARD);
  await Promise.resolve();
  await Promise.resolve();

  h.controller.setConsent(true);
  await h.controller.startRecording();
  const recorder = h.recorders.at(-1);
  recorder.autoStop = false; // Simulate asynchronous MediaRecorder stop event

  // User clicks "Detener y guardar"
  h.controller.stopRecording();
  assert.equal(h.controller.state.captureState, "stopping");

  // User unchecks consent BEFORE async stop event fires
  h.controller.setConsent(false);
  assert.equal(h.controller.state.consentGranted, false);
  assert.equal(h.controller.state.captureState, "idle");

  // Async stop event fires now -> MUST NOT upload!
  recorder.finishAsyncStop("should-not-upload");
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(h.calls.upload.length, 0);
  assert.equal(h.controller.state.serverClip.status, "none");
  assert.equal(h.streams.at(-1).track.stopped, true);
});

test("#140-2 Case A: POST starts first, DELETE overlaps, client gets 201 before 204 -> reconciles via GET", async () => {
  const h = createFakeHarness();
  h.queues.get.push(
    Promise.resolve({
      ok: true,
      status: 200,
      blob: makeBlob("take-A"),
      mediaType: "audio/webm",
      sizeBytes: 6,
      error: "",
    })
  );

  h.controller.openCard(SAMPLE_CARD);
  await Promise.resolve();
  await Promise.resolve();

  // POST (take B) starts first
  const uploadB = deferred();
  h.queues.upload.push(uploadB.promise);
  h.controller.setConsent(true);
  await h.controller.startRecording();
  h.recorders.at(-1).chunkLabel = "take-B";
  h.controller.stopRecording();

  // DELETE starts while POST is still in flight
  const deleteDef = deferred();
  h.queues.del.push(deleteDef.promise);
  const deletePromise = h.controller.deleteRecording();

  // Server deleted A then saved B, so authoritative GET returns take B
  h.queues.get.push(
    Promise.resolve({
      ok: true,
      status: 200,
      blob: makeBlob("take-B-authoritative"),
      mediaType: "audio/webm",
      sizeBytes: 20,
      error: "",
    })
  );

  // Client receives POST 201 BEFORE DELETE 204
  uploadB.resolve({
    ok: true,
    status: 201,
    data: { card_id: "42", media_type: "audio/webm", size_bytes: 6, expires_in_seconds: 3600 },
    error: "",
  });
  await Promise.resolve();
  await Promise.resolve();

  deleteDef.resolve({ ok: true, status: 204, data: null, error: "" });
  await deletePromise;
  await Promise.resolve();
  await Promise.resolve();

  // Must NOT end at "none" hiding server clip B; reconciliation GET restores take B!
  assert.equal(h.calls.get.length, 2);
  assert.equal(h.controller.state.serverClip.status, "saved");
  assert.match(h.controller.state.serverClip.objectUrl, /take-B-authoritative/);
});

test("#140-2 Case B: DELETE starts first, POST overlaps, client gets 204 before 201 -> reconciles via GET", async () => {
  const h = createFakeHarness();
  h.queues.get.push(
    Promise.resolve({
      ok: true,
      status: 200,
      blob: makeBlob("take-A"),
      mediaType: "audio/webm",
      sizeBytes: 6,
      error: "",
    })
  );

  h.controller.openCard(SAMPLE_CARD);
  await Promise.resolve();
  await Promise.resolve();

  // Record take B with async stop so DELETE starts BEFORE POST
  h.controller.setConsent(true);
  await h.controller.startRecording();
  const recorder = h.recorders.at(-1);
  recorder.autoStop = false;
  h.controller.stopRecording();
  assert.equal(h.controller.state.captureState, "stopping");

  // DELETE starts FIRST
  const deleteDef = deferred();
  h.queues.del.push(deleteDef.promise);
  const deletePromise = h.controller.deleteRecording();

  // Queued async stop fires while DELETE is in flight -> POST starts SECOND
  const uploadB = deferred();
  h.queues.upload.push(uploadB.promise);
  recorder.finishAsyncStop("take-B-deleted-on-server");
  assert.equal(h.calls.upload.length, 1);

  // Server saved B then deleted it, so authoritative GET returns 404
  h.queues.get.push(
    Promise.resolve({
      ok: false,
      status: 404,
      blob: null,
      mediaType: "",
      sizeBytes: 0,
      error: "Not found",
    })
  );

  // Client receives DELETE 204 BEFORE POST 201
  deleteDef.resolve({ ok: true, status: 204, data: null, error: "" });
  await deletePromise;

  uploadB.resolve({
    ok: true,
    status: 201,
    data: { card_id: "42", media_type: "audio/webm", size_bytes: 24, expires_in_seconds: 3600 },
    error: "",
  });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  // Must NOT end at "saved" with playable local copy of deleted B!
  assert.equal(h.calls.get.length, 2);
  assert.equal(h.controller.state.serverClip.status, "none");
  assert.equal(h.controller.state.serverClip.objectUrl, "");
  assert.equal(h.activeUrls.size, 0);
});

test("demo mode builds honest local comparison without calling server endpoints", async () => {
  const h = createFakeHarness({ demoMode: true });
  const card = { ...SAMPLE_CARD, back: "Route tables direct subnet traffic." };
  h.controller.openCard(card, { card_id: "42", back: card.back, explanation: "Stress content words." });

  assert.equal(h.calls.get.length, 0);
  h.controller.setSpokenTranscript("route tables traffic");
  await h.controller.compare();

  assert.equal(h.calls.compare.length, 0);
  assert.deepEqual(h.controller.state.compareResult.matched_terms, ["route", "tables", "traffic"]);
  assert.deepEqual(h.controller.state.compareResult.missing_terms, ["direct", "subnet"]);
  assert.equal("score" in h.controller.state.compareResult, false);

  const direct = buildDemoComparison(card, null, {
    microphone_available: false,
    spoken_transcript: "route",
  });
  assert.equal(direct.recording_status, "microphone_denied_fallback");
});

test("#22/#140 deleting saved clip while recording stops first mic stream before second recording and consent withdrawal", async () => {
  const h = createFakeHarness();
  h.queues.get.push(
    Promise.resolve({
      ok: true,
      status: 200,
      blob: makeBlob("take-A"),
      mediaType: "audio/webm",
      sizeBytes: 6,
      error: "",
    })
  );

  h.controller.openCard(SAMPLE_CARD);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(h.controller.state.serverClip.status, "saved");

  // Start first recording while existing clip A is saved
  h.controller.setConsent(true);
  await h.controller.startRecording();
  assert.equal(h.controller.state.captureState, "recording");
  const stream1 = h.streams[0];
  const recorder1 = h.recorders[0];
  assert.equal(stream1.track.stopped, false);
  assert.equal(recorder1.state, "recording");

  // Delete saved clip while first recording is active -> must tear down first recorder & stream
  await h.controller.deleteRecording();
  assert.equal(h.calls.del.length, 1);
  assert.equal(h.controller.state.serverClip.status, "none");
  assert.equal(h.controller.state.captureState, "idle");
  assert.equal(stream1.track.stopped, true);
  assert.equal(recorder1.state, "inactive");
  // Aborted first recorder must not upload anything
  assert.equal(h.calls.upload.length, 0);

  // Start second recording, then withdraw consent -> both streams must be stopped
  await h.controller.startRecording();
  assert.equal(h.controller.state.captureState, "recording");
  const stream2 = h.streams[1];
  const recorder2 = h.recorders[1];
  assert.equal(stream2.track.stopped, false);
  assert.equal(recorder2.state, "recording");

  h.controller.setConsent(false);
  assert.equal(h.controller.state.consentGranted, false);
  assert.equal(h.controller.state.captureState, "idle");
  assert.equal(stream1.track.stopped, true);
  assert.equal(stream2.track.stopped, true);
  assert.equal(recorder2.state, "inactive");
  assert.equal(h.calls.upload.length, 0);
});

test("#136 failed replacement POST 503 while restore GET is pending recovers saved take A or shows restore_error instead of hanging", async () => {
  const h = createFakeHarness();
  const initialGet = deferred();
  h.queues.get.push(initialGet.promise);

  h.controller.openCard(SAMPLE_CARD);
  assert.equal(h.controller.state.serverClip.status, "loading");

  // Record and save take B while initial restore GET is still pending
  const uploadB = deferred();
  h.queues.upload.push(uploadB.promise);
  h.controller.setConsent(true);
  await h.controller.startRecording();
  h.recorders.at(-1).chunkLabel = "take-B";
  h.controller.stopRecording();
  assert.equal(h.controller.state.captureState, "uploading");

  // Queue authoritative recovery GET returning take A
  const recoveryGet = deferred();
  h.queues.get.push(recoveryGet.promise);

  // Replacement POST fails with 503
  uploadB.resolve({
    ok: false,
    status: 503,
    data: null,
    error: "Service unavailable (503)",
  });
  await Promise.resolve();
  await Promise.resolve();

  // Even when the initial restore GET resolves 200 with take A, recovery GET resolves cleanly
  initialGet.resolve({
    ok: true,
    status: 200,
    blob: makeBlob("take-A-initial"),
    mediaType: "audio/webm",
    sizeBytes: 14,
    error: "",
  });
  recoveryGet.resolve({
    ok: true,
    status: 200,
    blob: makeBlob("take-A-recovered"),
    mediaType: "audio/webm",
    sizeBytes: 16,
    error: "",
  });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(h.controller.state.captureState, "idle");
  assert.equal(h.controller.state.serverClip.status, "saved");
  assert.match(h.controller.state.serverClip.objectUrl, /take-A-recovered/);
  assert.match(h.controller.state.captureError, /503/);

  // Delete control remains functional on recovered take A
  await h.controller.deleteRecording();
  assert.equal(h.controller.state.serverClip.status, "none");

  // Also verify if recovery GET also fails with 503, UI enters restore_error (Retry/Delete available), not loading
  h.controller.deactivate();
  const initialGet2 = deferred();
  const recoveryGet2 = deferred();
  h.queues.get.push(initialGet2.promise, recoveryGet2.promise);
  h.controller.openCard(SAMPLE_CARD);
  assert.equal(h.controller.state.serverClip.status, "loading");

  const uploadB2 = deferred();
  h.queues.upload.push(uploadB2.promise);
  h.controller.setConsent(true);
  await h.controller.startRecording();
  h.controller.stopRecording();

  uploadB2.resolve({ ok: false, status: 503, data: null, error: "Service unavailable (503)" });
  await Promise.resolve();
  await Promise.resolve();

  recoveryGet2.resolve({
    ok: false,
    status: 503,
    blob: null,
    mediaType: "",
    sizeBytes: 0,
    error: "Service unavailable (503)",
  });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(h.controller.state.captureState, "idle");
  assert.equal(h.controller.state.serverClip.status, "restore_error");
  assert.match(h.controller.state.serverClip.error, /503/);
});

test("#140 withdrawing consent during upload aborts POST signal and never installs late 201 as saved clip", async () => {
  // Case A: upload respects AbortSignal and resolves aborted
  {
    const h = createFakeHarness();
    h.controller.openCard(SAMPLE_CARD);
    await Promise.resolve();
    await Promise.resolve();

    const uploadDef = deferred();
    h.queues.upload.push(uploadDef.promise);
    h.controller.setConsent(true);
    await h.controller.startRecording();
    h.controller.stopRecording();
    assert.equal(h.controller.state.captureState, "uploading");
    assert.equal(h.calls.upload.length, 1);

    const signal = h.calls.upload[0].opts.signal;
    assert.ok(signal, "uploadPronunciationRecording must receive an AbortSignal");
    assert.equal(signal.aborted, false);

    // Withdraw consent while "Guardando grabación…" is visible
    h.controller.setConsent(false);
    assert.equal(signal.aborted, true);
    assert.equal(h.controller.state.captureState, "idle");

    uploadDef.resolve({
      ok: false,
      status: -1,
      data: null,
      error: "Solicitud cancelada",
      aborted: true,
    });
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(h.controller.state.serverClip.status, "none");
    assert.equal(h.controller.state.captureError, "");
    assert.equal(h.activeUrls.size, 0);
  }

  // Case B: server returns 201 despite abort -> must NOT install as saved clip and must DELETE on server
  {
    const h = createFakeHarness();
    h.controller.openCard(SAMPLE_CARD);
    await Promise.resolve();
    await Promise.resolve();

    const uploadDef = deferred();
    h.queues.upload.push(uploadDef.promise);
    h.controller.setConsent(true);
    await h.controller.startRecording();
    h.controller.stopRecording();
    assert.equal(h.controller.state.captureState, "uploading");

    const signal = h.calls.upload[0].opts.signal;
    assert.ok(signal);
    h.controller.setConsent(false);
    assert.equal(signal.aborted, true);

    // Late 201 arrives after consent was withdrawn
    uploadDef.resolve({
      ok: true,
      status: 201,
      data: { card_id: "42", media_type: "audio/webm", size_bytes: 6, expires_in_seconds: 3600 },
      error: "",
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(h.calls.del.length, 1);
    assert.equal(h.controller.state.captureState, "idle");
    assert.equal(h.controller.state.serverClip.status, "none");
    assert.equal(h.controller.state.serverClip.objectUrl, "");
    assert.equal(h.activeUrls.size, 0);
  }
});
