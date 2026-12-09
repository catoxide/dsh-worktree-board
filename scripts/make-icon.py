"""把 icon.svg 里的图重画成 PNG。

SVG 里有圆角和圆头线段，PIL 没有现成的画法，所以这里按同样的坐标重画一遍：
圆角矩形 + 三个节点 + 两条圆头连线。

画的是 icon.svg 的同一张图，不是另一张 —— 两边不一致的话，市场图标和面板图标会对不上。
"""

from PIL import Image, ImageDraw

S = 5
W = H = 64 * S
img = Image.new('RGBA', (W, H), (0, 0, 0, 0))
d = ImageDraw.Draw(img)

GREEN = '#1f6f4a'
NODE = '#d9f5e6'
NODE_BRANCH = '#9fe3bf'


def circle(cx, cy, r, color):
    d.ellipse([(cx - r) * S, (cy - r) * S, (cx + r) * S - 1, (cy + r) * S - 1], fill=color)


def stroke(x1, y1, x2, y2, width, color):
    """圆头线段：PIL 的 line 没有圆头，用两个端点圆补上。"""
    d.line([x1 * S, y1 * S, x2 * S, y2 * S], fill=color, width=int(width * S))
    radius = width / 2
    circle(x1, y1, radius, color)
    circle(x2, y2, radius, color)


# 底板
d.rounded_rectangle([4 * S, 4 * S, 60 * S - 1, 60 * S - 1], radius=14 * S, fill=GREEN)

# 节点：主干上下两个，右侧一个分支
circle(24, 16, 5, NODE)
circle(24, 48, 5, NODE)
circle(44, 32, 5, NODE_BRANCH)

# 连线：竖的是主干，横的是分支
stroke(24, 21, 24, 43, 3, NODE)
stroke(24, 32, 39, 32, 3, NODE_BRANCH)

img.resize((180, 180), Image.Resampling.LANCZOS).save('assets/icon-180.png', optimize=True)
img.resize((512, 512), Image.Resampling.LANCZOS).save('assets/icon-512.png', optimize=True)
print('wrote assets/icon-180.png and assets/icon-512.png')
