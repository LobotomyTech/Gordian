#!/usr/bin/env python3
"""Generate a minimal dark macOS .icns icon for Gordian.app using stdlib + iconutil."""

import math
import os
import struct
import subprocess
import sys
import zlib


def write_png(path: str, width: int, height: int, rgba_bytes: bytes) -> None:
    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    raw = bytearray()
    stride = width * 4
    for y in range(height):
        raw.append(0)  # filter type 0
        raw.extend(rgba_bytes[y * stride : (y + 1) * stride])

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(bytes(raw), level=6))
        + chunk(b"IEND", b"")
    )
    with open(path, "wb") as fh:
        fh.write(png)


def render_icon(size: int) -> bytes:
    buf = bytearray(size * size * 4)
    half = size / 2.0
    pad = size * 0.08
    box = half - pad
    radius = box * 0.44
    stroke = max(1.8, size * 0.052)
    outer_r = size * 0.27
    inner_r = size * 0.135

    for y in range(size):
        dy = y + 0.5 - half
        for x in range(size):
            dx = x + 0.5 - half
            # Rounded squircle distance
            qx = max(abs(dx) - (box - radius), 0.0)
            qy = max(abs(dy) - (box - radius), 0.0)
            sdf_box = math.hypot(qx, qy) - radius
            if sdf_box > 1.0:
                continue

            alpha_bg = min(max(0.5 - sdf_box, 0.0), 1.0)

            # Subtle dark obsidian vertical gradient (#181B21 -> #0E1014)
            t = (y / max(size - 1, 1))
            r = 24 - 10 * t
            g = 27 - 11 * t
            b = 33 - 13 * t

            # Crisp 1px-equivalent hairline inner border
            border_dist = abs(sdf_box + size * 0.012)
            if border_dist < size * 0.012:
                mix = 1.0 - border_dist / (size * 0.012)
                r += 34 * mix
                g += 38 * mix
                b += 48 * mix

            # Geometric Gordian mark: outer ring + cobalt accent arc + center horizon line
            dist = math.hypot(dx, dy)
            ring_d = abs(dist - outer_r) - stroke * 0.5
            if ring_d < 1.0:
                cov = min(max(0.5 - ring_d, 0.0), 1.0)
                # Upper-right quadrant gets restrained cobalt accent (#5B8AF5)
                if dx > -size * 0.02 and dy < size * 0.02:
                    tr, tg, tb = 91.0, 138.0, 245.0
                else:
                    tr, tg, tb = 236.0, 238.0, 242.0
                r = r * (1.0 - cov) + tr * cov
                g = g * (1.0 - cov) + tg * cov
                b = b * (1.0 - cov) + tb * cov

            # Inner meridian ring (elliptical)
            ell = math.hypot(dx * 1.85, dy)
            merid_d = abs(ell - outer_r) - stroke * 0.36
            if merid_d < 1.0:
                cov = min(max(0.5 - merid_d, 0.0), 1.0) * 0.85
                r = r * (1.0 - cov) + 215.0 * cov
                g = g * (1.0 - cov) + 220.0 * cov
                b = b * (1.0 - cov) + 230.0 * cov

            # Center precision dot
            dot_d = dist - inner_r * 0.36
            if dot_d < 1.0:
                cov = min(max(0.5 - dot_d, 0.0), 1.0)
                r = r * (1.0 - cov) + 91.0 * cov
                g = g * (1.0 - cov) + 138.0 * cov
                b = b * (1.0 - cov) + 245.0 * cov

            idx = (y * size + x) * 4
            buf[idx] = int(min(max(r, 0), 255))
            buf[idx + 1] = int(min(max(g, 0), 255))
            buf[idx + 2] = int(min(max(b, 0), 255))
            buf[idx + 3] = int(min(max(alpha_bg * 255, 0), 255))

    return bytes(buf)


def main() -> int:
    repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    assets_dir = os.path.join(repo_root, "assets")
    iconset_dir = os.path.join(assets_dir, "Gordian.iconset")
    icns_path = os.path.join(assets_dir, "Gordian.icns")
    os.makedirs(iconset_dir, exist_ok=True)

    specs = [
        ("icon_16x16.png", 16),
        ("icon_16x16@2x.png", 32),
        ("icon_32x32.png", 32),
        ("icon_32x32@2x.png", 64),
        ("icon_128x128.png", 128),
        ("icon_128x128@2x.png", 256),
        ("icon_256x256.png", 256),
        ("icon_256x256@2x.png", 512),
        ("icon_512x512.png", 512),
    ]
    rendered = {}
    for filename, sz in specs:
        if sz not in rendered:
            rendered[sz] = render_icon(sz)
        write_png(os.path.join(iconset_dir, filename), sz, sz, rendered[sz])

    subprocess.run(
        ["iconutil", "-c", "icns", iconset_dir, "-o", icns_path],
        check=True,
    )
    print(f"Generated {icns_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
