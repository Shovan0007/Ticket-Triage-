const test = require("node:test");
const assert = require("node:assert/strict");
const ocr = require("../backend/src/ocr");

// 1x1 PNG and a JPEG header: enough to pass the file-type check; the OCR engine is a stand-in.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]).toString("base64");
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40)]).toString("base64");

test("screenshots: only real PNG/JPEG images within the size limit are read", async () => {
  ocr.setEngine(async () => ({ text: "x", confidence: 90 }));
  await assert.rejects(ocr.read(""), { status: 400 });
  await assert.rejects(ocr.read(undefined), { status: 400 });
  await assert.rejects(ocr.read(Buffer.from("MZ not an image at all").toString("base64")), { status: 400, message: /not a PNG or JPEG/ });
  await assert.rejects(ocr.read(Buffer.alloc(6 * 1024 * 1024, 1).toString("base64")), { status: 400 });
  assert.equal(ocr.imageKind(Buffer.from(PNG, "base64")), "png");
  assert.equal(ocr.imageKind(Buffer.from(JPG, "base64")), "jpeg");
});

test("screenshots: text is tidied, private data is redacted, noise is rejected", async () => {
  ocr.setEngine(async () => ({ text: "Error  500\r\n\r\n\r\n\r\nYou do not have permission  to view Time Account\nContact jane.doe@example.com", confidence: 87.4 }));
  const ok = await ocr.read(PNG);
  assert.equal(ok.readable, true);
  assert.equal(ok.confidence, 87);
  assert.match(ok.text, /^Error 500\n\nYou do not have permission to view Time Account/);
  assert.ok(!ok.text.includes("jane.doe@example.com"), "e-mail addresses are redacted");
  // Low confidence or too little text: the person is asked to type the error instead.
  ocr.setEngine(async () => ({ text: "Error 500 permission denied", confidence: 12 }));
  assert.deepEqual(await ocr.read(JPG), { text: "", confidence: 12, readable: false });
  ocr.setEngine(async () => ({ text: " ~ . ", confidence: 95 }));
  assert.equal((await ocr.read(JPG)).readable, false);
  // Long output is capped.
  ocr.setEngine(async () => ({ text: "word ".repeat(2000), confidence: 90 }));
  assert.ok((await ocr.read(PNG)).text.length <= 2000);
});

test("screenshots: jobs run one at a time and engine errors reach the caller", async () => {
  let running = 0, peak = 0;
  ocr.setEngine(async () => { peak = Math.max(peak, ++running); await new Promise(r => setTimeout(r, 20)); running--; return { text: "Error 500 shown", confidence: 90 }; });
  await Promise.all([ocr.read(PNG), ocr.read(PNG), ocr.read(JPG)]);
  assert.equal(peak, 1);
  ocr.setEngine(async () => { throw Object.assign(new Error("not installed"), { status: 503, code: "ocr_off" }); });
  await assert.rejects(ocr.read(PNG), { status: 503, code: "ocr_off" });
  await ocr.read(PNG).catch(() => {});   // a failed job does not block the next one
  ocr.setEngine(null);
});
