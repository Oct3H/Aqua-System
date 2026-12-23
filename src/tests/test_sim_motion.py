import math
import unittest
from datetime import datetime

from sim_motion import Motion


def plan(**changes):
    data = dict(missionId="m1", fieldId="f1", speed=1, width=60, height=40,
                heights=[0] * 96, path=[0, 1, 2, 3], stops=[0, 3],
                edges=[[0, 1], [1, 2], [2, 3], [1, 13], [13, 14], [14, 15], [15, 3]])
    data.update(changes)
    return data


class MotionTests(unittest.TestCase):
    def test_probe_completes_on_the_fiftieth_100ms_tick(self):
        m = Motion(plan())
        for _ in range(50):
            m.advance(.1)
        self.assertEqual(m.snapshot()["telemetry"]["phase"], "moving")
        self.assertEqual(len(m.snapshot()["samples"]), 1)

    def test_sampling_pause_resume_and_speed(self):
        m = Motion(plan())
        m.advance(2.5)
        self.assertEqual(m.snapshot()["telemetry"]["probe"], 1)
        self.assertFalse(m.snapshot()["samples"])
        m.command("pause")
        paused = m.snapshot()
        m.advance(100)
        self.assertEqual(paused, m.snapshot())
        m.command("speed", 4)
        m.command("resume")
        m.advance(1.25)
        live = m.snapshot()
        self.assertEqual(live["telemetry"]["x"], 4.5)
        self.assertEqual(live["telemetry"]["count"], 1)
        self.assertTrue(live["samples"][0]["modules"]["simulated"])
        self.assertIsNotNone(datetime.fromisoformat(live["samples"][0]["time"]).tzinfo)
        self.assertEqual(set(live["sensors"]), {"temperature", "battery", "moisture"})
        m.advance(100)
        end = m.snapshot()
        self.assertEqual(end["state"], "complete")
        self.assertEqual(end["telemetry"]["elapsed"], 10 + 15 / .8)
        self.assertEqual(end["telemetry"]["distance"], 15)
        self.assertEqual([p["x"] for p in end["samples"]], [2.5, 17.5])
        m.advance(100)
        self.assertEqual(end, m.snapshot())
        self.assertEqual(len(live["samples"]), 1)

    def test_height_turn_and_single_station(self):
        m = Motion(plan(path=[0, 1, 13], stops=[0, 13], heights=[0] + [12] * 95))
        m.advance(5 + 6.5 / .8)
        self.assertAlmostEqual(m.snapshot()["telemetry"]["z"], 6)
        m.advance(6.5 / .8 + 1.3 * math.pi / 4)
        self.assertAlmostEqual(m.snapshot()["telemetry"]["heading"], math.pi / 4)
        m.advance(100)
        self.assertAlmostEqual(m.snapshot()["telemetry"]["distance"], 18)
        self.assertAlmostEqual(m.snapshot()["telemetry"]["elapsed"], 10 + 18 / .8 + 1.3 * math.pi / 2)
        m = Motion(plan(path=[95], stops=[95], edges=[]))
        m.advance(5)
        self.assertEqual(m.snapshot()["state"], "complete")
        self.assertEqual(m.snapshot()["telemetry"]["x"], 57.5)

    def test_detour_preserves_progress_and_uses_only_supplied_edges(self):
        m = Motion(plan())
        m.advance(8)
        old = m.snapshot()
        m.command("obstacle")
        new = m.snapshot()
        self.assertEqual(new["blocked"], [2])
        self.assertEqual(new["revision"], 1)
        self.assertEqual(new["telemetry"], old["telemetry"])
        self.assertEqual(new["path"], [0, 1, 13, 14, 15, 3])
        self.assertEqual(old["blocked"], [])
        m.advance(100)
        end = m.snapshot()
        self.assertEqual(end["state"], "complete")
        self.assertEqual(end["samples"][:1], old["samples"])
        self.assertEqual(end["telemetry"]["count"], 2)
        self.assertEqual(end["telemetry"]["distance"], 25)

    def test_detour_while_sampling_or_paused(self):
        m = Motion(plan())
        m.advance(4)
        m.command("pause")
        m.command("obstacle", 2)
        self.assertEqual(m.snapshot()["state"], "paused")
        m.command("resume")
        m.advance(1)
        self.assertEqual(len(m.snapshot()["samples"]), 1)
        m.command("obstacle", 14)
        self.assertEqual(m.snapshot()["state"], "blocked")
        self.assertEqual(m.snapshot()["revision"], 1)
        self.assertEqual(m.snapshot()["blocked"], [2, 14])

    def test_detour_mid_turn_preserves_heading(self):
        m = Motion(plan(stops=[0, 15], path=[0, 1, 13, 14, 15]))
        m.advance(5 + 5 / .8 + .7)
        self.assertEqual(m.phase, "turning")
        before = m.snapshot()["telemetry"]
        m.command("obstacle", 13)
        self.assertEqual(before, m.snapshot()["telemetry"])
        self.assertEqual(m.snapshot()["path"], [0, 1, 2, 3, 15])
        m.advance(100)
        self.assertEqual(m.state, "complete")

    def test_blocked_station_or_no_route_never_drives_through(self):
        for cell in (1, 2, 3):
            m = Motion(plan(edges=[[0, 1], [1, 2], [2, 3]]))
            m.advance(6)
            m.command("obstacle", cell)
            blocked = m.snapshot()
            self.assertEqual(blocked["state"], "blocked")
            self.assertTrue(blocked["reason"])
            self.assertEqual(blocked["revision"], 0)
            m.advance(100)
            self.assertEqual(m.snapshot(), blocked)
            with self.assertRaises(ValueError):
                m.command("resume")
            m.command("stop")
            self.assertEqual(m.snapshot()["state"], "stopped")

    def test_invalid_plans_and_actions(self):
        for bad in (None, {}, plan(path=[0, 3]), plan(edges=[[11, 12]]),
                    plan(stops=[0, 2, 1, 3]), plan(stops=[0, 1, 1, 3]),
                    plan(speed=True), plan(heights=[0] * 95 + [math.nan]),
                    plan(path=[False, 1, 2, 3]), plan(width=-1), plan(fieldId="")):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                Motion(bad)
        m = Motion(plan())
        start = m.snapshot()
        for args in [("speed", 100), ("obstacle", 14), ("obstacle", True), ("resume",), ("unknown",)]:
            with self.assertRaises(ValueError):
                m.command(*args)
            self.assertEqual(m.snapshot(), start)


if __name__ == "__main__":
    unittest.main()
