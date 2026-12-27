"""Pure rules, no database. Ports of AlertRulesTests.cs and EvacuationRouterTests.cs."""
from datetime import timedelta
from unittest import mock

from django.conf import settings
from django.test import SimpleTestCase
from django.utils import timezone

from sentinel.models import FloorPlanElement, SensorNode, SensorType
from sentinel.rules import camera_link, classify_detection, is_emergency, mask_credentials, sensor_state
from sentinel.validation import PayloadError, validate
from sentinel.watchdog import Watchdog


def frame(fire=False, fire_severity=None, humans=0, danger=0, smoke=False) -> dict:
    return {"fireDetected": fire, "fireSeverity": fire_severity, "humanCount": humans, "dangerCount": danger, "smokeDetected": smoke}


class CameraLinkTests(SimpleTestCase):
    def test_links_of_each_maker(self):
        self.assertEqual(camera_link("imou", "192.168.1.2", "ABC123", 3),
                         "rtsp://admin:ABC123@192.168.1.2:554/cam/realmonitor?channel=3&subtype=0")
        self.assertEqual(camera_link("hikvision", "192.168.1.2", "ABC123", 2), "rtsp://admin:ABC123@192.168.1.2:554/Streaming/Channels/201")

    def test_a_password_with_special_characters_is_encoded_and_masked(self):
        link = camera_link("imou", "10.0.0.5", "p@s/s#1", 1)
        self.assertTrue(link.startswith("rtsp://admin:p%40s%2Fs%231@10.0.0.5:554/"))
        self.assertEqual(mask_credentials(link), "rtsp://***@10.0.0.5:554/cam/realmonitor?channel=1&subtype=0")


class WatchdogWithoutAiTests(SimpleTestCase):
    def lost(self, ai_enabled, frame=False):
        dog, now = Watchdog(), timezone.now()
        dog.camera_linked("cam-x", now)
        if frame:
            dog.frame_received("cam-x", now)
        with mock.patch.dict(settings.SENTINEL, {"AI_ENABLED": ai_enabled}), mock.patch("sentinel.watchdog.alerts.camera_lost") as lost, \
                mock.patch.object(dog, "check_sensors"):
            dog.check(now + timedelta(seconds=300))
        return lost.call_count

    def test_a_camera_nobody_reads_is_lost_only_when_the_ai_should_read_it(self):
        self.assertEqual(self.lost(ai_enabled=True), 1)
        self.assertEqual(self.lost(ai_enabled=False), 0)
        self.assertEqual(self.lost(ai_enabled=False, frame=True), 1)  # it did send frames and stopped


class AlertRulesTests(SimpleTestCase):
    def test_smoke_without_flames_is_medium_but_not_an_emergency(self):
        self.assertEqual(classify_detection(frame(smoke=True)), "Medium")
        self.assertFalse(is_emergency(frame(smoke=True)))
        self.assertEqual(classify_detection(frame(fire=True, fire_severity="High", smoke=True)), "High")

    def test_nothing_alertworthy_returns_none(self):
        self.assertIsNone(classify_detection(frame(humans=5)))

    def test_fire_without_people_uses_ai_fire_severity(self):
        for given, expected in (("Low", "Low"), ("High", "High"), (None, "Medium")):
            with self.subTest(given=given):
                self.assertEqual(classify_detection(frame(fire=True, fire_severity=given)), expected)

    def test_fire_with_people_in_view_is_at_least_high(self):
        self.assertEqual(classify_detection(frame(fire=True, fire_severity="Low", humans=2)), "High")

    def test_fire_with_humans_in_danger_is_critical(self):
        self.assertEqual(classify_detection(frame(fire=True, fire_severity="Low", humans=2, danger=1)), "Critical")

    def test_danger_without_fire_scales_with_count(self):
        self.assertEqual(classify_detection(frame(danger=1)), "High")
        self.assertEqual(classify_detection(frame(danger=3)), "Critical")

    def test_emergency_when_danger_or_critical_fire(self):
        self.assertTrue(is_emergency(frame(danger=1)))
        self.assertTrue(is_emergency(frame(fire=True, fire_severity="Critical")))
        self.assertFalse(is_emergency(frame(fire=True, fire_severity="High", humans=3)))

    def test_temperature_states(self):
        for value, expected in ((10, "Normal"), (46, "Warning"), (57, "Alarm"), (71.25, "Critical")):
            with self.subTest(value=value):
                self.assertEqual(sensor_state(SensorNode(type=SensorType.TEMPERATURE, threshold=57, current_value=value)), expected)

    def test_validator_derives_counts_from_detections(self):
        f = validate({"cameraId": "cam-1", "detections": [
            {"category": "Fire", "bbox": [1, 1, 10, 10]},
            {"category": "Human", "bbox": [5, 5, 2, 6], "atRisk": True},
            {"category": "Human", "bbox": [50, 5, 2, 6]}]})
        self.assertTrue(f["fireDetected"])
        self.assertEqual((f["humanCount"], f["dangerCount"]), (2, 1))

    def test_validator_rejects_bad_bbox_and_heatmap(self):
        with self.assertRaises(PayloadError) as ctx:
            validate({"cameraId": "cam 1!", "detections": [{"bbox": [1, 2]}], "heatmap": {"rows": 2, "cols": 2, "values": [0.1]}})
        self.assertTrue({"cameraId", "detections[0].bbox", "heatmap.values"} <= ctx.exception.errors.keys())

    def test_backend_marks_person_inside_danger_zone_but_not_inside_safe_zone(self):
        f = validate({"cameraId": "cam-1", "dangerCount": 0, "detections": [  # the producer says nobody is in danger
            {"category": "Human", "bbox": [100, 100, 20, 50], "trackId": "p1"},  # feet (110, 150) in danger
            {"category": "Human", "bbox": [500, 100, 20, 50], "trackId": "p2"}],  # feet (510, 150) in the safe zone
            "dangerZones": [
                {"label": "Fire area", "level": "Danger", "polygon": [[50, 50], [200, 50], [200, 200], [50, 200]]},
                {"label": "Exit B", "level": "Safe", "polygon": [[450, 50], [600, 50], [600, 200], [450, 200]]}]})
        self.assertEqual(f["dangerCount"], 1)
        self.assertTrue(f["detections"][0]["atRisk"])
        self.assertEqual(f["detections"][0]["dangerZone"], "Fire area")
        self.assertFalse(f["detections"][1]["atRisk"])
        self.assertIn("Safe", [z["level"] for z in f["dangerZones"]])

    def test_nan_literal_and_bool_numbers_are_rejected(self):
        for payload in ({"cameraId": "c", "frameWidth": True}, {"cameraId": "c", "detections": [{"bbox": [1, 2, 3, float("nan")]}]},
                        {"cameraId": "c", "detections": [{"bbox": [1, 2, 3, 4], "confidence": float("inf")}]}):
            with self.subTest(payload=payload), self.assertRaises(PayloadError):
                validate(payload)


def el(type_, x, y, w, h, name="", blocked=False) -> FloorPlanElement:
    return FloorPlanElement(type=type_, x=x, y=y, width=w, height=h, name=name, is_blocked=blocked)


def corridor():
    """20 x 10 m: one corridor, exit "East" at the right end and exit "West" at the left end."""
    return [el("Corridor", 0, 4, 20, 2), el("Exit", 19, 4, 1, 2, "East"), el("Exit", 0, 4, 1, 2, "West")]


def three_rooms():
    """30 x 10 m: Hall A | wall with a door | Hall B | solid wall | Store (no door: fire cannot reach it this way)."""
    return [el("Room", 0, 0, 10, 10, "Hall A"), el("Room", 10, 0, 10, 10, "Hall B"), el("Room", 20, 0, 10, 10, "Store"),
            el("Wall", 9.9, 0, 0.2, 10), el("Door", 9.8, 4, 0.4, 2, "Door AB"), el("Wall", 19.9, 0, 0.2, 10)]

