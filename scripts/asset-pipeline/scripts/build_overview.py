#!/usr/bin/env python3
"""Generate overview.html automatically from whatever exists on disk.

usage: python3 build_overview.py

Discovers the template (images/final/) plus every creature under
creatures/*/ and emits one page with all animated previews, links
(proportion sheet, reference, rows, export), and the onion-skin
overlay checks. Runs as the last step of both pipelines, so the page
always reflects every creature without hand-editing.
"""

from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ANIMS = ["idle", "move", "attack", "hit", "death"]

HEAD = """<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>asset-pipeline — all animations</title>
<style>
  body { background: #1b1b1f; color: #ddd; font-family: -apple-system, sans-serif; margin: 24px; }
  h1 { font-size: 20px; }
  h2 { font-size: 16px; margin: 28px 0 4px; border-bottom: 1px solid #333; padding-bottom: 4px; }
  .row { display: flex; gap: 12px; flex-wrap: wrap; align-items: flex-end; }
  figure { margin: 8px 0; text-align: center; }
  figure img { background: #2a2a2e; border-radius: 6px; }
  figcaption { font-size: 12px; color: #999; margin-top: 4px; }
  .links { font-size: 12px; margin-top: 6px; }
  .links a { color: #7ab8ff; margin-right: 12px; }
</style>
</head>
<body>
<h1>All final animations — idle · move · attack · hit · death</h1>
"""

TAIL = """<script>
// All GIFs of one creature share 1:1 pixel scale, so display each
// .row at ONE zoom — a uniform max-height would shrink tall canvases
// more than wide ones and the on-screen creature sizes would lie.
addEventListener("load", () => {
  document.querySelectorAll(".row").forEach(row => {
    const imgs = [...row.querySelectorAll("img")].filter(i => i.naturalHeight);
    if (!imgs.length) return;
    const k = 240 / Math.max(...imgs.map(i => i.naturalHeight));
    imgs.forEach(i => { i.style.height = i.naturalHeight * k + "px"; });
  });
});
</script>
</body>
</html>
"""


def gif_row(base_rel, final_dir):
    cells = []
    if (final_dir / "combined_preview.gif").is_file():
        cells.append(
            f'  <figure><img src="{base_rel}/final/combined_preview.gif">'
            f"<figcaption><b>combined: idle → move → attack → hit → death</b>"
            f"</figcaption></figure>"
        )
    for anim in ANIMS:
        if (final_dir / f"{anim}_preview.gif").is_file():
            cells.append(
                f'  <figure><img src="{base_rel}/final/{anim}_preview.gif">'
                f"<figcaption>{anim}</figcaption></figure>"
            )
    return '<div class="row">\n' + "\n".join(cells) + "\n</div>"


def overlay_row(reports_rel, reports_dir):
    cells = []
    for anim in ANIMS:
        if (reports_dir / f"{anim}_overlay.png").is_file():
            cells.append(
                f'  <figure><img src="{reports_rel}/{anim}_overlay.png">'
                f"<figcaption>{anim}</figcaption></figure>"
            )
    return '<div class="row">\n' + "\n".join(cells) + "\n</div>" if cells else ""


def links(base_rel, final_dir, ref_rel=None, export_rel=None):
    out = []
    if (final_dir / "all_animations_sheet.png").is_file():
        out.append(f'<a href="{base_rel}/final/all_animations_sheet.png">proportion sheet</a>')
    if ref_rel:
        out.append(f'<a href="{ref_rel}">reference</a>')
    out.append(f'<a href="{base_rel}/final/">all rows (folder)</a>')
    if export_rel and (ROOT / export_rel / "manifest.json").is_file():
        out.append(f'<a href="{export_rel}/">engine export</a>')
    return '<div class="links">' + " ".join(out) + "</div>"


def title_of(slug):
    return slug.replace("-", " ").replace("_", " ").capitalize()


def main():
    creatures = sorted(
        d for d in (ROOT / "creatures").iterdir()
        if (d / "images" / "final").is_dir()
    ) if (ROOT / "creatures").is_dir() else []

    parts = [HEAD]
    sections = [("Template bird (stage 1, full resolution)", "images", None, "export")]
    sections += [
        (
            f"{title_of(d.name)} (stage 2, template transfer)",
            f"creatures/{d.name}/images",
            f"creatures/{d.name}/images/reference.png",
            f"creatures/{d.name}/export",
        )
        for d in creatures
    ]

    for name, base_rel, ref_rel, export_rel in sections:
        final_dir = ROOT / base_rel / "final"
        parts.append(f"<h2>{name}</h2>")
        parts.append(gif_row(base_rel, final_dir))
        parts.append(links(base_rel, final_dir, ref_rel, export_rel))

    parts.append(
        '\n<h1 style="margin-top:48px">Overlay checks — all 8 frames of one '
        "animation superimposed</h1>\n"
        '<p style="font-size:13px;color:#999">Solid white core = all frames agree '
        "on the body. Coloured halos = frames that deviate (frame 1 red → frame 8 "
        "white). Fringes at limbs are the animation; halos around the torso are "
        "proportion drift.</p>"
    )
    for name, base_rel, _, _ in sections:
        reports_rel = str(Path(base_rel).parent / "reports") if base_rel != "images" else "reports"
        row = overlay_row(reports_rel, ROOT / reports_rel)
        if row:
            parts.append(f"<h2>{name.split(' (')[0]}</h2>")
            parts.append(row)

    parts.append(TAIL)
    out = ROOT / "overview.html"
    out.write_text("\n".join(parts))
    print(f"OK: {out} ({1 + len(creatures)} creatures)")


if __name__ == "__main__":
    main()
