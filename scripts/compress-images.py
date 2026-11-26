#!/usr/bin/env python
"""截图体积压缩：调色板量化到 256 色，UI 截图几乎无损。

## 为什么需要
`shot-rag.mjs` 直接落原始 PNG，1680×1320 的一屏 UI 动辄 250K，
一次全流程 11 张就到 4.3 MB —— 而这些图只是给人看的证据，没必要占这个体积。

## 为什么是量化而不是缩放 / JPEG
- 缩放会丢文字边缘，截图的主要信息恰恰是文字
- JPEG 在文字边缘出彩边，且这个仓库的截图是文档配图，PNG 更合适
- UI 截图本身是大片纯色 + 少量抗锯齿，256 色调色板足够

实测（2026-11-26，rag-run-20261101 共 11 张）：4.3 MB → 1.7 MB，
逐张 PSNR 41.3~60.2 dB（>35 dB 即肉眼不可分辨）。

## 用法
    python scripts/compress-images.py docs/images/<dir>   # 原地覆盖
需要 Pillow：`python -m pip install pillow`
"""
import glob
import os
import sys

from PIL import Image


def compress(path: str) -> tuple[int, int]:
    before = os.path.getsize(path)
    im = Image.open(path).convert('RGB')
    im.quantize(colors=256, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE).save(
        path, format='PNG', optimize=True, compress_level=9
    )
    return before, os.path.getsize(path)


def main() -> None:
    target = sys.argv[1] if len(sys.argv) > 1 else 'docs/images/rag-run-20261101'
    files = sorted(glob.glob(os.path.join(target, '*.png')))
    if not files:
        sys.exit(f'没有找到 PNG：{target}')
    total_before = total_after = 0
    for f in files:
        before, after = compress(f)
        total_before += before
        total_after += after
        print(f'{os.path.basename(f):32s} {before / 1024:8.0f}K -> {after / 1024:8.0f}K')
    print(f'\n合计 {total_before / 1024 / 1024:.1f} MB -> {total_after / 1024 / 1024:.1f} MB '
          f'({total_after / total_before * 100:.0f}%)')


if __name__ == '__main__':
    main()
