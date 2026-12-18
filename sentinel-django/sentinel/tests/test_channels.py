"""Alert channels: Telegram and the channel status page, through deliver().
MOCK-BASED: every provider is faked here; nothing can reach Telegram.
That proves our side of each contract, not real delivery."""
import io
import json
import urllib.error
from unittest import mock

from django.conf import settings
from django.core.cache import cache

from sentinel import events, notifications
from sentinel.models import CameraFeed, IncidentAlert, IncidentLog, IncidentLogType

from .base import SentinelTestCase, fire

TELEGRAM = {"TELEGRAM_BOT_TOKEN": "123:BOT-SECRET-TOKEN", "TELEGRAM_CHAT_IDS": "-1001,-1002"}


class Answer(io.BytesIO):
    """What urlopen returns: a context manager with read(), read1(), status and headers."""
    status, headers = 200, {}

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def http_error(code, body):
    return urllib.error.HTTPError("https://provider.test/x", code, "error", {}, io.BytesIO(json.dumps(body).encode()))


class ChannelTestCase(SentinelTestCase):
    def setUp(self):
        super().setUp()
        cache.delete("vision-eval:cam-server")
        self.post_frame(**fire("cam-server", "Critical"))
        self.incident = IncidentAlert.objects.get()
        self.requests = []

    def network(self, *answers):
        """urlopen fake: records every request and answers in order (an Exception instance is raised)."""
        queue = list(answers)

        def urlopen(request, timeout=None):
            self.requests.append(request)
            answer = queue.pop(0) if queue else Answer(b'{"ok": true}')
            if isinstance(answer, Exception):
                raise answer
            return answer
        return mock.patch("urllib.request.urlopen", side_effect=urlopen)

    def deliver(self):
        published = []
        with mock.patch.object(events, "publish", side_effect=lambda kind, data: kind == "notification" and published.append(data)):
            notifications.deliver(self.incident.id)
        return {p["channel"]: p for p in published}

    def attempts(self, channel):
        return list(IncidentLog.objects.filter(incident=self.incident, type=IncidentLogType.NOTIFICATION, details__startswith=f"{channel}: ")
                    .order_by("id").values_list("details", flat=True))


class TelegramTests(ChannelTestCase):
    def test_a_text_alert_with_incident_details_is_delivered_once_per_chat_and_never_twice(self):
        with mock.patch.dict(settings.SENTINEL, TELEGRAM), self.network():
            result = self.deliver()
            self.assertEqual(result["telegram"]["status"], "Delivered")  # Telegram's ok = it is in the chat
            self.deliver()  # the same incident and severity again (a retry or a repeated job)
        self.assertEqual([r.full_url.rsplit("/", 1)[1] for r in self.requests], ["sendMessage", "sendMessage"])  # 2 chats, once
        sent = json.loads(self.requests[0].data)
        self.assertEqual(sent["chat_id"], "-1001")
        for part in ("CRITICAL", "FIRE DETECTED", "First Floor - Server Hall (Server Hall)", f"Incident #{self.incident.id}", "UTC"):
            self.assertIn(part, sent["text"])
        [log] = self.attempts("telegram")
        self.assertTrue(log.startswith("telegram: Delivered for the Critical alert · 2 sent, 0 failed"))
        self.assertIn("text only: no snapshot for this camera's stream type", log)  # a simulated camera has no picture

    def test_the_camera_snapshot_is_sent_as_a_photo_when_the_stream_gives_one(self):
        CameraFeed.objects.filter(pk="cam-server").update(stream_format="Mjpeg", stream_url="http://cam.test/video")
        self.incident.refresh_from_db()
        jpeg = b"\xff\xd8\xff\xe0fake-jpeg-bytes\xff\xd9"
        stream = Answer(b"--frame\r\nContent-Type: image/jpeg\r\n\r\n" + jpeg + b"\r\n--frame")
        with mock.patch.dict(settings.SENTINEL, {**TELEGRAM, "TELEGRAM_CHAT_IDS": "-1001"}), self.network(stream):
            result = self.deliver()
        snapshot, photo = self.requests
        self.assertEqual(snapshot, "http://cam.test/video")  # urlopen got the camera URL itself
        self.assertTrue(photo.full_url.endswith("/sendPhoto"))
        self.assertIn(jpeg, photo.data)
        self.assertIn(b'name="caption"', photo.data)
        self.assertEqual(result["telegram"]["status"], "Delivered")
        self.assertIn("with photo", self.attempts("telegram")[0])

    def test_a_snapshot_that_fails_still_sends_the_text(self):
        CameraFeed.objects.filter(pk="cam-server").update(stream_format="Mjpeg", stream_url="http://cam.test/video")
        with mock.patch.dict(settings.SENTINEL, {**TELEGRAM, "TELEGRAM_CHAT_IDS": "-1001"}), self.network(OSError("camera down")):
            result = self.deliver()
        self.assertTrue(self.requests[1].full_url.endswith("/sendMessage"))
        self.assertEqual(result["telegram"]["status"], "Delivered")
        self.assertIn("text only: snapshot unavailable: OSError", self.attempts("telegram")[0])

    def test_without_a_token_nothing_is_sent_or_logged(self):
        with self.network():
            result = self.deliver()
        self.assertEqual((result["telegram"]["status"], result["telegram"]["skipped"]), ("Not configured", True))
        self.assertEqual((self.requests, self.attempts("telegram")), ([], []))

    def test_a_wrong_chat_id_fails_without_the_bot_token_in_any_log_and_the_other_chat_still_gets_it(self):
        refused = http_error(400, {"ok": False, "description": "Bad Request: chat not found"})
        with mock.patch.dict(settings.SENTINEL, TELEGRAM), self.network(refused), self.assertLogs("sentinel.notifications", "INFO") as logs:
            result = self.deliver()
        self.assertEqual((result["telegram"]["status"], result["telegram"]["delivered"], result["telegram"]["failed"]), ("Delivered", 1, 1))
        log = self.attempts("telegram")[0]
        self.assertIn("chat -1001: HTTP 400 Bad Request: chat not found", log)
        self.assertNotIn("BOT-SECRET-TOKEN", log + "\n".join(logs.output) + json.dumps(result, default=str))

    def test_a_provider_failure_is_retried_once_later_and_then_given_up(self):
        down = urllib.error.URLError(ConnectionRefusedError("refused"))
        with mock.patch.dict(settings.SENTINEL, {**TELEGRAM, "TELEGRAM_CHAT_IDS": "-1001"}), self.network(down, down, down):
            self.assertEqual(self.deliver()["telegram"]["status"], "Failed")
            self.assertEqual([r[1] for r in notifications._retries], [self.incident.id])  # the worker retries it later
            self.deliver()
            self.deliver()  # a third run: the 2 attempts are used up
        self.assertEqual(len(self.requests), 2)
        self.assertEqual(len(self.attempts("telegram")), 2)
        self.assertIn("chat -1001: URLError", self.attempts("telegram")[0])

    def test_an_escalation_is_a_new_alert(self):
        with mock.patch.dict(settings.SENTINEL, {**TELEGRAM, "TELEGRAM_CHAT_IDS": "-1001"}), self.network():
            self.deliver()
            IncidentAlert.objects.filter(pk=self.incident.pk).update(severity="High")
            self.deliver()
            IncidentAlert.objects.filter(pk=self.incident.pk).update(severity="Critical")
            self.deliver()  # Critical was already sent
        self.assertEqual(len(self.requests), 2)


class ChannelStatusTests(SentinelTestCase):
    def test_the_notifications_page_lists_every_channel_without_secrets(self):
        self.client.force_login(self.operator)
        with mock.patch.dict(settings.SENTINEL, TELEGRAM):
            html = self.client.get("/notifications").content.decode()
            rows = {c["name"]: c["status"] for c in notifications.channel_status()}
        self.assertEqual(rows, {"Telegram": "Configured", "Email": "Not configured"})
        self.assertIn('data-channel="Telegram"', html)
        self.assertIn("No alert was sent yet.", html)
        self.assertNotIn("BOT-SECRET-TOKEN", html)
