import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_RECORDING_BYTES,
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

function makeBlob(text, type = "audio/webm") {
  return new Blob([text], { type });
}

function createFakeUrlRegistry() {
  let seq = 0;
  const active = new Map();
  const revoked = [];
  return {
    createObjectUrl(blob) {
      seq += 1;
      const url = `blob:test/${seq}`;
      active.set(url, blob);
      return url;
    },
    revokeObjectUrl(url) {
      revoked.push(url);
      active.delete(url);
    },
    active,
    revoked,
  };
}

function createFakeMediaHarness({ chunkText = "take-audio", mimeType = "audio/webm" } = {}) {
  let streamRequests = [];
  let recorders = [];

  class FakeMediaRecorder {
    static isTypeSupported(type) {
      return type.startsWith("audio/webm");
    }

    constructor(stream, options = {}) {
      this.stream = stream;
      this.mimeType = options.mimeType || mimeType;
      this.state = "inactive";
      this.ondataavailable = null;
      this.onstop = null;
      this.onerror = null;
      recorders.push(this);
    }

    start() {
      this.state = "recording";
    }

    stop() {
      this.state = "inactive";
      if (this.ondataavailable) {
        this.ondataavailable({ data: makeBlob(chunkText, this.mimeType) });
      }
      if (this.onstop) {
        this.onstop();
      }
    }
  }

  function makeStream() {
    let stopped = false;
    return {
      getTracks() {
        return [
          {
            stop() {
              stopped = true;
            },
          },
        ];
      },
      isStopped() {
        return stopped;
      },
    };
  }

  return {
    FakeMediaRecorder,
    streamRequests,
    recorders,
    setChunkText(nextText) {
      chunkText = nextText;
    },
    makeStream,
    getMediaDevices(handler) {
      return {
        getUserMedia(constraints) {
          const req = deferred();
          streamRequests.push({ constraints, req });
          if (handler) return handler(constraints, req);
          return req.promise;
        },
      };
    },
  };
}

function makeCard(overrides = {}) {
  return {
    card_id: "42",
    deck_id: "1",
    front: "Say the phrase clearly",
    back: "Deploy the service cleanly",
    kind: "pronunciation",
    explanation: "Stress deploy and service.",
    ...overrides,
  };
}

test("eligibility matches backend pronunciation card kinds", () => {
  for (const kind of ["pronunciation", "vocabulary", "sentence", "interview_phrase", "listening"]) {
    assert.equal(isPronunciationEligible({ kind }), true);
  }
  for (const kind of ["cloze", "behavioral", "es_en"]) {
    assert.equal(isPronunciationEligible({ kind }), false);
  }
  assert.equal(isPronunciationEligible(null), false);
});

test("#22 workflow: listen, shadow, consent-gated record, compare (no numeric score), and delete", async () => {
  const urls = createFakeUrlRegistry();
  const media = createFakeMediaHarness({ chunkText: "take-1" });
  const calls = [];

  const api = {
    async pronunciationAudio(cardId) {
      calls.push(["audio", cardId]);
      return { ok: true, status: 200, blob: makeBlob("ref-audio", "audio/mpeg"), error: "" };
    },
    async getPronunciationRecording(cardId) {
      calls.push(["get", cardId]);
      return { ok: false, status: 404, blob: null, mediaType: "", error: "Not found" };
    },
    async uploadPronunciationRecording(cardId, blob, opts) {
      calls.push(["post", cardId, await blob.text(), opts.mediaType]);
      return {
        ok: true,
        status: 201,
        data: { card_id: cardId, media_type: opts.mediaType, size_bytes: blob.size, expires_in_seconds: 3600 },
        error: "",
      };
    },
    async comparePronunciation(cardId, payload) {
      calls.push(["compare", cardId, payload]);
      return {
        ok: true,
        status: 200,
        data: {
          card_id: cardId,
          deck_id: "1",
          kind: "pronunciation",
          reference_text: "Deploy the service cleanly",
          card_explanation: "Stress deploy and service.",
          has_recording: true,
          recording_status: "recorded",
          matched_terms: ["deploy", "service"],
          missing_terms: ["the", "cleanly"],
          extra_terms: [],
          intelligibility_focus: "Listen for clear content words and natural phrase breaks.",
          pronunciation_notes: [
            "Stress the words that carry meaning. Pause between clauses.",
            "Stress deploy and service.",
            "Slow down on cleanly",
          ],
          workflow_steps: ["Listen", "Shadow", "Record or repeat aloud", "Compare and self-grade"],
          evaluation_disclaimer: "Term matching uses your transcript. Audio is for self-review.",
        },
        error: "",
      };
    },
    async deletePronunciationRecording(cardId) {
      calls.push(["delete", cardId]);
      return { ok: true, status: 204, data: null, error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    getMediaDevices: () => media.getMediaDevices(() => Promise.resolve(media.makeStream())),
    getMediaRecorderCtor: () => media.FakeMediaRecorder,
    createObjectUrl: urls.createObjectUrl,
    revokeObjectUrl: urls.revokeObjectUrl,
  });

  ctrl.activateCard(makeCard());
  await Promise.resolve();

  // Listen & shadow
  await ctrl.loadReferenceAudio();
  assert.ok(ctrl.getState().referenceAudioUrl);
  ctrl.markShadowPass();
  assert.equal(ctrl.getState().shadowLoopCount, 1);

  // Consent required before recording
  assert.equal(ctrl.getState().canRecord, false);
  await ctrl.startRecording();
  assert.equal(ctrl.getState().captureState, "idle");
  assert.ok(ctrl.getState().captureError.length > 0);

  // Grant consent -> record -> stop -> upload
  ctrl.setConsent(true);
  assert.equal(ctrl.getState().canRecord, true);
  await ctrl.startRecording();
  assert.equal(ctrl.getState().captureState, "recording");
  await ctrl.stopRecording();

  const saved = ctrl.getState();
  assert.equal(saved.hasServerRecording, true);
  assert.equal(saved.serverStatus, "saved");
  assert.ok(saved.serverAudioUrl);
  assert.equal(saved.canDelete, true);

  // Compare focuses on intelligibility & pronunciation notes, without numeric scoring
  ctrl.setSpokenTranscript("deploy service");
  ctrl.setLearnerNotes("Slow down on cleanly");
  await ctrl.compare();

  const compared = ctrl.getState();
  assert.equal(compared.comparison.recording_status, "recorded");
  assert.equal(compared.comparison.intelligibility_focus.includes("clear content words"), true);
  assert.equal("score" in compared.comparison, false);
  assert.equal("accuracy" in compared.comparison, false);

  // Delete removes clip and revokes local object URL
  const urlBeforeDelete = compared.serverAudioUrl;
  await ctrl.deleteRecording();
  assert.equal(ctrl.getState().hasServerRecording, false);
  assert.equal(ctrl.getState().serverAudioUrl, "");
  assert.equal(urls.revoked.includes(urlBeforeDelete), true);
  assert.equal(ctrl.getState().comparison, null);
});

test("#22 demo mode never calls backend API endpoints", async () => {
  const urls = createFakeUrlRegistry();
  const media = createFakeMediaHarness({ chunkText: "demo-clip" });
  let apiCalled = false;
  const failApi = new Proxy(
    {},
    {
      get() {
        return () => {
          apiCalled = true;
          throw new Error("API must not be called in demo mode");
        };
      },
    }
  );

  const card = makeCard();
  const ctrl = createPronunciationController({
    api: failApi,
    getMediaDevices: () => media.getMediaDevices(() => Promise.resolve(media.makeStream())),
    getMediaRecorderCtor: () => media.FakeMediaRecorder,
    createObjectUrl: urls.createObjectUrl,
    revokeObjectUrl: urls.revokeObjectUrl,
    isDemoMode: () => true,
    getDemoCard: () => card,
  });

  ctrl.activateCard(card);
  await ctrl.loadReferenceAudio();
  assert.ok(ctrl.getState().referenceAudioError.includes("Datos demo"));

  ctrl.setConsent(true);
  await ctrl.startRecording();
  await ctrl.stopRecording();
  assert.equal(ctrl.getState().hasServerRecording, true);

  ctrl.setSpokenTranscript("Deploy service");
  await ctrl.compare();
  assert.equal(ctrl.getState().comparison.recording_status, "recorded");
  assert.deepEqual(ctrl.getState().comparison.matched_terms, ["deploy", "service"]);

  await ctrl.deleteRecording();
  assert.equal(ctrl.getState().hasServerRecording, false);
  assert.equal(apiCalled, false);
});

test("#136.1a: preserve restored take A if user starts and cancels take B before GET resolves", async () => {
  const urls = createFakeUrlRegistry();
  const media = createFakeMediaHarness({ chunkText: "take-B" });
  const restoreDef = deferred();

  const api = {
    getPronunciationRecording: () => restoreDef.promise,
    deletePronunciationRecording: async () => ({ ok: true, status: 204, data: null, error: "" }),
  };

  const ctrl = createPronunciationController({
    api,
    getMediaDevices: () => media.getMediaDevices(),
    getMediaRecorderCtor: () => media.FakeMediaRecorder,
    createObjectUrl: urls.createObjectUrl,
    revokeObjectUrl: urls.revokeObjectUrl,
  });

  ctrl.activateCard(makeCard());
  ctrl.setConsent(true);

  // Start take B while restore GET is still pending (captureState = requesting_mic)
  const micPromise = ctrl.startRecording();
  assert.equal(ctrl.getState().captureState, "requesting_mic");

  // Restore GET resolves with take A while mic prompt is pending
  restoreDef.resolve({
    ok: true,
    status: 200,
    blob: makeBlob("take-A"),
    mediaType: "audio/webm",
    error: "",
  });
  await restoreDef.promise;
  await Promise.resolve();

  // Mic resolves and enters recording
  const stream = media.makeStream();
  media.streamRequests[0].req.resolve(stream);
  await micPromise;
  assert.equal(ctrl.getState().captureState, "recording");

  // Cancel take B: take A must STILL be preserved with playable URL and Delete enabled
  ctrl.cancelRecording();
  const state = ctrl.getState();
  assert.equal(state.captureState, "idle");
  assert.equal(state.hasServerRecording, true);
  assert.equal(state.serverStatus, "saved");
  assert.ok(state.serverAudioUrl);
  assert.equal(await urls.active.get(state.serverAudioUrl).text(), "take-A");
  assert.equal(state.canDelete, true);
  assert.equal(stream.isStopped(), true);
});

test("#136.1b: transient restore GET failure provides retry and delete recovery controls", async () => {
  const urls = createFakeUrlRegistry();
  let getAttempt = 0;

  const api = {
    async getPronunciationRecording() {
      getAttempt += 1;
      if (getAttempt === 1) {
        return {
          ok: false,
          status: 503,
          blob: null,
          mediaType: "",
          error: "Service temporarily unavailable (503)",
        };
      }
      return {
        ok: true,
        status: 200,
        blob: makeBlob("recovered-take"),
        mediaType: "audio/webm",
        error: "",
      };
    },
    async deletePronunciationRecording() {
      return { ok: true, status: 204, data: null, error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    createObjectUrl: urls.createObjectUrl,
    revokeObjectUrl: urls.revokeObjectUrl,
  });

  ctrl.activateCard(makeCard());
  await new Promise((r) => setTimeout(r, 0));

  const failed = ctrl.getState();
  assert.equal(failed.serverStatus, "error");
  assert.ok(failed.serverError.includes("503"));
  assert.equal(failed.canRetryRestore, true);
  assert.equal(failed.canDelete, true);

  // Retrying restore recovers the clip
  await ctrl.restoreRecording();
  const recovered = ctrl.getState();
  assert.equal(recovered.serverStatus, "saved");
  assert.equal(recovered.hasServerRecording, true);
  assert.equal(recovered.canRetryRestore, false);
  assert.equal(recovered.canDelete, true);
});

test("#136.2: automatic microphone-denied fallback invalidates in-flight comparison and disables Compare during requesting_mic", async () => {
  const urls = createFakeUrlRegistry();
  const media = createFakeMediaHarness();
  const compareDef = deferred();
  let compareAborted = false;

  const api = {
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: makeBlob("take-A"),
      mediaType: "audio/webm",
      error: "",
    }),
    comparePronunciation: (_cardId, _payload, { signal } = {}) => {
      if (signal) {
        signal.addEventListener("abort", () => {
          compareAborted = true;
        });
      }
      return compareDef.promise;
    },
  };

  const ctrl = createPronunciationController({
    api,
    getMediaDevices: () => media.getMediaDevices(),
    getMediaRecorderCtor: () => media.FakeMediaRecorder,
    createObjectUrl: urls.createObjectUrl,
    revokeObjectUrl: urls.revokeObjectUrl,
  });

  ctrl.activateCard(makeCard());
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(ctrl.getState().hasServerRecording, true);
  assert.equal(ctrl.getState().canCompare, true);

  // Trigger Compare (in-flight with microphone_available: true)
  const comparePromise = ctrl.compare();
  assert.equal(ctrl.getState().comparing, true);

  // Start recording -> enters requesting_mic (Compare must also be disabled)
  ctrl.setConsent(true);
  const micPromise = ctrl.startRecording();
  assert.equal(ctrl.getState().captureState, "requesting_mic");
  assert.equal(ctrl.getState().canCompare, false);

  // getUserMedia rejects -> switches to automatic fallback and invalidates in-flight compare
  const deniedErr = new Error("Permission denied");
  deniedErr.name = "NotAllowedError";
  media.streamRequests[0].req.reject(deniedErr);
  await micPromise;

  assert.equal(ctrl.getState().microphoneMode, "fallback");
  assert.equal(ctrl.getState().comparing, false);
  assert.equal(compareAborted, true);

  // Late recorded-mode comparison response arrives -> MUST be ignored in fallback mode
  compareDef.resolve({
    ok: true,
    status: 200,
    data: {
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

  assert.equal(ctrl.getState().microphoneMode, "fallback");
  assert.equal(ctrl.getState().comparison, null);
});

test("#138.1: cross-navigation upload 201 reconciles per-card state after reopen GET 404", async () => {
  const urls = createFakeUrlRegistry();
  const media = createFakeMediaHarness({ chunkText: "first-take" });
  const uploadDef = deferred();
  let getCount = 0;

  const api = {
    async getPronunciationRecording() {
      getCount += 1;
      // Both initial open and reopen happen before server finishes storing the upload
      return { ok: false, status: 404, blob: null, mediaType: "", error: "Recording not found" };
    },
    uploadPronunciationRecording: () => uploadDef.promise,
    deletePronunciationRecording: async () => ({ ok: true, status: 204, data: null, error: "" }),
  };

  const ctrl = createPronunciationController({
    api,
    getMediaDevices: () => media.getMediaDevices(() => Promise.resolve(media.makeStream())),
    getMediaRecorderCtor: () => media.FakeMediaRecorder,
    createObjectUrl: urls.createObjectUrl,
    revokeObjectUrl: urls.revokeObjectUrl,
  });

  const card = makeCard();
  ctrl.activateCard(card);
  await new Promise((r) => setTimeout(r, 0));

  // Record and stop take 1 -> POST is now pending
  ctrl.setConsent(true);
  await ctrl.startRecording();
  const stopPromise = ctrl.stopRecording();
  assert.equal(ctrl.getState().uploading, true);

  // Navigate away while POST is pending
  ctrl.deactivateView();

  // Reopen the same card before POST finishes -> restore GET returns 404
  ctrl.activateCard(card);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(getCount, 2);
  assert.equal(ctrl.getState().uploading, true);

  // Upload POST later resolves with 201 -> MUST reconcile and show saved clip + Delete
  uploadDef.resolve({
    ok: true,
    status: 201,
    data: { card_id: card.card_id, media_type: "audio/webm", size_bytes: 10, expires_in_seconds: 3600 },
    error: "",
  });
  await stopPromise;

  const reconciled = ctrl.getState();
  assert.equal(reconciled.uploading, false);
  assert.equal(reconciled.serverStatus, "saved");
  assert.equal(reconciled.hasServerRecording, true);
  assert.ok(reconciled.serverAudioUrl);
  assert.equal(await urls.active.get(reconciled.serverAudioUrl).text(), "first-take");
  assert.equal(reconciled.canDelete, true);
});

test("#138.2: bfcache / reopen during pending DELETE 204 removes recreated player and revokes URL", async () => {
  const urls = createFakeUrlRegistry();
  const deleteDef = deferred();

  const api = {
    async getPronunciationRecording() {
      // Server still returns take A until DELETE commits
      return {
        ok: true,
        status: 200,
        blob: makeBlob("take-A"),
        mediaType: "audio/webm",
        error: "",
      };
    },
    deletePronunciationRecording: () => deleteDef.promise,
  };

  const ctrl = createPronunciationController({
    api,
    createObjectUrl: urls.createObjectUrl,
    revokeObjectUrl: urls.revokeObjectUrl,
  });

  const card = makeCard();
  ctrl.activateCard(card);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(ctrl.getState().hasServerRecording, true);

  // Start Delete (pending)
  const deletePromise = ctrl.deleteRecording();
  assert.equal(ctrl.getState().deleting, true);

  // Navigate away via pagehide, then return via bfcache pageshow while Delete is pending
  ctrl.handlePageHide();
  ctrl.handlePageShow({ persisted: true });
  await new Promise((r) => setTimeout(r, 0));

  // Restore GET read take A before DELETE finished and recreated a local URL
  const recreatedUrl = ctrl.getState().serverAudioUrl;
  assert.ok(recreatedUrl);
  assert.equal(ctrl.getState().hasServerRecording, true);

  // DELETE resolves 204 -> MUST NOT be discarded; removes clip and revokes recreated URL
  deleteDef.resolve({ ok: true, status: 204, data: null, error: "" });
  await deletePromise;

  const afterDelete = ctrl.getState();
  assert.equal(afterDelete.deleting, false);
  assert.equal(afterDelete.serverStatus, "none");
  assert.equal(afterDelete.hasServerRecording, false);
  assert.equal(afterDelete.serverAudioUrl, "");
  assert.equal(urls.revoked.includes(recreatedUrl), true);
  assert.equal(urls.active.size, 0);
});

test("#138.2 (reverse order): stale GET 200 resolving after DELETE 204 cannot resurrect deleted audio", async () => {
  const urls = createFakeUrlRegistry();
  const deleteDef = deferred();
  const lateGetDef = deferred();
  let getCount = 0;

  const api = {
    getPronunciationRecording() {
      getCount += 1;
      if (getCount === 1) {
        return Promise.resolve({
          ok: true,
          status: 200,
          blob: makeBlob("take-A"),
          mediaType: "audio/webm",
          error: "",
        });
      }
      return lateGetDef.promise;
    },
    deletePronunciationRecording: () => deleteDef.promise,
  };

  const ctrl = createPronunciationController({
    api,
    createObjectUrl: urls.createObjectUrl,
    revokeObjectUrl: urls.revokeObjectUrl,
  });

  ctrl.activateCard(makeCard());
  await new Promise((r) => setTimeout(r, 0));

  const deletePromise = ctrl.deleteRecording();
  ctrl.handlePageHide();
  ctrl.handlePageShow({ persisted: true });

  // DELETE 204 finishes first
  deleteDef.resolve({ ok: true, status: 204, data: null, error: "" });
  await deletePromise;
  assert.equal(ctrl.getState().hasServerRecording, false);

  // Late GET 200 (started before DELETE finished) resolves -> MUST be discarded
  lateGetDef.resolve({
    ok: true,
    status: 200,
    blob: makeBlob("take-A"),
    mediaType: "audio/webm",
    error: "",
  });
  await lateGetDef.promise;
  await Promise.resolve();

  assert.equal(ctrl.getState().serverStatus, "none");
  assert.equal(ctrl.getState().hasServerRecording, false);
  assert.equal(ctrl.getState().serverAudioUrl, "");
  assert.equal(urls.active.size, 0);
});

test("#138.3 (DELETE 503 then POST 201): UI reflects server's active take B, not stale take A", async () => {
  const urls = createFakeUrlRegistry();
  const media = createFakeMediaHarness({ chunkText: "take-B" });
  const uploadDef = deferred();
  const deleteDef = deferred();

  const api = {
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: makeBlob("take-A"),
      mediaType: "audio/webm",
      error: "",
    }),
    uploadPronunciationRecording: () => uploadDef.promise,
    deletePronunciationRecording: () => deleteDef.promise,
  };

  const ctrl = createPronunciationController({
    api,
    getMediaDevices: () => media.getMediaDevices(() => Promise.resolve(media.makeStream())),
    getMediaRecorderCtor: () => media.FakeMediaRecorder,
    createObjectUrl: urls.createObjectUrl,
    revokeObjectUrl: urls.revokeObjectUrl,
  });

  ctrl.activateCard(makeCard());
  await new Promise((r) => setTimeout(r, 0));
  const urlA = ctrl.getState().serverAudioUrl;
  assert.equal(await urls.active.get(urlA).text(), "take-A");

  // Upload replacement take B
  ctrl.setConsent(true);
  await ctrl.startRecording();
  const stopPromise = ctrl.stopRecording();
  assert.equal(ctrl.getState().uploading, true);

  // Click Delete before upload B finishes
  const deletePromise = ctrl.deleteRecording();
  assert.equal(ctrl.getState().deleting, true);

  // DELETE fails with 503 first
  deleteDef.resolve({ ok: false, status: 503, data: null, error: "Service unavailable (503)" });
  await deletePromise;

  // Replacement POST B succeeds with 201 -> MUST update playback to take B
  uploadDef.resolve({
    ok: true,
    status: 201,
    data: { card_id: "42", media_type: "audio/webm", size_bytes: 6, expires_in_seconds: 3600 },
    error: "",
  });
  await stopPromise;

  const finalState = ctrl.getState();
  assert.equal(finalState.hasServerRecording, true);
  assert.ok(finalState.serverAudioUrl);
  assert.notEqual(finalState.serverAudioUrl, urlA);
  assert.equal(await urls.active.get(finalState.serverAudioUrl).text(), "take-B");
  assert.equal(urls.revoked.includes(urlA), true);
  assert.equal(finalState.canDelete, true);
});

test("#138.3 (POST 201 then DELETE 503): failed DELETE preserves active take B, not stale take A", async () => {
  const urls = createFakeUrlRegistry();
  const media = createFakeMediaHarness({ chunkText: "take-B" });
  const uploadDef = deferred();
  const deleteDef = deferred();

  const api = {
    getPronunciationRecording: async () => ({
      ok: true,
      status: 200,
      blob: makeBlob("take-A"),
      mediaType: "audio/webm",
      error: "",
    }),
    uploadPronunciationRecording: () => uploadDef.promise,
    deletePronunciationRecording: () => deleteDef.promise,
  };

  const ctrl = createPronunciationController({
    api,
    getMediaDevices: () => media.getMediaDevices(() => Promise.resolve(media.makeStream())),
    getMediaRecorderCtor: () => media.FakeMediaRecorder,
    createObjectUrl: urls.createObjectUrl,
    revokeObjectUrl: urls.revokeObjectUrl,
  });

  ctrl.activateCard(makeCard());
  await new Promise((r) => setTimeout(r, 0));
  const urlA = ctrl.getState().serverAudioUrl;

  ctrl.setConsent(true);
  await ctrl.startRecording();
  const stopPromise = ctrl.stopRecording();
  const deletePromise = ctrl.deleteRecording();

  // Replacement POST B succeeds with 201 first
  uploadDef.resolve({
    ok: true,
    status: 201,
    data: { card_id: "42", media_type: "audio/webm", size_bytes: 6, expires_in_seconds: 3600 },
    error: "",
  });
  await stopPromise;
  const urlB = ctrl.getState().serverAudioUrl;
  assert.equal(await urls.active.get(urlB).text(), "take-B");

  // DELETE then fails with 503 -> MUST stay on take B and surface delete error
  deleteDef.resolve({ ok: false, status: 503, data: null, error: "Service unavailable (503)" });
  await deletePromise;

  const finalState = ctrl.getState();
  assert.equal(finalState.hasServerRecording, true);
  assert.equal(finalState.serverAudioUrl, urlB);
  assert.notEqual(finalState.serverAudioUrl, urlA);
  assert.equal(await urls.active.get(finalState.serverAudioUrl).text(), "take-B");
  assert.ok(finalState.serverError.includes("503"));
  assert.equal(finalState.canDelete, true);
});

test("rejects recordings over 512 KiB without calling upload API", async () => {
  const urls = createFakeUrlRegistry();
  const oversized = "x".repeat(MAX_RECORDING_BYTES + 1);
  const media = createFakeMediaHarness({ chunkText: oversized });
  let uploadCalled = false;

  const api = {
    getPronunciationRecording: async () => ({ ok: false, status: 404, blob: null, mediaType: "", error: "" }),
    uploadPronunciationRecording: async () => {
      uploadCalled = true;
      return { ok: true, status: 201, data: null, error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    getMediaDevices: () => media.getMediaDevices(() => Promise.resolve(media.makeStream())),
    getMediaRecorderCtor: () => media.FakeMediaRecorder,
    createObjectUrl: urls.createObjectUrl,
    revokeObjectUrl: urls.revokeObjectUrl,
  });

  ctrl.activateCard(makeCard());
  await new Promise((r) => setTimeout(r, 0));
  ctrl.setConsent(true);
  await ctrl.startRecording();
  await ctrl.stopRecording();

  assert.equal(uploadCalled, false);
  assert.ok(ctrl.getState().captureError.includes("512 KiB"));
});

test("#22 consent withdrawal during pending getUserMedia cancels mic request, releases tracks, and prevents upload", async () => {
  const urls = createFakeUrlRegistry();
  const media = createFakeMediaHarness({ chunkText: "unconsented-take" });
  let uploadCalled = false;

  const api = {
    getPronunciationRecording: async () => ({
      ok: false,
      status: 404,
      blob: null,
      mediaType: "",
      error: "Not found",
    }),
    uploadPronunciationRecording: async () => {
      uploadCalled = true;
      return { ok: true, status: 201, data: null, error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    getMediaDevices: () => media.getMediaDevices(),
    getMediaRecorderCtor: () => media.FakeMediaRecorder,
    createObjectUrl: urls.createObjectUrl,
    revokeObjectUrl: urls.revokeObjectUrl,
  });

  ctrl.activateCard(makeCard());
  await new Promise((r) => setTimeout(r, 0));

  ctrl.setConsent(true);
  const micPromise = ctrl.startRecording();
  assert.equal(ctrl.getState().captureState, "requesting_mic");

  // Withdraw consent while getUserMedia is still pending
  ctrl.setConsent(false);
  assert.equal(ctrl.getState().consentGranted, false);
  assert.equal(ctrl.getState().captureState, "idle");
  assert.equal(ctrl.getState().canRecord, false);

  // Late getUserMedia resolution must immediately release tracks and stay out of recording
  const stream = media.makeStream();
  media.streamRequests[0].req.resolve(stream);
  await micPromise;

  assert.equal(stream.isStopped(), true);
  assert.equal(media.recorders.length, 0);
  assert.equal(ctrl.getState().captureState, "idle");
  assert.equal(ctrl.getState().consentGranted, false);

  // Stopping cannot upload anything
  await ctrl.stopRecording();
  assert.equal(uploadCalled, false);
  assert.equal(ctrl.getState().hasServerRecording, false);
});

test("#22 consent withdrawal while actively recording stops tracks and prevents upload", async () => {
  const urls = createFakeUrlRegistry();
  const media = createFakeMediaHarness({ chunkText: "aborted-take" });
  let uploadCalled = false;

  const api = {
    getPronunciationRecording: async () => ({
      ok: false,
      status: 404,
      blob: null,
      mediaType: "",
      error: "Not found",
    }),
    uploadPronunciationRecording: async () => {
      uploadCalled = true;
      return { ok: true, status: 201, data: null, error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    getMediaDevices: () => media.getMediaDevices(),
    getMediaRecorderCtor: () => media.FakeMediaRecorder,
    createObjectUrl: urls.createObjectUrl,
    revokeObjectUrl: urls.revokeObjectUrl,
  });

  ctrl.activateCard(makeCard());
  await new Promise((r) => setTimeout(r, 0));

  ctrl.setConsent(true);
  const micPromise = ctrl.startRecording();
  const stream = media.makeStream();
  media.streamRequests[0].req.resolve(stream);
  await micPromise;
  assert.equal(ctrl.getState().captureState, "recording");

  // Withdraw consent mid-recording
  ctrl.setConsent(false);
  assert.equal(ctrl.getState().captureState, "idle");
  assert.equal(stream.isStopped(), true);
  assert.equal(uploadCalled, false);
  assert.equal(ctrl.getState().hasServerRecording, false);
});

test("#138 POST 201 settling after DELETE 204 reconciles against server ground truth (take B saved)", async () => {
  const urls = createFakeUrlRegistry();
  const media = createFakeMediaHarness({ chunkText: "take-B" });
  const uploadDef = deferred();
  const deleteDef = deferred();
  let serverClip = "take-A";
  let getCount = 0;

  const api = {
    async getPronunciationRecording() {
      getCount += 1;
      if (!serverClip) {
        return { ok: false, status: 404, blob: null, mediaType: "", error: "Not found" };
      }
      return {
        ok: true,
        status: 200,
        blob: makeBlob(serverClip),
        mediaType: "audio/webm",
        error: "",
      };
    },
    uploadPronunciationRecording: () => uploadDef.promise,
    deletePronunciationRecording: () => deleteDef.promise,
  };

  const ctrl = createPronunciationController({
    api,
    getMediaDevices: () => media.getMediaDevices(() => Promise.resolve(media.makeStream())),
    getMediaRecorderCtor: () => media.FakeMediaRecorder,
    createObjectUrl: urls.createObjectUrl,
    revokeObjectUrl: urls.revokeObjectUrl,
  });

  ctrl.activateCard(makeCard());
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(getCount, 1);
  assert.equal(await urls.active.get(ctrl.getState().serverAudioUrl).text(), "take-A");

  // Replacement POST B starts first
  ctrl.setConsent(true);
  await ctrl.startRecording();
  const stopPromise = ctrl.stopRecording();
  assert.equal(ctrl.getState().uploading, true);

  // DELETE starts while POST B is still in-flight
  const deletePromise = ctrl.deleteRecording();
  assert.equal(ctrl.getState().deleting, true);

  // Server processes DELETE first (removes take A -> 204)
  serverClip = null;
  deleteDef.resolve({ ok: true, status: 204, data: null, error: "" });
  await deletePromise;
  assert.equal(ctrl.getState().deleting, false);
  assert.equal(ctrl.getState().uploading, true);

  // Server then processes POST B (saves take B -> 201)
  serverClip = "take-B";
  uploadDef.resolve({
    ok: true,
    status: 201,
    data: { card_id: "42", media_type: "audio/webm", size_bytes: 6, expires_in_seconds: 3600 },
    error: "",
  });
  await stopPromise;

  const finalState = ctrl.getState();
  assert.equal(getCount, 2);
  assert.equal(finalState.uploading, false);
  assert.equal(finalState.deleting, false);
  assert.equal(finalState.serverStatus, "saved");
  assert.equal(finalState.hasServerRecording, true);
  assert.ok(finalState.serverAudioUrl);
  assert.equal(await urls.active.get(finalState.serverAudioUrl).text(), "take-B");
  assert.equal(finalState.canDelete, true);
});

test("#138 POST 201 settling after DELETE 204 stays none when server confirms 404", async () => {
  const urls = createFakeUrlRegistry();
  const media = createFakeMediaHarness({ chunkText: "take-B" });
  const uploadDef = deferred();
  const deleteDef = deferred();
  let serverClip = "take-A";
  let getCount = 0;

  const api = {
    async getPronunciationRecording() {
      getCount += 1;
      if (!serverClip) {
        return { ok: false, status: 404, blob: null, mediaType: "", error: "Not found" };
      }
      return {
        ok: true,
        status: 200,
        blob: makeBlob(serverClip),
        mediaType: "audio/webm",
        error: "",
      };
    },
    uploadPronunciationRecording: () => uploadDef.promise,
    deletePronunciationRecording: () => deleteDef.promise,
  };

  const ctrl = createPronunciationController({
    api,
    getMediaDevices: () => media.getMediaDevices(() => Promise.resolve(media.makeStream())),
    getMediaRecorderCtor: () => media.FakeMediaRecorder,
    createObjectUrl: urls.createObjectUrl,
    revokeObjectUrl: urls.revokeObjectUrl,
  });

  ctrl.activateCard(makeCard());
  await new Promise((r) => setTimeout(r, 0));

  ctrl.setConsent(true);
  await ctrl.startRecording();
  const stopPromise = ctrl.stopRecording();
  const deletePromise = ctrl.deleteRecording();

  // Server executed POST B then DELETE -> nothing remains on server
  serverClip = null;
  deleteDef.resolve({ ok: true, status: 204, data: null, error: "" });
  await deletePromise;

  uploadDef.resolve({
    ok: true,
    status: 201,
    data: { card_id: "42", media_type: "audio/webm", size_bytes: 6, expires_in_seconds: 3600 },
    error: "",
  });
  await stopPromise;

  const finalState = ctrl.getState();
  assert.equal(getCount, 2);
  assert.equal(finalState.serverStatus, "none");
  assert.equal(finalState.hasServerRecording, false);
  assert.equal(finalState.serverAudioUrl, "");
  assert.equal(finalState.canDelete, false);
});

test("#136 transient restore 503 after pagehide/pageshow enables Retry alongside Delete and recovers playback", async () => {
  const urls = createFakeUrlRegistry();
  let getAttempt = 0;

  const api = {
    async getPronunciationRecording() {
      getAttempt += 1;
      if (getAttempt === 2) {
        return {
          ok: false,
          status: 503,
          blob: null,
          mediaType: "",
          error: "Service temporarily unavailable (503)",
        };
      }
      return {
        ok: true,
        status: 200,
        blob: makeBlob("take-A"),
        mediaType: "audio/webm",
        error: "",
      };
    },
    async deletePronunciationRecording() {
      return { ok: true, status: 204, data: null, error: "" };
    },
  };

  const ctrl = createPronunciationController({
    api,
    createObjectUrl: urls.createObjectUrl,
    revokeObjectUrl: urls.revokeObjectUrl,
  });

  ctrl.activateCard(makeCard());
  await new Promise((r) => setTimeout(r, 0));
  const initialUrl = ctrl.getState().serverAudioUrl;
  assert.ok(initialUrl);
  assert.equal(ctrl.getState().serverStatus, "saved");

  // Browser navigation revokes serverAudioUrl
  ctrl.handlePageHide();
  assert.equal(urls.revoked.includes(initialUrl), true);
  assert.equal(ctrl.getState().serverAudioUrl, "");

  // Browser Back (bfcache pageshow) triggers restore GET which fails transiently with 503
  ctrl.handlePageShow({ persisted: true });
  await new Promise((r) => setTimeout(r, 0));

  const failed = ctrl.getState();
  assert.equal(getAttempt, 2);
  assert.equal(failed.serverStatus, "error");
  assert.equal(failed.serverAudioUrl, "");
  assert.equal(failed.hasServerRecording, false);
  assert.ok(failed.serverError.includes("503"));
  assert.equal(failed.canRetryRestore, true);
  assert.equal(failed.canDelete, true);

  // Clicking Retry restores the clip with a fresh playable URL
  await ctrl.restoreRecording();
  const recovered = ctrl.getState();
  assert.equal(getAttempt, 3);
  assert.equal(recovered.serverStatus, "saved");
  assert.equal(recovered.hasServerRecording, true);
  assert.ok(recovered.serverAudioUrl);
  assert.notEqual(recovered.serverAudioUrl, initialUrl);
  assert.equal(await urls.active.get(recovered.serverAudioUrl).text(), "take-A");
  assert.equal(recovered.canRetryRestore, false);
  assert.equal(recovered.canDelete, true);
  assert.equal(recovered.serverError, "");
});
