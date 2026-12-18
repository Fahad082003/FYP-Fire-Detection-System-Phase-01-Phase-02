# FireVision AI — Phase 1 + 2 — FYP 1 | MID + FYP 1 | FINAL: Detection, Alerts aur Response

Yeh repo FireVision AI FYP ka **phase wala hissa** hai: is mein sirf neeche likhe features ka code hai. Poora project:
`FYP-Fire-Detection-System`. Har feature kaise chalana hai: **[docs/PHASE_GUIDE_ROMAN_URDU.md](docs/PHASE_GUIDE_ROMAN_URDU.md)**.

## Features

### FYP 1 | MID — Core Detection Pipeline
- Project setup (`setup.ps1`, `start.ps1`, `stop.ps1`), SQL Server database (`SentinelDb`), login aur user roles (Admin / Operator)
- Cameras add, edit aur delete karna (**Settings** page; CCTV ya Drone; MJPEG, HLS, MP4 ya Simulated; RTSP link AI service ke liye)
- AI service: aag (fire), dhuwan (smoke) aur insaan (person) detection, bounding boxes ke saath (YOLOX-Tiny ONNX models, CPU par)
- **AI Settings** page: AI service online hai ya nahi, kaun se models load hain, aur ek tasveer upload kar ke test
- Basic incident banna: aag, dhuwan ya khatre mein insaan dikhe to incident khulta hai (severity ke saath) aur **Resolve** hota hai
- Live dashboard: **Overview** (building status, KPIs), **Live Cameras** (CCTV wall, FIRE/SMOKE DETECTED banner, boxes ka overlay, AI heatmap), **Incidents** list, upar status banner, alarm ki awaaz, aur **System Health** page
- Simulator (`.\start.ps1 -Simulator`): bina asli camera ke nakli camera frames aur aag ka demo

### FYP 1 | FINAL — Alerts aur Response
- Incident severity, escalation, **Resolve**, **False alarm** aur history (Incidents page ka "What happened" panel, aag ka trend chart)
- Email aur Telegram alerts (**Notifications & System Health** page par har channel ki haalat aur har delivery)
- **Emergency dispatch** button (haath se incident kholna aur sab ko alert)
- Camera lost alert: camera khamosh ho jaye to "Camera lost" incident
- Sensors (smoke, temperature) aur smart sprinklers, simulator ke saath: **Sensors** aur **Sprinklers** pages, sensor alerts, sensor lost/stale, aur camera + smoke sensor fusion ("+ SMOKE SENSOR")
- **Activity Log** page (har waqiye ki live list)

## Agle phases (is repo mein nahi)

- **FYP 2 | MID: floor plans, camera calibration, evacuation routes, risk heatmap, occupancy aur crowd alerts** → repo `FYP-Fire-Detection-System-Phase-01-Phase-02-Phase-03`
- **FYP 2 | FINAL: Reports & Analytics aur model accuracy, AI sensitivity slider, SMS/WhatsApp/Firebase/Web Push/GSM, HTTPS, aur asli hardware validation** → repo `FYP-Fire-Detection-System (poora project)`

| Layer | Technology |
|---|---|
| Server (dashboard + API) | Django 5.2, Django REST Framework, `uvicorn` (ASGI) — [sentinel-django/](sentinel-django/README.md) |
| Pages | Django templates, plain CSS, vanilla JavaScript |
| Live updates | Server-Sent Events: `GET /api/events` |
| Database | Microsoft SQL Server (`SentinelDb`, schema `sentinel-django/schema/sentinel.sql`), `mssql-django` + ODBC Driver 18 |
| AI | `ai-service/` (Python, ONNX Runtime, port 8008), YOLOX-Tiny person aur fire/smoke models |
| Notifications | SMTP email aur Telegram bot, background worker |

## Jaldi shuru karna (naya Windows PC)

Pehle se chahiye:
- Windows 10/11, **Python 3.13 64-bit** (`py` launcher ke saath)
- **SQL Server 2022** (Developer ya Express); SQL Server Management Studio marzi
- **ODBC Driver 18 for SQL Server**
- Git (ya project ka zip)
- Microsoft Edge aur Node.js sirf browser tests ke liye

```powershell
git clone git@github.com:Fahad082003/FYP-Fire-Detection-System-Phase-01-Phase-02.git   # ya project folder copy karein
cd FYP-Fire-Detection-System-Phase-01-Phase-02                                           # project folder mein PowerShell kholein
.\setup.ps1
```

`setup.ps1` Python check karta hai, dono `.venv` bana kar requirements install karta hai (pehle poochta hai), ODBC check karta hai, `.env.example` se `.env` banata hai (pehle poochta hai), aur SQL Server aur model files check karta hai. Jab tak sab OK na ho, dobara chalayein. Scripts block hon to: `powershell -ExecutionPolicy Bypass -File .\setup.ps1`.

Phir `.env` mein bharein: `Jwt__SigningKey` (32+ characters), `Device__ApiKey`, `Device__SensorApiKey` (alag key), `Seed__AdminEmail`, `Seed__AdminPassword`, `ConnectionStrings__Sentinel`. Secrets kabhi commit na karein.

Database, do mein se ek:

```powershell
.\database\load.ps1     # shared copy restore karta hai (local SentinelDb OVERWRITE hota hai; SQL Server 2022+)
# ya sirf bilkul khali naye database ke liye:
sentinel-django\.venv\Scripts\python sentinel-django\manage.py create_schema
```

Chalana aur band karna:

```powershell
.\start.ps1              # supervisor window kholta hai, Django aur AI models ready hone tak intezar karta hai
.\start.ps1 -Simulator   # saath mein nakli sensors/frames (aag ka demo)
.\stop.ps1               # sab band
```

http://localhost:5291 kholein. `start.ps1` `.env` se `Device__ApiKey` parh kar AI service ko deta hai, aur `-Simulator` ke saath `Device__SensorApiKey` bhi (yeh khali ho to simulator start nahi hota). Purani guides ka `.\start.ps1 -Django` ab bhi chalta hai.

Doosra tareeqa: haath se setup (`setup.ps1` ke baghair):

```powershell
Copy-Item .env.example .env        # phir upar wali values bharein

# Django server (ek dafa setup)
cd sentinel-django
py -3.13 -m venv .venv
.\.venv\Scripts\python -m pip install -r requirements.txt
# Sirf bilkul khali naye database ke liye: .\.venv\Scripts\python manage.py create_schema

# AI service (ek dafa setup), dekhein ai-service/README.md
cd ..\ai-service
py -3.13 -m venv .venv; .\.venv\Scripts\python -m pip install -r requirements.txt
.\.venv\Scripts\python tools\download_models.py   # sirf agar models\ mein koi file na ho

# Chalana (project folder se)
cd ..
.\start.ps1
```

`Seed__AdminEmail` aur `Seed__AdminPassword` se login karein. Admin account server ke pehle start par banta hai, jab Users table khali ho (password khali ho to ek random password server window mein ek dafa print hota hai).
- Admin **Settings** page par customer ke apne cameras add, edit aur delete karta hai. Stream passwords dashboard users ko `***` dikhte hain; asli link sirf AI service ko jata hai.
- `SENTINEL_DEVICE_KEY` set ho to AI service har 60 s server se camera list dobara parhti hai, is liye naya camera ek minute ke andar analyse hone lagta hai.
- IP camera ke baghair live test: `ai-service\tools\mjpeg_camera.py 0` laptop webcam (ya video file) ko MJPEG bana kar `http://127.0.0.1:8090/video` par deta hai; Settings page par format Mjpeg ke saath add karein.

**Zaroori:** `SentinelDb` par kabhi `manage.py migrate` mat chalayein (database router waise bhi rok deta hai). Django models unmanaged hain; schema nahi badalta.

## Do PCs par wahi database (sirf private repo)

Database git ke zariye ek backup file ki shakal mein jata hai: `database/SentinelDb.bak`. Is mein login user aur har record hai, is liye repo private rakhein.

```powershell
# PC 1: kaam khatam karte waqt
.\database\save.ps1
git add database\SentinelDb.bak; git commit -m "db: update"; git push

# PC 2: kaam shuru karte waqt (pehle server band karein; yeh local database ko OVERWRITE karta hai)
git pull
.\database\load.ps1
```

- Aakhri `save` jeetta hai. Do syncs ke darmiyan dono PCs par data mat badlein.
- Doosre PC par SQL Server 2022 ya naya chahiye, kyunke backup purane version par restore nahi hota.
- PowerShell scripts block kare to: `powershell -ExecutionPolicy Bypass -File .\database\save.ps1`.

## Tests

```powershell
cd sentinel-django
.\.venv\Scripts\python manage.py test --noinput      # Django tests (test_SentinelDb, baad mein drop)
cd e2e; npm install --offline; cd ..                 # ek dafa: playwright-core (installed Edge use karta hai)
.\.venv\Scripts\python e2e\run.py                    # browser tests: asli server + test_SentinelDb_e2e + stub AI
.\.venv\Scripts\python e2e\lifecycle.py              # asli AI service + models + test camera (~6 min)
cd ..\ai-service; .\.venv\Scripts\python -m unittest discover -s tests   # AI service
```

Is repo ke nateeje (2026-12-18): Django **197/197**, browser e2e **19/19**.

## Documentation

- **[docs/PHASE_GUIDE_ROMAN_URDU.md](docs/PHASE_GUIDE_ROMAN_URDU.md)**: is phase ke har feature ki guide, qadam ba qadam.
- **[sentinel-django/README.md](sentinel-django/README.md)**: server ki tafseel (yeh poore project ke liye likhi gayi thi; jo endpoints is phase mein nahi woh yahan kaam nahi karte).
- **[ai-service/README.md](ai-service/README.md)**: AI service aur models.

**Production-ready ya safety-certified nahi.** Abhi test nahi hua: asli SMTP aur Telegram delivery, asli sensors aur relays, asli RTSP camera.
