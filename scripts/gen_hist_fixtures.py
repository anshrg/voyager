"""Ground truth for the frontend histogram binning (src/render/histbin.ts, #35).

np.histogram over a fixed sample, for full-range and zoomed (sub-range)
views, including values exactly at the range ends and out-of-range values.
Values avoid interior bin edges, where numpy's edge correction and a plain
index formula (ours and the Rust tiles::histogram) may legitimately differ
by rounding.

    scripts/venv/bin/python scripts/gen_hist_fixtures.py
"""

import json
from pathlib import Path

import numpy as np

rng = np.random.default_rng(35)
core = rng.normal(0.0, 1.0, 4000)
tail = rng.lognormal(1.0, 1.2, 600)  # a bright tail, like sky + sources
vals = np.concatenate([core, tail, [-3.5, 7.25, 7.25, 100.0]])

cases = []
lo, hi = float(vals.min()), float(vals.max())
for bins, (a, b) in [
    (16, (lo, hi)),  # full range: the min and max land in the end bins
    (200, (lo, hi)),
    (32, (-1.5, 2.5)),  # zoomed: drops what's outside
    (200, (-3.5, 7.25)),  # range ends equal to sample values
]:
    counts, _ = np.histogram(vals, bins=bins, range=(a, b))
    cases.append({"bins": bins, "lo": a, "hi": b, "counts": counts.tolist()})

out = Path(__file__).resolve().parent.parent / "fixtures" / "hist_expected.json"
out.write_text(json.dumps({"values": vals.tolist(), "range": [lo, hi], "cases": cases}))
print(f"wrote {out} ({len(vals)} values, {len(cases)} cases)")
