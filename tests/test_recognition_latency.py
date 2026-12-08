"""Regression checks for the recognition fast path and catalog cache."""
import ast
import sqlite3
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import stimulus_catalog
from event_store import SessionDeletedError
from recognition import score_response


class State(dict):
    __getattr__ = dict.__getitem__
    __setattr__ = dict.__setitem__


class FastRecognitionTests(unittest.TestCase):
    def make_context(self):
        tree = ast.parse((Path(__file__).resolve().parents[1] / "app.py").read_text())
        fn = next(node for node in tree.body if isinstance(node, ast.FunctionDef)
                  and node.name == "persist_component_events")
        import math
        plan = [{"post_id": "S00001", "trial_id": "R001", "target": "OLD"}]
        state = State(recording_session_id="session", feed_events=[], seen_event_ids=set(),
                      recognition_plan=plan, recognition_plan_recorded=True,
                      recording_initialized=True, feed_post_order=["S00001"])
        st = SimpleNamespace(session_state=state, rerun=Mock(), error=Mock(),
                             button=Mock(return_value=False))
        save = Mock()
        context = dict(st=st, math=math, sqlite3=sqlite3, SessionDeletedError=SessionDeletedError,
                       datetime=datetime, timezone=timezone, phase="recognition",
                       answered_ids=set(), seen_posts=set(), remaining_trials=plan,
                       confidence_required=True, CONFIDENCE_SCALE_VERSION=1, score_response=score_response,
                       participant_id="P_test", participant_details={},
                       all_posts_by_id={"S00001": {"stimulus_id": "face"}},
                       posts_by_id={"S00001": {}}, METADATA_FIELDS=stimulus_catalog.METADATA_FIELDS,
                       save_events=save)
        exec(compile(ast.Module(body=[fn], type_ignores=[]), "<fast-path>", "exec"), context)
        event = {"event_id": "answer1", "event_type": "recognition_response",
                 "post_id": "R001", "details": {"response": "OLD", "response_time_ms": 400,
                 "confidence": 4, "confidence_response_time_ms": 200}}
        return context, state, st, save, event

    def test_final_trial_commits_before_advancing_without_extra_rerun(self):
        ctx, state, st, save, event = self.make_context()
        def verify_before_ack(session, rows):
            self.assertEqual(state.feed_events, [])
            self.assertEqual([e["event_type"] for e in rows],
                             ["recognition_response", "recognition_completed"])
            self.assertEqual(rows[0]["details"]["response_time_ms"], 400)
            self.assertEqual(rows[0]["details"]["confidence"], 4)
        save.side_effect = verify_before_ack
        ctx["persist_component_events"]([event], rerun_after_save=False)
        self.assertIn("answer1", state.seen_event_ids)
        self.assertEqual(len(state.feed_events), 2)
        st.rerun.assert_not_called()

    def test_failed_commit_never_acknowledges_answer(self):
        ctx, state, st, save, event = self.make_context()
        save.side_effect = sqlite3.DatabaseError("test")
        ctx["persist_component_events"]([event], rerun_after_save=False)
        self.assertEqual(state.feed_events, [])
        self.assertEqual(state.seen_event_ids, set())
        st.error.assert_called_once()

    def test_duplicate_delivery_is_ignored(self):
        ctx, state, st, save, event = self.make_context()
        state.seen_event_ids.add("answer1")
        ctx["persist_component_events"]([event], rerun_after_save=False)
        save.assert_not_called()


class CatalogCacheTests(unittest.TestCase):
    def test_manifest_and_image_changes_invalidate(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            (base / "images").mkdir()
            manifest = base / "stimuli.csv"
            manifest.write_text("first")
            face = base / "images" / "face.png"
            face.write_bytes(b"first")
            stimulus_catalog._validated_catalog.cache_clear()
            try:
                with patch.object(stimulus_catalog, "load_catalog", side_effect=lambda path: object()) as load:
                    first = stimulus_catalog.load_catalog_cached(base)
                    self.assertIs(stimulus_catalog.load_catalog_cached(base), first)
                    face.write_bytes(b"second")
                    second = stimulus_catalog.load_catalog_cached(base)
                    self.assertIsNot(first, second)
                    manifest.write_text("changed")
                    self.assertIsNot(stimulus_catalog.load_catalog_cached(base), second)
                    self.assertEqual(load.call_count, 3)
            finally:
                stimulus_catalog._validated_catalog.cache_clear()


if __name__ == "__main__":
    unittest.main()
