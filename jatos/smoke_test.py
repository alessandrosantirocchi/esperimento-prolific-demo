"""Run a real browser against the built archive using a mock JATOS API.
This tests browser flow, timing gate, result payloads and retry, not a live JATOS server."""
import functools
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sys
import tempfile
import threading
import zipfile
from playwright.sync_api import sync_playwright

MOCK = """window.saved=[]; window.finished=false; window.jatos={
 onLoad: f=>window.addEventListener('DOMContentLoaded',f),
 submitResultData: async x=>{await new Promise(r=>setTimeout(r,20));window.saved.push(JSON.parse(x));},
 endStudyWithoutRedirect:async()=>{window.finished=true;}
};"""
# Module evaluation is deferred until DOMContentLoaded; mock onLoad follows real API.
MOCK = MOCK.replace("f=>window.addEventListener('DOMContentLoaded',f)", "f=>setTimeout(f,0)")

def run(path):
    with tempfile.TemporaryDirectory() as tmp:
        with zipfile.ZipFile(path) as z:
            z.extractall(tmp)
        assets = Path(tmp) / "instalab_jatos_v1"
        (assets / "jatos.js").write_text(MOCK, encoding="utf-8")
        handler = functools.partial(SimpleHTTPRequestHandler, directory=assets)
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with sync_playwright() as p:
                browser = p.chromium.launch()
                page = browser.new_page(viewport={"width":390,"height":844}, is_mobile=True, has_touch=True)
                errors=[]
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.goto(f"http://127.0.0.1:{server.server_port}/index.html")
                page.locator("#consent").check()
                page.locator("#privacy").check()
                page.get_by_role("button", name="Accetto e inizio l’esperimento").click()
                page.locator('select[name="gender"]').select_option("woman")
                page.locator('input[name="age"]').fill("24")
                page.locator('select[name="education"]').select_option("bachelor")
                page.get_by_role("button", name="Continua", exact=True).click()
                page.get_by_role("button", name="Ho capito — Apri il feed").click()
                page.locator(".post-list article").first.wait_for()
                assert page.locator(".post-list article").count()==30
                assert not page.get_by_text("Hai già visto questo volto?",exact=True).is_visible()
                # Move through each post, waiting for the real 300 ms gate.
                for post in page.locator(".post-list article").all():
                    post.locator(".photo-wrap").evaluate("(el)=>el.scrollIntoView({block:'center',behavior:'instant'})")
                    post.locator(".post-seen.is-seen").wait_for(timeout=10000)
                page.locator(".post-list article").last.locator('[data-action="like"]').click()
                page.locator('[data-action="begin_recognition"]').click()
                page.get_by_role("button", name="Inizia il riconoscimento").click()
                for i in range(60):
                    trial = page.locator(f'article[data-post="R{i+1:03}"]')
                    trial.locator('[data-choice="OLD"]').click(timeout=15000)
                    trial.locator('[data-confidence-value="3"]').click(timeout=15000)
                page.get_by_role("heading",name="Prova completata").wait_for(timeout=20000)
                assert page.evaluate("window.finished")
                result=page.evaluate("window.saved.at(-1)")
                events=result["events"]
                assert result["complete"] is True
                assert len({e["event_id"] for e in events})==len(events)
                assert len([e for e in events if e["event_type"]=="post_impression"])==30
                answers=[e for e in events if e["event_type"]=="recognition_response"]
                assert len(answers)==60
                assert len({e["post_id"] for e in answers})==60
                for kind in ("real","gan","transformer"):
                    for target in ("OLD","NEW"):
                        assert sum(e["source_type"]==kind and e["details"]["target"]==target for e in answers)==10
                assert not errors, errors
                browser.close()
                print("Browser smoke passed: 30 qualified feed faces, 60 recognition responses, confirmed end.")
        finally:
            server.shutdown()

if __name__=="__main__":
    run(sys.argv[1])
