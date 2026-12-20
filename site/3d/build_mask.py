"""veniceapp — the mask (a bauta), in three dimensions.

Run:  blender -b -P site/3d/build_mask.py -- [--glb out.glb] [--render out.png]

The shape is not invented here. It follows the canonical silhouette locked in
PROMPTS.md: a wide brow whose top edge dips slightly in the middle between two
soft bumps, cheeks that narrow inward (the waist), then an angular chin shelf
that flares back out to a flat bottom edge. No mouth. Two long, rounded,
horizontal eye slits. The waist-then-flare is what keeps it a bauta rather
than a balaclava, so it is the part treated most carefully.

In profile the bauta's chin juts forward — that shelf is what let the wearer
eat, drink and speak without lifting the mask — and the nose ridge stands out.
Both are built as a smooth displacement of a flat, holed silhouette, so the
outline stays exactly the canonical one when seen from the front.

The GLB has two objects: "Mask" (material "M_Paper") and "EyeGlow", two thin
shapes just behind the eye slits that the site lights in the tier's colour.
The site renders the mask matte, like gesso or papier-mache, never glossy.
"""
import bpy, math, os, sys
from mathutils import Vector

HERE = os.path.dirname(os.path.abspath(__file__))
argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []


def arg(flag, default=None):
    return argv[argv.index(flag) + 1] if flag in argv else default


OUT_GLB = arg("--glb", os.path.join(HERE, "..", "assets", "mask.glb"))
OUT_PNG = arg("--render")
VIEW = arg("--view", "three-quarter")


def lin(h):
    h = h.lstrip("#")
    c = [int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    return tuple(((x + 0.055) / 1.055) ** 2.4 if x > 0.04045 else x / 12.92 for x in c) + (1.0,)


PAPER = lin("#F2EBDD")

# ------------------------------------------------------------------ outline
# Units: the mask is about 2 wide and 2.1 tall, centred on the origin.


def bezier(p0, p1, p2, p3, n):
    out = []
    for i in range(n):
        t = i / n
        u = 1 - t
        out.append((
            u ** 3 * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t ** 3 * p3[0],
            u ** 3 * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t ** 3 * p3[1],
        ))
    return out


def line(a, b, n):
    return [(a[0] + (b[0] - a[0]) * i / n, a[1] + (b[1] - a[1]) * i / n) for i in range(n)]


def half_outline():
    """Right half, top centre to bottom centre, clockwise."""
    top_dip = (0.0, 0.985)
    bump = (0.40, 1.065)
    brow = (1.0, 0.48)
    cheek = (0.92, 0.02)
    waist = (0.50, -0.375)
    flare = (0.71, -0.605)
    corner = (0.585, -1.0625)
    bottom = (0.0, -1.0625)
    pts = []
    pts += bezier(top_dip, (0.14, 0.99), (0.26, 1.065), bump, 16)        # into the first soft bump
    pts += bezier(bump, (0.70, 1.065), (1.0, 0.86), brow, 28)            # the wide, rounded brow
    pts += line(brow, cheek, 14)                                           # down the temple
    pts += bezier(cheek, (0.90, -0.18), (0.70, -0.30), waist, 20)         # in to the waist
    pts += line(waist, flare, 10)                                          # out to the chin shelf
    pts += line(flare, corner, 16)                                         # the shelf's angular side
    pts += line(corner, bottom, 12)                                        # flat bottom edge
    return pts


def full_outline():
    right = half_outline()
    left = [(-x, y) for (x, y) in reversed(right[1:])]
    return right + [(0.0, -1.0625)] + left


def capsule(x0, x1, y0, y1, n=12):
    """A rounded horizontal slit, as a closed loop."""
    r = (y1 - y0) / 2
    cy = (y0 + y1) / 2
    pts = []
    for i in range(n + 1):
        a = -math.pi / 2 + math.pi * i / n
        pts.append((x1 - r + r * math.cos(a), cy + r * math.sin(a)))
    for i in range(n + 1):
        a = math.pi / 2 + math.pi * i / n
        pts.append((x0 + r + r * math.cos(a), cy + r * math.sin(a)))
    return pts


EYES = [capsule(0.17, 0.67, 0.105, 0.355), capsule(-0.67, -0.17, 0.105, 0.355)]

# ------------------------------------------------------------------ build
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene

curve = bpy.data.curves.new("MaskOutline", "CURVE")
curve.dimensions = "2D"
curve.fill_mode = "BOTH"
curve.resolution_u = 1
for loop in [full_outline()] + EYES:
    spline = curve.splines.new("POLY")
    spline.points.add(len(loop) - 1)
    for p, (x, y) in zip(spline.points, loop):
        p.co = (x, y, 0.0, 1.0)
    spline.use_cyclic_u = True
curve.extrude = 0.03  # a thin slab; the solid is what the voxel remesh needs

obj = bpy.data.objects.new("Mask", curve)
scene.collection.objects.link(obj)
bpy.context.view_layer.objects.active = obj
obj.select_set(True)
bpy.ops.object.convert(target="MESH")

remesh = obj.modifiers.new("Remesh", "REMESH")
remesh.mode = "VOXEL"
remesh.voxel_size = 0.011
bpy.ops.object.modifier_apply(modifier=remesh.name)


def smoothstep(e0, e1, x):
    t = max(0.0, min(1.0, (x - e0) / (e1 - e0)))
    return t * t * (3 - 2 * t)


def relief(x, y):
    """How far forward (+z) the face stands at (x, y)."""
    z = -0.62 * x * x                                     # wraps around the head
    z -= 0.16 * smoothstep(0.45, 1.05, y) * (y - 0.45)    # forehead leans back
    # a straight nose: born between the eyes, widening to a tip, ending in a
    # short drop onto the chin shelf
    rise = smoothstep(0.42, -0.2, y)
    nose = rise * (1.0 - smoothstep(-0.2, -0.33, y))
    width = 0.065 + 0.075 * rise
    z += 0.27 * math.exp(-(x / width) ** 2) * nose
    # the chin shelf juts forward: the bauta's signature in profile
    z += 0.34 * smoothstep(-0.25, -0.85, y) * (1.0 - 0.35 * x * x)
    # slight hollows around the eyes
    for cx in (0.42, -0.42):
        z -= 0.05 * math.exp(-(((x - cx) / 0.30) ** 2) - ((y - 0.23) / 0.20) ** 2)
    # a brow ridge over the eyes, fading out toward the temples
    z += 0.055 * math.exp(-((y - 0.44) / 0.075) ** 2) * smoothstep(0.85, 0.25, abs(x))
    # cheekbones
    for cx in (0.56, -0.56):
        z += 0.045 * math.exp(-(((x - cx) / 0.2) ** 2) - ((y + 0.06) / 0.14) ** 2)
    return z


mesh = obj.data
for v in mesh.vertices:
    v.co.z += relief(v.co.x, v.co.y)

smooth = obj.modifiers.new("Smooth", "SMOOTH")
smooth.factor = 0.5
smooth.iterations = 4
bpy.ops.object.modifier_apply(modifier=smooth.name)

dec = obj.modifiers.new("Decimate", "DECIMATE")
dec.ratio = 0.3
bpy.ops.object.modifier_apply(modifier=dec.name)

# A second, light pass evens out the triangles decimation leaves, so the
# shading stays clean on the site.
smooth = obj.modifiers.new("Smooth2", "SMOOTH")
smooth.factor = 0.35
smooth.iterations = 3
bpy.ops.object.modifier_apply(modifier=smooth.name)

bpy.ops.object.shade_smooth()

mat = bpy.data.materials.new("M_Paper")
mat.use_nodes = True
bsdf = mat.node_tree.nodes.get("Principled BSDF")
bsdf.inputs["Base Color"].default_value = PAPER
bsdf.inputs["Roughness"].default_value = 1.0
mesh.materials.append(mat)

# ------------------------------------------------------------------ eye glow
# Two thin shapes just behind the eye slits, a little larger than the slits.
# Unlit on the site: dark by default, they take the tier's colour (lagoon for
# tee, venetian red for sealed) so the mask "looks out" through its eyes.
glow_curve = bpy.data.curves.new("EyeGlowOutline", "CURVE")
glow_curve.dimensions = "2D"
glow_curve.fill_mode = "BOTH"
for loop in (capsule(0.13, 0.71, 0.07, 0.39), capsule(-0.71, -0.13, 0.07, 0.39)):
    spline = glow_curve.splines.new("POLY")
    spline.points.add(len(loop) - 1)
    for p, (x, y) in zip(spline.points, loop):
        p.co = (x, y, 0.0, 1.0)
    spline.use_cyclic_u = True
glow = bpy.data.objects.new("EyeGlow", glow_curve)
scene.collection.objects.link(glow)
for o in scene.objects:
    o.select_set(o is glow)
bpy.context.view_layer.objects.active = glow
bpy.ops.object.convert(target="MESH")
import bmesh
bm = bmesh.new()
bm.from_mesh(glow.data)
bmesh.ops.subdivide_edges(bm, edges=bm.edges[:], cuts=5, use_grid_fill=True)
bmesh.ops.triangulate(bm, faces=bm.faces[:])
bm.to_mesh(glow.data)
bm.free()
for v in glow.data.vertices:
    v.co.z = relief(v.co.x, v.co.y) - 0.075
glow_mat = bpy.data.materials.new("M_Glow")
glow_mat.use_nodes = True
glow_mat.node_tree.nodes.get("Principled BSDF").inputs["Base Color"].default_value = (0, 0, 0, 1)
glow.data.materials.append(glow_mat)

# ------------------------------------------------------------------ frame
# Centre both meshes on the mask's bounds, then turn them to face glTF's +Z
# (Blender's -Y) with +Y up, so the site can rotate the mask in place.
from mathutils import Matrix
xs = [v.co.x for v in mesh.vertices]
ys = [v.co.y for v in mesh.vertices]
zs = [v.co.z for v in mesh.vertices]
centre = Vector(((min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2, (min(zs) + max(zs)) / 2))
turn = Matrix.Rotation(math.radians(90), 4, "X") @ Matrix.Translation(-centre)
for o in (obj, glow):
    o.data.transform(turn)
    o.location = (0, 0, 0)
    o.rotation_euler = (0, 0, 0)

print("faces:", len(mesh.polygons), "verts:", len(mesh.vertices), "glow faces:", len(glow.data.polygons))
for o in scene.objects:
    o.select_set(o in (obj, glow))

os.makedirs(os.path.dirname(os.path.abspath(OUT_GLB)), exist_ok=True)
bpy.ops.export_scene.gltf(
    filepath=os.path.abspath(OUT_GLB),
    export_format="GLB",
    use_selection=True,
    export_apply=True,
    export_normals=True,
    export_texcoords=False,
    export_materials="EXPORT",
)
print("wrote", os.path.abspath(OUT_GLB), os.path.getsize(os.path.abspath(OUT_GLB)), "bytes")

if OUT_PNG:
    cam_data = bpy.data.cameras.new("Cam")
    cam = bpy.data.objects.new("Cam", cam_data)
    scene.collection.objects.link(cam)
    if VIEW == "front":
        cam.location = (0, -5.2, 0)
        cam.rotation_euler = (math.radians(90), 0, 0)
    elif VIEW == "side":
        cam.location = (5.2, 0, 0)
        cam.rotation_euler = (math.radians(90), 0, math.radians(90))
    else:
        cam.location = (2.6, -4.2, 0.4)
        cam.rotation_euler = (math.radians(86), 0, math.radians(32))
    scene.camera = cam
    sun = bpy.data.objects.new("Sun", bpy.data.lights.new("Sun", "SUN"))
    sun.rotation_euler = (math.radians(50), math.radians(-20), math.radians(30))
    scene.collection.objects.link(sun)
    world = bpy.data.worlds.new("W")
    world.color = (0.008, 0.006, 0.005)
    scene.world = world
    scene.render.engine = "BLENDER_WORKBENCH"
    scene.render.resolution_x = 900
    scene.render.resolution_y = 900
    scene.render.filepath = os.path.abspath(OUT_PNG)
    bpy.ops.render.render(write_still=True)
    print("rendered", OUT_PNG)
