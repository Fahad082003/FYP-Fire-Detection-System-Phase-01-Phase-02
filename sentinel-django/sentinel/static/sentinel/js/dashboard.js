// The live panels of every page (dashboard, cameras, sensors, sprinklers, incidents, activity, building map, AI, settings).
// Each section runs only where its element is on the page.
import { SEVERITY_RANK, api, confirmAsk, dateTimeOf, errorMessage, esc, fireSeverityText, relativeTime, timeOf, toast } from './core.js';
import { FRAMES_STALE_MS, HEALTH_STALE_MS, HISTORY_POINTS, degradedReason, live } from './shell.js';
import { OverlayRenderer, register, unregister } from './overlay.js';

const $ = (id) => document.getElementById(id);

// ================================================================ video wall
const MJPEG_RETRY_MS = 5000;
const HIDDEN_STOP_MS = 10000; // a hidden tab gives its video connections back: a browser opens only 6 per site, for all tabs together
const VIDEO_CHECK_MS = 2000, VIDEO_FROZEN_MS = 10_000;
const wall = { filter: 'all', heatmap: false, // the heatmap is opt-in (Live Cameras checkbox): boxes alone are easier to read
  focused: null, selected: new URLSearchParams(location.search).get('camera'), tiles: new Map() };
let hlsLoading = null;

function loadHls() { // vendored hls.js (Apache-2.0), fetched only when an HLS feed exists
  hlsLoading ??= new Promise((resolve, reject) => {
    const s = Object.assign(document.createElement('script'), { src: '/static/sentinel/vendor/hls.min.js', onload: () => resolve(window.Hls), onerror: reject });
    document.head.append(s);
  });
  return hlsLoading;
}

/** A camera's state from the central health check (GET /api/system/health, polled every 10 s): the page snapshot's status is
 * only the state at page load. [label, tone, explanation]; unknown while there is no current health answer. */
const CAMERA_STATE = { connected: ['Online', 'on'], recovering: ['Recovering', 'warn'], stale: ['Stale', 'warn'], disconnected: ['Offline', 'off'],
  'not-monitored': ['Simulated', 'muted'] };
function cameraState(camera) {
  const state = healthState(camera);
  return state[0] !== 'Online' && wall.tiles.get(camera.id)?.videoAlive()
    ? ['Waiting for AI', 'muted', 'The video is arriving. The AI is not analysing it, so fire and smoke are not detected.'] : state;
}
function healthState(camera) {
  const current = live.health && live.now - live.healthAt <= HEALTH_STALE_MS;
  const entry = current ? live.health.components.cameras?.details?.cameras?.find((x) => x.id === camera.id) : null;
  const last = live.frameStats[camera.id]?.receivedAt; // between polls this page sees first that frames started or stopped
  if (last && live.now - last <= FRAMES_STALE_MS && last > live.healthAt) return ['Online', 'on', 'AI frames arriving now.'];
  if (!live.health && !live.healthError) return ['Connecting', 'muted', 'The page is still loading.'];
  if (!entry || !CAMERA_STATE[entry.state]) return ['Status unknown', 'muted', 'No current health check.'];
  if (entry.state === 'connected' && last && live.now - last > FRAMES_STALE_MS) return ['Stale', 'warn', `No AI frame for ${Math.round((live.now - last) / 1000)} s.`];
  return [...CAMERA_STATE[entry.state], entry.message];
}

/** True when the picture changed since the last call (camera noise and its clock always change). The browser reports neither a
    frozen nor an ended MJPEG stream, so the pixels themselves are compared. */
function pictureChanged(media, memory) {
  if (!(media.naturalWidth || media.videoWidth)) return false;
  memory.canvas ??= Object.assign(document.createElement('canvas'), { width: 160, height: 90 });
  const context = memory.canvas.getContext('2d', { willReadFrequently: true });
  let pixels;
  try { context.drawImage(media, 0, 0, 160, 90); pixels = context.getImageData(0, 0, 160, 90).data; } catch { return false; } // another site's video
  const before = memory.pixels;
  memory.pixels = pixels;
  return !!before && pixels.some((value, i) => value !== before[i]);
}

class Tile {
  constructor(camera) {
    this.el = document.createElement('article');
    this.el.className = 'tile';
    this.el.tabIndex = 0;
    this.el.setAttribute('role', 'button');
    this.el.innerHTML = `<div class="stage"><canvas aria-hidden="true"></canvas><div class="tile-top"></div><div class="chips"></div><div class="tile-state"></div></div>`;
    this.stage = this.el.firstElementChild;
    this.renderer = new OverlayRenderer(this.stage, this.stage.querySelector('canvas'), (stale) => {
      this.stale = stale;
      // A dropped MJPEG response fires no error event in the browser: when this camera's frames are back, open its video again.
      if (!stale && this.hadFrames && this.camera.streamUrl && this.camera.streamFormat === 'Mjpeg') this.attachMedia('Mjpeg');
      if (!stale) this.hadFrames = true;
      this.renderInfo();
    });
    this.stale = true;
    register(this.renderer);
    const toggle = () => { // cameras page: select it (details beside the grid); dashboard: open it on the cameras page
      if (!$('camera-detail')) { location.href = `/cameras?camera=${encodeURIComponent(this.camera.id)}`; return; }
      wall.selected = this.camera.id;
      renderWall();
    };
    this.el.addEventListener('click', toggle);
    this.el.addEventListener('keydown', (e) => { if (e.key === 'Enter') toggle(); });
    this.setCamera(camera);
  }

  setCamera(camera) {
    const old = this.camera;
    this.camera = camera;
    const format = camera.streamUrl ? camera.streamFormat : 'Simulated'; // no link: no real stream, the AI overlay is still drawn
    if (!old || old.streamUrl !== camera.streamUrl || old.streamFormat !== camera.streamFormat || old.status !== camera.status) this.attachMedia(format);
    this.el.setAttribute('aria-label', `${camera.name}, ${camera.feedType} feed, ${camera.locationZone}`);
    this.renderInfo();
  }

  attachMedia(format) {
    this.hls?.destroy();
    this.hls = null;
    this.dropVideo();
    this.paused = false;
    this.stage.querySelectorAll('img, video, .sim-backdrop, .no-signal').forEach((n) => n.remove());
    const canvas = this.stage.querySelector('canvas');
    let media = null;
    if (format === 'Mjpeg') {
      media = Object.assign(document.createElement('img'), { alt: '', decoding: 'async' });
      // A new address each time: for a repeated one Chrome shows the last picture of the ended stream and asks nothing.
      const load = () => { media.src = `/api/cameras/${encodeURIComponent(this.camera.id)}/stream?r=${Date.now()}`; };
      media.onload = () => this.setOffline(false);
      media.onerror = () => { this.setOffline(true); this.retryTimer = setTimeout(load, MJPEG_RETRY_MS); };
      load();
      this.setOffline(true, 'CONNECTING…');
    } else if (format === 'Hls' || format === 'Mp4') {
      media = Object.assign(document.createElement('video'), { muted: true, autoplay: true, playsInline: true, loop: format === 'Mp4' });
      media.onplaying = () => this.setOffline(false);
      if (format === 'Mp4') { media.src = this.camera.streamUrl; media.onerror = () => this.setOffline(true); } else this.attachHls(media);
    } else {
      const backdrop = document.createElement('div');
      backdrop.className = 'sim-backdrop';
      backdrop.innerHTML = `<span class="sim-label">${this.camera.status === 'Offline' ? 'FEED OFFLINE' : 'SIMULATED FEED · AI OVERLAY'}</span>`;
      this.stage.insertBefore(backdrop, canvas);
    }
    if (media) this.stage.insertBefore(media, canvas);
    this.renderer.media = media;
  }

  async attachHls(video) {
    const url = this.camera.streamUrl;
    if (video.canPlayType('application/vnd.apple.mpegurl')) { video.src = url; video.play().catch(() => undefined); return; } // Safari: native
    const Hls = await loadHls().catch(() => null);
    if (!Hls?.isSupported()) { this.setOffline(true); return; }
    const hls = new Hls({ lowLatencyMode: true, liveSyncDurationCount: 2, maxBufferLength: 10 });
    this.hls = hls;
    hls.on(Hls.Events.ERROR, (_e, data) => {
      if (!data.fatal) return;
      this.setOffline(true);
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR) setTimeout(() => hls.startLoad(), 3000);
      else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
      else { hls.destroy(); this.hls = null; }
    });
    hls.on(Hls.Events.MANIFEST_PARSED, () => { this.setOffline(false); video.play().catch(() => undefined); });
    hls.loadSource(url);
    hls.attachMedia(video);
  }

  // Removing an <img> from the page does not end its MJPEG request; clearing src does, and frees the connection.
  dropVideo() {
    clearTimeout(this.retryTimer);
    const media = this.renderer.media;
    if (media?.tagName === 'IMG') { media.onload = media.onerror = null; media.removeAttribute('src'); }
  }

  videoAlive() { return !!this.pictureAt && Date.now() - this.pictureAt < VIDEO_FROZEN_MS; }

  checkVideo() {
    const media = this.renderer.media;
    if (media?.tagName === 'IMG') {
      this.hiddenAt = document.hidden ? this.hiddenAt ?? Date.now() : null;
      if (this.hiddenAt && !this.paused && Date.now() - this.hiddenAt > HIDDEN_STOP_MS) { this.dropVideo(); this.paused = true; }
      if (this.paused && document.hidden) return;
      // Back in view, or the video stopped (no error event comes when an MJPEG response ends): open it again.
      if (this.paused || (this.pictureAt && !this.videoAlive())) { this.pictureAt = null; this.attachMedia('Mjpeg'); return; }
    }
    if (media && pictureChanged(media, this.picture ??= {})) { this.pictureAt = Date.now(); if (media.tagName === 'IMG') this.setOffline(false); }
  }

  setOffline(offline, text = 'NO SIGNAL — RECONNECTING') {
    this.stage.querySelector('.no-signal')?.remove();
    if (offline) this.stage.querySelector('canvas').insertAdjacentHTML('beforebegin', `<div class="no-signal">${text}</div>`);
  }

  renderInfo() {
    const c = this.camera;
    const s = this.stale ? null : live.frameStats[c.id] ?? null;
    const camState = cameraState(c);
    const waiting = camState[0] === 'Waiting for AI'; // the pill below says it
    const alert = !s ? '' : s.dangerCount > 0 || s.fireSeverity === 'Critical' || (s.fireDetected && s.humanCount > 0) ? 'critical' : s.fireDetected ? 'elevated' : '';
    this.el.classList.toggle('tile-critical', alert === 'critical');
    this.el.classList.toggle('tile-elevated', alert === 'elevated');
    this.el.classList.toggle('tile-selected', wall.selected === c.id && !!$('camera-detail'));
    this.stage.querySelector('.tile-top').innerHTML = `<span class="tile-name" title="${esc(`${c.feedType} · ${c.locationZone}`)}">${esc(c.name)}</span>
      ${waiting ? '' : `<span class="cam-status ${camState[1]}" title="${esc(camState[2])}">${camState[0]}</span>`}
      <span class="tile-clock mono">${new Date(live.now).toLocaleTimeString([], { hour12: false })}</span>
      ${waiting ? '' : `<span class="live-flag ${this.stale ? 'stale' : ''}"><span class="dot ${this.stale ? 'dot-slate' : 'dot-red blink'}" style="width:6px;height:6px"></span>${this.stale ? 'NO AI DATA' : 'LIVE'}</span>`}`;
    const model = s?.model;
    this.stage.querySelector('.chips').innerHTML = s ? `${s.humanCount ? `<span class="chip">HUM <b class="hum">${s.humanCount}</b></span>` : ''}
      ${s.dangerCount ? `<span class="chip chip-danger">DANGER <b>${s.dangerCount}</b></span>` : ''}
      ${model?.includes(':missing') ? `<span class="chip text-amber" title="Model not loaded: ${esc(model)}">MODEL MISSING</span>` : ''}
      ${s.smokeDetected ? '<span class="chip chip-fire">SMOKE</span>' : ''}
      ${this.renderer.routesShown() ? (this.renderer.routes.none ? '<span class="chip chip-fire">NO SAFE WAY OUT</span>'
        : `<span class="chip chip-go">WAY OUT → ${esc([...new Set(this.renderer.routes.lines.map((l) => l.exitName.toUpperCase()))].join(', '))}</span>`) : ''}
      ${s.fireDetected ? `<span class="chip chip-fire" title="Fire severity = share of the image covered by fire boxes, not a calibrated physical size">FIRE <b>${esc(fireSeverityText(s.fireSeverity) ?? 'YES')}</b></span>` : ''}` : '';
    // A camera without a stream link only gets data from the simulator (start.ps1 -Simulator): say so instead of "waiting".
    const [state, tone] = camState[1] === 'off' ? ['Camera Offline', 'danger'] : s?.fireDetected ? ['Fire Detected', 'danger']
      : s?.smokeDetected ? ['Smoke Detected', 'warn'] : s ? ['Normal', 'ok']
        : !c.streamUrl ? ['No camera connected', 'muted'] : ['Waiting for AI', 'muted'];
    const alarm = state === 'Fire Detected' || state === 'Smoke Detected'; // a big CCTV-style banner, so it is seen from across the room
    this.el.classList.toggle('tile-alarm', alarm);
    this.stage.querySelector('.tile-state').innerHTML = alarm ? `<span class="alarm-banner ab-${tone}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 2 21h20L12 3z"/><path d="M12 10v5M12 18v.01"/></svg>${state.toUpperCase()}</span>`
      : `<span class="state-pill sp-${tone}" title="${esc(!c.streamUrl && !s
      ? 'This is a demo camera without a stream link. Start with .\\start.ps1 -Simulator for demo data, or edit it on the Live Cameras page.' : '')}">${state}</span>`;
  }

  destroy() {
    this.dropVideo();
    this.hls?.destroy();
    unregister(this.renderer);
    this.renderer.destroy();
    this.el.remove();
  }
}

/** A camera with something to look at: not working, or fire or smoke seen now. */
function cameraProblem(c) {
  const s = live.liveStats().find((x) => x.cameraId === c.id);
  return ['off', 'warn'].includes(healthState(c)[1]) || !!s?.fireDetected || !!s?.smokeDetected;
}

/** Cameras to show, fire first, then smoke (a stable sort keeps the rest in their usual order). */
function wallCameras() {
  const shown = (c) => (wall.filter === 'all' || (wall.filter === 'problems' ? cameraProblem(c) : c.feedType === wall.filter));
  const rank = (c) => { const s = live.liveStats().find((x) => x.cameraId === c.id); return s?.fireDetected ? 0 : s?.smokeDetected ? 1 : 2; };
  return live.cameras.filter((c) => shown(c) && (!wall.focused || c.id === wall.focused)).sort((a, b) => rank(a) - rank(b));
}

function renderWall() {
  const container = $('video-wall');
  if (!container || !live.loaded) return;
  const visible = wallCameras();
  wall.order = visible.map((c) => c.id).join();
  for (const [id, tile] of wall.tiles) if (!live.cameras.some((c) => c.id === id)) { tile.destroy(); wall.tiles.delete(id); }
  if (!visible.length) {
    container.innerHTML = `<p class="empty">${live.cameras.length ? 'No camera matches this filter.' : 'No camera added yet. Add one on the Live Cameras page.'}</p>`;
    renderCameraDetail();
    return;
  }
  let grid = container.querySelector('.video-grid');
  if (!grid) { container.innerHTML = '<div class="video-grid"></div>'; grid = container.firstElementChild; }
  grid.classList.toggle('focused', !!wall.focused);
  for (const camera of live.cameras) {
    let tile = wall.tiles.get(camera.id);
    if (tile) tile.setCamera(camera); else wall.tiles.set(camera.id, tile = new Tile(camera));
    tile.renderer.showHeatmap = wall.heatmap;
  }
  grid.replaceChildren(...visible.map((c) => wall.tiles.get(c.id).el));
  grid.querySelectorAll('video').forEach((v) => { if (v.paused) v.play().catch(() => undefined); }); // moving a video in the page pauses it
  wall.tiles.forEach((t) => t.renderInfo());
  renderCameraDetail();
}

/** Delete button of one device; empty for an operator (the page then has no delete form). The server checks the role again. */
const deleteButton = (id, name = id) => ($('delete-form')
  ? `<button type="button" class="btn btn-sm btn-ghost btn-text-red" data-delete="${esc(id)}" data-delete-name="${esc(name)}" aria-label="Delete ${esc(name)}">Delete</button>` : '');
document.addEventListener('click', (e) => {
  const button = e.target.closest('[data-delete]');
  if (!button) return;
  const form = $('delete-form');
  form.elements.delete.value = button.dataset.delete;
  form.dataset.confirmText = form.dataset.text.replace('{id}', () => button.dataset.deleteName);
  form.requestSubmit(); // core.js asks first
});

/** Cameras page: the selected camera, in plain words. */
function renderCameraDetail() {
  const box = $('camera-detail');
  if ($('camera-count')) {
    const working = live.cameras.filter((c) => cameraState(c)[0] === 'Online').length;
    const waiting = live.cameras.filter((c) => cameraState(c)[0] === 'Waiting for AI').length;
    $('camera-count').textContent = live.loaded ? `${working} of ${live.cameras.length} working${waiting ? ` · ${waiting} waiting for AI` : ''}` : '';
  }
  if (!box) return;
  const c = live.cameras.find((x) => x.id === wall.selected);
  if (!c) { if (!box.dataset.empty) { box.innerHTML = '<p class="muted">Click a camera to see its details.</p>'; box.dataset.empty = '1'; } return; }
  delete box.dataset.empty;
  const s = live.liveStats().find((x) => x.cameraId === c.id);
  const [label, tone, why] = cameraState(c);
  const seen = !s ? 'no AI data right now' : [`${s.humanCount} people${s.dangerCount ? `, ${s.dangerCount} IN DANGER` : ''}`,
    s.fireDetected ? `FIRE (${fireSeverityText(s.fireSeverity) ?? 'size unknown'})` : 'no fire', s.smokeDetected ? 'SMOKE' : 'no smoke'].join(' · ');
  const incident = live.openIncidents().find((i) => i.cameraId === c.id);
  const last = live.frameStats[c.id]?.receivedAt;
  const html = `<h2 class="section-title">${esc(c.name)}</h2>
    <dl class="facts">
      <div><dt>Status</dt><dd class="${{ on: 'text-green', off: 'text-red', warn: 'text-amber' }[tone] ?? 'dim'}" title="${esc(why)}">${label}</dd></div>
      <div><dt>AI sees</dt><dd>${esc(seen)}</dd></div>
      <div><dt>Area</dt><dd>${esc(c.locationZone)}</dd></div>
      <div><dt>Type</dt><dd>${esc(c.feedType)}${c.streamUrl ? '' : ' · demo camera (no stream link)'}</dd></div>
      <div><dt>Last picture</dt><dd>${last ? relativeTime(new Date(last).toISOString(), live.now) : 'none yet'}</dd></div>
    </dl>
    <div class="row">
      <button type="button" class="btn btn-primary" data-full>${wall.focused === c.id ? 'Show all cameras' : 'Full screen'}</button>
      ${incident ? `<a class="btn btn-danger" href="/incidents?incident=${incident.id}">Open incident #${incident.id}</a>` : ''}
      <a class="btn btn-ghost" href="/map">Show on map</a>
    </div>
    ${$('delete-form') ? `<div class="row" style="margin-top:8px"><a class="btn btn-sm btn-ghost" href="/cameras?edit=${encodeURIComponent(c.id)}">Edit</a>${deleteButton(c.id, c.name)}</div>` : ''}`;
  if (html !== box.dataset.html) { box.innerHTML = html; box.dataset.html = html; }
}
$('camera-detail')?.addEventListener('click', (e) => {
  if (!e.target.closest('[data-full]')) return;
  wall.focused = wall.focused === wall.selected ? null : wall.selected;
  renderWall();
});

$('feed-filter')?.addEventListener('click', (e) => {
  const b = e.target.closest('[data-filter]');
  if (!b) return;
  wall.filter = b.dataset.filter;
  for (const x of $('feed-filter').children) x.setAttribute('aria-selected', String(x === b));
  renderWall();
});
$('heatmap-toggle')?.addEventListener('change', (e) => { wall.heatmap = e.target.checked; renderWall(); });
live.on('detection', (f) => { wall.tiles.get(f.cameraId)?.renderer.update(f); });

live.on('stats', () => { if ($('video-wall') && live.loaded && wallCameras().map((c) => c.id).join() !== wall.order) renderWall(); }); // a camera that starts or stops seeing fire moves
setInterval(() => wall.tiles.forEach((t) => t.checkVideo()), VIDEO_CHECK_MS);
for (const name of ['stats', 'health', 'tick']) live.on(name, () => { wall.tiles.forEach((t) => t.renderInfo()); renderCameraDetail(); });
live.on('cameras', renderWall);

// ================================================================ KPIs
/** People across feeds: cameras in one zone usually see the same people, so take the largest count per zone, then add zones. */
export function peopleCount(stats, cameras) {
  const zoneOf = new Map(cameras.map((c) => [c.id, c.locationZone]));
  const perZone = new Map();
  for (const s of stats) {
    const key = zoneOf.get(s.cameraId) ?? `camera:${s.cameraId}`;
    const z = perZone.get(key) ?? { humans: 0, danger: 0 };
    perZone.set(key, { humans: Math.max(z.humans, s.humanCount), danger: Math.max(z.danger, s.dangerCount) });
  }
  let humans = 0, danger = 0;
  for (const z of perZone.values()) { humans += z.humans; danger += z.danger; }
  return { humans, danger };
}

const KPI_CHIP = { ok: ['safe', 'OK'], warn: ['degraded', 'Degraded'], danger: ['fire', 'Alert'], info: ['info', 'Active'], neutral: ['offline', 'None'] };

function renderKpis() {
  if (!$('kpis')) return;
  const open = live.openIncidents();
  const critical = open.filter((i) => i.severity === 'Critical').length;
  const top = Math.max(-1, ...open.map((i) => SEVERITY_RANK[i.severity]));
  const { humans, danger } = peopleCount(live.liveStats(), live.cameras);
  const cams = live.cameras.length, camsOnline = live.cameras.filter((c) => cameraState(c)[0] === 'Online').length;
  const demo = live.cameras.filter((c) => cameraState(c)[0] === 'Simulated').length; // no stream link: only the simulator feeds them
  const sensors = live.sensors.length, reporting = live.sensors.filter((s) => s.state !== 'Stale').length;
  const overLimit = live.sensors.filter((s) => s.state === 'Alarm' || s.state === 'Critical').length;
  const relays = live.sprinklers.length, spraying = live.sprinklers.filter((s) => s.isActive).length;
  const kpis = [ // [label, value, hint, tone]
    ['Cameras', camsOnline, `of ${cams} working${demo ? ` · ${demo} demo` : ''}${humans ? ` · ${humans} people` : ''}${danger ? ` · ${danger} in danger` : ''}`,
      danger > 0 ? 'danger' : !cams ? 'neutral' : camsOnline < cams ? 'warn' : 'ok'],
    ['Sensors', reporting, `of ${sensors} working${overLimit ? ` · ${overLimit} over the limit` : ''}`,
      overLimit ? 'danger' : !sensors ? 'neutral' : reporting < sensors ? 'warn' : 'ok'],
    ['Sprinklers', relays, spraying ? `${spraying} spraying now` : relays ? 'all ready' : 'none registered',
      spraying ? 'info' : relays ? 'ok' : 'neutral'],
    ['Open Incidents', open.length, critical ? `${critical} critical` : open.length ? 'monitoring' : 'none open',
      top >= SEVERITY_RANK.High ? 'danger' : top >= 0 ? 'warn' : 'ok'],
  ];
  $('kpis').innerHTML = kpis.map(([label, value, hint, t]) => `<article class="kpi kpi-${t}"><div class="kpi-top"><span class="kpi-label">${label}</span>
    <span class="chip-st st-${KPI_CHIP[t][0]}">${KPI_CHIP[t][1]}</span></div>
    <span class="kpi-value">${esc(String(value))}</span><span class="kpi-hint">${esc(hint)}</span></article>`).join('');
  renderStatus();
}
for (const name of ['incidents', 'stats', 'sensors', 'cameras', 'sprinklers', 'health', 'tick']) live.on(name, renderKpis);

/** The status banner's reasons, said simply. */
const PLAIN_REASON = {
  'LIVE LINK DOWN': 'No live connection to the server', 'AI STATUS UNKNOWN': 'AI service status unknown',
  'AI OFFLINE': 'AI service is offline', 'AI UNRESPONSIVE': 'AI service is not responding', 'AI RESTARTING': 'AI service is restarting',
  'AI RECOVERING': 'AI service is recovering', 'AI RECOVERY FAILED': 'AI service could not be restarted',
  'AI LOADING': 'AI models are loading', 'AI MODEL MISSING': 'AI model not loaded', 'CAMERA OFFLINE': 'Camera Offline',
  'AI DATA STALE': 'AI data from a camera has stopped',
};

/** Cameras that are off and sensors that stopped reporting: alerts here, not incidents. Those where a fire is open come first. */
function lostDevices() {
  const fire = new Set(live.openIncidents().filter((i) => i.fireDetected).map((i) => i.zone));
  const lost = [...live.cameras.filter((c) => cameraState(c)[0] === 'Offline').map((c) => ['Camera offline', c.name, c.locationZone]),
    ...live.sensors.filter((s) => s.state === 'Stale' && s.lastReadingAt).map((s) => ['Sensor offline', s.id, s.locationZone])];
  return lost.sort((a, b) => fire.has(b[2]) - fire.has(a[2]))
    .map(([what, name, zone]) => `${what}: ${name} (${zone})${fire.has(zone) ? ' while a fire is open there' : ''}`);
}

/** Safe / Needs your attention / Emergency, from the same rules as the status banner (open incidents, sensor states, monitoring gaps). */
function renderStatus() {
  const box = $('building-status');
  const level = live.level(), reason = live.loaded ? degradedReason() : 'LIVE LINK DOWN';
  const worst = [...live.openIncidents()].sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || b.timestamp.localeCompare(a.timestamp))[0];
  const alarming = live.sensors.filter((s) => s.state === 'Alarm' || s.state === 'Critical');
  const lost = live.loaded ? lostDevices() : [];
  const [tone, title] = level === 'critical' ? ['danger', 'Emergency'] : level === 'elevated' || reason || lost.length ? ['warn', 'Needs your attention'] : ['ok', 'Building is Safe'];
  const text = worst ? `${worst.message} · ${locationOf(worst)} · since ${timeOf(worst.timestamp)}`
    : alarming.length ? `${alarming.map((s) => `${s.type} sensor ${s.id} (${s.locationZone}) ${s.state}`).join('; ')}`
      : lost.length ? '' : reason ? `${PLAIN_REASON[reason] ?? reason}. Fire detection may not be working right now.`
        : 'No fire or smoke anywhere.';
  const shown = lost.slice(0, 3).join(' · ') + (lost.length > 3 ? ` · and ${lost.length - 3} more` : '');
  box.className = `building-status bs-${tone}`;
  if (box.dataset.tone !== tone) { // the mark says the same as the words: tick, exclamation, warning sign
    box.dataset.tone = tone;
    box.querySelector('.bs-icon').innerHTML = `<svg viewBox="0 0 24 24">${{ ok: '<path d="m5 12 4.5 4.5L19 7"/>', warn: '<path d="M12 6v8m0 4v.01"/>',
      danger: '<path d="M12 3 2 21h20L12 3zm0 7v5m0 3v.01"/>' }[tone]}</svg>`;
  }
  box.querySelector('[data-title]').textContent = title;
  box.querySelector('[data-text]').textContent = [text, shown].filter(Boolean).join(' · ');
  box.title = reason && (worst || alarming.length || lost.length) ? `Also: ${PLAIN_REASON[reason] ?? reason}` : '';
  const actions = !worst ? (lost.length ? `<a class="btn btn-ghost" href="${lost[0].startsWith('Camera') ? '/cameras' : '/sensors'}">Show</a>` : '') : `<a class="btn btn-danger" href="/incidents">Open incident</a>${worst.cameraId
    ? `<button type="button" class="btn btn-ghost" data-show-camera="${esc(worst.cameraId)}">Show camera</button>` : ''}`;
  if (actions !== statusActions) box.querySelector('[data-actions]').innerHTML = statusActions = actions; // rebuilt every second otherwise
  const now = new Date(live.now);
  $('today').textContent = `${now.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })} · ${now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}
let statusActions = '';
$('building-status')?.addEventListener('click', (e) => {
  const id = e.target.closest('[data-show-camera]')?.dataset.showCamera;
  if (id) location.href = `/cameras?camera=${encodeURIComponent(id)}`;
});

// ================================================================ sensors and sprinklers
const STATE_COLORS = { Normal: '#10b981', Warning: '#f59e0b', Alarm: '#ef4444', Critical: '#ef4444', Stale: '#94a3b8' };
const relayBusy = new Set();

function drawSparkline(canvas, data, threshold, color) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = canvas.clientWidth || 160, h = canvas.clientHeight || 28;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  if (data.length < 2) return;
  const max = Math.max(threshold * 1.05, ...data), min = Math.min(0, ...data), range = max - min || 1;
  const offset = HISTORY_POINTS - data.length;
  const x = (i) => ((i + offset) / (HISTORY_POINTS - 1)) * w;
  const y = (v) => h - 2 - ((v - min) / range) * (h - 4);
  ctx.setLineDash([3, 3]);
  ctx.strokeStyle = 'rgba(239,68,68,.5)';
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(0, y(threshold)); ctx.lineTo(w, y(threshold)); ctx.stroke();
  ctx.setLineDash([]);
  ctx.beginPath();
  data.forEach((v, i) => (i ? ctx.lineTo(x(i), y(v)) : ctx.moveTo(x(i), y(v))));
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5;
  ctx.lineJoin = 'round';
  ctx.stroke();
  ctx.lineTo(x(data.length - 1), h); ctx.lineTo(x(0), h); ctx.closePath();
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, `${color}55`);
  grad.addColorStop(1, `${color}00`);
  ctx.fillStyle = grad;
  ctx.fill();
}

const SENSOR_LABEL = { Stale: 'Not reporting' };

function renderSensors() {
  if (!$('sensors')) return;
  if (!live.loaded) return;
  $('sensor-count').textContent = `${live.sensors.filter((s) => s.state !== 'Stale').length} of ${live.sensors.length} working · limits in the table`;
  if (!live.sensors.length) { $('sensors').innerHTML = '<tr><td colspan="7" class="empty">No sensor added yet.</td></tr>'; return; }
  $('sensors').innerHTML = live.sensors.map((s) => {
    const color = STATE_COLORS[s.state];
    const value = s.lastReadingAt ? `${s.type === 'Temperature' ? s.currentValue.toFixed(1) : Math.round(s.currentValue)} ${s.unit}` : 'no reading';
    return `<tr class="sensor ${s.state}">
      <td><button type="button" class="link-btn" data-sensor-history="${esc(s.id)}"><b>${esc(s.type)}</b> <span class="muted">${esc(s.id)}</span></button></td>
      <td>${esc(s.locationZone)}</td>
      <td class="strong">${esc(value)} <span class="tiny muted">limit ${s.threshold} ${esc(s.unit)}</span></td>
      <td><span class="state-badge" style="color:${color};background:${color}22">${SENSOR_LABEL[s.state] ?? s.state}</span></td>
      <td class="${s.state === 'Stale' ? 'text-amber' : 'dim'}" data-age="${esc(s.id)}">${sensorAge(s)}</td>
      <td><canvas class="sparkline" data-sensor="${esc(s.id)}" aria-hidden="true"></canvas></td>${$('delete-form') ? `<td class="nowrap" style="text-align:right">${deleteButton(s.id)}</td>` : ''}</tr>`;
  }).join('');
  for (const s of live.sensors) {
    const canvas = $('sensors').querySelector(`[data-sensor="${CSS.escape(s.id)}"]`);
    if (canvas) drawSparkline(canvas, s.history ?? [], s.threshold, STATE_COLORS[s.state]);
  }
}

const sensorAge = (s) => (s.lastReadingAt ? `${s.state === 'Stale' ? 'last reading' : 'updated'} ${relativeTime(s.lastReadingAt, live.now)}` : 'no reading yet');
$('sensors')?.addEventListener('click', async (e) => { // a sensor's saved readings (GET …/history), drawn as one line
  const id = e.target.closest('[data-sensor-history]')?.dataset.sensorHistory;
  const box = $('sensor-history');
  if (!id || !box) return;
  box.classList.remove('hidden');
  box.innerHTML = `<h2 class="section-title">History · ${esc(id)}</h2><p class="muted">Loading…</p>`;
  try {
    const h = await api(`/api/iot/sensors/${encodeURIComponent(id)}/history?limit=500`);
    const path = chartPath(h.readings.map((r) => ({ t: Date.parse(r.recordedAt), v: r.value })));
    box.innerHTML = `<div class="section-head"><h2 class="section-title">History · ${esc(id)} (${esc(h.unit)})</h2>
      <button type="button" class="btn btn-ghost btn-sm" data-close-history>Close</button></div>${path
      ? `<svg class="chart" viewBox="0 0 ${CHART_W} ${CHART_H}" preserveAspectRatio="none" role="img" aria-label="Readings of ${esc(id)}">
          <polyline points="${path.line}" fill="none" stroke="#3b82f6" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>
        <div class="chart-axis"><span>${dateTimeOf(path.from)}</span><span>max scale ${path.max.toFixed(1)} ${esc(h.unit)}</span><span>${dateTimeOf(path.to)}</span></div>`
      : '<p class="muted">No saved readings yet.</p>'}`;
  } catch (err) {
    box.innerHTML = `<p class="text-red" role="alert">${esc(errorMessage(err))}</p>`;
  }
});
$('sensor-history')?.addEventListener('click', (e) => { if (e.target.closest('[data-close-history]')) $('sensor-history').classList.add('hidden'); });
live.on('tick', () => $('sensors')?.querySelectorAll('[data-age]').forEach((el) => {
  const s = live.sensors.find((x) => x.id === el.dataset.age);
  if (s) el.textContent = sensorAge(s);
}));
/** Ready = Auto and closed (opens by itself in an emergency); Manual = closed, only a person opens it; Active = spraying. */
const relayState = (s) => (s.isActive ? ['Active', 'info'] : s.mode === 'Auto' ? ['Ready', 'ok'] : ['Manual', 'muted']);
const relayTime = (s) => (s.isActive ? `spraying since ${relativeTime(s.lastTriggeredAt, live.now)}`
  : s.lastTriggeredAt ? `last used ${relativeTime(s.lastTriggeredAt, live.now)}` : 'never used');
let selectedRelay = null;

function renderRelays() {
  if (!$('relays')) return;
  const relays = live.sprinklers;
  const active = relays.filter((s) => s.isActive).length;
  const all = relays.length > 0 && active === relays.length;
  $('relay-summary').textContent = `${relays.filter((s) => !s.isActive && s.mode === 'Auto').length} ready · ${active ? `${active} spraying` : 'none spraying'}`;
  $('master-switch').textContent = all ? 'Turn ALL off…' : 'Turn ALL on…';
  $('master-switch').dataset.activate = String(!all);
  const zones = [...new Set(relays.map((s) => s.zone))].sort();
  $('relays').innerHTML = relays.length ? zones.map((zone) => `<li class="panel relay-area"><h2 class="section-title">${esc(zone)}</h2><ul class="stack">${
    relays.filter((s) => s.zone === zone).map((s) => `<li class="relay ${s.isActive ? 'on' : ''} ${relayBusy.has(s.id) ? 'busy' : ''}" data-relay="${esc(s.id)}">
      <button type="button" class="relay-pick ${selectedRelay === s.id ? 'selected' : ''}" data-pick="${esc(s.id)}" aria-pressed="${selectedRelay === s.id}">
        <span><b class="mono">${esc(s.id)}</b><span class="tiny muted">${s.mode} · <span data-rel>${relayTime(s)}</span></span></span>
        <span class="state-pill sp-${relayState(s)[1]}">${relayState(s)[0]}</span></button>${deleteButton(s.id)}</li>`).join('')}</ul></li>`).join('')
    : '<li class="empty">No sprinkler added yet.</li>';
  renderRelayDetail();
}

function renderRelayDetail() {
  const box = $('relay-detail');
  const s = live.sprinklers.find((x) => x.id === selectedRelay);
  if (!box || !s) return;
  const busy = relayBusy.has(s.id) ? 'disabled' : '';
  box.innerHTML = `<h2 class="section-title grow">${esc(s.id)} · ${esc(s.zone)} <span class="state-pill sp-${relayState(s)[1]}">${relayState(s)[0]}</span></h2>
    <div class="seg" role="group" aria-label="Mode">${['Auto', 'Manual'].map((m) => `<button type="button" class="seg-btn" data-mode="${m}" aria-pressed="${s.mode === m}" ${busy}>${m}</button>`).join('')}</div>
    <button type="button" class="btn ${s.isActive ? 'btn-ghost' : 'btn-primary'}" data-toggle-relay ${busy}>${s.isActive ? 'Turn off' : 'Turn on'}</button>`;
}

async function sendRelay(id, body) {
  relayBusy.add(id);
  renderRelays();
  try {
    live.upsertSprinkler(await api(`/api/iot/sprinklers/${encodeURIComponent(id)}/toggle`, { method: 'POST', body }));
  } catch (err) {
    toast(`Sprinkler ${id} command failed`, errorMessage(err), 'error');
  } finally {
    relayBusy.delete(id);
    renderRelays();
  }
}

$('relays')?.addEventListener('click', (e) => {
  const id = e.target.closest('[data-pick]')?.dataset.pick;
  if (id) { selectedRelay = id; renderRelays(); }
});
$('relay-detail')?.addEventListener('click', async (e) => {
  const s = live.sprinklers.find((x) => x.id === selectedRelay);
  if (!s) return;
  const mode = e.target.closest('[data-mode]');
  if (mode && mode.getAttribute('aria-pressed') !== 'true') sendRelay(s.id, { mode: mode.dataset.mode });
  if (e.target.closest('[data-toggle-relay]') && await confirmAsk(s.isActive ? `Turn ${s.id} off?` : `Turn ${s.id} on?`,
    s.isActive ? 'Water stops in this area.' : `Water comes out in ${s.zone}.`, s.isActive ? 'Turn off' : 'Turn on')) {
    sendRelay(s.id, { isActive: !s.isActive });
  }
});
$('master-switch')?.addEventListener('click', async (e) => {
  const activate = e.target.dataset.activate !== 'false';
  const ok = await confirmAsk(activate ? 'Activate ALL sprinklers?' : 'Deactivate all sprinklers?',
    activate ? 'Every relay in every zone will open and discharge water, including relays in Manual mode.'
      : 'All relays will close. Only do this once the area is confirmed safe.', activate ? 'Activate all' : 'Deactivate all');
  if (!ok) return;
  e.target.disabled = true;
  try {
    const res = await api('/api/iot/sprinklers/master', { method: 'POST', body: { isActive: activate } });
    res.sprinklers.forEach((s) => live.upsertSprinkler(s));
    toast(activate ? 'All sprinklers activated' : 'All sprinklers deactivated', `${res.changed.length} relay(s) changed`, activate ? 'critical' : 'success');
  } catch (err) {
    toast('Master switch failed', errorMessage(err), 'error');
  } finally {
    e.target.disabled = false;
    renderRelays();
  }
});
live.on('sensors', renderSensors);
live.on('sprinklers', renderRelays);
live.on('tick', () => $('relays')?.querySelectorAll('[data-relay]').forEach((li) => {
  const s = live.sprinklers.find((x) => x.id === li.dataset.relay);
  if (s) li.querySelector('[data-rel]').textContent = relayTime(s);
}));

// ================================================================ alert logs
const SOURCE_LABEL = { Vision: 'AI Vision', Sensor: 'Sensor', Manual: 'Manual', CameraLost: 'Camera lost', SensorLost: 'Sensor lost', Crowd: 'Crowd' };
const linkedIncident = Number(new URLSearchParams(location.search).get('incident')) || null; // a push notification's link
let incidentFilter = 'open', selectedIncident = linkedIncident;
const resolving = new Set();
const locationOf = (i) => (i.cameraName ? `${i.zone} (${i.cameraName})` : i.sensorId ? `${i.zone} (sensor ${i.sensorId})` : i.zone);

function renderIncidents() {
  const body = $('incident-rows');
  if (!body) return;
  $('open-count').textContent = live.openIncidents().length;
  if (!live.loaded) {
    body.innerHTML = `<tr><td colspan="10" class="empty">${live.state === 'disconnected' ? 'Cannot reach the realtime server — retrying…' : 'Loading incidents…'}</td></tr>`;
    return;
  }
  const rows = incidentFilter === 'open' ? live.openIncidents() : live.incidents;
  body.innerHTML = rows.length ? rows.map((i) => {
    const critical = i.severity === 'Critical' && !i.isResolved;
    return `<tr class="inc ${critical ? 'row-critical' : ''} ${i.isResolved ? 'row-resolved' : ''} ${selectedIncident === i.id ? 'selected' : ''}">
      <td><span class="sev sev-${i.severity}">${i.severity}</span></td>
      <td class="inc-main"><button type="button" class="link-btn" data-pick-incident="${i.id}">${esc(i.message)}</button>
        <div class="tiny muted" title="${esc(dateTimeOf(i.timestamp))}">${esc(locationOf(i))} · #${i.id} · since ${timeOf(i.timestamp)}</div></td>
      <td class="nowrap small">${SOURCE_LABEL[i.source] ?? esc(i.source)}${i.corroborated
        ? ' <span class="tag tag-fire" title="A smoke sensor in the same zone read its warning level within the fusion window">+ SMOKE SENSOR</span>' : ''}</td>
      <td class="small">${i.fireDetected ? esc(fireSeverityText(i.fireSeverity) ?? 'Yes') : '—'}${i.smokeDetected ? ' <span class="tag tag-smoke">SMOKE</span>' : ''}</td>
      <td class="small nowrap">${i.humanCount} people${i.dangerCount > 0 ? ` · <span class="text-amber">${i.dangerCount} in danger</span>` : ''}</td>
      <td class="small strong ${i.falseAlarm ? 'muted' : i.isResolved ? 'text-green' : 'text-amber'}">${i.falseAlarm ? 'False alarm' : i.isResolved ? 'Resolved' : 'Open'}</td>
      <td class="nowrap">${i.isResolved ? '' : resolveButtons(i)}</td></tr>`;
  }).join('') : `<tr><td colspan="7" class="empty">${incidentFilter === 'open' ? 'No open incidents.' : 'No incidents recorded.'}</td></tr>`;
  renderIncidentDetail();
}

const resolveButtons = (i) => `<button type="button" class="btn btn-sm btn-success" data-resolve="${i.id}" ${resolving.has(i.id) ? 'disabled' : ''}>Resolve</button>
  <button type="button" class="btn btn-sm btn-ghost" data-resolve="${i.id}" data-false-alarm ${resolving.has(i.id) ? 'disabled' : ''}>False alarm</button>`;

/** The selected incident in plain words; its history is the "What happened" panel below it. */
function renderIncidentDetail() {
  const box = $('incident-detail');
  const i = live.incidents.find((x) => x.id === selectedIncident);
  if (!box || !i) return;
  const by = i.cameraName ? `${i.cameraName} camera` : i.sensorId ? `sensor ${i.sensorId}` : SOURCE_LABEL[i.source] ?? i.source;
  box.innerHTML = `<p class="tiny strong ${i.isResolved ? 'text-green' : 'text-red'}">${i.severity.toUpperCase()} · ${i.falseAlarm ? 'FALSE ALARM' : i.isResolved ? 'RESOLVED' : 'OPEN'} · #${i.id}</p>
    <h2 class="detail-title">${esc(i.message)}</h2>
    <dl class="facts">
      <div><dt>Where</dt><dd>${esc(i.zone)}</dd></div>
      <div><dt>Seen by</dt><dd>${esc(by)}${i.corroborated ? ' · confirmed by a smoke sensor' : ''}</dd></div>
      <div><dt>Fire size</dt><dd>${i.fireDetected ? esc(fireSeverityText(i.fireSeverity) ?? 'yes') : 'no fire'}</dd></div>
      <div><dt>Smoke</dt><dd>${i.smokeDetected ? 'seen by the AI (see the history for when and how sure)' : 'no smoke seen'}</dd></div>
      <div><dt>People</dt><dd>${i.humanCount} seen · ${i.dangerCount} in danger</dd></div>
      <div><dt>Opened</dt><dd>${esc(dateTimeOf(i.timestamp))}</dd></div>
      ${i.resolvedAt ? `<div><dt>Resolved</dt><dd>${esc(dateTimeOf(i.resolvedAt))}</dd></div>` : ''}
    </dl>
    ${i.isResolved ? '' : `<div class="row">${resolveButtons(i)}</div>`}`;
}

$('incident-filter')?.addEventListener('click', (e) => {
  const b = e.target.closest('[data-filter]');
  if (!b) return;
  incidentFilter = b.dataset.filter;
  for (const x of $('incident-filter').children) x.setAttribute('aria-selected', String(x === b));
  renderIncidents();
});
async function onIncidentClick(e) {
  const picked = Number(e.target.closest('[data-pick-incident]')?.dataset.pickIncident);
  if (picked) { // select it: its details and its history
    selectedIncident = picked;
    renderIncidents();
    if ($('history-incident')) { $('history-incident').value = String(picked); history.incidentId = picked; loadHistory(); }
    return;
  }
  const button = e.target.closest('[data-resolve]');
  const id = Number(button?.dataset.resolve);
  if (!id || resolving.has(id)) return;
  const falseAlarm = 'falseAlarm' in button.dataset;
  if (falseAlarm && !await confirmAsk(`Mark incident #${id} as a false alarm?`,
    'The incident is resolved and kept in the history as a false alarm. Sprinklers are not changed.', 'False alarm')) return;
  resolving.add(id);
  renderIncidents();
  try {
    live.upsertIncident(await api(`/api/incidents/${id}/${falseAlarm ? 'false-alarm' : 'resolve'}`, { method: 'POST' }));
  } catch (err) {
    toast('Could not resolve incident', errorMessage(err), 'error');
  } finally {
    resolving.delete(id);
    renderIncidents();
  }
}
$('incident-rows')?.addEventListener('click', onIncidentClick);
$('incident-detail')?.addEventListener('click', onIncidentClick);
live.on('incidents', renderIncidents);
live.on('state', renderIncidents);

// ================================================================ fire & smoke tracking
const percent = (v) => (v === null || v === undefined ? '' : ` · confidence ${Math.round(v * 100)}%`);

function renderFireSmoke() {
  if (!$('fire-smoke') || !live.loaded) return;
  const stats = live.liveStats();
  const where = (s) => { const c = live.cameras.find((x) => x.id === s.cameraId); return c ? `${c.name} · ${c.locationZone}` : s.cameraId; };
  const item = (title, text) => `<li><b>${esc(title)}</b><span>${esc(text)}</span></li>`;
  const fireNow = stats.filter((s) => s.fireDetected);
  const fire = [...fireNow.map((s) => item(where(s), `AI camera, now${percent(s.fireConfidence)}${s.fireSeverity ? ` · ${fireSeverityText(s.fireSeverity)}` : ''}`)),
    ...live.openIncidents().filter((i) => i.fireDetected).map((i) => item(`Incident #${i.id} · ${locationOf(i)}`,
      `${i.severity}, open since ${timeOf(i.timestamp)} (${relativeTime(i.timestamp, live.now)})`))];
  const smokeNow = stats.filter((s) => s.smokeDetected);
  const smokeSensors = live.sensors.filter((s) => s.type === 'Smoke' && ['Warning', 'Alarm', 'Critical'].includes(s.state));
  const smoke = [...smokeNow.map((s) => item(where(s), `AI camera, now${percent(s.smokeConfidence)}`)),
    ...smokeSensors.map((s) => item(`Smoke sensor ${s.id} · ${s.locationZone}`, `${Math.round(s.currentValue)} ${s.unit}, ${s.state} · ${relativeTime(s.lastReadingAt, live.now)}`))];
  const card = (kind, label, count, items, clear) => `<article class="fs-card fs-${kind} ${items.length ? 'active' : ''}">
    <div class="fs-head"><span>${label}</span><b>${count}</b></div>
    <p class="tiny">${count ? `${count} camera(s) see it now` : items.length ? 'not seen by a camera now' : clear}</p>
    ${items.length ? `<ul class="fs-list">${items.join('')}</ul>` : ''}</article>`;
  $('fire-smoke').innerHTML = `<div class="fs-grid">${card('fire', 'Fire', fireNow.length, fire, 'No fire detected right now.')}
    ${card('smoke', 'Smoke', smokeNow.length, smoke, 'No smoke detected right now.')}</div>`;
}
for (const name of ['stats', 'incidents', 'sensors', 'cameras', 'snapshot', 'tick']) live.on(name, renderFireSmoke);

// ================================================================ incident history
const CHART_W = 600, CHART_H = 140;
const history = { incidentId: $('incident-rows') ? linkedIncident : null, type: '', logs: [], measurements: [], sensor: null, trend: null, loading: false, error: null, request: 0 };
const TECHNICAL_LOGS = ['FireMeasurement', 'SmokeMeasurement', 'SensorRecovered']; // saved, not listed (services.TECHNICAL_LOGS)
const EVENT_NAME = { FalseAlarm: 'False alarm', PersonInDanger: 'Person in danger', FireGrowth: 'Fire growing', RiskWarning: 'Risk warning',
  EvacuationRoute: 'Evacuation route', Corroborated: 'Confirmed by sensor', SettingChanged: 'Setting changed' };
const TREND_COLOR = { Increasing: 'text-red', Decreasing: 'text-green', Stable: 'text-amber' };

/** SVG polyline for a time series scaled into a CHART_W x CHART_H box; null when there is nothing to draw. */
export function chartPath(points) {
  if (!points.length) return null;
  const from = points[0].t, to = points[points.length - 1].t;
  const max = Math.max(...points.map((p) => p.v)) * 1.1 || 1;
  const span = to - from || 1;
  return { line: points.map((p) => `${(((p.t - from) / span) * CHART_W).toFixed(1)},${(CHART_H - (p.v / max) * CHART_H).toFixed(1)}`).join(' '), max, from, to };
}

async function loadHistory() {
  const request = ++history.request; // a newer filter wins over a slower older reply
  const { incidentId, type } = history;
  Object.assign(history, { loading: true, measurements: [], sensor: null, trend: null });
  renderHistory();
  const q = new URLSearchParams({ limit: '500', technical: 'false' });
  if (incidentId) q.set('incidentId', incidentId);
  if (type) q.set('type', type);
  try {
    const logs = await api(`/api/incidents/logs?${q}`);
    if (request !== history.request) return;
    Object.assign(history, { logs, loading: false, error: null });
  } catch (err) {
    if (request !== history.request) return;
    Object.assign(history, { loading: false, error: errorMessage(err) });
  }
  const incident = live.incidents.find((i) => i.id === incidentId);
  if (incident?.sensorId) {
    api(`/api/iot/sensors/${encodeURIComponent(incident.sensorId)}/history?limit=500&since=${encodeURIComponent(incident.timestamp)}`)
      .then((s) => { if (request === history.request) { history.sensor = s; renderHistory(); } }).catch(() => undefined);
  }
  if (incident?.source === 'Vision') { // the chart's points
    api(`/api/incidents/logs?limit=500&type=FireMeasurement&incidentId=${incidentId}`)
      .then((logs) => { if (request === history.request) { history.measurements = logs; renderHistory(); } }).catch(() => undefined);
  }
  loadTrend();
  renderHistory();
}

/** The server computes the fire-area trend (one implementation, also used for the FireGrowth warning); reading it never warns. */
function loadTrend() {
  const { incidentId, request } = history;
  if (live.incidents.find((i) => i.id === incidentId)?.source !== 'Vision') return;
  api(`/api/incidents/${incidentId}`)
    .then((i) => { if (request === history.request) { history.trend = i.fireTrend; renderHistory(); } }).catch(() => undefined);
}

function renderHistory() {
  const select = $('history-incident');
  if (!select) return;
  const chosen = select.value;
  select.innerHTML = '<option value="">All incidents</option>' + live.incidents.map((i) =>
    `<option value="${i.id}">#${i.id} · ${i.severity} · ${esc(i.zone)}</option>`).join('');
  select.value = chosen;

  const incident = live.incidents.find((i) => i.id === history.incidentId);
  let chart = '';
  if (incident) {
    let label, unit, path;
    if (incident.sensorId && history.sensor) {
      const s = history.sensor;
      [label, unit, path] = [`Sensor readings: ${s.sensorId} (${s.unit})`, s.unit, chartPath(s.readings.map((r) => ({ t: Date.parse(r.recordedAt), v: r.value })))];
    } else {
      const m = history.measurements.filter((l) => l.fireAreaPercent !== null).reverse();
      [label, unit, path] = ['AI fire bounding-box area (% of camera frame) — not a physical fire size', '%',
        chartPath(m.map((l) => ({ t: Date.parse(l.timestamp), v: l.fireAreaPercent })))];
    }
    const t = !incident.sensorId && history.trend;
    const trend = !t ? '' : `<div class="tiny" style="margin-bottom:6px" data-trend>Trend (last ${t.windowSeconds / 60} min):
      <b class="${TREND_COLOR[t.trend] ?? 'muted'}">${esc(t.trend)}</b>${t.spanSeconds !== undefined
        ? ` <span class="dim">· ${t.fromPercent}% → ${t.toPercent}% in ${t.spanSeconds} s</span>`
        : ` <span class="dim">· ${t.measurements} measurement(s); needs at least 4 over 20 s. No detection is no proof the fire is out.</span>`}
      <span class="muted">— share of the camera frame, not physical size or a spread forecast</span></div>`;
    chart = `<div class="panel-body" style="border-bottom:1px solid var(--ink-700);padding:12px"><div class="tiny strong dim" style="margin-bottom:4px">${esc(label)}</div>${trend}
      ${path ? `<svg class="chart" viewBox="0 0 ${CHART_W} ${CHART_H}" preserveAspectRatio="none" role="img" aria-label="${esc(label)}">
        <polyline points="${path.line}" fill="none" stroke="#ef4444" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>
        <div class="chart-axis"><span>${timeOf(path.from)}</span><span>max scale ${path.max.toFixed(1)} ${esc(unit)}</span><span>${timeOf(path.to)}</span></div>`
        : `<p class="tiny muted">No measurements recorded for incident #${incident.id} (${incident.source}). Only fire seen by a camera and sensor readings are measured.</p>`}</div>`;
  }
  $('history-chart').innerHTML = chart;
  $('history-table').innerHTML = history.loading ? '<p class="empty">Loading history…</p>'
    : history.error ? `<p class="panel-body text-red" role="alert">${esc(history.error)}</p>`
      : `<table class="data" style="font-size:12px"><thead><tr><th>Time</th><th>Incident</th><th>Event</th><th>Details</th></tr></thead><tbody>${
        history.logs.length ? history.logs.map((l) => `<tr class="${l.type === 'PersonInDanger' ? 'row-person' : ''}">
          <td class="mono nowrap">${timeOf(l.timestamp)}</td><td class="mono">${l.incidentId ? `#${l.incidentId}` : '—'}</td>
          <td class="nowrap">${EVENT_NAME[l.type] ?? l.type}${l.simulated ? '<span class="tag tag-sim">SIMULATED</span>' : ''}${l.type === 'EvacuationRoute' ? '<span class="tag tag-est">ESTIMATE</span>' : ''}${l.fireSeverity ? `<span class="tag tag-fire">FIRE ${esc(fireSeverityText(l.fireSeverity))}</span>` : ''}</td>
          <td style="color:var(--text-2)">${esc(l.details)}</td></tr>`).join('')
          : '<tr><td colspan="4" class="empty">No history entries for this filter.</td></tr>'}</tbody></table>`;
}

$('history-incident')?.addEventListener('change', (e) => { history.incidentId = e.target.value ? Number(e.target.value) : null; loadHistory(); });
$('history-type')?.addEventListener('change', (e) => { history.type = e.target.value; loadHistory(); });
live.on('incidentLog', (l) => {
  if (l.type === 'FireMeasurement' && l.incidentId === history.incidentId) {
    history.measurements = [l, ...history.measurements].slice(0, 500);
    renderHistory();
  }
  if (!TECHNICAL_LOGS.includes(l.type) && (history.incidentId === null || l.incidentId === history.incidentId) && (!history.type || l.type === history.type)) {
    history.logs = [l, ...history.logs].slice(0, 500);
    renderHistory();
  }
  if (l.incidentId === history.incidentId && (l.type === 'FireMeasurement' || l.type === 'FireGrowth')) loadTrend();
});
live.on('incidents', () => {
  const select = $('history-incident');
  if (select && select.options.length !== live.incidents.length + 1) renderHistory();
});
if ($('history-table')) loadHistory();

// ================================================================ live event log
const ACTIVITY_DOT = { info: 'dot-info', success: 'dot-success', warning: 'dot-warning', critical: 'dot-critical', notify: 'dot-notify' };

let activityFilter = null; // a RegExp on the message, from the Activity Log's filter buttons

function renderActivity() {
  if (!$('activity')) return;
  const entries = activityFilter ? live.activity.filter((a) => activityFilter.test(a.message)) : live.activity;
  $('activity').innerHTML = entries.length ? entries.map((a) => `<li class="${a.level === 'critical' ? 'critical' : ''}">
    <time>${timeOf(a.timestamp)}</time><span class="dot ${ACTIVITY_DOT[a.level] ?? 'dot-info'}"></span>
    <span style="overflow-wrap:anywhere">${esc(a.message)}${a.zone ? `<span class="zone">${esc(a.zone)}</span>` : ''}</span></li>`).join('')
    : `<li class="empty" style="display:block">${live.activity.length ? 'Nothing of this kind yet.' : 'Waiting for events…'}</li>`;
}
$('clear-activity')?.addEventListener('click', () => { live.activity = []; renderActivity(); });
$('activity-filter')?.addEventListener('click', (e) => {
  const b = e.target.closest('[data-filter]');
  if (!b) return;
  activityFilter = b.dataset.filter ? new RegExp(b.dataset.filter, 'i') : null;
  for (const x of $('activity-filter').children) x.setAttribute('aria-selected', String(x === b));
  renderActivity();
});
live.on('activity', renderActivity);

// ================================================================ system health (GET /api/system/health, polled by shell.js)
const HEALTH_TONE = { healthy: 'text-green', loading: 'text-amber', degraded: 'text-amber', offline: 'text-red', critical: 'text-red' };
const healthCell = (status, stale) => `<span class="strong ${stale ? 'muted' : HEALTH_TONE[status] ?? 'muted'}">${esc(status)}${stale ? ' (old)' : ''}</span>`;
let healthHtml = '';

function renderHealth() {
  const h = live.health;
  const failed = live.healthError;
  const stale = Boolean(h) && (Boolean(failed) || live.now - live.healthAt > HEALTH_STALE_MS); // never shown as current
  const components = { ...h?.components };
  if (h && live.state !== 'connected') { // the server only sees its own streams; this browser knows its own link
    components.liveUpdates = { ...components.liveUpdates, status: 'offline', message: `This browser's live link is ${live.state}. ${components.liveUpdates.message}` };
  }
  // No answer = Django (or its database) not answering: critical. An old answer without an error (e.g. a sleeping tab): unknown.
  const overall = failed ? 'critical' : !h ? null : stale ? 'unknown'
    : h.status === 'healthy' && components.liveUpdates.status !== 'healthy' ? 'degraded' : h.status;
  const overallEl = $('health-overall');
  if (overallEl) {
    overallEl.textContent = overall ? overall.toUpperCase() : 'CHECKING…';
    overallEl.className = `small strong ${HEALTH_TONE[overall] ?? 'muted'}`;
    overallEl.title = failed ? `Health check failed: ${failed}` : h?.message ?? '';
  }
  if ($('health-checked')) $('health-checked').textContent = !h ? (failed ? `Health check failed: ${failed}` : '')
    : `Last successful check ${timeOf(h.checkedAt)} (${relativeTime(new Date(live.healthAt).toISOString(), live.now)})${failed ? ` · latest check failed: ${failed}` : stale ? ' · out of date' : ''}`;
  const rows = [];
  for (const c of Object.values(components)) {
    rows.push(`<tr><td class="nowrap">${esc(c.name)}${c.optional ? ' <span class="muted">(optional)</span>' : ''}</td><td>${healthCell(c.status, stale)}</td><td>${esc(c.message)}</td></tr>`);
    for (const e of c.details?.cameras ?? c.details?.sensors ?? []) {
      rows.push(`<tr><td class="nowrap dim">↳ ${esc(e.name ?? `${e.type} ${e.id}`)}</td><td>${healthCell(e.state, stale)}</td><td>${esc(e.message)}</td></tr>`);
    }
  }
  const html = h ? `<table class="data"><thead><tr><th>Component</th><th>Status</th><th>Details</th></tr></thead><tbody>${rows.join('')}</tbody></table>`
    : `<p class="empty">${failed ? 'Health check failed.' : 'Checking system health…'}</p>`;
  if ($('health') && html !== healthHtml) $('health').innerHTML = healthHtml = html; // the clock re-renders every second: rebuild only on change
  const strip = failed && !h ? '<div class="hs hs-danger"><span class="hs-icon">×</span><div><div class="hs-name">Django</div><div class="hs-state">Server is not responding</div></div></div>'
    : !h ? '<p class="empty">Checking system health…</p>'
      : Object.entries(components).map(([key, c]) => {
        const tone = stale ? 'muted' : c.status === 'healthy' ? 'ok' : c.status === 'offline' ? 'danger' : c.status === 'unknown' ? 'muted' : 'warn';
        const label = HEALTH_SPECIFIC[key]?.[c.status] ?? HEALTH_PLAIN[c.status] ?? c.status;
        return `<div class="hs hs-${tone}" title="${esc(c.message)}"><span class="hs-icon" aria-hidden="true">${{ ok: '✓', danger: '×', warn: '!', muted: '?' }[tone]}</span>
          <div><div class="hs-name">${esc(c.name)}${c.optional ? ' <span class="muted">(optional)</span>' : ''}</div><div class="hs-state">${esc(label)}${stale ? ' (outdated)' : ''}</div></div></div>`;
      }).join('');
  if ($('health-strip') && strip !== healthStrip) $('health-strip').innerHTML = healthStrip = strip;
}
let healthStrip = '';
$('health-details-toggle')?.addEventListener('click', (e) => {
  const open = $('health-details').classList.toggle('hidden') === false;
  e.currentTarget.setAttribute('aria-expanded', String(open));
  e.currentTarget.textContent = open ? 'Hide details' : 'Show details';
});

const HEALTH_PLAIN = { healthy: 'Healthy', loading: 'Starting', degraded: 'Problem', offline: 'Offline', unknown: 'Unknown' };
const HEALTH_SPECIFIC = {
  database: { offline: 'Database Connection Failed' }, ai: { offline: 'AI service is offline', loading: 'AI models are loading' },
  models: { offline: 'AI model not loaded', degraded: 'Some AI models are not loaded', loading: 'Loading' },
  cameras: { offline: 'Camera Offline', degraded: 'Some cameras offline', loading: 'Cameras are connecting' },
  sensors: { offline: 'Sensors Offline', degraded: 'Some sensors offline' }, liveUpdates: { offline: 'Live updates are off' },
};
for (const name of ['health', 'state', 'tick']) live.on(name, renderHealth);

renderActivity();
renderKpis();
