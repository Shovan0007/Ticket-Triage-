const test = require("node:test");
const assert = require("node:assert/strict");
const stt = require("../backend/src/stt");

// 16 kHz, 16-bit mono PCM: one second is 32,000 bytes. The speech engine is a stand-in.
const pcm = seconds => Buffer.alloc(Math.round(seconds * 32000), 1).toString("base64");

test("voice: only audio of a sensible length is transcribed", async () => {
  stt.setEngine(async () => "my manager cannot see job details");
  await assert.rejects(stt.transcribe(""), { status: 400 });
  await assert.rejects(stt.transcribe(undefined), { status: 400 });
  await assert.rejects(stt.transcribe(Buffer.alloc(3).toString("base64")), { status: 400 });   // odd byte count is not 16-bit audio
  await assert.rejects(stt.transcribe(pcm(95)), { status: 400, message: /under 90 seconds/ });
  assert.deepEqual(await stt.transcribe(pcm(0.2)), { text: "", seconds: 0.2, readable: false });   // a click, not speech
  const ok = await stt.transcribe(pcm(3));
  assert.deepEqual([ok.readable, ok.seconds, ok.text], [true, 3, "my manager cannot see job details"]);
});

test("voice: the engine receives normalised samples, text is tidied and private data is redacted", async () => {
  let got;
  stt.setEngine(async s => { got = s; return "  My login is jane.doe@example.com \n and the\tpassword: hunter2  "; });
  const out = await stt.transcribe(pcm(1));
  assert.ok(got instanceof Float32Array && got.length === 16000);
  assert.ok(Math.abs(got[0] - 257 / 32768) < 1e-9);
  assert.ok(!out.text.includes("jane.doe@example.com") && !out.text.includes("hunter2"));
  assert.ok(!/\s{2}/.test(out.text));
});

test("voice: silence and noise markers are not a ticket", async () => {
  for (const heard of ["[BLANK_AUDIO]", "(silence)", "*music*", "  ", " . "]) {
    stt.setEngine(async () => heard);
    assert.equal((await stt.transcribe(pcm(2))).readable, false, heard);
  }
});

test("voice: a slow or failing engine gives a clear error and the next job still runs", async () => {
  stt.setEngine(async () => { throw Object.assign(new Error("model could not start"), { status: 503 }); });
  await assert.rejects(stt.transcribe(pcm(1)), { status: 503 });
  stt.setEngine(async () => "reports page shows an error");
  assert.equal((await stt.transcribe(pcm(1))).readable, true);
});
