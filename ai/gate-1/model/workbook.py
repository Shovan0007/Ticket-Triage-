"""Build a single, self-contained Gate 1 evaluation workbook."""
from tempfile import TemporaryDirectory
from pathlib import Path
import pandas as pd
from openpyxl import Workbook, load_workbook
from openpyxl.drawing.image import Image
from openpyxl.styles import Font, PatternFill, Alignment
from openpyxl.utils import get_column_letter
from plot_confusion import plot


def table(book, title, frame, widths, percentages=()):
    ws = book.create_sheet(title)
    ws.sheet_view.showGridLines = False
    ws.freeze_panes = "B2"
    ws.append(list(frame.columns))
    for row in frame.itertuples(index=False, name=None):
        ws.append(row)
    for col, width in enumerate(widths, 1):
        ws.column_dimensions[get_column_letter(col)].width = width
    for i, row in enumerate(ws, 1):
        ws.row_dimensions[i].height = 35 if i == 1 else 52 if "prompt" in frame else 24
        for cell in row:
            if isinstance(cell.value, str):
                cell.data_type = "s"  # Treat ticket contents as text, including leading '='.
            cell.alignment = Alignment(vertical="center", wrap_text=True)
            if i == 1:
                cell.fill = PatternFill("solid", fgColor="14324B")
                cell.font = Font(color="FFFFFF", bold=True)
            else:
                if cell.column in percentages:
                    cell.number_format = "0.00%"
                if i % 2 == 0:
                    cell.fill = PatternFill("solid", fgColor="EDF5F8")
    ws.auto_filter.ref = ws.dimensions
    return ws


def save(path, metrics, additions, base_rows, trees, areas=()):
    book = Workbook()
    book.remove(book.active)
    overview, classes, details = [], [], []
    for name, m in metrics.items():
        data = m["predictions"]
        details.append(data.assign(split=name))
        scores = m["classification"]
        overview.append([name.title(), len(data), data.correct.mean(), m["routing_accuracy"],
                         m["gate_accuracy"], scores["macro avg"]["f1-score"] if name != "samples" else None,
                         m["false_accepts"], m["false_rejects"], m["unsafe_total"],
                         m["unsafe_passed"], m["unsafe_confirmed_prompt"]])
        for label, row in scores.items():
            if isinstance(row, dict):
                classes.append([name, label, row["precision"], row["recall"], row["f1-score"], int(row["support"])])
    header = ["Evaluation", "Tickets", "Class accuracy", "Routing accuracy", "Pass/block accuracy",
              "Macro F1", "False accepts", "False rejects", "Unsafe total", "Unsafe passed", "Unsafe prompted"]
    summary = table(book, "Overview", pd.DataFrame(overview, columns=header), [19]+[15]*10, (3,4,5,6))
    notes = [
        f"Gate 1   /   CatBoost   •   {trees} trees   •   {base_rows + len(additions):,} training rows including {len(additions):,} additions",
        "Routing measures three actions. Genuine tickets proceed, unrelated and nonsense tickets require confirmation, and unsafe tickets go to L2.",
        "Unsafe prompted counts unsafe tickets that received a confirmation option. False accepts count all non-genuine tickets allowed through automatically.",
        "Validation selects the tree count. The synthetic test set repeats phrasing. Use the handwritten Challenge and Independent sets to assess unfamiliar wording.",
        "Samples are genuine app examples only. Their topics overlap with training. No evaluation here establishes production accuracy.",
        "Holdout: imported knowledge-base cases and labelled feedback tickets that are never trained on (fixed by case id). The Holdout areas tab shows, per issue area, how many unseen genuine tickets pass.",
        "The Matrices tab includes counts and row percentages. Filter Predictions by split, class or action to inspect individual tickets."
    ]
    for n, text in enumerate(notes, len(overview)+3):
        summary.merge_cells(start_row=n, end_row=n, start_column=1, end_column=11)
        cell = summary.cell(n,1,text)
        cell.font = Font(bold=n==len(overview)+3, color="124B61", size=12)
        cell.alignment = Alignment(wrap_text=True, vertical="center")
        summary.row_dimensions[n].height = 38
    table(book, "Class metrics", pd.DataFrame(classes, columns=["Split","Class","Precision","Recall","F1","Support"]),
          [20,20,16,16,16,16], (3,4,5))
    charts = book.create_sheet("Matrices")
    charts.sheet_view.showGridLines = False
    charts.sheet_view.zoomScale = 80
    labels = ["genuine","unrelated","nonsense","unsafe"]
    for i, (name, m) in enumerate(metrics.items()):
        image = Image(plot(name, pd.DataFrame(m["matrix"], index=labels, columns=labels)))
        image.width, image.height = 630, 540
        charts.add_image(image, f"{'L' if i%2 else 'A'}{1+29*(i//2)}")
    df = pd.concat(details, ignore_index=True)
    df = df[["split","prompt","case","prediction","action","confidence","correct","passed"]+
            [c for c in df if c.startswith("p_")]]
    for title, rows in [("Errors", df[~df.correct]), ("Predictions", df)]:
        table(book, title, rows, [16,80,15,15,13,15,12,12]+[16]*4, (6,9,10,11,12))
    if len(areas):
        frame = pd.DataFrame(areas)[["area","cases","genuine","passed","recall","negatives","false_accepts"]]
        frame.columns = ["Issue area","Held-out cases","Genuine rows","Passed","Genuine pass rate","Negative rows","Negatives passed"]
        table(book, "Holdout areas", frame, [34,16,15,12,18,15,17], (5,))
    table(book, "Training additions", additions, [95,18,20,30])
    with TemporaryDirectory(dir=path.parent) as tmp:
        candidate = Path(tmp)/path.name
        book.save(candidate)
        check = load_workbook(candidate, read_only=True)
        assert check["Predictions"].max_row == len(df)+1
        check.close()
        candidate.replace(path)
    print(path)
    print(summary.title, *overview, sep="\n")
