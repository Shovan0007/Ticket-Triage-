"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { validateAdminPassword, selectAdminPassword } = require("../installer/admin-password");
const { listenHost } = require("../backend/src/listen-host");

test("administrator password has no fallback and validates before setup", async () => {
  for (const invalid of [undefined, "", "short", " ".repeat(12), "x".repeat(201), "line1\nline2-long"]) {
    assert.throws(() => validateAdminPassword(invalid), /12–200/);
  }
  const password = "unique-test-password-17";
  assert.equal(validateAdminPassword(password), password);
  await assert.rejects(selectAdminPassword({ interactive: false }), /INSTALL_ADMIN_PASSWORD/);
  await assert.rejects(selectAdminPassword({ supplied: "short", interactive: false }), /12–200/);
  assert.equal(await selectAdminPassword({ supplied: password, interactive: false }), password);
});

test("interactive setup retries short or mismatched passwords without leaking them", async () => {
  const replies = ["short", "long-test-value-one", "different-test-value", "long-test-value-two", "long-test-value-two"];
  const warnings = [];
  assert.equal(await selectAdminPassword({
    interactive: true, prompt: async () => replies.shift(), warn: message => warnings.push(message)
  }), "long-test-value-two");
  assert.equal(replies.length, 0);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /12–200/);
  assert.match(warnings[1], /did not match/);
  assert.ok(!warnings.join(" ").includes("test-value"));
});

test("administrator script rejects missing/short piped passwords and CLI secrets before touching DB", () => {
  const cwd = path.join(__dirname, "..");
  for (const input of ["", "short"]) {
    const proc = spawnSync(process.execPath, ["installer/create-admin.js"], { cwd, input, encoding: "utf8", timeout: 5000 });
    assert.equal(proc.status, 1);
    assert.match(proc.stderr, /12–200/);
    assert.equal(proc.stdout, "");
  }
  const proc = spawnSync(process.execPath, ["installer/create-admin.js", "admin", "not-a-real-credential"], { cwd, encoding: "utf8", timeout: 5000 });
  assert.equal(proc.status, 1);
  assert.match(proc.stderr, /without arguments/);
  assert.ok(!proc.stderr.includes("not-a-real-credential"));
});

test("binding is loopback unless deliberate LAN opt-in, and --local takes precedence", () => {
  assert.equal(listenHost([]), "127.0.0.1");
  assert.equal(listenHost(["--mock"]), "127.0.0.1");
  assert.equal(listenHost(["--lan"]), "0.0.0.0");
  assert.equal(listenHost(["--local", "--lan"]), "127.0.0.1");
  assert.equal(listenHost(["--local"]), "127.0.0.1");
});
