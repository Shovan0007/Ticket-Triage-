"use strict";

const readline = require("node:readline");
const { Writable } = require("node:stream");

function validateAdminPassword(password) {
  if (typeof password !== "string" || password.length < 12 || password.length > 200 ||
      !password.trim() || /[\r\n\0]/.test(password)) {
    throw new Error("Choose an administrator password of 12–200 characters (no line breaks).");
  }
  return password;
}

// No terminal echo, no command arguments, and no password written to installer output.
function hiddenQuestion(prompt, input = process.stdin, output = process.stdout) {
  if (!input.isTTY || !output.isTTY) return Promise.reject(new Error("An interactive terminal is required."));
  const muted = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({ input, output: muted, terminal: true, historySize: 0 });
    let answered = false;
    output.write(prompt);
    rl.once("SIGINT", () => rl.close());
    rl.once("close", () => {
      output.write("\n");
      if (!answered) reject(new Error("Password entry cancelled."));
    });
    rl.question("", value => {
      answered = true;
      rl.close();
      resolve(value);
    });
  });
}

async function selectAdminPassword({ supplied, interactive, prompt = hiddenQuestion, warn = console.error }) {
  if (supplied !== undefined) return validateAdminPassword(supplied);
  if (!interactive) throw new Error("Set INSTALL_ADMIN_PASSWORD to a unique administrator password before unattended installation.");
  for (;;) {
    const password = await prompt("  Choose an administrator password (12–200 characters): ");
    try { validateAdminPassword(password); } catch (e) { warn(e.message); continue; }
    if (password !== await prompt("  Confirm the password: ")) { warn("Passwords did not match. Try again."); continue; }
    return password;
  }
}

module.exports = { validateAdminPassword, hiddenQuestion, selectAdminPassword };
