"""Offline execution of the workflow's isolated Python step with mock transports."""
import base64
import json
import datetime as dt
import pathlib
import textwrap
import unittest
import unittest.mock
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

ROOT = pathlib.Path(__file__).resolve().parents[1]
workflow = (ROOT / ".github/workflows/daily-actions.yml").read_text()
step = textwrap.dedent(workflow.split("        run: |\n", 1)[1])
scope = {"__name__": "fixture"}
exec(compile(step, "daily-actions.yml", "exec"), scope)
receiver = "https://health.sassmaker.com/v1/fleet/daily-actions"
now = dt.datetime.fromisoformat("2026-01-01T18:30:00+00:00")
source = "https://karte.cc/api/internal/daily-actions"


def fixture(audience, **updates):
    claims = dict(iss='https://token.actions.githubusercontent.com', aud=audience,
                  iat=100, nbf=95, exp=400)
    claims.update(updates)
    data = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip('=')
    return 'test.' + data + '.fixture'


class Aggregate(unittest.TestCase):
    def test_timing_and_audience(self):
        delay = scope['ready_delay']
        self.assertEqual(delay(fixture(receiver), receiver, 99), 3)
        self.assertEqual(delay(fixture(receiver), receiver, 105), 0)
        for updates in [dict(nbf=111), dict(exp=102), dict(iat=True), dict(iss='other'), dict(aud='other')]:
            with self.assertRaises(ValueError):
                delay(fixture(receiver, **updates), receiver, 100)

    def test_no_post_after_wrong_audience(self):
        for index, stage in ((1, 'source'), (3, 'delivery')):
            self.calls.clear()

            def wrong(*args):
                result = self.send(*args)
                if len(self.calls) == index:
                    return {'value': fixture('private')}
                return result

            with self.assertRaisesRegex(SystemExit, f'^Daily aggregate unavailable: {stage} identity timing or audience$'):
                scope['publish'](now, self.env, wrong)
            self.assertEqual(len(self.calls), index)

    def setUp(self):
        self.clock = unittest.mock.Mock()
        self.clock.time.return_value = 100
        original = scope['time']
        scope['time'] = self.clock
        self.addCleanup(scope.__setitem__, 'time', original)
        self.calls = []
        self.env = dict(ACTIONS_ID_TOKEN_REQUEST_TOKEN="runner",
                        ACTIONS_ID_TOKEN_REQUEST_URL="https://example.test/?api-version=2")
        self.row = {"date": "2026-01-01", "count": 0}

    def send(self, url, token, payload=None):
        self.calls.append((url, token, payload))
        if len(self.calls) in (1, 3):
            audience = source if len(self.calls) == 1 else receiver
            self.assertEqual(token, "runner")
            self.assertEqual(parse_qs(urlsplit(url).query)["audience"], [audience])
            self.assertIsNone(payload)
            return {"value": fixture(audience)}
        if len(self.calls) == 2:
            self.assertEqual((url, token, payload), (source, fixture(source), None))
            return self.row

    def test_exactly_one_read_and_upload(self):
        scope["publish"](now, self.env, self.send)
        self.assertEqual(len(self.calls), 4)
        self.assertEqual(self.clock.sleep.call_args_list, [unittest.mock.call(2)] * 2)
        self.assertEqual(self.calls[-1], (receiver, fixture(receiver), self.row))

    def test_http_error_does_not_echo_values_or_retry(self):
        for index, stage in enumerate(("source identity", "aggregate", "delivery identity", "delivery")):
            self.calls.clear()

            def fail(*args):
                if len(self.calls) == index:
                    raise HTTPError("private url", 403, "private message", {}, None)
                return self.send(*args)

            with self.assertRaisesRegex(SystemExit, f"^Daily aggregate unavailable: {stage} HTTP 403$"):
                scope["publish"](now, self.env, fail)
            self.assertEqual(len(self.calls), index)

    def test_reject_unexpected_fields_invalid_count_and_wrong_ist_day(self):
        for extra in [{"secret": "private"}, {"count": True}, {"count": -1},
                      {"count": 5001}, {"date": "2025-12-31"}]:
            self.calls.clear()
            self.row = {"date": "2026-01-01", "count": 1, **extra}
            with self.assertRaisesRegex(SystemExit, "^Daily aggregate unavailable: aggregate$"):
                scope["publish"](now, self.env, self.send)
            self.assertEqual(len(self.calls), 2)

    def test_schedule_only(self):
        for marker in ("workflow_dispatch", "pull_request", "uses:", "secrets.", "CLOUDFLARE"):
            self.assertNotIn(marker, workflow)
        self.assertIn("github.ref == 'refs/heads/main'", workflow)
        self.assertIn("github.run_attempt == '1'", workflow)
        self.assertIn("concurrency:", workflow)


if __name__ == "__main__":
    unittest.main()
