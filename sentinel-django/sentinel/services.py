"""Business operations behind the API and the pages (ports of CameraService, DetectionService, SensorService,
IncidentService, DashboardService and DbSeeder)."""
import logging
import math
import secrets
import sys
from datetime import datetime, timedelta

from django.conf import settings
from django.core.cache import cache
from django.db import transaction
from django.db.models import Exists, OuterRef, QuerySet
from django.http import Http404
from django.utils import timezone

from . import alerts, dto, events, sprinklers, validation
from .alerts import _num
from .models import (AppUser, CameraFeed, FeedType, IncidentAlert, IncidentLog, IncidentLogType, IncidentSource, SensorNode,
                     SensorReading, SensorType, SmartSprinkler, UserRole, rank)
from .rules import sensor_state
from .watchdog import watchdog

log = logging.getLogger("sentinel")


class Invalid(Exception):
    """Business-rule validation failure (400) with errors per field, like ASP.NET's ValidationProblemDetails."""

    def __init__(self, errors: dict[str, list[str]]):
        super().__init__("One or more validation errors occurred.")
        self.errors = errors


def invalid(field: str, message: str) -> Invalid:
    return Invalid({field: [message]})


def get_or_404(source, message: str, **lookup):
    """source: a model or a queryset (e.g. with select_related)."""
    query = source if isinstance(source, QuerySet) else source.objects
    obj = query.filter(**lookup).first()
    if obj is None:
        raise Http404(message)
    return obj


def _opt(key):
    return settings.SENTINEL[key]


# ---------------------------------------------------------------- cameras
# A deleted camera's id is remembered so its late frames (the AI drops it only at its next sync) are refused instead of
# opening "Unassigned" incidents. Ids that were never registered still alert (fail-safe).
# shortcut: in memory only, so a restart forgets it (audit D-12); the AI's 60 s camera sync is then the fallback.
DELETED_CAMERA_SECONDS = 600


def deleted_key(camera_id: str) -> str:
    return f"camera-deleted:{camera_id}"


def cameras():
    return CameraFeed.objects.order_by("feed_type", "name")


def save_camera(form, camera: CameraFeed | None = None) -> CameraFeed:
    """form: a valid CameraForm. Creates the camera when `camera` is None."""
    data = form.cleaned_data
    creating = camera is None
    camera = camera or CameraFeed(id=data["id"])
    camera.name, camera.location_zone, camera.stream_url = data["name"], data["location_zone"], data["stream_url"]
    camera.feed_type, camera.stream_format = data["feed_type"], data["stream_format"]
    camera.updated_at = timezone.now()
    camera.save(force_insert=creating)
    if creating:
        cache.delete(deleted_key(camera.id))  # re-added under the same id: accept its frames again
    if camera.stream_url:
        watchdog.camera_linked(camera.id)  # no-op for a camera already sending frames
    return camera


def delete_camera(camera: CameraFeed) -> None:
    camera_id = camera.id  # delete() clears the instance's primary key
    with alerts._lock_for(f"camera:{camera_id}"):  # see process_detection; a failed delete raises before the marker is set
        camera.delete()  # the database sets IncidentAlerts.CameraId to NULL; old incidents stay in the history
        cache.set(deleted_key(camera_id), True, DELETED_CAMERA_SECONDS)
        watchdog.forget(camera_id)


# ---------------------------------------------------------------- detections (the AI service posts here)
def process_detection(payload) -> tuple[dict, int | None]:
    frame = validation.validate(payload)
    # delete_camera holds the same lock, so a frame is handled wholly before a delete or refused after it: never evaluated
    # without its camera row ("Unassigned" incident) or with a row that is gone by the insert.
    with alerts._lock_for(f"camera:{frame['cameraId']}"):
        if cache.get(deleted_key(frame["cameraId"])):  # 404 tells the AI service to stop this camera
            raise Http404(f"Camera '{frame['cameraId']}' was deleted; frame ignored.")
        watchdog.frame_received(frame["cameraId"])
        if frame["simulated"]:
            watchdog.simulated_at = timezone.now()
        events.publish("detection", frame)  # overlay first: dashboards draw boxes before any database work
        incident = alerts.evaluate_detection(frame)
    return frame, incident.id if incident else None


# ---------------------------------------------------------------- sensors
MIN_READING, MAX_READING = -100, 1_000_000  # 1 000 000 ppm = 100 %, the physical maximum


def sensors():
    return SensorNode.objects.order_by("location_zone", "type", "id")


def ingest_reading(sensor_id: str, value, recorded_at=None, simulated: bool = False) -> dict:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not MIN_READING <= value <= MAX_READING:
        raise invalid("value", f"Value must be between {MIN_READING} and {MAX_READING}.")
    with alerts._lock_for(f"sensor:{sensor_id}"):
        sensor = get_or_404(SensorNode, f"Sensor '{sensor_id}' not found.", pk=sensor_id)
        previous = sensor_state(sensor)
        now = timezone.now()
        sensor.current_value = round(float(value), 2)
        # Staleness runs on the server clock: a device clock running ahead must not keep a dead sensor "fresh".
        sensor.last_reading_at = now
        sensor.updated_at = now
        sensor.save()
        SensorReading.objects.create(sensor=sensor, value=sensor.current_value, recorded_at=recorded_at or now)
    _prune_old_readings()

    result = dto.sensor(sensor)
    events.publish("telemetry", result)
    alerts.evaluate_sensor(sensor, previous, simulated)
    if watchdog.sensor_reported(sensor.id):
        events.activity("success", f"{sensor.id} reports again: {_num(sensor.current_value)}{sensor.unit}", sensor.location_zone)
    if sensor.type == SensorType.SMOKE and sensor_state(sensor) != "Normal":  # Warning or above; temperature never confirms smoke
        alerts.corroborate_zone(sensor.location_zone)
    return result


def ingest_bulk(readings: list[dict], simulated: bool) -> dict:
    if simulated:
        watchdog.simulated_at = timezone.now()
    updated, errors = [], []
    for r in readings:
        try:
            ingest_reading(r["sensorId"], r["value"], None, simulated)
            updated.append(r["sensorId"])
        except Invalid as e:
            errors.append({"sensorId": r["sensorId"], "error": " ".join(m for ms in e.errors.values() for m in ms)})
        except Http404 as e:
            errors.append({"sensorId": r["sensorId"], "error": str(e)})
    return {"updated": updated, "errors": errors}


def _prune_old_readings() -> None:
    """Keeps the readings table small: deletes history older than the retention window, at most every 10 minutes."""
    if not cache.add("prune-readings", True, 600):
        return
    cutoff = timezone.now() - timedelta(hours=_opt("SENSOR_HISTORY_RETENTION_HOURS"))
    deleted, _ = SensorReading.objects.filter(recorded_at__lt=cutoff).delete()
    if deleted:
        log.info("Pruned %s sensor readings older than %s", deleted, cutoff)


def sensor_history(sensor: SensorNode, limit: int, since) -> dict:
    query = SensorReading.objects.filter(sensor=sensor)
    if since is not None:
        query = query.filter(recorded_at__gte=since)
    rows = list(query.order_by("-recorded_at")[:max(1, min(limit, 2000))])
    return {"sensorId": sensor.id, "unit": sensor.unit,
            "readings": [{"value": r.value, "recordedAt": r.recorded_at} for r in reversed(rows)]}


# ---------------------------------------------------------------- incidents
def list_incidents(resolved: bool | None, min_severity: str | None, limit: int) -> list[dict]:
    query = incident_query()
    if resolved is not None:
        query = query.filter(is_resolved=resolved)
    if min_severity is not None:
        query = query.filter(severity__in=[s for s in ("Low", "Medium", "High", "Critical") if rank(s) >= rank(min_severity)])
    return [dto.incident(i) for i in query.order_by("-timestamp")[:max(1, min(limit, 500))]]


# Frequent technical entries: saved (the fire chart and trend use them) but left out of the history the pages list.
TECHNICAL_LOGS = (IncidentLogType.FIRE_MEASUREMENT, IncidentLogType.SMOKE_MEASUREMENT, IncidentLogType.SENSOR_RECOVERED)


def list_logs(incident_id: int | None, log_type: str | None, limit: int, technical: bool = True) -> list[dict]:
    query = IncidentLog.objects.all() if technical else IncidentLog.objects.exclude(type__in=TECHNICAL_LOGS)
    if incident_id is not None:
        query = query.filter(incident_id=incident_id)
    if log_type is not None:
        query = query.filter(type=log_type)
    return [dto.log(entry) for entry in query.order_by("-timestamp", "-id")[:max(1, min(limit, 1000))]]


def resolve_incident(incident: IncidentAlert, actor: str) -> IncidentAlert:
    # The alert engine updates open incidents under this lock with a full save: without it (and a fresh copy) a frame
    # arriving during the resolve wrote is_resolved=False back, and a stale copy undid the frame's escalation.
    with alerts._lock_for(f"{incident.source}:{incident.zone}:{incident.camera_id or incident.sensor_id or '-'}"):
        incident.refresh_from_db()
        if incident.is_resolved:
            return incident
        incident.is_resolved = True
        incident.resolved_at = incident.updated_at = timezone.now()
        incident.save()
    events.publish("incident", {"action": "resolved", "incident": dto.incident(incident)})
    events.activity("success", f"Incident #{incident.id} resolved by {actor}", incident.zone)
    alerts.add_log(IncidentLog(incident=incident, type=IncidentLogType.RESOLVED, zone=incident.zone, details=f"Resolved by {actor}"))
    return incident


def mark_false_alarm(incident: IncidentAlert, actor: str) -> IncidentAlert:
    """Resolves the incident (if open) and records the operator's false-alarm verdict once; nothing is deleted."""
    incident = resolve_incident(incident, actor)
    with alerts._lock_for(f"false-alarm:{incident.id}"):  # two clicks at once still give one log
        new = not is_false_alarm(incident)
        if new:
            alerts.add_log(IncidentLog(incident=incident, type=IncidentLogType.FALSE_ALARM, zone=incident.zone,
                                       details=f"Marked as false alarm by {actor}"))
            events.activity("info", f"Incident #{incident.id} marked as false alarm by {actor}", incident.zone)
    incident.false_alarm = True  # dto.incident reads it; the copy's annotation predates the log
    if new:  # every open dashboard updates the row, not only the one that clicked
        events.publish("incident", {"action": "updated", "incident": dto.incident(incident)})
    return incident


def incident_query() -> QuerySet:
    """Incidents with their camera and the false-alarm, corroborated and smoke flags in one query (dto.incident reads them)."""
    return IncidentAlert.objects.select_related("camera").annotate(
        false_alarm=Exists(IncidentLog.objects.filter(incident=OuterRef("pk"), type=IncidentLogType.FALSE_ALARM)),
        corroborated=Exists(IncidentLog.objects.filter(incident=OuterRef("pk"), type=IncidentLogType.CORROBORATED)),
        smoke_detected=Exists(IncidentLog.objects.filter(incident=OuterRef("pk"), type=IncidentLogType.SMOKE_MEASUREMENT)))


def is_false_alarm(incident: IncidentAlert) -> bool:
    return IncidentLog.objects.filter(incident=incident, type=IncidentLogType.FALSE_ALARM).exists()


def dispatch(zone: str, message: str | None, severity: str, activate_sprinklers: bool, actor: str) -> IncidentAlert:
    """Manual emergency dispatch: opens an incident and notifies responders immediately (the cooldown is bypassed)."""
    incident = IncidentAlert.objects.create(
        source=IncidentSource.MANUAL, zone=zone.strip(), severity=severity,
        message=message.strip() if message and message.strip() else f"Manual emergency dispatch initiated by {actor}")
    alerts.publish_incident(incident, "created", emergency=False, force_notify=True)
    if activate_sprinklers:
        sprinklers.set_all(True, incident.zone, actor, f"dispatch #{incident.id}")
    return incident


# ---------------------------------------------------------------- dashboard
def snapshot() -> dict:
    """The whole dashboard state in one call (first load and every reconnect)."""
    sensor_list = list(sensors())
    sensor_dtos = []
    for s in sensor_list:
        history = list(SensorReading.objects.filter(sensor=s).order_by("-recorded_at")
                       .values_list("value", flat=True)[:_opt("SENSOR_HISTORY_POINTS")])
        sensor_dtos.append(dto.sensor(s, history[::-1]))
    sprinkler_list = list(SmartSprinkler.objects.order_by("zone", "id"))
    open_severities = list(IncidentAlert.objects.filter(is_resolved=False).values_list("severity", flat=True))
    states = {sensor_state(s) for s in sensor_list}
    level = ("critical" if any(rank(s) >= rank("High") for s in open_severities) or states & {"Alarm", "Critical"}
             else "elevated" if open_severities or "Warning" in states else "nominal")
    # Every open incident (the dashboard derives its banner, KPIs and alarm from this list) plus the 50 most recent ones.
    q = incident_query().order_by("-timestamp")
    incidents = {i.id: i for i in [*q.filter(is_resolved=False), *q[:50]]}
    return {
        "cameras": [dto.camera(c) for c in cameras()],
        "sensors": sensor_dtos,
        "sprinklers": [dto.sprinkler(s) for s in sprinkler_list],
        "incidents": [dto.incident(i) for i in sorted(incidents.values(), key=lambda i: i.timestamp, reverse=True)],
        "system": {"level": level, "openIncidents": len(open_severities), "activeSprinklers": sum(s.is_active for s in sprinkler_list)},
        "serverTime": timezone.now(),
    }


# ---------------------------------------------------------------- first-run data
SMOKE_THRESHOLD_PPM, TEMPERATURE_THRESHOLD_C = 300, 57  # 57 °C: standard glass-bulb sprinkler activation temperature


def seed() -> None:
    """The first admin account (when Users is empty) and, if enabled, demo cameras, sensors and sprinklers."""
    if not AppUser.objects.exists():
        # A generated password goes to an interactive console only, never through logging: under the supervisor (or any
        # redirect) stderr is a log file, so no admin is made there rather than one whose password nobody can read safely.
        if not _opt("SEED_ADMIN_PASSWORD") and not sys.stderr.isatty():
            log.warning("No admin account created: Seed__AdminPassword is not set and the output is not an interactive console "
                        "(a generated password would be written to a log). Set Seed__AdminPassword and restart.")
        else:
            password = _opt("SEED_ADMIN_PASSWORD") or secrets.token_urlsafe(12)
            admin = AppUser(email=_opt("SEED_ADMIN_EMAIL").strip().lower(), display_name="Administrator", role=UserRole.ADMIN)
            admin.set_password(password)
            admin.save(force_insert=True)
            log.info("Created admin account %s", admin.email)
            if not _opt("SEED_ADMIN_PASSWORD"):
                print(f"Admin {admin.email} GENERATED password: {password}  (set Seed__AdminPassword to choose your own; "
                      "shown only once)", file=sys.stderr, flush=True)
    if not _opt("SEED_DEMO_DATA") or CameraFeed.objects.exists() or SensorNode.objects.exists() or SmartSprinkler.objects.exists():
        return
    # Zones are "Floor - Area" so an alert says where to go; cameras, sensors, sprinklers and plan danger zones share the name.
    with transaction.atomic():
        CameraFeed.objects.bulk_create([
            CameraFeed(id="cam-lobby", name="Main Lobby", location_zone="Ground Floor - Lobby"),
            CameraFeed(id="cam-warehouse", name="Warehouse Floor", location_zone="Ground Floor - Warehouse"),
            CameraFeed(id="cam-server", name="Server Hall", location_zone="First Floor - Server Hall"),
            CameraFeed(id="drone-01", name="Perimeter Drone 01", feed_type=FeedType.DRONE, location_zone="Ground Floor - Warehouse")])
        zones = [("Ground Floor - Lobby", "a"), ("Ground Floor - Warehouse", "b"), ("First Floor - Server Hall", "c")]
        SensorNode.objects.bulk_create([node for zone, s in zones for node in (
            SensorNode(id=f"smoke-{s}1", type=SensorType.SMOKE, threshold=SMOKE_THRESHOLD_PPM, current_value=18, location_zone=zone),
            SensorNode(id=f"temp-{s}1", type=SensorType.TEMPERATURE, threshold=TEMPERATURE_THRESHOLD_C, current_value=22, location_zone=zone))])
        SmartSprinkler.objects.bulk_create([SmartSprinkler(id=i, zone=z) for i, z in (
            ("spr-a1", "Ground Floor - Lobby"), ("spr-a2", "Ground Floor - Lobby"), ("spr-b1", "Ground Floor - Warehouse"),
            ("spr-b2", "Ground Floor - Warehouse"), ("spr-c1", "First Floor - Server Hall"))])
    log.info("Seeded demo data: 4 cameras, 6 sensors, 5 sprinklers")
