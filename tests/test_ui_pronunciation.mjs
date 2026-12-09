import assert from "node:assert/strict";
import test from "node:test";

import { parseJsonPreservingIds, serializeJsonWithRawIds } from "../app/static/ui/api.js";
import {
  buildDemoPronunciationCompare,
  classifyMicrophoneError,
  createInitialPronunciationState,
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
