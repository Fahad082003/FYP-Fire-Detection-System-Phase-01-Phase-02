"""Emergency notifications (port of NotificationDispatcher.cs, NotificationWorker and Channels.cs).

enqueue() is instant; a background thread does the slow e-mail / Telegram calls. A cooldown per (source, zone, severity)
stops the same emergency from spamming responders; an operator's manual dispatch (force) bypasses it.
"""
import html
import json
import logging
import queue
import threading
import time
import uuid
import urllib.error
import urllib.parse
import urllib.request

from django.conf import settings
from django.core.cache import cache
from django.core import signing
from django.core.mail import EmailMultiAlternatives
from django.db import close_old_connections
from django.utils import timezone

from . import dto, events
from .models import FloorPlan, IncidentAlert, IncidentLog, IncidentLogType, IncidentSource, rank

log = logging.getLogger("sentinel.notifications")
jobs: "queue.Queue[tuple[int, bool, tuple | None]]" = queue.Queue()  # (incident id, force, only these channels or None = all)


def _opt(key):
    return settings.SENTINEL[key]


def _split(value: str) -> list[str]:
    return [v.strip() for v in value.split(",") if v.strip()]


def enqueue(incident: IncidentAlert, force: bool = False, only: tuple | None = None) -> bool:
    """only=("telegram",): just these channels; None = every configured channel."""
    if not force:
        key = f"notify:{','.join(only or ())}:{incident.source}:{urllib.parse.quote(incident.zone)}:{incident.severity}"
        if not cache.add(key, incident.id, _opt("COOLDOWN_SECONDS")):  # add() is atomic: only the first one wins
            log.info("Notification for incident #%s suppressed by cooldown", incident.id)
            return False
    jobs.put((incident.id, force, only))
    log.info("Notifications queued for incident #%s (%s)", incident.id, ", ".join(only) if only else "all channels")
    return True


# ---------------------------------------------------------------- message
class AlertMessage:
    """Everything a channel needs to render an alert."""

    def __init__(self, i: IncidentAlert):
        self.incident_id, self.severity, self.zone = i.id, i.severity, i.zone
        self.location = (f"{i.zone} ({i.camera.name})" if i.camera_id and i.camera
                         else f"{i.zone} (sensor {i.sensor_id})" if i.sensor_id else i.zone)
        self.source, self.fire_detected, self.fire_severity = i.source, i.fire_detected, i.fire_severity
        self.human_count, self.danger_count, self.message, self.timestamp = i.human_count, i.danger_count, i.message, i.timestamp
        self.site, self.url = _opt("SITE_NAME"), _opt("DASHBOARD_URL")
        self.camera = i.camera if i.camera_id else None
        self.smoke = IncidentLog.objects.filter(incident_id=i.id, type=IncidentLogType.SMOKE_MEASUREMENT).exists()
        self.kind = ("Fire and smoke" if self.fire_detected and self.smoke else "Fire" if self.fire_detected
                     else "Smoke" if self.smoke else self.headline.title())
        self.building = self._building()
        self.incident_url = f"{self.url.rstrip('/')}/incidents?incident={i.id}"

    def _building(self) -> str:
        """Building and floor plan of the camera's calibration, when it has one ("" otherwise: never guessed)."""
        cal = dto.calibration(self.camera.calibration) if self.camera and self.camera.calibration else None
        plan = FloorPlan.objects.filter(pk=cal["floorPlanId"]).first() if cal else None
        return " · ".join(x for x in (plan.building, plan.name) if x) if plan else ""

    def snapshot(self) -> tuple[bytes | None, str]:
        """(JPEG, "") of this incident: the stored one, else grabbed once from its camera when it is an http(s) MJPEG feed and
        stored (App_Data/snapshots/<id>.jpg), so every channel and retry uses the same picture. Else (None, why not)."""
        path = snapshot_path(self.incident_id)
        if path.is_file():
            return path.read_bytes(), ""
        picture, why = self._grab()
        if picture:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(picture)
        return picture, why

    def snapshot_url(self) -> tuple[str | None, str]:
        """A signed link to the stored snapshot that works without a session for 24 h (for the phone or browser showing the
        push). It only works where the dashboard address is reachable from that device."""
        picture, why = self.snapshot()
        if not picture:
            return None, why
        signature = signing.TimestampSigner(salt=SNAPSHOT_SALT).sign(str(self.incident_id))
        return f"{self.url.rstrip('/')}/api/incidents/{self.incident_id}/snapshot?s={urllib.parse.quote(signature)}", ""

    def _grab(self) -> tuple[bytes | None, str]:
        camera = self.camera
        if camera is None:
            return None, "no camera for this incident"
        if camera.stream_format != "Mjpeg" or urllib.parse.urlsplit(camera.stream_url).scheme not in ("http", "https"):
            return None, "no snapshot for this camera's stream type"
        try:
            with urllib.request.urlopen(camera.stream_url, timeout=5) as r:
                data, started = b"", time.monotonic()
                while len(data) < 2_000_000 and time.monotonic() - started < 5:
                    chunk = r.read1(65536)
                    if not chunk:
                        break
                    data += chunk
                    start = data.find(b"\xff\xd8")
                    end = data.find(b"\xff\xd9", start + 2) if start >= 0 else -1
                    if end > 0:
                        return data[start:end + 2], ""
        except (OSError, ValueError) as e:
            return None, f"snapshot unavailable: {type(e).__name__}"
        return None, "snapshot unavailable: no complete picture from the stream"

    @property
    def headline(self) -> str:
        if self.source == IncidentSource.MANUAL:
            return "EMERGENCY DISPATCH"
        if self.fire_detected and self.danger_count > 0:
            return "FIRE — HUMANS IN DANGER"
        if self.fire_detected:
            return "FIRE DETECTED"
        if self.danger_count > 0:
            return "HUMANS IN DANGER ZONE"
        if getattr(self, "smoke", False):
            return "SMOKE DETECTED"
        if self.source == IncidentSource.SENSOR:
            return "SENSOR SAFETY LIMIT EXCEEDED"
        return "INCIDENT"

    @property
    def subject(self) -> str:
        return f"[{self.site}] {self.severity.upper()}: {self.headline} — {self.zone} (#{self.incident_id})"

    @property
    def text(self) -> str:
        fire = f"Fire severity: {self.fire_severity or 'unknown'}" if self.fire_detected else "No fire reported"
        return (f"[{self.site}] {self.severity.upper()} - {self.headline}\nLocation: {self.location}\n"
                f"Humans in area: {self.human_count} | Humans in danger: {self.danger_count}\n{fire}\n{self.message}\n"
                f"Incident #{self.incident_id} at {self.timestamp:%Y-%m-%d %H:%M:%S} UTC\n{self.url}")

    def html(self) -> str:
        color = "#b91c1c" if rank(self.severity) >= rank("High") else "#b45309" if self.severity == "Medium" else "#047857"
        e = html.escape
        return (f'<div style="font-family:Segoe UI,Arial,sans-serif;max-width:560px;border:1px solid #1f2937;border-radius:10px;overflow:hidden">'
                f'<div style="background:{color};color:#fff;padding:16px 20px"><div style="font-size:12px;letter-spacing:.12em;'
                f'text-transform:uppercase">{e(self.site)} · Incident #{self.incident_id}</div><div style="font-size:20px;'
                f'font-weight:700">{self.severity.upper()} — {e(self.headline)}</div></div><div style="padding:16px 20px;color:#111827">'
                f'<p>{e(self.message)}</p><p><b>Location:</b> {e(self.location)}<br><b>Humans in area:</b> {self.human_count}<br>'
                f'<b>Humans in danger:</b> {self.danger_count}<br><b>Detected:</b> {self.timestamp:%Y-%m-%d %H:%M:%S} UTC</p>'
                f'<a href="{e(self.url)}" style="background:#ef4444;color:#fff;padding:10px 16px;border-radius:8px;'
                f'text-decoration:none">Open Command Center</a></div></div>')


SNAPSHOT_SALT = "sentinel-incident-snapshot"


def snapshot_path(incident_id: int):
    return _opt("SNAPSHOT_DIR") / f"{int(incident_id)}.jpg"  # an int: no user text reaches the path


# ---------------------------------------------------------------- channels: each returns (ok, delivered, failed, detail[, status]) or None = not configured
def _json_error(e: urllib.error.HTTPError, field: str) -> str:
    """The provider's own error text (Telegram "description"); never the request URL."""
    try:
        body = json.loads(e.read(2000))
    except (ValueError, OSError, AttributeError):  # AttributeError: an error without a body
        return ""
    value = body.get(field) if isinstance(body, dict) else None
    return str(value.get("status") if isinstance(value, dict) else value or "")[:200]


def send_email(m: AlertMessage):
    recipients = _split(_opt("EMAIL_RECIPIENTS"))
    if not recipients:
        return None
    if not settings.EMAIL_HOST:
        log.warning("[EMAIL console mode] To: %s\nSubject: %s\n%s", ", ".join(recipients), m.subject, m.text)
        return True, len(recipients), 0, "console mode (no SMTP host configured)"
    mail = EmailMultiAlternatives(m.subject, m.text, _opt("EMAIL_FROM"), recipients,
                                  headers={"X-Priority": "1"} if rank(m.severity) >= rank("High") else None)
    mail.attach_alternative(m.html(), "text/html")
    mail.send()
    return True, len(recipients), 0, ""


def send_telegram(m: AlertMessage):
    """Telegram Bot API: the camera snapshot as a photo with the alert as caption when one is available, else a text message.
    Telegram answers ok only once the message is in the chat, so this one is reported as Delivered."""
    token, chats = _opt("TELEGRAM_BOT_TOKEN"), _split(_opt("TELEGRAM_CHAT_IDS"))
    if not (token and chats):
        return None
    photo, why = m.snapshot()
    delivered, errors = 0, []
    for chat in chats:
        if photo:
            data, ctype = _multipart({"chat_id": chat, "caption": m.text[:1000]}, "photo", "snapshot.jpg", photo)
            method = "sendPhoto"
        else:
            data, ctype = json.dumps({"chat_id": chat, "text": m.text[:4000]}).encode(), "application/json"
            method = "sendMessage"
        request = urllib.request.Request(f"https://api.telegram.org/bot{token}/{method}", data=data, headers={"Content-Type": ctype})
        try:
            with urllib.request.urlopen(request, timeout=20) as r:
                if json.loads(r.read()).get("ok"):
                    delivered += 1
                else:
                    errors.append(f"chat {chat}: Telegram did not confirm")
        except urllib.error.HTTPError as e:  # 401 = wrong bot token, 400 "chat not found" = wrong chat id
            errors.append(f"chat {chat}: HTTP {e.code} {_json_error(e, 'description')}".strip())
        except (urllib.error.URLError, TimeoutError, OSError, ValueError) as e:
            errors.append(f"chat {chat}: {type(e).__name__}")  # never str(e): it could carry the URL with the bot token
    log.info("Telegram for incident #%s: %s delivered, %s failed", m.incident_id, delivered, len(errors))
    return delivered > 0, delivered, len(errors), "; ".join([*errors, "with photo" if photo else f"text only: {why}"])


def _multipart(fields: dict, file_field: str, filename: str, content: bytes) -> tuple[bytes, str]:
    boundary = uuid.uuid4().hex
    parts = [f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode() for k, v in fields.items()]
    parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{file_field}"; filename="{filename}"\r\n'
                 f'Content-Type: image/jpeg\r\n\r\n'.encode() + content + f"\r\n--{boundary}--\r\n".encode())
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


# ---------------------------------------------------------------- dispatch, status, retries
CHANNELS = [("telegram", send_telegram), ("email", send_email)]
CONFIRMED = {"telegram"}  # providers whose success answer means the message arrived; the others only accepted it
MAX_ATTEMPTS = 2  # first try plus one retry, only for a channel that delivered nothing


def _outcome(name: str, result) -> tuple[str, int, int, str]:
    if result is None:
        return "Not configured", 0, 0, "not configured"
    if isinstance(result, str):
        return "Disabled", 0, 0, result
    ok, delivered, failed, detail, *word = result
    status = word[0] if word else "Failed" if not ok else ("Delivered" if name in CONFIRMED else "Pending") if delivered else "Not sent"
    return status, delivered, failed, detail


def _attempts(incident: IncidentAlert, name: str) -> list[str]:
    """This channel's earlier attempts for this incident at its current severity (an escalation is notified again)."""
    return list(IncidentLog.objects.filter(incident=incident, type=IncidentLogType.NOTIFICATION,
                                           details__startswith=f"{name}: ", details__contains=f"for the {incident.severity} alert")
                .values_list("details", flat=True))


SENT = ("Delivered", "Pending", "Sent")  # the provider took it: never sent again for this incident and severity


def deliver(incident_id: int, only: tuple | None = None) -> None:
    """Every configured channel once per incident severity; a channel that already sent (Delivered or Pending) is skipped, so a
    retry or a repeated job never sends twice."""
    incident = IncidentAlert.objects.select_related("camera").filter(pk=incident_id).first()
    if incident is None:
        return
    message = AlertMessage(incident)
    retry = False
    for name, send in CHANNELS:
        if only and name not in only:
            continue
        earlier = _attempts(incident, name)
        if any(d.startswith(tuple(f"{name}: {s}" for s in SENT)) for d in earlier) or len(earlier) >= MAX_ATTEMPTS:
            continue
        try:
            result = send(message)
        except Exception as e:  # noqa: BLE001 - one broken channel must not stop the others; reported below
            log.exception("%s notification for incident #%s failed", name, incident_id)
            result = (False, 0, 0, type(e).__name__)
        status, delivered, failed, detail = _outcome(name, result)
        log.info("%s for incident #%s: %s delivered=%s failed=%s %s", name, incident_id, status, delivered, failed, detail)
        if status != "Not configured":  # the audit trail of what was attempted; an unconfigured channel attempted nothing
            add_log(IncidentLog(incident=incident, type=IncidentLogType.NOTIFICATION, zone=incident.zone,
                                details=f"{name}: {status} for the {incident.severity} alert · {delivered} sent, {failed} failed"
                                        f"{' · ' + detail if detail else ''}"[:500]))
            retry = retry or (status == "Failed" and len(earlier) + 1 < MAX_ATTEMPTS)
        events.publish("notification", {"incidentId": incident_id, "channel": name, "status": status, "ok": status in SENT,
                                        "skipped": result is None, "delivered": delivered, "failed": failed, "detail": detail,
                                        "timestamp": timezone.now()})
    if retry:
        with _retries_lock:
            _retries.append((time.monotonic() + _opt("NOTIFY_RETRY_SECONDS"), incident_id, only))


_retries: list[tuple[float, int, tuple | None]] = []  # (due time, incident id, channels): failed channels are retried once, later
_retries_lock = threading.Lock()


def _due_retries() -> list[tuple[int, tuple | None]]:
    now = time.monotonic()
    with _retries_lock:
        due = [(i, only) for t, i, only in _retries if t <= now]
        _retries[:] = [r for r in _retries if r[0] > now]
    return due


def channel_status() -> list[dict]:
    """Configured / Not configured / Disabled per channel from the settings alone (nothing is sent; no secret is shown)."""
    def has(*keys):
        return all(_opt(k) for k in keys)

    rows = [("Telegram", has("TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_IDS"), None),
            ("Email", bool(_opt("EMAIL_RECIPIENTS")), None if settings.EMAIL_HOST else "no SMTP host: written to the log only")]
    return [{"name": n, "status": "Not configured" if not ok else "Disabled" if why else "Configured", "reason": why or ""}
            for n, ok, why in rows]


def add_log(entry: IncidentLog) -> None:
    from .alerts import add_log as save  # alerts imports this module: imported late
    save(entry)


def _worker() -> None:
    while True:
        try:
            incident_id, _, only = jobs.get(timeout=1)
            todo = [(incident_id, only)]
        except queue.Empty:
            todo = []
        for incident_id, only in todo + _due_retries():
            try:
                deliver(incident_id, only)
            except Exception:  # noqa: BLE001 - keep the worker alive; the failure is logged
                log.exception("Notification delivery for incident #%s crashed", incident_id)
            finally:
                close_old_connections()


def start_worker() -> None:
    threading.Thread(target=_worker, daemon=True, name="notification-worker").start()
