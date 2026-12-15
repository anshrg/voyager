// Pure histogram binning for the Display histogram (#35). The panel fetches
// its pixel sample once per image and bins it here on every draw, so zooming
// or panning the axis re-bins at frame rate with no IPC. Same rule as the
// Rust `tiles::histogram` (numpy semantics); gated on fixtures/hist_expected.json
// (scripts/gen_hist_fixtures.py) by `npm run test:ts`.

/** `bins` equal-width bins spanning [lo, hi], left-inclusive, the top edge
 *  inclusive in the last bin; non-finite and out-of-range values ignored. */
export function binCounts(values: Float64Array, bins: number, lo: number, hi: number): Uint32Array {
  const counts = new Uint32Array(Math.max(0, bins));
  if (bins <= 0 || !(hi > lo)) return counts;
  const scale = bins / (hi - lo);
  const last = bins - 1;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    // NaN fails both comparisons' complement, so test it explicitly.
    if (!(v >= lo && v <= hi)) continue;
    const idx = Math.floor((v - lo) * scale);
    counts[idx < last ? idx : last]++;
  }
  return counts;
}

/** Finite min..max of the values, or null if there are none. */
export function finiteRange(values: Float64Array): [number, number] | null {
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return lo <= hi ? [lo, hi] : null;
}
