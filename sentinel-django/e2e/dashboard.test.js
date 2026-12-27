// Browser tests for the Django dashboard (ports and extensions of frontend/e2e/sentinel.e2e.ts). Run via e2e/run.py.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { BASE, api, banner, closeBrowser, newPage, postFrame, resolveAll, setAiMode } from './helpers.js';

after(closeBrowser);
const POLL = { timeout: 15_000 }; // the AI status poll runs every 10 s

/** A signed-in page at `path` (default the dashboard) once its live link is up. */
async function dashboard(path = '/') {
  await setAiMode('ok');
  await resolveAll();
  const page = await newPage();
  await page.goto(`${BASE}${path}`);
  await page.locator('#link-label', { hasText: 'Live' }).waitFor();
  return page;
}

test('login: validation, wrong password, then sign-in reaches the dashboard', async () => {
  const page = await newPage({ signedIn: false });
  await page.goto(`${BASE}/`);
  assert.match(page.url(), /\/login\?next=\/$/); // protected page -> sign-in
  await page.click('button[type=submit]');
  await page.getByText('Enter a valid email address.').waitFor();
  await page.fill('input[name=email]', process.env.ADMIN_EMAIL);
  await page.fill('input[name=password]', 'wrong-password');
  await page.click('button[type=submit]');
  assert.equal(await page.getByRole('alert').textContent(), 'Invalid email or password.');
  await page.fill('input[name=password]', process.env.ADMIN_PASSWORD);
  await page.click('button[type=submit]');
  await page.waitForURL(`${BASE}/`);
  assert.deepEqual(page.problems, []);
  await page.context().close();
});

test('dashboard: cameras, sensors, sprinklers and a green banner only once the AI and the live link are confirmed', async () => {
  await setAiMode('ok');
  await resolveAll();
  const page = await newPage();
  // Hold the live link and the AI status until released: reading the banner "right after load" raced the data, which may
  // correctly arrive first and turn it green.
  const hold = async (url) => {
    let release;
    const released = new Promise((ok) => { release = ok; });
    await page.route(url, async (route) => { await released; await route.continue(); });
    return release;
  };
  const releaseLive = await hold('**/api/events'), releaseAi = await hold('**/api/system/health');
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await banner(page).filter({ hasText: /^MONITORING DEGRADED · LIVE LINK DOWN$/ }).waitFor(); // neither confirmed: never green
  releaseLive();
  await banner(page).filter({ hasText: /^MONITORING DEGRADED · AI STATUS UNKNOWN$/ }).waitFor(); // live data alone: still not green
  releaseAi();
  await banner(page).filter({ hasText: 'ALL SYSTEMS NOMINAL' }).waitFor(POLL);
  assert.equal(await page.locator('.tile').count(), 4);
  assert.equal(await page.locator('#ai-dot').getAttribute('class'), 'dot dot-green');
  assert.equal(await page.locator('#kpis .kpi', { hasText: 'Open Incidents' }).locator('.kpi-value').textContent(), '0'); // the card's number, not its status chip
  for (const [path, selector, count] of [['/sensors', '.sensor', 6], ['/sprinklers', '.relay', 5]]) {
    await page.goto(`${BASE}${path}`);
    await page.locator(selector).nth(count - 1).waitFor();
    assert.equal(await page.locator(selector).count(), count, path);
  }
  await page.goto(`${BASE}/activity`);
  await page.locator('#activity', { hasText: 'Realtime link established' }).waitFor();
  assert.deepEqual(page.problems, []);
  await page.context().close();
});

test('a dashboard whose page modules load after the live snapshot still renders it (was an empty page until the next event)', async () => {
  await setAiMode('ok');
  const page = await newPage();
  await page.route('**/static/sentinel/js/planmap.js', async (route) => { await new Promise((ok) => setTimeout(ok, 1500)); await route.continue(); });
  await page.goto(`${BASE}/sensors`);
  await page.locator('.sensor').nth(5).waitFor();
  assert.equal(await page.locator('.sensor').count(), 6);
  await page.goto(`${BASE}/`);
  await page.locator('.tile').nth(3).waitFor();
  assert.equal(await page.locator('.tile').count(), 4);
  assert.deepEqual(page.problems, []);
  await page.context().close();
});

test('status banner follows AI health: offline, loading, model missing, camera offline, then nominal again', async () => {
  const page = await dashboard();
  for (const [mode, text] of [['offline', 'MONITORING DEGRADED · AI OFFLINE'], ['loading', 'MONITORING DEGRADED · AI LOADING'],
    ['model-missing', 'MONITORING DEGRADED · AI MODEL MISSING'],
    ['camera-error', 'MONITORING DEGRADED · CAMERA OFFLINE'], ['ok', 'ALL SYSTEMS NOMINAL']]) {
    await setAiMode(mode);
    await banner(page).filter({ hasText: new RegExp(`^${text}$`) }).waitFor(POLL);
    assert.equal(await banner(page).getAttribute('class'), `status-pill level-${mode === 'ok' ? 'nominal' : 'elevated'}`);
  }
  assert.deepEqual(page.problems, []);
  await page.context().close();
});

test('system health panel: component states from the server, AI loading then ready, a failed check is critical and old data is marked', async () => {
  const page = await dashboard('/notifications');
  await page.locator('#health-details-toggle').click(); // the table is behind "Show details"
  const row = (name) => page.locator('#health tr', { hasText: name }).first();
  const overall = page.locator('#health-overall');
  await row('Database').filter({ hasText: 'healthy' }).waitFor(POLL);
  for (const name of ['Django Backend', 'AI Service', 'AI Models', 'Cameras', 'Sensors', 'Live Updates', 'Simulator']) await row(name).waitFor();
  // This page's own stream, seen by the server (the first check on page load may run before the stream is open: next poll).
  await row('Live Updates').filter({ hasText: /healthy.*1 dashboard\(s\) connected/s }).waitFor(POLL);
  assert.match(await row('Simulator').textContent(), /\(optional\)/);

  await setAiMode('loading');
  await row('AI Service').filter({ hasText: /loading.*models still loading/s }).waitFor(POLL);
  assert.match(await row('AI Models').textContent(), /loading/);
  assert.notEqual(await overall.textContent(), 'HEALTHY'); // never healthy while the AI loads
  await setAiMode('model-missing');
  await row('AI Models').filter({ hasText: /degraded.*fire_smoke: file not found/s }).waitFor(POLL);
  await setAiMode('ok');
  await row('AI Service').filter({ hasText: /healthy.*Ready/s }).waitFor(POLL);
  const checked = await page.locator('#health-checked').textContent();
  assert.match(checked, /^Last successful check /);

  await page.route('**/api/system/health', (route) => route.abort()); // the server stops answering
  await overall.filter({ hasText: /^CRITICAL$/ }).waitFor(POLL);
  await page.locator('#health-checked', { hasText: 'latest check failed' }).waitFor();
  assert.match(await row('Database').textContent(), /healthy \(old\)/); // the last answer stays visible, never as current
  await banner(page).filter({ hasText: 'MONITORING DEGRADED · AI STATUS UNKNOWN' }).waitFor();
  await page.unroute('**/api/system/health');
  await page.waitForFunction(() => !document.getElementById('health').textContent.includes('(old)'), null, POLL); // current again
  assert.notEqual(await overall.textContent(), 'CRITICAL');
  await page.context().close();
});

test('IL-9: frames stop -> "AI DATA STALE" within 9 s; with the AI offline an open incident stays listed and the reason stays visible', async () => {
  const page = await dashboard();
  for (let i = 0; i < 3; i++) {
    await postFrame({ cameraId: 'cam-lobby', detections: [{ category: 'Human', confidence: 0.9, bbox: [100, 100, 50, 150], trackId: 'p1' }] });
    await page.waitForTimeout(1000);
  }
  await page.locator('.tile', { hasText: 'Main Lobby' }).getByText('LIVE', { exact: true }).waitFor();
  const stoppedAt = Date.now();
  await banner(page).filter({ hasText: 'MONITORING DEGRADED · AI DATA STALE' }).waitFor({ timeout: 12_000 });
  assert.ok(Date.now() - stoppedAt < 10_000, 'stale data must be flagged within ~9 s');

  const smoke = await postFrame({ cameraId: 'cam-warehouse', detections: [{ category: 'Smoke', confidence: 0.6, bbox: [10, 10, 200, 100] }] });
  assert.equal(smoke.status, 202);
  await setAiMode('offline');
  // Also open by now: the watchdog's "Camera lost" for cameras that went silent for more than 10 s.
  await banner(page).filter({ hasText: /^ELEVATED RISK · \d+ OPEN · AI OFFLINE$/ }).waitFor(POLL);
  const list = await newPage();
  await list.goto(`${BASE}/incidents`);
  const rows = list.locator('#incident-rows');
  await rows.locator('tr', { hasText: 'Warehouse Floor' }).waitFor();
  assert.match(await rows.locator('tr', { hasText: 'Warehouse Floor' }).textContent(), /Medium.*AI Vision.*Open/s); // still listed while the AI is down
  assert.match(await rows.locator('tr', { hasText: 'Main Lobby' }).textContent(), /Medium.*Camera lost.*Open/s);

  await setAiMode('ok');
  await banner(page).filter({ hasText: /^ELEVATED RISK · \d+ OPEN · AI DATA STALE$/ }).waitFor(POLL); // AI back, incidents still open
  assert.equal(await rows.locator('tr', { hasText: 'Warehouse Floor' }).filter({ hasText: 'AI Vision' }).count(), 1);
  assert.deepEqual([...page.problems, ...list.problems], []);
  await list.context().close();
  await page.context().close();
});

test('incidents: a fire alert appears live with a toast, raises the alarm frame, and is resolved from the alert log', async () => {
  const page = await dashboard('/incidents');
  await postFrame({ cameraId: 'cam-server', fireSeverity: 'High', detections: [{ category: 'Fire', confidence: 0.9, bbox: [100, 100, 200, 200] }] });
  await page.locator('.toast', { hasText: /HIGH — Incident #\d+/ }).waitFor();
  await banner(page).filter({ hasText: 'CRITICAL ALERT · 1 OPEN' }).waitFor();
  assert.equal(await page.locator('#alarm-frame').isVisible(), true);
  const row = page.locator('#incident-rows tr', { hasText: 'Server Hall' });
  assert.match(await row.textContent(), /High.*First Floor - Server Hall \(Server Hall\).*AI Vision.*High/s);
  await row.getByRole('button', { name: 'Resolve' }).click();
  await page.getByText('No open incidents.').waitFor();
  await banner(page).filter({ hasText: 'ALL SYSTEMS NOMINAL' }).waitFor(POLL);
  assert.equal(await page.locator('#alarm-frame').isVisible(), false);
  await page.goto(`${BASE}/activity`); // a closed incident leaves the Incidents page and stays in the history
  await page.locator('#history-table tr', { hasText: 'Resolved by' }).first().waitFor();
  assert.deepEqual(page.problems, []);
  await page.context().close();
});

test('false alarm: an operator marks an open incident as a false alarm after confirming; it stays in the history', async () => {
  const page = await dashboard('/incidents');
  const { body } = await postFrame({ cameraId: 'cam-lobby', fireSeverity: 'Medium', detections: [{ category: 'Fire', confidence: 0.9, bbox: [100, 100, 200, 200] }] });
  const row = page.locator('#incident-rows tr', { hasText: 'Ground Floor - Lobby (Main Lobby)' });
  await row.getByRole('button', { name: 'False alarm' }).click();
  await page.locator('#confirm-dialog').getByRole('button', { name: 'Cancel' }).click();
  assert.match(await row.textContent(), /Open/); // cancelled: nothing changed
  await row.getByRole('button', { name: 'False alarm' }).click();
  await page.locator('#confirm-dialog').getByRole('button', { name: 'False alarm' }).click();
  await page.getByText('No open incidents.').waitFor();
  await page.goto(`${BASE}/activity`);
  await page.locator('#history-table tr', { hasText: `#${body.incidentId}` }).filter({ hasText: 'False alarm' }).first().waitFor();
  assert.equal((await api(`/api/incidents/${body.incidentId}`)).falseAlarm, true);
  assert.equal((await api(`/api/incidents/logs?incidentId=${body.incidentId}&type=FalseAlarm`)).length, 1);
  assert.deepEqual(page.problems, []);
  await page.context().close();
});

test('fire size labels: the AI fire severity keeps its name and adds Small/Medium/Large in the tile, alert log and history', async () => {
  const page = await dashboard();
  const texts = await page.evaluate(async () => {
    const { fireSeverityText } = await import('/static/sentinel/js/core.js');
    return ['Low', 'Medium', 'High', 'Critical', null, 'Unknown'].map(fireSeverityText);
  });
  assert.deepEqual(texts, ['Low · Small', 'Medium · Medium', 'High · Large', 'Critical · Large', null, 'Unknown']); // no guessed size
  await postFrame({ cameraId: 'cam-warehouse', fireSeverity: 'Low', detections: [{ category: 'Fire', confidence: 0.9, bbox: [100, 100, 60, 60] }] });
  await page.locator('.tile', { hasText: 'Warehouse Floor' }).locator('.chips', { hasText: 'FIRE Low · Small' }).waitFor();
  await page.goto(`${BASE}/incidents`);
  await page.locator('#incident-rows tr', { hasText: 'Warehouse Floor' }).filter({ hasText: 'Low · Small' }).waitFor();
  await page.goto(`${BASE}/activity`); // the history is on the Activity Log page
  await page.locator('#history-table', { hasText: 'FIRE Low · Small' }).waitFor();
  assert.deepEqual(page.problems, []);
  await page.context().close();
});

test('fire trend: the history chart of a camera incident shows the server trend, "Insufficient data" with one measurement', async () => {
  const page = await dashboard('/incidents');
  await postFrame({ cameraId: 'cam-server', fireSeverity: 'Low', detections: [{ category: 'Fire', confidence: 0.9, bbox: [100, 100, 60, 60] }] });
  await page.locator('#incident-rows tr', { hasText: 'Server Hall' }).waitFor();
  const [incident] = (await api('/api/incidents?resolved=false')).filter((i) => i.cameraId === 'cam-server');
  await page.goto(`${BASE}/activity`);
  await page.locator(`#history-incident option[value="${incident.id}"]`).waitFor({ state: 'attached' });
  await page.selectOption('#history-incident', String(incident.id));
  const trend = page.locator('#history-chart [data-trend]');
  await trend.filter({ hasText: 'Insufficient data' }).waitFor();
  assert.match(await trend.textContent(), /not physical size or a spread forecast/);
  assert.deepEqual(page.problems, []);
  await page.context().close();
});

test('camera tile shows live AI counts and the overlay canvas, then "NO AI DATA" when frames stop', async () => {
  const page = await dashboard();
  const tile = page.locator('.tile', { hasText: 'Main Lobby' });
  await postFrame({ cameraId: 'cam-lobby', detections: [{ category: 'Human', confidence: 0.9, bbox: [100, 100, 50, 150], trackId: 'p7' },
    { category: 'Human', confidence: 0.8, bbox: [300, 100, 50, 150], trackId: 'p8' }] });
  await tile.locator('.chips', { hasText: /HUM\s*2/ }).waitFor(); // counts are refreshed 4 times a second
  await tile.getByText('LIVE', { exact: true }).waitFor();
  assert.equal(await tile.locator('canvas').count(), 1);
  await tile.getByText('NO AI DATA').waitFor({ timeout: 8000 }); // stale after 4 s without frames
  assert.deepEqual(page.problems, []);
  await page.context().close();
});

test('cameras page: validation errors, add, edit and delete a camera (with confirmation)', async () => {
  const page = await newPage();
  await page.goto(`${BASE}/cameras`);
  await page.getByRole('link', { name: '+ Camera' }).click();
  await page.fill('input[name=id]', 'cam-e2e');
  await page.fill('input[name=name]', 'E2E Gate');
  await page.fill('input[name=location_zone]', 'Gate');
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByText('Zone must be "Floor - Area"').waitFor(); // server-side validation, value kept
  assert.equal(await page.inputValue('input[name=name]'), 'E2E Gate');
  await page.fill('input[name=location_zone]', 'Ground Floor - Gate');
  await page.selectOption('select[name=maker]', ''); // Other: I have the link
  await page.fill('input[name=stream_url]', 'rtsp://user:secret@10.0.0.20/live');
  await page.getByRole('button', { name: 'Save' }).click();
  await page.locator('.toast', { hasText: 'Camera saved: E2E Gate' }).waitFor();
  const row = page.locator('tr', { hasText: 'cam-e2e' });
  assert.match(await row.textContent(), /rtsp:\/\/\*\*\*@10\.0\.0\.20\/live/); // the password never reaches the page

  await row.getByRole('link', { name: 'Edit' }).click();
  assert.equal(await page.inputValue('input[name=stream_url]'), 'rtsp://***@10.0.0.20/live');
  await page.fill('input[name=name]', 'E2E Front Gate');
  await page.getByRole('button', { name: 'Save' }).click();
  await page.locator('tr', { hasText: 'E2E Front Gate' }).waitFor();
  assert.equal((await api('/api/cameras')).find((c) => c.id === 'cam-e2e').streamUrl, 'rtsp://***@10.0.0.20/live');

  await page.locator('tr', { hasText: 'cam-e2e' }).getByRole('button', { name: 'Delete' }).click();
  await page.locator('#confirm-dialog').getByRole('button', { name: 'Delete' }).click();
  await page.locator('.toast', { hasText: 'Camera deleted: E2E Front Gate' }).waitFor();
  assert.equal(await page.locator('tr', { hasText: 'cam-e2e' }).count(), 0);
  assert.equal((await postFrame({ cameraId: 'cam-e2e' })).status, 404); // a deleted camera's late frames are refused
  assert.deepEqual(page.problems, []);
  await page.context().close();
});

test('AI page: status from the service, a wrong file is refused in the browser, a failed analysis shows the server error', async () => {
  await setAiMode('ok');
  const page = await newPage();
  await page.goto(`${BASE}/ai`);
  await page.getByText('ONLINE · all models loaded').waitFor();
  let posted = false;
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith('/ai')) posted = true; });
  await page.setInputFiles('input[name=file]', { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not an image') });
  await page.getByRole('button', { name: 'Analyze' }).click();
  assert.equal(await page.locator('input[name=file]').evaluate((i) => i.validationMessage), 'Choose a PNG or JPG image.');
  assert.equal(posted, false);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await page.setInputFiles('input[name=file]', { name: 'test.png', mimeType: 'image/png', buffer: png });
  await page.getByRole('button', { name: 'Analyze' }).click();
  await page.getByRole('alert').filter({ hasText: 'AI model not available' }).waitFor();
  await setAiMode('offline');
  await page.goto(`${BASE}/ai`);
  await page.getByText('OFFLINE · Health check returned HTTP 503.').waitFor();
  await setAiMode('ok');
  assert.deepEqual(page.problems, []);
  await page.context().close();
});

test('overview: building status, device counts, fire and smoke apart, camera state and health cards follow the server', async () => {
  const page = await dashboard();
  const card = (label) => page.locator('#kpis .kpi', { hasText: label });
  const [cameras, sensors, sprinklers] = await Promise.all(['/api/cameras', '/api/iot/sensors', '/api/iot/sprinklers'].map((p) => api(p)));
  for (const [label, list] of [['Cameras', cameras], ['Sensors', sensors]]) { // "X of Y working"
    assert.match(await card(label).locator('.kpi-hint').textContent(), new RegExp(`^of ${list.length} working`), label);
  }
  assert.equal(Number(await card('Sprinklers').locator('.kpi-value').textContent()), sprinklers.length);
  const status = page.locator('#building-status');
  const agrees = () => page.waitForFunction(() => { // Safe / Warning / Emergency always say what the status banner says
    const pill = document.getElementById('status-pill').textContent.split(' ')[0];
    return { ALL: 'Building is Safe', MONITORING: 'Needs your attention', ELEVATED: 'Needs your attention', CRITICAL: 'Emergency' }[pill] === document.querySelector('#building-status [data-title]').textContent;
  }, null, POLL);
  await agrees();
  if (await status.locator('[data-title]').textContent() === 'Building is Safe') assert.equal(await status.locator('[data-text]').textContent(), 'No fire or smoke anywhere.');

  for (let i = 0; i < 3; i++) { // simulated data: no sprinkler is switched
    await postFrame({ cameraId: 'cam-warehouse', simulated: true, fireSeverity: 'High', detections: [
      { category: 'Fire', confidence: 0.91, bbox: [200, 150, 160, 140] }, { category: 'Smoke', confidence: 0.77, bbox: [180, 60, 220, 100] }] });
    await postFrame({ cameraId: 'cam-lobby', simulated: true, detections: [{ category: 'Smoke', confidence: 0.66, bbox: [100, 80, 200, 120] }] });
  }
  await page.locator('.tile', { hasText: 'Warehouse Floor' }).locator('.tile-state', { hasText: 'Fire Detected' }).waitFor();
  await page.locator('.tile', { hasText: 'Main Lobby' }).locator('.tile-state', { hasText: 'Smoke Detected' }).waitFor();
  assert.match(await page.locator('#video-wall .tile').first().textContent(), /Warehouse Floor/); // the fire camera moves to the front
  assert.equal(await page.locator('.tile', { hasText: 'Warehouse Floor' }).locator('.alarm-banner').textContent(), 'FIRE DETECTED');
  const cams = await newPage(); // the camera's side panel: fire size and a link to its open incident
  await cams.goto(`${BASE}/cameras?camera=cam-warehouse`);
  await cams.locator('#camera-detail h2', { hasText: 'Warehouse Floor' }).waitFor(); // the page is live before the frames arrive
  const fireSize = cams.locator('#camera-detail dd', { hasText: /FIRE \(/ });
  for (let i = 0; i < 20 && !(await fireSize.count()); i++) {
    await postFrame({ cameraId: 'cam-warehouse', simulated: true, fireSeverity: 'High', detections: [{ category: 'Fire', confidence: 0.91, bbox: [200, 150, 160, 140] }] });
    await cams.waitForTimeout(500);
  }
  await fireSize.waitFor();
  await cams.locator('#camera-detail a', { hasText: /^Open incident #\d+$/ }).waitFor();
  await cams.context().close();
  await status.locator('[data-title]', { hasText: /^(Emergency|Needs your attention)$/ }).waitFor();
  await agrees();
  assert.match(await status.locator('[data-text]').textContent(), /Warehouse/);

  const list = await newPage(); // the fire and smoke cards on the incidents page, while the frames are still current
  await list.goto(`${BASE}/incidents`);
  for (let i = 0; i < 2; i++) {
    await postFrame({ cameraId: 'cam-warehouse', simulated: true, fireSeverity: 'High', detections: [
      { category: 'Fire', confidence: 0.91, bbox: [200, 150, 160, 140] }, { category: 'Smoke', confidence: 0.77, bbox: [180, 60, 220, 100] }] });
    await postFrame({ cameraId: 'cam-lobby', simulated: true, detections: [{ category: 'Smoke', confidence: 0.66, bbox: [100, 80, 200, 120] }] });
  }
  const fire = list.locator('#fire-smoke .fs-fire'), smoke = list.locator('#fire-smoke .fs-smoke');
  await fire.filter({ hasText: 'Warehouse Floor' }).filter({ hasText: 'confidence 91%' }).waitFor();
  assert.doesNotMatch(await fire.locator('.fs-list li', { hasText: 'AI camera' }).allTextContents().then((t) => t.join('|')), /Main Lobby/); // smoke alone is never a fire
  await smoke.filter({ hasText: 'Main Lobby' }).filter({ hasText: 'confidence 66%' }).waitFor();
  assert.equal((await api('/api/iot/sprinklers')).filter((s) => s.isActive).length, 0);

  await list.goto(`${BASE}/notifications`); // the health cards
  await list.locator('#health-strip .hs', { hasText: 'Database' }).filter({ hasText: 'Healthy' }).waitFor(POLL);
  await list.locator('#health-strip .hs', { hasText: 'AI Models' }).filter({ hasText: 'Healthy' }).waitFor(POLL);
  for (const [name, path] of [['Live Cameras', '/cameras'], ['Incidents', '/incidents'],
    ['Sensors', '/sensors'], ['Sprinklers', '/sprinklers'], ['Activity Log', '/activity'], ['AI Settings', '/ai'],
    ['Notifications', '/notifications'], ['Overview', '/']]) {
    await list.locator('.sidebar .nav-link', { has: list.getByText(name, { exact: true }) }).click(); // every menu item opens its page
    await list.waitForURL(`${BASE}${path}`);
    assert.equal(await list.locator('.sidebar .nav-link[aria-current="page"] .nav-label').textContent(), name); // and is the highlighted one
  }
  assert.deepEqual([...page.problems, ...list.problems], []);
  await resolveAll();
  await list.context().close();
  await page.context().close();
});

test('accessibility basics and no broken routes on every page, also at phone width', async () => {
  for (const width of [1600, 375]) {
    const page = await newPage();
    await page.setViewportSize({ width, height: 900 });
    for (const path of ['/', '/cameras', '/sensors', '/sprinklers', '/incidents', '/activity', '/ai',
      '/notifications', '/cameras?add', '/sensors?add', '/sprinklers?add']) {
      const response = await page.goto(`${BASE}${path}`);
      assert.equal(response.status(), 200, path);
      await page.waitForLoadState('networkidle').catch(() => undefined); // the live stream keeps one request open
      const unnamed = await page.evaluate(() => [...document.querySelectorAll('input:not([type=hidden]), select, textarea, button, a[href]')]
        .filter((el) => el.offsetParent !== null || el.classList.contains('sr-only'))
        .filter((el) => !(el.labels?.length || el.getAttribute('aria-label') || el.title || el.textContent.trim()))
        .map((el) => el.outerHTML.slice(0, 120)));
      assert.deepEqual(unnamed, [], `${path}: controls without an accessible name`);
      assert.equal(await page.locator('main').count(), 1, path);
      assert.equal(await page.locator('#status-pill[role=status]').count(), 1, path);
      assert.deepEqual(await page.evaluate(() => [...document.images].filter((i) => !i.hasAttribute('alt')).length), 0, path);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 1, `${path} at ${width}px scrolls sideways by ${overflow}px`);
    }
    assert.deepEqual(page.problems, []);
    await page.context().close();
  }
});

test('fusion: a camera fire and a smoke warning in the same zone mark the incident "+ SMOKE SENSOR" and log it once', async () => {
  const page = await dashboard('/incidents');
  const { body } = await postFrame({ cameraId: 'cam-server', fireSeverity: 'Medium', detections: [{ category: 'Fire', confidence: 0.9, bbox: [100, 100, 200, 200] }] });
  const row = page.locator('#incident-rows tr', { hasText: 'First Floor - Server Hall (Server Hall)' });
  await row.waitFor();
  assert.doesNotMatch(await row.textContent(), /SMOKE SENSOR/); // a camera alone is not corroborated
  const smoke = (value) => fetch(`${BASE}/api/iot/telemetry`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Device-Key': process.env.SENSOR_KEY },
    body: JSON.stringify({ readings: [{ sensorId: 'smoke-c1', value }], simulated: true }) });
  await smoke(250); // Warning (limit 300 ppm)
  await row.filter({ hasText: '+ SMOKE SENSOR' }).waitFor();
  await smoke(260);
  const logs = await api(`/api/incidents/logs?incidentId=${body.incidentId}&type=Corroborated`);
  assert.equal(logs.length, 1);
  assert.match(logs[0].details, /^Smoke sensor smoke-c1 in the same zone read 250ppm/);
  assert.equal((await api(`/api/incidents/${body.incidentId}`)).severity, 'Medium'); // a record only, never a severity change
  await page.goto(`${BASE}/activity`);
  await page.locator('#history-table', { hasText: 'Confirmed by sensor' }).waitFor();
  assert.deepEqual(page.problems, []);
  await page.context().close();
});

// Last on purpose: a sensor read here goes Stale again 5 s later (Alerts__SensorStaleSeconds=5 in e2e/run.py).
test('sensor staleness: a silent sensor turns Stale with its last reading time and an alert on the Overview, no incident; a reading restores it', async () => {
  const page = await dashboard('/sensors');
  const card = page.locator('.sensor', { hasText: 'temp-c1' });
  const read = (value) => fetch(`${BASE}/api/iot/sensors/temp-c1/readings`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Device-Key': process.env.SENSOR_KEY }, body: JSON.stringify({ value }) });
  const relays = async () => (await api('/api/iot/sprinklers')).map((s) => `${s.id}:${s.isActive}`);
  const before = await relays();
  assert.equal(await card.locator('.state-badge').textContent(), 'Not reporting'); // never reported: not shown as Normal
  assert.match(await card.textContent(), /no reading yet/);
  await read(21);
  await card.locator('.state-badge', { hasText: 'Normal' }).waitFor();
  await card.locator('.state-badge', { hasText: 'Not reporting' }).waitFor(POLL); // pushed by the server, no page reload
  assert.match(await card.textContent(), /last reading /);
  const list = await newPage();
  await list.goto(`${BASE}/`);
  const alert = list.locator('#building-status', { hasText: 'Sensor offline: temp-c1' });
  await alert.waitFor();
  assert.equal((await api('/api/incidents')).filter((i) => i.source === 'SensorLost').length, 0);
  await read(22);
  await card.locator('.state-badge', { hasText: 'Normal' }).waitFor();
  await alert.waitFor({ state: 'detached' });
  assert.deepEqual(await relays(), before); // staleness and recovery never switch a relay
  assert.deepEqual([...page.problems, ...list.problems], []);
  await list.context().close();
  await page.context().close();
});

test('smoke: a smoke-only camera alert is its own incident, marked SMOKE (no fire size) in the list and its detail', async () => {
  const page = await dashboard('/incidents');
  await postFrame({ cameraId: 'cam-server', detections: [{ category: 'Smoke', confidence: 0.81, bbox: [100, 50, 300, 150] }] });
  const row = page.locator('#incident-rows tr', { hasText: 'Smoke detected on Server Hall' });
  await row.locator('.tag-smoke').waitFor();
  assert.match(await row.textContent(), /Medium/);
  await row.locator('[data-pick-incident]').click();
  await page.locator('#incident-detail', { hasText: 'no fire' }).filter({ hasText: 'seen by the AI' }).waitFor();
  assert.equal(await page.locator('#history-table').count(), 0); // Incidents is for resolving; the history is on the Activity Log
  await page.goto(`${BASE}/activity`);
  await page.locator('#history-table', { hasText: 'Opened' }).waitFor();
  assert.doesNotMatch(await page.locator('#history-table').textContent(), /SmokeMeasurement/); // technical entries are saved, not listed
  assert.deepEqual(page.problems, []);
  await page.context().close();
  await resolveAll();
});

test('notifications: every alert channel with its configuration status, and nothing claims success without a provider', async () => {
  const page = await newPage();
  await page.goto(`${BASE}/notifications`);
  const table = page.locator('#notification-channels');
  for (const name of ['Telegram', 'Email']) {
    assert.match(await table.locator(`tr[data-channel="${name}"]`).textContent(), /Not configured/);
  }
  assert.deepEqual(page.problems, []);
  await page.context().close();
});

