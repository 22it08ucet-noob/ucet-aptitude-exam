# UCET — Backend Setup Guide

## 📁 Project Structure
```
ucet-backend/
├── server.js          ← Main backend (Node.js + Express)
├── .env               ← Admin credentials & config
├── package.json       ← Dependencies
├── public/            ← Put the frontend HTML file here
└── ucet.db    ← Auto-created SQLite database
```

---

## 🚀 Quick Start

### Step 1 — Install Node.js
Download from https://nodejs.org (v18 or higher)

### Step 2 — Install dependencies
```bash
cd ucet-backend
npm install
```

### Step 3 — Start the server
```bash
node server.js
```
You'll see:
```
✅ UCET Backend running on http://localhost:3001
   Admin: 22it08ucet@gmail.com
   DB:    /path/to/ucet.db
```

### Step 4 — Open the frontend
Place `ucet_frontend.html` in the `public/` folder, then open:
```
http://localhost:3001/ucet_frontend.html
```

---

## 🔐 Admin Login
- **Email:** 22it08ucet@gmail.com
- **Password:** Karthick1007
- JWT token expires after 12 hours

---

## 📦 ZIP Report Download

When the admin downloads a report for a selected date:
- A `.zip` file is downloaded automatically
- Inside the ZIP: **one PDF per student**, sorted A→Z alphabetically
- Each PDF contains:
  - Student details (Name, Dept, College, Reg No)
  - Score, percentage, grade, time taken
  - Level breakdown (Easy / Medium / Hard)
  - Integrity report (tab switches, copy attempts)
  - **Malpractice incident log** with exact time + question number
  - Full question-by-question answer analysis

---

## 🚫 Malpractice Tracking

When a student is disqualified, the system records:
| Field | Description |
|---|---|
| `event_type` | `tab_switch` or `copy_attempt` |
| `question_no` | The question number when it happened |
| `occurred_at` | Exact ISO timestamp |

This appears in the PDF under **"Incident Log"**.

---

## 🔌 API Endpoints

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| GET | `/api/health` | No | Health check |
| POST | `/api/auth/login` | No | Admin login → JWT |
| GET | `/api/auth/verify` | Yes | Verify token |
| GET | `/api/settings/college` | No | Get college name |
| POST | `/api/settings/college` | Yes | Set college name |
| POST | `/api/candidates/check` | No | Check if registered |
| POST | `/api/candidates/register` | No | Register candidate |
| DELETE | `/api/candidates/register` | Yes | Remove registration |
| POST | `/api/sessions/start` | No | Register active session |
| POST | `/api/sessions/heartbeat` | No | Update heartbeat |
| DELETE | `/api/sessions/:id` | No | End session |
| GET | `/api/sessions/active` | Yes | Get live sessions |
| POST | `/api/submissions` | No | Submit test result |
| GET | `/api/submissions` | Yes | Get all submissions |
| GET | `/api/submissions?date=YYYY-MM-DD` | Yes | Filter by date |
| DELETE | `/api/submissions/:id` | Yes | Delete submission |
| GET | `/api/report/download?date=YYYY-MM-DD` | Yes | Download ZIP report |

---

## 🗄️ Database Tables

- **submissions** — All test results
- **malpractice_events** — Tab switch / copy events with timestamp + question no
- **registered_candidates** — Prevents double-entry
- **active_sessions** — Live session tracking (heartbeat-based)
- **settings** — College name and other settings

---

## ⚙️ Configuration (.env)

```env
PORT=3001
ADMIN_EMAIL=22it08ucet@gmail.com
ADMIN_PASSWORD=Karthick1007
JWT_SECRET=UCET_SuperSecret_2025_KarthickKey
DB_PATH=./ucet.db
```

Change `JWT_SECRET` to a long random string in production.

---

## 🌐 Deploying Online (Optional)

To run on a server (e.g. Ubuntu VPS):
```bash
npm install -g pm2
pm2 start server.js --name ucet
pm2 save
pm2 startup
```

Then point your domain/nginx to port 3001.
Update `API_BASE` in the frontend HTML from `http://localhost:3001/api`
to your actual server URL, e.g. `https://yourdomain.com/api`.
