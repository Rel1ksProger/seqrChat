#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Генератор иконок seqrChat (Pillow): Windows .ico и Android mipmap PNG.

Запуск: python generate_icon.py
"""
from pathlib import Path
from PIL import Image, ImageDraw

BASE = Path(__file__).resolve().parent
STATIC = BASE / "static"
ANDROID_RES = BASE / "android" / "res"

TOP = (98, 179, 255)
BOTTOM = (43, 82, 120)
LOCK = (43, 82, 120)
WHITE = (255, 255, 255)


def make_icon(size=512):
    # фон-градиент по диагонали
    grad = Image.new("RGB", (size, size))
    px = grad.load()
    for y in range(size):
        for x in range(size):
            t = (x + y) / (2.0 * (size - 1))
            px[x, y] = (
                int(TOP[0] + (BOTTOM[0] - TOP[0]) * t),
                int(TOP[1] + (BOTTOM[1] - TOP[1]) * t),
                int(TOP[2] + (BOTTOM[2] - TOP[2]) * t),
            )
    icon = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, size - 1, size - 1], radius=int(size * 0.22), fill=255)
    icon.paste(grad, (0, 0), mask)
    d = ImageDraw.Draw(icon)
    s = size / 512.0

    def sc(*vals):
        return [v * s for v in vals]

    # белый пузырь сообщения с хвостиком
    d.rounded_rectangle(sc(100, 128, 412, 330), radius=_int(76 * s), fill=WHITE)
    d.polygon([(148 * s, 300 * s), (132 * s, 404 * s), (238 * s, 342 * s)], fill=WHITE)
    # замочек внутри пузыря
    d.rounded_rectangle(sc(204, 214, 308, 296), radius=int(20 * s), fill=LOCK)
    d.arc(sc(222, 158, 290, 250), start=180, end=360, fill=LOCK, width=int(16 * s))
    d.line([(228 * s, 204 * s), (228 * s, 224 * s)], fill=LOCK, width=int(16 * s))
    d.line([(284 * s, 204 * s), (284 * s, 224 * s)], fill=LOCK, width=int(16 * s))
    return icon


def _int(v):
    return int(round(v))


def main():
    STATIC.mkdir(parents=True, exist_ok=True)
    big = make_icon(512)
    big.resize((256, 256), Image.LANCZOS).save(STATIC / "app-256.png")
    big.resize((512, 512), Image.LANCZOS).save(STATIC / "app-512.png")
    ico_sizes = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
    big.save(STATIC / "app.ico", format="ICO", sizes=ico_sizes)
    print("Windows icon:", STATIC / "app.ico")

    if ANDROID_RES.exists():
        densities = {"mdpi": 48, "hdpi": 72, "xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}
        for name, px in densities.items():
            out_dir = ANDROID_RES / ("mipmap-" + name)
            out_dir.mkdir(parents=True, exist_ok=True)
            big.resize((px, px), Image.LANCZOS).save(out_dir / "ic_launcher.png")
        print("Android icons:", ANDROID_RES)


if __name__ == "__main__":
    main()
