"""Manual-verification data (not fixtures: nothing here is ground truth).

Writes into the directory given as the first argument (default: ./verify-data):
  combo.fits          256x256 TAN image (0.1"/px at 150.1, +2.2) with 12
                      gaussian blobs, plus a 12-row CATALOG bintable whose
                      RA/Dec land on the blobs. For panes, linking, overlay.
  combo_shifted.fits  the same sky, shifted and rotated grid: for sky lock
                      and blink against combo.fits.
  cross_catalog.fits  catalog-only file (24 rows) over the combo footprint:
                      cross-file marker -> row and crossmatch.

Run with any Python that has astropy + numpy:
  python3 scripts/gen_verify_data.py /path/to/outdir
"""

import sys
from pathlib import Path

import numpy as np
from astropy.io import fits
from astropy.wcs import WCS

N = 256
SCALE = 0.1 / 3600.0  # deg / px


def make_wcs(crpix, rot_deg=0.0):
    w = WCS(naxis=2)
    w.wcs.ctype = ["RA---TAN", "DEC--TAN"]
    w.wcs.crval = [150.1, 2.2]
    w.wcs.crpix = crpix
    c, s = np.cos(np.radians(rot_deg)), np.sin(np.radians(rot_deg))
    w.wcs.cd = SCALE * np.array([[-c, s], [s, c]])
    return w


def image(w, ra, dec, rng):
    yy, xx = np.mgrid[0:N, 0:N]
    img = rng.normal(0.0, 0.05, (N, N)).astype(np.float32)
    px, py = w.all_world2pix(ra, dec, 0)
    for x, y, a in zip(px, py, np.linspace(1.0, 6.0, len(px))):
        img += (a * np.exp(-((xx - x) ** 2 + (yy - y) ** 2) / (2 * 2.5**2))).astype(np.float32)
    return img


def main():
    out = Path(sys.argv[1] if len(sys.argv) > 1 else "verify-data")
    out.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(42)

    w = make_wcs([N / 2 + 0.5, N / 2 + 0.5])
    bx = rng.uniform(30, N - 30, 12)
    by = rng.uniform(30, N - 30, 12)
    ra, dec = w.all_pix2world(bx, by, 0)

    cat = fits.BinTableHDU.from_columns(
        [
            fits.Column(name="ID", format="J", array=np.arange(1, 13)),
            fits.Column(name="RA", format="D", unit="deg", array=ra),
            fits.Column(name="DEC", format="D", unit="deg", array=dec),
            fits.Column(name="X_IMAGE", format="E", array=bx + 1),
            fits.Column(name="Y_IMAGE", format="E", array=by + 1),
            fits.Column(name="FLUX", format="E", array=np.linspace(1.0, 6.0, 12)),
        ],
        name="CATALOG",
    )
    sci = fits.ImageHDU(image(w, ra, dec, rng), header=w.to_header(), name="SCI")
    fits.HDUList([fits.PrimaryHDU(), sci, cat]).writeto(out / "combo.fits", overwrite=True)

    w2 = make_wcs([N / 2 - 20.5, N / 2 + 30.5], rot_deg=25.0)
    sci2 = fits.ImageHDU(image(w2, ra, dec, rng), header=w2.to_header(), name="SCI")
    fits.HDUList([fits.PrimaryHDU(), sci2]).writeto(out / "combo_shifted.fits", overwrite=True)

    # 12 near-copies of the combo sources (0.2" scatter) + 12 field sources.
    jit = rng.normal(0, 0.2 / 3600, (2, 12))
    fx = rng.uniform(10, N - 10, 12)
    fy = rng.uniform(10, N - 10, 12)
    fra, fdec = w.all_pix2world(fx, fy, 0)
    xra = np.concatenate([ra + jit[0], fra])
    xdec = np.concatenate([dec + jit[1], fdec])
    xcat = fits.BinTableHDU.from_columns(
        [
            fits.Column(name="NAME", format="8A", array=[f"S{i:03d}" for i in range(24)]),
            fits.Column(name="RA_ICRS", format="D", unit="deg", array=xra),
            fits.Column(name="DEC_ICRS", format="D", unit="deg", array=xdec),
            fits.Column(name="MAG", format="E", array=rng.uniform(20, 26, 24)),
        ],
        name="SOURCES",
    )
    fits.HDUList([fits.PrimaryHDU(), xcat]).writeto(out / "cross_catalog.fits", overwrite=True)
    print(f"wrote combo.fits, combo_shifted.fits, cross_catalog.fits to {out}")


if __name__ == "__main__":
    main()
