# sngWorker – backend di swipeNgo

Cloudflare Worker con D1 (`placesdb`), R2 (`swipengo-profile-pics`) e due Durable Objects:
`EventChat` (WebSocket della chat) e `Hasher` (PBKDF2: nel piano gratuito un Worker ha solo 10 ms di CPU).

## Comandi

```bash
npm test             # test end-to-end su un database locale usa e getta
npm run dev          # http://localhost:8787 (la prima volta: npx wrangler d1 migrations apply DB --local)
npm run migrate      # migrazioni sul database online
npm run deploy
```

Segreto: `npx wrangler secret put TELEGRAM_BOT_TOKEN`. Login Google: `GOOGLE_CLIENT_ID` in `wrangler.jsonc`.

**Fai sempre il push di ciò che pubblichi**: a dicembre 2026 il codice online non era su GitHub ed è stato recuperato
da Cloudflare (branch `recovered-live`).

## API

Tutto richiede `Authorization: Bearer <token>`, tranne `signup`, `login`, `googlelogin`.
Errori: `{ "error": "<codice>", "message": "<testo per l'utente>" }`. Date in millisecondi UTC.

| Endpoint | Corpo / parametri |
|---|---|
| `POST /signup` | name, surname, email, password, age, inviteCode? |
| `POST /login`, `POST /googlelogin` | email, password / idToken, age?, inviteCode? |
| `POST /logout`, `POST /deleteaccount`, `GET /me` | |
| `POST /updateprofile` | nome, cognome, bio, age |
| `POST /uploadprofilepic`, `GET /profilepic/:id` | multipart `photo`, JPEG fino a 2 MB |
| `POST /getuserinfo` | userId (profilo pubblico, senza email) |
| `POST /getrecommended` | lat, lon: eventi non finiti entro 15 km |
| `POST /placeevents` | placeId oppure lat, lon: ordinati per partecipanti |
| `GET /myevents`, `POST /event` | – / eventId |
| `POST /addevent`, `POST /editevent` | name, desc, address, lat, lon, googlePlaceId?, startAt, endAt, mode, ageMin?, ageMax? (+ eventId) |
| `POST /deleteevent`, `/participate`, `/leave`, `/joinrequests` | eventId |
| `POST /approvejoin`, `/rejectjoin` | eventId, userId |
| `POST /chatmessage` | eventId, text |
| `GET /chatmessages` | eventId, after? o before? |
| `GET /chatsocket` | eventId (WebSocket, sola ricezione; chiusura 4003 = rimosso) |
| `POST /matchcontacts` | emailHashes (SHA-256 delle email minuscole) |
| `POST /report` | targetType (user, event), targetId, reason |
| `POST /block`, `/unblock`, `GET /blocked` | userId |

## Regole

- Chi si blocca a vicenda non vede eventi, profili e messaggi dell'altro.
- Un evento fuori fascia d'età è invisibile, tranne a chi l'ha creato o già partecipa.
- Cron orario: elimina eventi, chat e luoghi 48 ore dopo la fine, sessioni scadute e converte le vecchie password in chiaro.
