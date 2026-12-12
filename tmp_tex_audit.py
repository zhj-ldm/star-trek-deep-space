import json, struct, io, sys
from PIL import Image

path = sys.argv[1] if len(sys.argv) > 1 else 'ships/galaxy/star_trek_-_galaxy_class.glb'
data = open(path, 'rb').read()
magic, ver, total = struct.unpack_from('<III', data, 0)
off = 12
chunks = []
while off < total:
    clen, ctype = struct.unpack_from('<II', data, off)
    body = data[off + 8: off + 8 + clen]
    chunks.append((ctype, body))
    off += 8 + clen
gltf = json.loads(chunks[0][1])
binb = chunks[1][1]


def image_bytes(i):
    img = gltf['images'][i]
    bv = gltf['bufferViews'][img['bufferView']]
    s = bv.get('byteOffset', 0)
    return binb[s: s + bv['byteLength']]


imgs = [Image.open(io.BytesIO(image_bytes(i))).convert('RGB') for i in range(len(gltf['images']))]
print('images:', [im.size for im in imgs])

for mi, m in enumerate(gltf['materials']):
    pbr = m.get('pbrMetallicRoughness', {})
    sg = m.get('extensions', {}).get('KHR_materials_pbrSpecularGlossiness', {})
    base_i = pbr.get('baseColorTexture', {}).get('index', sg.get('diffuseTexture', {}).get('index'))
    texs = gltf['textures']
    def img_of(tex_i):
        if tex_i is None:
            return None
        return imgs[texs[tex_i]['source']]
    base = img_of(base_i)
    emis = img_of(m.get('emissiveTexture', {}).get('index'))
    spec = img_of(sg.get('specularGlossinessTexture', {}).get('index'))
    print(f'\n[{mi}] {m.get("name")} base={base_i} emissive={m.get("emissiveTexture", {}).get("index")} specGloss={sg.get("specularGlossinessTexture", {}).get("index")}')
    if base:
        b = base.resize((64, 64))
        px = list(b.getdata())
        avg = [sum(p[k] for p in px) / len(px) for k in range(3)]
        print('  base avg RGB', [round(v) for v in avg])
    if emis and base:
        e = emis.resize(base.size)
        w, h = e.size
        ep = e.load(); bp = base.load()
        blue = [(x, y) for y in range(0, h, 3) for x in range(0, w, 3) if ep[x, y][2] > 90 and ep[x, y][2] > ep[x, y][0] * 1.25]
        print(f'  emissive blue px samples: {len(blue)}')
        if blue:
            n = len(blue)
            ea = [sum(ep[x, y][k] for x, y in blue) / n for k in range(3)]
            ba = [sum(bp[x, y][k] for x, y in blue) / n for k in range(3)]
            print('  at blue emissive spots -> emissive avg', [round(v) for v in ea], ' base avg', [round(v) for v in ba])
    if spec:
        print('  specGloss tex size', spec.size)
