"""Refresh the complete workbook and its embedded plots without retraining."""
from io import BytesIO
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np


def plot(split, frame):
    counts = frame.loc[:, frame.index].to_numpy(dtype=int)
    totals = counts.sum(axis=1, keepdims=True)
    rates = counts / np.maximum(totals, 1)
    fig, ax = plt.subplots(figsize=(7, 6), layout="constrained")
    ax.imshow(rates, cmap="Blues", vmin=0, vmax=1)
    labels = frame.index.str.title()
    ax.set_xticks(range(len(labels)), labels)
    ax.set_yticks(range(len(labels)), labels)
    ax.tick_params(length=0, pad=8)
    ax.set_xlabel("Predicted class", labelpad=12)
    ax.set_ylabel("Actual class", labelpad=12)
    ax.set_title(f"Gate 1  /  {split.title()} confusion matrix", fontsize=16,
                 fontweight="bold", loc="left", pad=32)
    ax.text(0, 1.025, f"{counts.sum():,} tickets   •   Count and percentage of each actual class",
            transform=ax.transAxes, color="#475569")
    for (i, j), count in np.ndenumerate(counts):
        color = "white" if rates[i, j] > 0.55 else "#102a43"
        if i != j and count:
            ax.add_patch(plt.Rectangle((j-.48, i-.48), .96, .96,
                                       fill=False, edgecolor="#d97706", linewidth=2))
        ax.text(j, i-.09, str(count), ha="center", va="center", color=color,
                fontsize=18, fontweight="bold")
        ax.text(j, i+.14, f"{rates[i,j]:.1%}" if totals[i,0] else "—",
                ha="center", va="center", color=color, fontsize=10)
    output = BytesIO()
    fig.savefig(output, format="png", dpi=145)
    plt.close(fig)
    output.seek(0)
    return output


if __name__ == "__main__":
    from train import joblib, MODEL, prepare, report
    report(joblib.load(MODEL), *prepare())
