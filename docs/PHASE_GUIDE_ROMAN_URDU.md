# FireVision AI — Phase 1 + 2 — FYP 1 | MID + FYP 1 | FINAL: Detection, Alerts aur Response

Yeh guide sirf is repo (`FYP-Fire-Detection-System-Phase-01-Phase-02`) ke features ke liye hai. Poora project `FYP-Fire-Detection-System` repo mein hai; yeh us ka hissa hai,
jo FYP roadmap ke mutabiq kaata gaya hai.

## Is repo mein kya hai

### FYP 1 | MID — Core Detection Pipeline
- Project setup (`setup.ps1`, `start.ps1`, `stop.ps1`), SQL Server database (`SentinelDb`), login aur user roles (Admin / Operator)
- Cameras add, edit aur delete karna (**Live Cameras** page par **+ Camera**: Imou/Dahua ya Hikvision ka sirf IP aur password, link khud banta hai; CCTV ya Drone; MJPEG, HLS, MP4 ya Simulated; RTSP link AI service ke liye)
- AI service: aag (fire), dhuwan (smoke) aur insaan (person) detection, bounding boxes ke saath (YOLOX-Tiny ONNX models, CPU par)
- **AI Settings** page: AI service online hai ya nahi, kaun se models load hain, aur ek tasveer upload kar ke test
- Basic incident banna: aag, dhuwan ya khatre mein insaan dikhe to incident khulta hai (severity ke saath) aur **Resolve** hota hai
- Live dashboard: **Overview** (building status, KPIs), **Live Cameras** (CCTV wall, FIRE/SMOKE DETECTED banner, boxes ka overlay, AI heatmap), **Incidents** list, upar status banner, alarm ki awaaz, aur **System Health** page
- Simulator (`.\start.ps1 -Simulator`): bina asli camera ke nakli camera frames aur aag ka demo

### FYP 1 | FINAL — Alerts aur Response
- Incident severity, escalation, **Resolve**, **False alarm** (Incidents page) aur history (Activity Log page, aag ka trend chart)
- Email aur Telegram alerts (**Notifications & System Health** page par har channel ki haalat aur har delivery)
- **Emergency dispatch** button (haath se incident kholna aur sab ko alert)
- Camera lost alert: camera khamosh ho jaye to dashboard par "Camera offline" alert (incident nahi banta)
- Sensors (smoke, temperature) aur smart sprinklers, simulator ke saath: **Sensors** aur **Sprinklers** pages, sensor alerts, sensor lost/stale, aur camera + smoke sensor fusion ("+ SMOKE SENSOR")
- **Activity Log** page (har waqiye ki live list)

## Kya is repo mein NAHI hai (agle phases mein)

- **FYP 2 | MID: floor plans, camera calibration, evacuation routes, risk heatmap, occupancy aur crowd alerts** → repo `FYP-Fire-Detection-System-Phase-01-Phase-02-Phase-03`
- **FYP 2 | FINAL: Reports & Analytics aur model accuracy, AI sensitivity slider, SMS/WhatsApp/Firebase/Web Push/GSM, HTTPS, aur asli hardware validation** → repo `FYP-Fire-Detection-System (poora project)`

## Shuru karna

1. `powershell -ExecutionPolicy Bypass -File .\setup.ps1`: Python, ODBC, SQL Server Express, dono venv, `.env`, database
   aur tables, sab khud banata hai aur application chala deta hai.
2. Login: email aur password `.env` mein `Seed__AdminEmail` aur `Seed__AdminPassword` hain.
3. Doosre PC ka database chahiye to (optional): `.\database\load.ps1 -Server 'localhost\SQLEXPRESS'` (local `SentinelDb` OVERWRITE hota hai).
4. Agli dafa: `.\start.ps1` (ya `.\start.ps1 -Simulator`), phir http://localhost:5291. Band karna: `.\stop.ps1`.

Database ka schema poore project wala hai (saari tables), is liye yahi database agle phase ke repo ke saath bhi chalta hai.

## Har feature kaise istemal karein

### 1. Login
1. `.\start.ps1` chalayein aur http://localhost:5291 kholein.
2. `.env` wale `Seed__AdminEmail` aur `Seed__AdminPassword` se login karein. Ghalat password par error aata hai.
3. Admin sab kuch kar sakta hai; Operator dekh aur incident resolve kar sakta hai, lekin cameras nahi badal sakta.

### 2. Camera add karna (Admin)
1. **Live Cameras** page par **+ Camera** dabayein. Id, naam, type (CCTV/Drone) aur area (jaise `Ground Floor - Lobby`) likhein.
2. **Camera company** chunein (Imou / Dahua ya Hikvision), phir IP, password aur camera number: link khud banta hai. NVR ho to NVR ka IP, aur har camera ka number alag (1, 2, 3...). Ghalat number = ghalat camera ki video.
3. Doosri company ya apna link: **Other: I have the link**. Format **Mjpeg**, **Hls** ya **Mp4**; RTSP link ke liye **Mjpeg** (video bhi dikhe, `start.ps1` ka converter khud chalta hai) ya **Simulated** (sirf AI ke dabbe).
4. Save karein. AI service ek minute ke andar naya camera parhna shuru kar deti hai. Password dashboard par `***` dikhta hai.
5. Edit ya Delete bhi isi page se (delete se pehle tasdeeq poochi jati hai).

Asli IP camera na ho to: `ai-service\.venv\Scripts\python ai-service\tools\mjpeg_camera.py 0` (laptop webcam) phir link `http://127.0.0.1:8090/video`, format Mjpeg.

### 3. AI detection dekhna
1. **Live Cameras** kholein. Har tile par AI ke dabbe hain: laal = aag, naranji = dhuwan, hara = insaan.
2. Aag ya dhuwan dikhe to tile par **FIRE DETECTED** / **SMOKE DETECTED** banner aata hai aur woh camera sab se pehle aata hai.
3. Tile par click: side panel mein log, khatre mein log, aag ka size aur "Open incident #" link.
4. "AI heatmap" checkbox se dikhta hai ke haal hi mein aag/dhuwan kahan dekha gaya.

### 4. AI Settings
1. **AI Settings** kholein: AI service ONLINE/OFFLINE, har model (person, fire_smoke) load hai ya nahi, aur us ka threshold.
2. **Test with a picture**: PNG/JPG chunein → **Analyze**. Dabbe aur table dikhte hain. Is se koi incident nahi khulta.

### 5. Incidents
1. Aag, dhuwan ya khatre mein insaan dikhe (3 frames tak pakka hone par) to incident khulta hai, toast aata hai aur alarm bajta hai (upar speaker button se band).
2. **Incidents** page par sirf khule incidents hain. Incident par click se tafseel.
3. Khatra khatam ho to **Resolve**. Alarm ruk jata hai, incident list se hat jata hai aur history **Activity Log** par rehti hai.

### 6. Overview aur System Health
1. **Overview**: building status (Safe / Needs your attention / Emergency), cameras, open incidents, aur cameras ki wall.
2. Upar status banner batata hai ke AI aur live link theek hain ya nahi.
3. **Notifications** page ka "System health" hissa: Database, Django, AI service, AI models, cameras aur live updates ki haalat (Show details se poori table).

### 7. Simulator (bina camera demo)
`.\start.ps1 -Simulator` demo cameras ke liye nakli AI frames bhejta hai aur `Ground Floor - Warehouse` mein aag ka demo chalata hai. Har nakli frame par **SIMULATED** likha hota hai.

## Phase 2 ke features

### 1. Incident history, escalation aur false alarm
1. **Activity Log** page par **Saved history** mein incident chunein. Us ki poori history (opened, escalated, resolved waghera) aur aag ka trend chart.
2. Aag barhe ya khatre mein log hon to incident **escalate** hota hai (Medium → High → Critical).
3. Ghalat alarm ho to **False alarm** (tasdeeq ke baad): incident band hota hai aur history mein "False alarm" rehta hai.

### 2. Email aur Telegram alerts
1. `.env` mein bharein: Email ke liye `Notifications__Email__SmtpHost`, `...SmtpPort`, `...Username`, `...Password`, `...From`, `...Recipients`; Telegram ke liye `Notifications__Telegram__BotToken` aur `...ChatIds`.
2. SMTP host khali ho to email server log mein likhi jati hai (console mode), bheji nahi jati.
3. Emergency incident (High/Critical ya khatre mein log) par alert jata hai. Ek hi khatre ka alert baar baar nahi jata (cooldown).
4. **Notifications & System Health** page par har channel Configured / Not configured, aur aakhri deliveries.

### 3. Emergency dispatch
Upar laal **Emergency dispatch** button → zone, severity aur message → **Dispatch Now**. Incident khulta hai aur sab channels par alert jata hai. "Activate all sprinklers in this zone" sirf zaroorat par tick karein.

### 4. Camera lost
Camera ke frames 10 second se zyada band hon to dashboard ke banner mein **Camera offline** alert aata hai (incident nahi banta). Frames wapas aayein to camera Online hota hai.

### 5. Sensors aur sprinklers (simulator ke saath)
1. `.\start.ps1 -Simulator`: nakli smoke/temperature readings aur aag ka demo.
2. **Sensors** page: har sensor ki reading, limit, haalat (Normal/Warning/Alarm/Critical/Stale) aur chhota graph; naam par click se poori history.
3. Reading limit se upar jaye to sensor incident. Sensor chup ho jaye to "Not reporting" aur dashboard par **Sensor offline** alert (incident nahi banta).
4. Camera ki aag aur usi zone ka smoke sensor saath hon to incident par **+ SMOKE SENSOR**.
5. **Sprinklers** page: zone ke hisaab se relays; Auto relay emergency mein khud chalta hai (asli data par). Haath se ON/OFF tasdeeq ke baad.
6. Admin **Sensors** aur **Sprinklers** pages par hi inhein add (**+ Sensor**, **+ Sprinkler**) aur delete karta hai.

### 6. Activity Log
**Activity Log** page par har waqiya live aata hai; upar filter buttons (incidents, sensors waghera). Neeche **Saved history** mein saare khule aur band incidents ka record hai.


## Tests

```powershell
cd sentinel-django
.\.venv\Scripts\python manage.py test --noinput   # Django tests (khud ka test_SentinelDb, asli database ko nahi chhoota)
.\.venv\Scripts\python e2e\run.py                 # browser tests (Edge, test_SentinelDb_e2e)
```

Is repo ke nateeje (2026-12-18): Django **197/197**, browser e2e **19/19**. Yeh ek run ka nateeja hai, guarantee nahi.

## Tasveerein

Tasveerein isi repo ki hain (2026-12-28), farzi (simulated) data ke saath.

**Camera tile (AI boxes)**

![Camera tile (AI boxes)](images/live-mjpeg-tile.png)

**AI Settings**

![AI Settings](images/ui-ai-settings.png)

**Live Cameras**

![Live Cameras](images/ui-cameras.png)

**Incidents**

![Incidents](images/ui-incidents.png)

**Login**

![Login](images/ui-login.png)

**Overview**

![Overview](images/ui-overview.png)

**Phone menu**

![Phone menu](images/ui-phone-menu.png)

**Phone par Overview**

![Phone par Overview](images/ui-phone-overview.png)

**Camera add karna (+ Camera)**

![Camera add karna](images/ui-camera-form.png)

**Activity Log**

![Activity Log](images/ui-activity.png)

**Emergency dispatch**

![Emergency dispatch](images/ui-dispatch-dialog.png)

**Notifications & System Health**

![Notifications & System Health](images/ui-notifications.png)

**Sensors**

![Sensors](images/ui-sensors.png)

**Sensor add karna (+ Sensor)**

![Sensor add karna](images/ui-sensor-form.png)

**Sprinklers**

![Sprinklers](images/ui-sprinklers.png)

## Hadein

Production-ready ya safety-certified nahi. Abhi test nahi hua: asli SMTP aur Telegram delivery, asli sensors aur relays, asli RTSP camera.
