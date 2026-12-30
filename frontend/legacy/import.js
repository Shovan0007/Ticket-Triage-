/* exported initCaseImport */
// Isolate workbook parsing in a disposable worker. Nothing is submitted until Import.
function initCaseImport(getKB, refreshKB) {
  const $ = id => document.getElementById(id);
  const zone = $("dropzone"), preview = $("sheetPreview"), fileInput = $("sheetFile");
  const save = $("saveSheet"), tab = $("sheetTab"), area = $("sheetArea");
  const status = $("sheetStatus"), mapping = $("sheetFields");
  const { fields, suggest, normalize, maxBytes } = CaseSheet;
  let file, sheet, valid = [], revision = 0, busy = false;

  function tell(message, state = "") {
    status.dataset.state = state;
    status.textContent = message;
  }

  function workerRequest(payload) {
    return new Promise((resolve, reject) => {
      const worker = new Worker("/sheet-worker.js");
      const timer = setTimeout(() => finish({ error: "Reading timed out. Try a smaller workbook." }), 20000);
      function finish(data) {
        clearTimeout(timer);
        worker.terminate();
        if (data.error && !data.names) reject(new Error(data.error));
        else resolve(data);
      }
      worker.onerror = () => finish({ error: "Could not start the Excel reader. Check the app and try again." });
      worker.onmessage = e => finish(e.data);
      worker.postMessage(payload);
    });
  }

  $("browseSheet").disabled = $("downloadSheet").disabled = false;
  $("browseSheet").onclick = () => fileInput.click();
  fileInput.onchange = () => { if (fileInput.files.length) choose(fileInput.files); fileInput.value = ""; };
  $("downloadSheet").onclick = async () => {
    try {
      const { buffer } = await workerRequest({ template: true });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([buffer], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
      a.download = "knowledge-base.xlsx";
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    } catch (err) { tell(err.message, "error"); }
  };

  const section = $("v-knowledge-base");
  section.ondragover = e => {
    e.preventDefault();
    e.dataTransfer.dropEffect = busy ? "none" : "copy";
    if (!busy) zone.classList.add("over");
  };
  section.ondragleave = e => { if (!section.contains(e.relatedTarget)) zone.classList.remove("over"); };
  section.ondrop = e => {
    e.preventDefault();
    zone.classList.remove("over");
    if (!busy) choose(e.dataTransfer.files);
  };

  function reset() {
    revision++;
    preview.hidden = true;
    file = sheet = null;
    valid = [];
    mapping.replaceChildren();
    $("sheetBody").replaceChildren();
    tell("");
  }
  $("cancelSheet").onclick = reset;

  function choose(files) {
    if (busy) return;
    reset();
    if (files.length !== 1) return tell("Choose one workbook at a time.", "error");
    if (!/\.(xlsx|xls|csv)$/i.test(files[0].name)) return tell("Choose an XLSX, XLS or CSV file.", "error");
    if (!files[0].size || files[0].size > maxBytes) return tell("Choose a non-empty file up to 5 MB.", "error");
    file = files[0];
    $("sheetName").textContent = file.name;
    area.replaceChildren(new Option("Automatic per row", ""));
    for (const [code, name] of Object.entries({ "00": "General support", ...getKB().categories }).sort())
      area.add(new Option(name, code));
    load(0);
  }

  async function load(index) {
    const current = ++revision;
    tell("Reading worksheet locally...", "busy");
    valid = [];
    sheet = null;
    area.disabled = true;
    mapping.replaceChildren();
    $("sheetBody").replaceChildren();
    $("sheetCount").textContent = "";
    save.disabled = tab.disabled = true;
    try {
      const result = await workerRequest({ file, sheetIndex: index });
      if (current !== revision) return;
      sheet = result;
      area.disabled = false;
      tab.replaceChildren(...sheet.names.map((name, i) => new Option(name, String(i))));
      tab.value = String(index);
      tab.disabled = sheet.names.length === 1;
      preview.hidden = false;
      area.value = "";
      mapping.replaceChildren();
      if (sheet.headers?.length) {
        const guessed = suggest(sheet.headers);
        for (const [field, aliases] of Object.entries(fields)) {
          const label = document.createElement("label");
          label.textContent = aliases[0];
          const select = document.createElement("select");
          select.name = field;
          select.add(new Option("Not mapped", "-1"));
          sheet.headers.forEach((name, i) => select.add(new Option(name || "Column " + (i + 1), String(i))));
          select.value = String(guessed[field]);
          label.append(select);
          mapping.append(label);
        }
      }
      $("sheetMapping").hidden = !sheet.rows?.length;
      $("sheetMapping").open = false;
      review();
    } catch (err) {
      if (current !== revision) return;
      tab.disabled = false;
      tell(err.message, "error");
    }
  }
  tab.onchange = () => load(Number(tab.value));
  mapping.onchange = area.onchange = review;

  function review() {
    const body = $("sheetBody");
    body.replaceChildren();
    valid = [];
    save.disabled = true;
    $("sheetCount").textContent = "";
    if (!sheet) return;
    if (!sheet.rows?.length) return tell(sheet?.error || "This sheet has no case rows. Choose a sheet with headers and data.", "error");
    const select = Object.fromEntries([...mapping.querySelectorAll("select")].map(el => [el.name, Number(el.value)]));
    if ((select.symptoms < 0 && select.subject < 0) || select.fix < 0) {
      $("sheetMapping").open = true;
      return tell("Match Resolution and at least one of Subject or Symptoms to your columns.", "error");
    }
    const errors = [];
    const categories = { "00": "General support", ...getKB().categories };
    for (const { number, cells } of sheet.rows) {
      const row = {};
      for (const [name, column] of Object.entries(select)) row[name] = cells[column] || "";
      if (area.value) row.cat = area.value;
      try {
        const c = normalize(row, categories);
        valid.push(c);
        if (valid.length <= 5) {
          const tr = body.insertRow();
          for (const v of [number, c.subject, c.symptoms, c.fix, categories[c.cat]]) {
            const text = String(v);
            tr.insertCell().textContent = text.length > 155 ? text.slice(0, 155) + "..." : text;
          }
          const id = document.createElement("div");
          id.className = "lbl";
          id.textContent = c.id || "Automatic ID";
          tr.cells[1].append(id);
        }
      } catch (err) { errors.push("Row " + number + " - " + err.message); }
    }
    $("sheetCount").textContent = "Preview of " + body.rows.length + " rows. " + valid.length + " of " + sheet.rows.length + " rows passed validation.";
    if (errors.length) {
      $("sheetMapping").open = true;
      return tell(errors.slice(0, 3).join("\n") + (errors.length > 3 ? "\nAnd " + (errors.length - 3) + " more errors." : ""), "error");
    }
    if (new Blob([JSON.stringify({ cases: valid })]).size > maxBytes)
      return tell("The selected columns exceed 5 MB. Split the sheet into smaller files.", "error");
    save.disabled = false;
    tell("");
  }

  save.onclick = async () => {
    if (busy || save.disabled || !valid.length) return;
    busy = true;
    const active = [...$("uploader").querySelectorAll("button:enabled,select:enabled")];
    active.forEach(el => el.disabled = true);
    tell("Embedding cases locally and updating search...", "busy");
    try {
      const r = await fetch("/api/kb/import", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cases: valid }),
      });
      const result = await r.json();
      if (!r.ok) throw new Error(result.error || "Import failed.");
      reset();
      const summary = "Added " + result.imported + (result.imported === 1 ? " case. " : " cases. ") +
        "Skipped " + result.skipped + (result.skipped === 1 ? " duplicate ID. " : " duplicate IDs. ") +
        result.total + " cases in the knowledge base.";
      try {
        await refreshKB(result.ids || []);
        tell(summary);
      } catch { tell(summary + " Reload the page to refresh search.", "error"); }
    } catch (err) { tell(err.message, "error"); }
    finally {
      busy = false;
      active.forEach(el => el.disabled = false);
    }
  };
}
