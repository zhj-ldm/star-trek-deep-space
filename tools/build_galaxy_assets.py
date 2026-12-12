#!/usr/bin/env python3
"""把六星系星表整理成游戏内星图数据 + 行星球体贴图精灵。

用法：
  python3 tools/build_galaxy_assets.py --src "/path/to/star_trek_systems"

输入目录结构（每个星系一个目录，每颗行星一个子目录）：
  <src>/01_Bajor/Bajor/{meta.json, preview.png, albedo.png, ...}
  <src>/00_银河坐标与相对位置.md

输出：
  assets/galaxy/<星系>/<行星>/small.webp   （128×128，恒星系视图用）
  assets/galaxy/<星系>/<行星>/large.webp   （512×512，行星轨道视图用）
  src/shared/galaxy/galaxyData.js          （星图数据，含银河坐标 / 轨道 / 尺寸 / 角度）

preview.png 是 760×760 的球体渲染图，球心在画面中心、半径约 380 px；
这里按圆形遮罩去掉黑色星空背景，转成带 alpha 的 WebP，星图直接 drawImage 即可，
不需要在运行时解码 4K 反照率/法线，也就不会因为贴图切换卡顿。
"""
import argparse
import json
import math
import os
import re
from PIL import Image
import numpy as np

# 六个星系的银河坐标（光年，太阳为原点）与展示信息，取自 00_银河坐标与相对位置.md
SYSTEMS = [
    {
        'dir': '01_Bajor', 'id': 'bajor', 'name': '贝久星系', 'en': "B'hava'el",
        'quadrant': 'α', 'sector': 'Bajor 星区', 'ly': [58.2, -12.4, -6.8],
        'star': {'name': "B'hava'el", 'cls': 'G', 'color': '#ffe6b3', 'label': 'G 型主序星'},
    },
    {
        'dir': '02_Cardassia', 'id': 'cardassia', 'name': '卡达西星系', 'en': 'Cardassia',
        'quadrant': 'α', 'sector': '卡达西空间', 'ly': [53.9, -15.1, -8.2],
        'star': {'name': 'Cardassia', 'cls': 'K', 'color': '#ffc98a', 'label': 'K 型主序星'},
    },
    {
        'dir': '06_Chintoka', 'id': 'chintoka', 'name': '青托卡星系', 'en': "Chin'toka",
        'quadrant': 'α', 'sector': '卡达西边境', 'ly': [68.2, -7.4, -2.8],
        'star': {'name': "Chin'toka", 'cls': 'G', 'color': '#fff0cc', 'label': '单星系统'},
    },
    {
        'dir': '05_Vulcan', 'id': 'vulcan', 'name': '瓦肯星系', 'en': '40 Eridani',
        'quadrant': 'β', 'sector': '瓦肯星区', 'ly': [-15.8, 5.2, -1.9],
        'star': {'name': '40 Eridani A', 'cls': 'K', 'color': '#ffb877', 'label': 'K1V · 三合星'},
    },
    {
        'dir': '03_Romulus', 'id': 'romulus', 'name': '罗慕伦星系', 'en': 'Romulus',
        'quadrant': 'β', 'sector': 'Z-6 星区', 'ly': [-59.1, 33.0, 17.9],
        'star': {'name': 'Romulus', 'cls': 'G', 'color': '#ffe2b0', 'label': '主序星 · 伴星系统'},
    },
    {
        'dir': '04_Qonos', 'id': 'qonos', 'name': '克林贡星系', 'en': "Qo'noS",
        'quadrant': 'β', 'sector': '第 70 星区', 'ly': [-106.9, 16.2, -29.2],
        'star': {'name': "Qo'noS", 'cls': 'K', 'color': '#ffc182', 'label': 'K 型主序星'},
    },
]

# 行星等级配色（M 类地球型偏青蓝，气态巨行星偏米黄，冰质偏灰蓝）
CLASS_COLORS = {
    'M': '#7fd0ff', 'K': '#9fe0b0', 'L': '#d8c48a', 'G': '#e6d6a2', 'F': '#ffd39a',
    'D': '#b8c4d2', 'I': '#8fb9dd', 'J': '#e2b87c',
}

DISC_R = 380.0          # preview.png 里球体半径（像素，760×760，球心 379.5）
DISC_PAD = 4            # 遮罩外留一点透明边，缩放时不会切到最外圈像素


def slug(text):
    s = text.lower().replace('_', '-').replace("'", '').replace(' ', '-')
    s = re.sub(r'[^a-z0-9-]+', '-', s)
    s = re.sub(r'-+', '-', s).strip('-')
    return s


def bake_sprites(src_png, dst_dir, albedo_png=None, normal_png=None, cls=None):
    os.makedirs(dst_dir, exist_ok=True)
    # 3D 飞近时用的等距圆柱贴图：M 级 2048×1024（和地球同级细节），其它 1024×512
    if albedo_png and os.path.isfile(albedo_png):
        tw, th = (2048, 1024) if cls == 'M' else (1024, 512)
        Image.open(albedo_png).convert('RGB').resize((tw, th), Image.LANCZOS).save(
            os.path.join(dst_dir, 'albedo.webp'), 'WEBP', quality=87, method=6)
    if normal_png and os.path.isfile(normal_png):
        Image.open(normal_png).convert('RGB').resize((512, 256), Image.LANCZOS).save(
            os.path.join(dst_dir, 'normal.webp'), 'WEBP', quality=82, method=6)
    im = Image.open(src_png).convert('RGB')
    w, h = im.size
    pad = DISC_PAD
    canvas = Image.new('RGBA', (w + pad * 2, h + pad * 2), (0, 0, 0, 0))
    canvas.paste(im, (pad, pad))
    yy, xx = np.mgrid[0:h + pad * 2, 0:w + pad * 2]
    r = np.hypot(xx - (w / 2 - 0.5 + pad), yy - (h / 2 - 0.5 + pad))
    alpha = np.clip(DISC_R + 0.5 - r, 0.0, 1.0)
    arr = np.array(canvas)
    arr[:, :, 3] = (alpha * 255.0 + 0.5).astype(np.uint8)
    canvas = Image.fromarray(arr)
    canvas.resize((512, 512), Image.LANCZOS).save(
        os.path.join(dst_dir, 'large.webp'), 'WEBP', quality=88, method=6)
    canvas.resize((128, 128), Image.LANCZOS).save(
        os.path.join(dst_dir, 'small.webp'), 'WEBP', quality=90, method=6)


def build(src, out_dir, data_path, skip_sprites=False):
    systems_out = []
    total = 0
    for sys_index, sysdef in enumerate(SYSTEMS):
        sys_dir = os.path.join(src, sysdef['dir'])
        planets = []
        for name in sorted(os.listdir(sys_dir)):
            pdir = os.path.join(sys_dir, name)
            meta_path = os.path.join(pdir, 'meta.json')
            if not os.path.isfile(meta_path):
                continue
            with open(meta_path, encoding='utf-8') as f:
                meta = json.load(f)
            pid = slug(name)
            tex_rel = f"assets/galaxy/{sysdef['id']}/{pid}"
            if not skip_sprites:
                bake_sprites(
                    os.path.join(pdir, 'preview.png'),
                    os.path.join(out_dir, sysdef['id'], pid),
                    os.path.join(pdir, 'albedo.png'),
                    os.path.join(pdir, 'normal.png'),
                    meta['class_'],
                )
            planets.append({
                'id': pid,
                'name': meta['name'],
                'cls': meta['class_'],
                'color': CLASS_COLORS.get(meta['class_'], '#c8d4e0'),
                'diameter_km': meta['diameter_km'],
                'gravity_g': meta['gravity_g'],
                'moons': meta['moons'],
                'orbit_au': meta['orbit_au'],
                'period_days': meta['period_days'],
                'atmosphere': meta['atmosphere'],
                'note': meta['note'],
                'ring': ('环' in meta['note']),
                'tex': tex_rel,
            })
            total += 1
        planets.sort(key=lambda p: p['orbit_au'])
        # 星图上的相位：按黄金角均布（相邻轨道不会挤在同一侧）；
        # 真实相位数据本来就没有，这样比随机角度更均匀、也更不容易重叠。
        phase = sys_index * 0.9
        for i, p in enumerate(planets):
            p['angle'] = round((i * 2.399963229728653 + phase) % math.tau, 4)
        dist_ly = math.sqrt(sum(c * c for c in sysdef['ly']))
        systems_out.append({
            'id': sysdef['id'],
            'name': sysdef['name'],
            'en': sysdef['en'],
            'quadrant': sysdef['quadrant'],
            'sector': sysdef['sector'],
            'ly': sysdef['ly'],
            'distance_ly': round(dist_ly, 1),
            'star': sysdef['star'],
            'planets': planets,
        })
    os.makedirs(os.path.dirname(data_path), exist_ok=True)
    body = json.dumps(systems_out, ensure_ascii=False, indent=2)
    with open(data_path, 'w', encoding='utf-8') as f:
        f.write('// 由 tools/build_galaxy_assets.py 从六星系星表生成，请勿手改。\n')
        f.write('// 坐标单位：光年（太阳为原点，X 指向银心，Y 为银盘面内象限方向，Z 为北银极）。\n')
        f.write('export const GALAXY_SYSTEMS = ' + body + ';\n')
    print(f'GALAXY_BUILD_OK systems={len(systems_out)} planets={total}')
    for s in systems_out:
        print(f"  {s['id']:10s} {s['name']:6s} planets={len(s['planets']):2d} ly={s['ly']}")


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', required=True, help='star_trek_systems 目录')
    ap.add_argument('--out', default='assets/galaxy', help='精灵输出目录')
    ap.add_argument('--data', default='src/shared/galaxy/galaxyData.js', help='数据模块输出路径')
    ap.add_argument('--skip-sprites', action='store_true', help='只重生成数据，不重新烘焙贴图')
    args = ap.parse_args()
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    out_dir = args.out if os.path.isabs(args.out) else os.path.join(root, args.out)
    data_path = args.data if os.path.isabs(args.data) else os.path.join(root, args.data)
    build(args.src, out_dir, data_path, args.skip_sprites)
