// Parse on the user's computer. Only mapped fields leave the browser on confirmation.
importScripts("/xlsx.js", "/case-sheet.js");
const { maxBytes, maxRows } = CaseSheet;

function preview(file, sheetIndex) {
  if (!file.size || file.size > maxBytes) throw new Error("Choose a non-empty file up to 5 MB.");
  const bytes = new FileReaderSync().readAsArrayBuffer(file);
  const csv = /\.(csv|tsv)$/i.test(file.name);
  const data = csv ? new TextDecoder().decode(bytes) : bytes;
  const opts = { type: csv ? "string" : "array", raw: true, cellHTML: false, cellFormula: false };
  const names = XLSX.read(data, { ...opts, bookSheets: true }).SheetNames;
  if (!names.length || !names[sheetIndex]) throw new Error("No worksheet found.");
  const book = XLSX.read(data, { ...opts, sheets: sheetIndex, dense: true, sheetRows: maxRows + 2 });
  const sheet = book.Sheets[names[sheetIndex]];
  if (!sheet?.["!ref"]) return { names, headers: [], rows: [] };
  const bounds = XLSX.utils.decode_range(sheet["!fullref"] || sheet["!ref"]);
  if (bounds.e.r > maxRows || bounds.e.c > 99)
    return { names, error: "Split this sheet into at most 1,000 cases and 100 columns, with headers in row 1." };
  const table = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: "", blankrows: true });
  const headers = (table.shift() || []).map(s => String(s).trim());
  const rows = table.map((row, i) => ({ number: bounds.s.r + i + 2, cells: row.map(s => String(s).trim()) }))
    .filter(row => row.cells.some(Boolean));
  return { names, headers, rows };
}

self.onmessage = ({ data }) => {
  try {
    if (data.template) {
      const wb = XLSX.utils.book_new();
      const sheet = XLSX.utils.aoa_to_sheet([["Subject", "Symptoms", "Resolution", "Root cause",
        "Case ID", "Issue area", "Module", "SAP KBA ID", "Source URL"]]);
      sheet["!cols"] = [32, 45, 50, 38, 16, 24, 20, 16, 40].map(wch => ({ wch }));
      XLSX.utils.book_append_sheet(wb, sheet, "Cases");
      const buffer = XLSX.write(wb, { type: "array", bookType: "xlsx" });
      self.postMessage({ buffer }, [buffer]);
    } else {
      self.postMessage(preview(data.file, data.sheetIndex));
    }
  } catch (err) {
    self.postMessage({ error: "Could not read the spreadsheet. Use an unprotected Excel file or a UTF-8 CSV with column headings." });
  }
};
