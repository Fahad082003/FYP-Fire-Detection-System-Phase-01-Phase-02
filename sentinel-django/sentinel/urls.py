from django.urls import path
from django.views.generic import RedirectView

from . import api, views

urlpatterns = [
    # pages
    path("", views.dashboard, name="dashboard"),
    path("login", views.login, name="login"),
    path("logout", views.logout, name="logout"),
    *[path(page, views.section, {"page": page}, name=page) for page in ("incidents", "activity")],
    path("ai", views.ai, name="ai"),
    path("cameras", views.cameras, name="cameras"),
    path("sensors", views.sensors, name="sensors"),
    path("sprinklers", views.sprinklers, name="sprinklers"),
    path("devices", RedirectView.as_view(pattern_name="cameras", query_string=True)),  # the old Settings page
    path("notifications", views.notifications_page, name="notifications"),
    path("api/events", views.event_stream, name="events"),
    path("health", api.health, name="health"),

    # REST API: same paths as the ASP.NET Core API
    path("api/auth/login", api.login, name="api_login"),
    path("api/auth/me", api.me, name="api_me"),
    path("api/cameras", api.cameras, name="api_cameras"),
    path("api/cameras/<str:camera_id>", api.camera, name="api_camera"),
    path("api/cameras/<str:camera_id>/stream", views.camera_stream, name="api_camera_stream"),
    path("api/dashboard/snapshot", api.snapshot, name="api_snapshot"),
    path("api/detections", api.detections, name="api_detections"),
    path("api/incidents", api.incidents, name="api_incidents"),
    path("api/incidents/logs", api.incident_logs, name="api_incident_logs"),
    path("api/incidents/dispatch", api.dispatch, name="api_dispatch"),
    path("api/incidents/<int:incident_id>", api.incident, name="api_incident"),
    path("api/incidents/<int:incident_id>/resolve", api.resolve, name="api_resolve"),
    path("api/incidents/<int:incident_id>/false-alarm", api.false_alarm, name="api_false_alarm"),
    path("api/incidents/<int:incident_id>/snapshot", api.incident_snapshot, name="api_incident_snapshot"),
    path("api/iot/sensors", api.sensors, name="api_sensors"),
    path("api/iot/sensors/<str:sensor_id>", api.sensor, name="api_sensor"),
    path("api/iot/sensors/<str:sensor_id>/history", api.sensor_history, name="api_sensor_history"),
    path("api/iot/sensors/<str:sensor_id>/readings", api.sensor_reading, name="api_sensor_reading"),
    path("api/iot/telemetry", api.telemetry, name="api_telemetry"),
    path("api/iot/sprinklers", api.sprinkler_list, name="api_sprinklers"),
    path("api/iot/sprinklers/master", api.sprinkler_master, name="api_sprinkler_master"),
    path("api/iot/sprinklers/<str:sprinkler_id>/toggle", api.sprinkler_toggle, name="api_sprinkler_toggle"),
    path("api/ai/status", api.ai_status, name="api_ai_status"),
    path("api/system/health", api.system_health, name="api_system_health"),
    path("api/ai/analyze", api.ai_analyze, name="api_ai_analyze"),
]
