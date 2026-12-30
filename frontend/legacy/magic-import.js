"use strict";
// Magic import for the classic page: add anything (PDF, web address, screenshot, audio file, pasted text). The server reads it
// (pdf.js, HTML parsing, OCR, Whisper), checks it is about SAP SuccessFactors, and Qwen rewrites it into drafts that join the
// same review list and approval flow as the ticket import beside it. Uses the page's own helpers (post, render, records, selected).
(() => {
  const MAX = 90, sleep = ms => new Promise(r => setTimeout(r, ms));
  const AUDIO = /\.(wav|mp3|m4a|aac|ogg|oga|opus|webm|flac)$/i, TEXT = /\.(txt|md|log|html?|json)$/i;
  let working = false, drafting = false, stopping = false;
  const controls = () => [...$("magicPanel").querySelectorAll("button,input,textarea")];
  const say = (text, kind = "") => { const n = $("magicNote"); n.textContent = text; n.className = kind; n.hidden = !text; };
  const setWorking = on => {
    working = on;
    for (const c of controls()) if (c.id !== "magicStop") c.disabled = on;
    $("magicStop").hidden = $("magicProgress").hidden = !(on && drafting);
  };

  const base64 = bytes => { let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(bin); };
  // An audio file -> 16 kHz mono 16-bit PCM, so the server needs no audio tools.
  async function audioBase64(blob) {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    let audio;
    try { audio = await ctx.decodeAudioData(await blob.arrayBuffer()); }
    catch { throw Error("This browser cannot read that audio. Try a WAV or MP3 file."); }
    finally { ctx.close && ctx.close(); }
    if (audio.duration > MAX) throw Error("Keep an audio file under " + MAX + " seconds.");
    const off = new OfflineAudioContext(1, Math.max(1, Math.ceil(audio.duration * 16000)), 16000), src = off.createBufferSource();
    src.buffer = audio; src.connect(off.destination); src.start();
    const f = (await off.startRendering()).getChannelData(0), pcm = new Int16Array(f.length);
    for (let i = 0; i < f.length; i++) pcm[i] = Math.max(-1, Math.min(1, f[i])) * 32767;
    return base64(new Uint8Array(pcm.buffer));
  }
  async function fromFile(f) {
    if (!f || !f.size) throw Error("Choose a file that is not empty.");
    if (f.size > 5 * 1024 * 1024) throw Error("Choose a file up to 5 MB.");
    const n = f.name || "file";
    if (/pdf/i.test(f.type) || /\.pdf$/i.test(n)) return { kind: "pdf", data: base64(new Uint8Array(await f.arrayBuffer())), file: n };
    if (/^image\/(png|jpeg)$/.test(f.type) || /\.(png|jpe?g)$/i.test(n)) return { kind: "image", data: base64(new Uint8Array(await f.arrayBuffer())), file: n };
    if (f.type.startsWith("audio/") || AUDIO.test(n)) return { kind: "audio", data: await audioBase64(f), file: n };
    if (f.type.startsWith("text/") || TEXT.test(n)) return { kind: "text", text: await f.text(), file: n };
    throw Error("Use a PDF, a PNG or JPEG image, an audio file, or a text or HTML file.");
  }

  async function go(input) {
    if (working) return;
    stopping = false; setWorking(true); say("Reading…");
    try {
      const doc = await post(input, "magic/read");
      const terms = doc.sap.terms.length ? " · " + doc.sap.terms.join(", ") : "";
      $("magicSap").textContent = "SuccessFactors check (" + doc.sap.by + "): " + (doc.sap.related ? "passed" : "not related") + terms;
      if (!doc.sap.related) return say("This does not look like SAP SuccessFactors content, so nothing was added. " + (doc.sap.reason || ""), "error");
      const total = doc.sections.length, progress = $("magicProgress");
      progress.max = Math.max(1, total); progress.value = 0; drafting = true; setWorking(true);
      let found = 0; const skipped = [];
      for (let i = 0; i < total && !stopping;) {
        say("Qwen is rewriting section " + (i + 1) + " of " + total + " · " + found + " draft" + (found === 1 ? "" : "s") + " so far. Finished drafts appear below.");
        try {
          const out = await post({ text: doc.sections[i], kind: input.kind, file: doc.name, url: doc.url }, "magic/draft");
          if (out.records.length) {
            records.push(...out.records);
            for (const r of out.records) if (r.state !== "blocked") selected.add(r.id);
            current ||= out.records[0].id;
            if (!busy) render();
          }
          found += out.records.length; skipped.push(...out.skipped);
        } catch (e) {
          if (/rate limit/i.test(e.message)) { for (let s = 10; s > 0 && !stopping; s--) { say("You have been rate limited. Continuing automatically in " + s + " s.", "error"); await sleep(1000); } continue; }
          throw Error("Section " + (i + 1) + " · " + e.message);
        }
        progress.value = ++i;
      }
      say((stopping ? "Stopped. " : "") + (found ? "Qwen wrote " + found + " draft" + (found === 1 ? "" : "s") + " from " + doc.name + ". They passed Gate 1, Gate 4 and the extra checks, and are selected below. Review them, then request administrator approval."
        : "No support issue with a documented fix was found in " + doc.name + ".") +
        (doc.truncated ? " Only the first " + total + " of " + doc.total + " sections were read." : "") +
        (skipped.length ? "\nNot added: " + skipped.slice(0, 3).join(" ") + (skipped.length > 3 ? " (and " + (skipped.length - 3) + " more)" : "") : ""), found ? "ok" : "");
    } catch (e) { say(e.message, "error"); }
    finally { drafting = false; setWorking(false); if (!busy) render(); }
  }
  const choose = f => fromFile(f).then(go, e => say(e.message, "error"));

  $("magicChoose").onclick = () => $("magicFile").click();
  $("magicFile").onchange = e => { const f = e.target.files[0]; e.target.value = ""; if (f) choose(f); };
  $("magicZone").ondragover = e => { e.preventDefault(); $("magicZone").classList.add("over"); };
  $("magicZone").ondragleave = () => $("magicZone").classList.remove("over");
  $("magicZone").ondrop = e => { e.preventDefault(); $("magicZone").classList.remove("over"); if (e.dataTransfer.files[0]) choose(e.dataTransfer.files[0]); };
  $("magicReadUrl").onclick = () => { const u = $("magicUrl").value.trim(); if (!u) return say("Enter a web address first.", "error"); go({ kind: "url", url: u }); };
  $("magicUrl").onkeydown = e => { if (e.key === "Enter") $("magicReadUrl").click(); };
  $("magicUsePaste").onclick = () => { const t = $("magicPaste").value; if (!t.trim()) return say("Paste some text first.", "error"); go({ kind: "text", text: t }); };
  $("magicStop").onclick = () => { stopping = true; };

  // The panel follows the ticket import panel: hidden in the administrator tab and for roles that cannot upload.
  new MutationObserver(() => { $("magicPanel").hidden = $("inputPanel").hidden; }).observe($("inputPanel"), { attributes: true, attributeFilter: ["hidden"] });
  $("magicPanel").hidden = $("inputPanel").hidden;
  window.addEventListener("beforeunload", e => { if (working) { e.preventDefault(); e.returnValue = true; } });
})();
