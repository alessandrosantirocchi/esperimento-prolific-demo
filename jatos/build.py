"""Build the JATOS import archive from the validated original InstaLab assets."""
import ast
import base64
import hashlib
import json
from pathlib import Path
import shutil
import sys
import tempfile
import uuid
import zipfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from stimulus_catalog import load_catalog
from image_assets import prepare_image
from participant_data import GENDER_OPTIONS, EDUCATION_OPTIONS

ASSET_DIR = "instalab_jatos_v1"
NS = uuid.UUID("cc6d141f-9774-49e3-8f65-0256a76bc3ef")

def stable_uuid(name):
    return str(uuid.uuid5(NS, name))

def notice_text():
    tree = ast.parse((ROOT / "app.py").read_text(encoding="utf-8"))
    out = {}
    labels = {"Informativa e consenso alla partecipazione": "consent",
              "Informativa sul trattamento dei dati personali (GDPR)": "privacy"}
    for node in ast.walk(tree):
        if not isinstance(node, ast.With):
            continue
        for item in node.items:
            call = item.context_expr
            if (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
                    and call.func.attr == "expander" and call.args
                    and isinstance(call.args[0], ast.Constant)
                    and call.args[0].value in labels):
                for child in ast.walk(node):
                    if (isinstance(child, ast.Call) and isinstance(child.func, ast.Attribute)
                            and child.func.attr == "markdown" and child.args
                            and isinstance(child.args[0], ast.Constant)):
                        out[labels[call.args[0].value]] = child.args[0].value.strip()
                        break
    if set(out) != {"consent", "privacy"}:
        raise RuntimeError("Could not recover both original notices")
    return out

HTML = """<!doctype html>
<html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Faces in the Digital Age</title>
<link rel="stylesheet" href="styles.css">
<script src="jatos.js"></script>
</head><body>
<main id="panel" class="study-panel"><p>Caricamento…</p></main>
<div id="instalab-root" hidden></div>
<script type="module" src="study.mjs"></script>
</body></html>"""

CSS = """
body {margin:0;background:#fff;color:#202027;}
[hidden] {display:none!important;}
.study-panel {max-width:680px;margin:32px auto;padding:32px;border:1px solid #e8e8ed;border-radius:20px;line-height:1.6;}
.study-panel h1 {font-size:clamp(1.7rem,5vw,2.4rem);line-height:1.15;}
.study-panel h2 {font-size:1.05rem;margin-bottom:0;}
.study-panel details {margin:12px 0;padding:12px;border:1px solid #dedfe5;border-radius:10px;}
.study-panel summary {cursor:pointer;font-weight:600;}
.study-panel .notice {white-space:pre-wrap;font-size:.88rem;margin-top:12px;overflow-wrap:anywhere;}
.study-panel label {display:block;margin:14px 0;}
.study-panel .check {display:flex;align-items:flex-start;gap:8px;}
.study-panel .check input {margin-top:7px;}
.study-panel select,.study-panel input[type=number] {display:block;width:100%;margin-top:6px;padding:12px;border:1px solid #dce1e8;border-radius:10px;background:white;color:#202027;}
.study-panel .primary {width:100%;background:#007bc4;color:#fff;padding:13px;border-radius:12px;margin-top:12px;min-height:48px;}
.study-panel .primary:disabled {background:#a0a9b5;cursor:default;}
.study-panel .muted {font-size:.9rem;color:#65656e;}
@media(max-width:715px){.study-panel{margin:12px;padding:20px 16px;}}
"""

def build(destination):
    catalog = load_catalog(ROOT)
    destination = Path(destination).resolve()
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp)
        assets = base / ASSET_DIR
        (assets / "faces").mkdir(parents=True)
        records = []
        for record in catalog.records:
            display = prepare_image(ROOT / record["image"])
            raw = base64.b64decode(display.url.split(",", 1)[1])
            relative = f"faces/{record['id']}.webp"
            (assets / relative).write_bytes(raw)
            records.append({**record, "asset": relative,
                            "display_sha256": hashlib.sha256(raw).hexdigest(),
                            "display_width": display.width, "display_height": display.height})
        config = {**notice_text(), "records": records, "catalog_fingerprint": catalog.fingerprint,
                  "gender_options": GENDER_OPTIONS, "education_options": EDUCATION_OPTIONS}
        (assets / "catalog.json").write_text(json.dumps(config, ensure_ascii=False), encoding="utf-8")
        (assets / "index.html").write_text(HTML, encoding="utf-8")
        (assets / "styles.css").write_text((ROOT / "styles.css").read_text(encoding="utf-8").replace(":host", ":root") + CSS, encoding="utf-8")
        for filename in ("feed.mjs", "study.mjs"):
            shutil.copyfile(ROOT / "jatos" / filename, assets / filename)
        study = {"version": "3", "data": {
            "uuid": stable_uuid("study"), "title": "InstaLab — Faces in the Digital Age (JATOS pilot)",
            "description": "Browser-native migration; 30 feed posts, 60 recognition trials.",
            "groupStudy": False, "linearStudy": True, "allowPreview": False, "dirName": ASSET_DIR,
            "comments": "Verify ethics/privacy notice and host before recruitment.", "jsonData": None,
            "endRedirectUrl": "", "studyEntryMsg": None,
            "componentList": [{"uuid": stable_uuid("experiment"), "title": "InstaLab",
                "htmlFilePath": "index.html", "reloadable": False, "active": True, "comments": "", "jsonData": None}],
            "batchList": [{"uuid": stable_uuid("batch"), "title": "Pilot", "active": True,
                "maxActiveMembers": None, "maxTotalMembers": None, "maxTotalWorkers": None,
                "allowedWorkerTypes": ["Jatos", "GeneralSingle", "PersonalSingle"],
                "comments": "", "jsonData": None}]}}
        jas = base / "instalab.jas"
        jas.write_text(json.dumps(study, ensure_ascii=False, indent=2), encoding="utf-8")
        with zipfile.ZipFile(destination, "w", compression=zipfile.ZIP_DEFLATED) as z:
            z.write(jas, jas.name)
            for path in sorted(assets.rglob("*")):
                if path.is_file():
                    z.write(path, path.relative_to(base).as_posix())
    with zipfile.ZipFile(destination) as z:
        assert z.testzip() is None
        assert len([n for n in z.namelist() if n.endswith(".webp")]) == len(catalog.records)
    print(f"{destination}: {len(catalog.records)} validated faces, catalog {catalog.fingerprint}")

if __name__ == "__main__":
    build(sys.argv[1] if len(sys.argv) > 1 else ROOT / "dist" / "InstaLab_JATOS.jzip")
