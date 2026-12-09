"""Regression tests for the sustained impression gate."""
import ast
import shutil
import subprocess
import unittest
from pathlib import Path

BASE = Path(__file__).resolve().parents[1]


class ImpressionTests(unittest.TestCase):
    def test_server_rejects_instantaneous_or_legacy_impressions(self):
        tree = ast.parse((BASE / "app.py").read_text())
        fn = next(node for node in tree.body if isinstance(node, ast.FunctionDef)
                  and node.name == "valid_impression_details")
        context = {}
        exec(compile(ast.Module(body=[fn], type_ignores=[]), "<gate>", "exec"), context)
        check = context["valid_impression_details"]
        valid = dict(impression_version=3, visible_duration_ms=300, threshold=0.6,
                     visibility_basis="image_or_viewport")
        self.assertTrue(check(valid))
        self.assertFalse(check(dict(valid, visible_duration_ms=299)))
        self.assertFalse(check(dict(valid, visible_duration_ms=True)))
        self.assertFalse(check(dict(valid, impression_version=1)))
        self.assertFalse(check(dict(valid, impression_version=2, visible_duration_ms=750)))
        self.assertFalse(check({"threshold": 0.6}))
        self.assertFalse(check(None))

    @unittest.skipUnless(shutil.which("node"), "Node unavailable")
    def test_frontend_module_syntax(self):
        source = (BASE / "feed_tracking.js").read_text() + "\\n" + (BASE / "feed.js").read_text()
        subprocess.run(["node", "--input-type=module", "--check"], input=source, text=True, check=True)

    @unittest.skipUnless(shutil.which("node"), "Node unavailable")
    def test_browser_consecutive_exposure(self):
        script = """
const fs = require('fs'), vm = require('vm'), assert = require('assert');
const code = fs.readFileSync(process.argv[1], 'utf8');
vm.runInNewContext(code + `
  const b={width:400,height:360,imageWidth:400,imageHeight:1000,viewportWidth:400,viewportHeight:600};
  assert(qualifiesFeedImpression(b));
  assert(!qualifiesFeedImpression({...b,height:359}));
  assert(!qualifiesFeedImpression(null));
  let p;
  for(let t=0;t<=200;t+=100)p=feedImpressionCandidate(p,t);
  assert(p.last-p.start<FEED_IMPRESSION_MIN_MS);
  p=feedImpressionCandidate(p,300);
  assert(p.last-p.start>=FEED_IMPRESSION_MIN_MS);
  p=feedImpressionCandidate(p,700);
  assert(p.start===700);
  p=feedImpressionCandidate(undefined,800);
  assert(p.start===800);
`, {assert});
"""
        subprocess.run(["node", "-e", script, str(BASE / "feed_tracking.js")], check=True)


if __name__ == "__main__":
    unittest.main()
