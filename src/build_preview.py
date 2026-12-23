"""Build a standalone demo with the same algorithm and inputs as the dashboard."""

import argparse
from base64 import b64encode
import json
from pathlib import Path

from decision import analyze


ROOT = Path(__file__).resolve().parent


def update_snapshot(html):
    def span(source, name):
        marker = f'<script type="application/json" id="{name}">'
        start = source.index(marker) + len(marker)
        return start, source.index("</script>", start)

    start, end = span(html, "demoData")
    demo = json.loads(html[start:end])

    def refresh(html, key, element):
        result = analyze(demo[key], demo["defaults"])
        start, end = span(html, element)
        result["cells"] = [[cell[col] for col in columns] for cell in result["cells"]]
        snapshot = json.dumps(result, separators=(",", ":"), allow_nan=False)
        return html[:start] + snapshot + html[end:]

    # Keep the compact column order expected by preview() in app.js.
    columns = ("x", "y", "moisture", "risk", "mm", "liters", "nearest", "neighbors")
    html = refresh(html, "demo", "previewData")
    if "follow" in demo:
        html = refresh(html, "follow", "followPreview")
    return html


def replace_once(source, marker, value):
    if source.count(marker) != 1:
        raise ValueError(f"Expected exactly one {marker!r} in the preview template")
    return source.replace(marker, value)


def build_preview():
    html = update_snapshot((ROOT / "index.html").read_text(encoding="utf-8"))
    css = (ROOT / "style.css").read_text(encoding="utf-8")
    script = "\n".join((ROOT / name).read_text(encoding="utf-8") for name in ("app.js", "survey.js"))
    if 'url("field.webp")' in css:
        image = b64encode((ROOT / "field.webp").read_bytes()).decode("ascii")
        css = css.replace('url("field.webp")', f'url("data:image/webp;base64,{image}")')
    script = replace_once(script, "const offline = location.protocol==='file:';", "const offline = true;")
    html = replace_once(html, '<link rel="stylesheet" href="style.css">', f"<style>\n{css}\n</style>")
    html = replace_once(html, '<script defer src="app.js"></script>', "")
    html = replace_once(html, '<script defer src="survey.js"></script>', "")
    return replace_once(html, "</body>", f"<script>\n{script}\n</script>\n</body>")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="destination, e.g. ../Aqua-巡田预览.html")
    output = parser.parse_args().output
    if output.suffix.lower() != ".html" or output.resolve() == ROOT / "index.html":
        parser.error("Choose an .html file other than the source template.")
    output.write_text(build_preview(), encoding="utf-8")
    print(output)
