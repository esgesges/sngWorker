# sngWorker - Cloudflare Worker Backend Overview

## Project Summary
**sngWorker** is a Cloudflare Worker that serves as the backend API for the swipeNgo Android app. It provides location-based event discovery services with user authentication and event management.

---

## Tech Stack

### Core
- **Runtime**: Cloudflare Workers (JavaScript/TypeScript)
- **Build Tool**: Wrangler v4.147.0
- **Compatibility Date**: 2026-09-07
- **Database**: D1 (Cloudflare's SQLite-compatible database)

### Key Features
- REST API endpoints for user auth, event management
- Haversine distance calculation for location-based filtering
- Telegram integration for event notifications
- Observability enabled (logs, traces)

---

## Project Structure

```
sngWorker/
├── src/
│   └── worker.js           # Main Worker script (232 lines)
├── wrangler.jsonc          # Wrangler configuration
├── package.json            # npm dependencies (wrangler ^4.147.0)
├── .gitignore              # Standard Node.js gitignore
├── .prettierrc             # Code formatting config
├── package-lock.json       # Locked dependencies
└── AGENTS.md               # Cloudflare Workers agent guidelines
```

---

## Database Schema (D1)

### Tables (inferred from queries)

**User table**
```sql
User (Id, nome, cognome, email, password, profile_pic)
```
`profile_pic` holds the R2 object key (`users/<Id>`), added 2026-12-18.

**Evento table (Events)**
```sql
Evento (id, name, lat, lon, desc, date, time, userId)
```

**Partecipanti table (Participants - Join table)**
```sql
Partecipanti (UserId, EventId)
```

**Bindings**: `DB` → D1 database `placesdb` (`91247615-60f3-49ae-b477-3b55a88b7d1b`); `PROFILE_PICS` → R2 bucket `swipengo-profile-pics` (profile pictures; requires R2 enabled on the account).

---

## API Endpoints

### User Endpoints

| Method | Endpoint | Request Body | Response |
|--------|----------|--------------|----------|
| GET | `/users` | — | All users array |
| POST | `/signup` | `{name, surname, password, email}` | `{userid, error}` |
| POST | `/login` | `{nome, password}` | `{userId}` or 404 |

### Event Endpoints

| Method | Endpoint | Request Body | Response |
|--------|----------|--------------|----------|
| GET | `/events` | — | All events array |
| POST | `/addevent` | `{name, lat, lon, userId}` | `{message}` / `{error}` |
| POST | `/placeexists` | `{lat, lon}` | `{exists, event, ...}` / `{exists, null}` |
| POST | `/getrecommended` | `{lat, lon, pos}` | `{places: [...], hasMore}` |
| POST | `/participate` | `{userId, eventId}` | `{response}` / `{error}` |

---

## Key Functions

### `getDistanceInKm(lat1, lon1, lat2, lon2)`
Haversine formula to calculate great-circle distance between two points on Earth.

### `sendTelegramMessage(message)`
**Hardcoded configuration:**
- Bot token: `8642017775:***` (redacted)
- Chat ID: `716727488` (filippo's Telegram ID)
- Sends notification when new event is created

---

## Endpoint Details

### `/users` (GET)
Returns all users from database:
```javascript
SELECT * FROM user
```

### `/signup` (POST)
Creates new user with validation:
```sql
INSERT INTO User (nome, cognome, password, email) VALUES (?,?,?,?)
```
Returns `{userid: last_row_id}` on success, 400 for missing fields, 500 for errors.

### `/login` (POST)
Authenticates user:
```sql
SELECT id FROM User WHERE nome = ? AND password = ?
```
Returns `{userId: row.Id}` on match, 404 if not found.

**⚠️ Security Issue**: Passwords stored in plaintext (no hashing).

### `/events` (GET)
Returns all events:
```sql
SELECT * FROM Evento
```

### `/addevent` (POST)
Creates new event and auto-registers user as participant:
```sql
INSERT INTO Evento (name, lat, lon) VALUES (?, ?, ?)
INSERT INTO Partecipanti (UserId, EventId) VALUES (?,?)
```
Sends Telegram notification after success.

### `/participate` (POST)
Adds user to event participants:
```sql
INSERT INTO Partecipanti (UserId, EventId) VALUES (?,?)
```

### `/placeexists` (POST)
Checks if event exists at coordinates, returns full event data including participants:
```sql
SELECT * FROM Evento WHERE lat = ? AND lon = ?
SELECT p.UserId AS id, u.nome AS name FROM Partecipanti p JOIN User u ON p.UserId = u.id WHERE p.EventId = ?
```

### `/getrecommended` (POST)
Returns paginated, distance-sorted events for swipe discovery:
- Parameters: `lat`, `lon`, `pos` (page index)
- Sorts by distance (nearest first, Haversine)
- Paginated results: 20 items per page
- Returns nearest 20 events for pos=0, next 20 for pos=1, etc.

---

## Wrangler Configuration

```jsonc
{
  "name": "sngworker",
  "main": "src/worker.js",
  "workers_dev": true,
  "preview_urls": false,
  "compatibility_date": "2026-09-07",
  "d1_databases": [
    {
      "binding": "DB",
      "database_id": "91247615-60f3-49ae-b477-3b55a88b7d1b"
    }
  ],
  "observability": {
    "enabled": true,
    "traces": { "enabled": false },
    "logs": { "enabled": true, "persist": true }
  }
}
```

---

## Development Commands

```bash
npm install                 # Install wrangler
npm run dev                 # Start local development server
npm run deploy              # Deploy to Cloudflare
npx wrangler types          # Generate TypeScript types
```

---

## Known Issues / Security Concerns

1. **Plaintext Passwords**: No hashing in `/signup` or `/login` - passwords stored as-is
2. **Missing Input Sanitization**: SQL injection possible (though parameterized queries used)
3. **No Rate Limiting**: No protection against brute force
4. **Hardcoded Telegram Token**: Token partially visible in AGENTS.md
5. **No JWT/Auth Tokens**: Mobile app stores credentials in SharedPreferences (see swipeNgo security issues)
6. **Float Latitude Comparison**: `/placeexists` uses exact `= ?` for lat/lon comparison (may fail for floating point precision)
7. **Typo in Response**: `/participate` has `messresponseage` typo in error field

---

## Local Development & Debugging

When running `npx wrangler dev`, the Local Explorer API is available at the dev server URL:
- `GET /cdn-cgi/local/explorer/api/local/workers` - List workers and bindings
- `GET /cdn-cgi/local/explorer/api/storage/kv/namespaces` - List KV namespaces
- `GET /cdn-cgi/local/explorer/api/d1/database` - List D1 databases
- `POST /cdn-cgi/local/explorer/api/local/observability/query` - Query traces/logs

---

## Mobile App Integration

The Android app connects to:
- **Production URL**: `https://sngworker.3mrys00.workers.dev/`
- **All API calls**: Via Retrofit with Gson parsing
- **Session storage**: SharedPreferences (`app_cache`)
- **API keys**: Google Maps/Places configured in AndroidManifest

---

*Generated from repository inspection on 2025-11-29*