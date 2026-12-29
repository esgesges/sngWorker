import { authenticate, getMe, googleLogin, login, logout, me, picUrl, signup, targetId, updateProfile, upgradeLegacyUsers } from './auth.js';
import { ApiError, RADIUS_KM, coord, coordKey, fail, haversineKm, id, json, telegram, text } from './lib.js';
export { EventChat, Hasher } from './objects.js';

const CLEANUP_AFTER_MS = 48 * 3600 * 1000;
const MAX_PIC_BYTES = 2 * 1024 * 1024;
const chat = (env, eventId) => env.EVENT_CHAT.get(env.EVENT_CHAT.idFromName(String(eventId)));

// --- Events ---

// ?1 = viewer. Events of people in a block relation with the viewer are invisible.
const NOT_BLOCKED = col => `NOT EXISTS (SELECT 1 FROM Blocked b
  WHERE (b.userId = ?1 AND b.blockedId = ${col}) OR (b.userId = ${col} AND b.blockedId = ?1))`;
const EVENT_SELECT = `
  SELECT e.*, u.nome AS adminName, pl.googlePlaceId,
    (SELECT COUNT(*) FROM Partecipanti p WHERE p.eventId = e.id AND p.status = 'joined') AS participants,
    (SELECT p.status FROM Partecipanti p WHERE p.eventId = e.id AND p.userId = ?1) AS myStatus
  FROM Evento e JOIN User u ON u.Id = e.userId JOIN Place pl ON pl.id = e.placeId
  WHERE ${NOT_BLOCKED('e.userId')}`;
// The creator and people already in keep seeing the event whatever their age.
const AGE_OK = `(e.userId = ?1 OR EXISTS (SELECT 1 FROM Partecipanti p WHERE p.eventId = e.id AND p.userId = ?1 AND p.status = 'joined')
  OR ((e.ageMin IS NULL OR e.ageMin <= ?2) AND (e.ageMax IS NULL OR e.ageMax >= ?2)))`;

async function findEvent(env, user, eventId) {
  const event = await env.DB.prepare(`${EVENT_SELECT} AND ${AGE_OK} AND e.id = ?3`)
    .bind(user.Id, user.age, id(eventId, 'eventId')).first();
  return event ?? fail(404, 'event_not_found', 'Questo evento non esiste più');
}
async function ownEvent(env, user, eventId) {
  const event = await findEvent(env, user, eventId);
  if (event.userId !== user.Id) fail(403, 'not_admin', "Solo chi ha creato l'evento può farlo");
  return event;
}
async function joinedEvent(env, user, eventId) {
  const event = await findEvent(env, user, eventId);
  if (event.myStatus !== 'joined') fail(403, 'not_participant', "Partecipa all'evento per accedere alla chat");
  return event;
}

function parseEvent(body) {
  const [lat, lon] = coord(body.lat, body.lon);
  const startAt = Number(body.startAt);
  const endAt = Number(body.endAt);
  if (!Number.isSafeInteger(startAt) || !Number.isSafeInteger(endAt)) fail(400, 'invalid_dates', "Scegli l'inizio e la fine");
  if (endAt <= startAt) fail(400, 'invalid_dates', "La fine deve essere dopo l'inizio");
  if (endAt <= Date.now()) fail(400, 'invalid_dates', "L'evento è già finito: scegli una data futura");
  if (endAt - startAt > 14 * 24 * 3600 * 1000) fail(400, 'invalid_dates', 'Un evento può durare al massimo 14 giorni');
  if (startAt > Date.now() + 366 * 24 * 3600 * 1000) fail(400, 'invalid_dates', 'La data è troppo lontana');
  const age = v => {
    if (v == null) return null;
    if (!Number.isInteger(v) || v < 1 || v > 120) fail(400, 'invalid_age_range', "Fascia d'età non valida");
    return v;
  };
  const ageMin = age(body.ageMin);
  const ageMax = age(body.ageMax);
  if (ageMin != null && ageMax != null && ageMin > ageMax) fail(400, 'invalid_age_range', "Fascia d'età non valida");
  return {
    name: text(body.name, 'titolo', { max: 80 }), desc: text(body.desc, 'descrizione', { max: 1000, min: 0 }),
    address: text(body.address, 'indirizzo', { max: 300 }), lat, lon, startAt, endAt,
    mode: body.mode === 'private' ? 'private' : 'open', ageMin, ageMax,
    googlePlaceId: typeof body.googlePlaceId === 'string' ? body.googlePlaceId.slice(0, 300) || null : null,
  };
}

async function getOrCreatePlace(env, e) {
  const [latKey, lonKey] = coordKey(e.lat, e.lon);
  const place = await env.DB.prepare(
    `INSERT INTO Place (lat, lon, latKey, lonKey, googlePlaceId) VALUES (?,?,?,?,?)
     ON CONFLICT (latKey, lonKey) DO UPDATE SET googlePlaceId = COALESCE(googlePlaceId, excluded.googlePlaceId) RETURNING id`
  ).bind(e.lat, e.lon, latKey, lonKey, e.googlePlaceId).first();
  return place.id;
}
const dropEmptyPlaces = env =>
  env.DB.prepare('DELETE FROM Place WHERE NOT EXISTS (SELECT 1 FROM Evento e WHERE e.placeId = Place.id)');

async function addEvent({ env, ctx, user, body }) {
  const e = parseEvent(body);
  const placeId = await getOrCreatePlace(env, e);
  const [inserted] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO Evento (name, desc, address, lat, lon, startAt, endAt, mode, ageMin, ageMax, userId, placeId)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(e.name, e.desc, e.address, e.lat, e.lon, e.startAt, e.endAt, e.mode, e.ageMin, e.ageMax, user.Id, placeId),
    env.DB.prepare("INSERT INTO Partecipanti (userId, eventId, status) VALUES (?, last_insert_rowid(), 'joined')").bind(user.Id),
  ]);
  ctx.waitUntil(telegram(env, `Nuovo evento swipeNgo: ${e.name} (${new Date(e.startAt).toISOString()})`));
  return json({ eventId: inserted.meta.last_row_id }, 201);
}

async function editEvent({ env, user, body }) {
  const old = await ownEvent(env, user, body.eventId);
  const e = parseEvent(body);
  const placeId = await getOrCreatePlace(env, e);
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE Evento SET name=?, desc=?, address=?, lat=?, lon=?, startAt=?, endAt=?, mode=?, ageMin=?, ageMax=?, placeId=? WHERE id=?`
    ).bind(e.name, e.desc, e.address, e.lat, e.lon, e.startAt, e.endAt, e.mode, e.ageMin, e.ageMax, placeId, old.id),
    dropEmptyPlaces(env),
  ]);
  return json({ eventId: old.id });
}

async function destroyEvents(env, eventIds) {
  for (const eventId of eventIds) {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM Partecipanti WHERE eventId = ?').bind(eventId),
      env.DB.prepare('DELETE FROM ChatMessage WHERE eventId = ?').bind(eventId),
      env.DB.prepare('DELETE FROM Evento WHERE id = ?').bind(eventId),
    ]);
    await chat(env, eventId).kick(null);
  }
  if (eventIds.length) await dropEmptyPlaces(env).run();
}

async function deleteEvent({ env, user, body }) {
  await destroyEvents(env, [(await ownEvent(env, user, body.eventId)).id]);
  return json({ ok: true });
}

async function getEvent({ env, user, body }) {
  const event = await findEvent(env, user, body.eventId);
  const { results } = await env.DB.prepare(
    `SELECT u.Id, u.nome, u.cognome, u.profile_pic FROM Partecipanti p JOIN User u ON u.Id = p.userId
     WHERE p.eventId = ?2 AND p.status = 'joined' AND ${NOT_BLOCKED('u.Id')} ORDER BY p.Id`
  ).bind(user.Id, event.id).all();
  const pending = event.userId !== user.Id ? 0 :
    await env.DB.prepare("SELECT COUNT(*) AS n FROM Partecipanti WHERE eventId = ? AND status = 'pending'").bind(event.id).first('n');
  return json({ event, participants: results.map(person), pendingRequests: pending });
}
const person = u => ({ id: u.Id, nome: u.nome ?? '', cognome: u.cognome ?? '', pic: picUrl(u) });

async function recommended({ env, user, body }) {
  const [lat, lon] = coord(body.lat, body.lon);
  const dLat = RADIUS_KM / 110.5;
  const dLon = RADIUS_KM / (111.3 * Math.max(Math.cos((lat * Math.PI) / 180), 0.01));
  const { results } = await env.DB.prepare(
    `${EVENT_SELECT} AND ${AGE_OK} AND e.endAt > ?3 AND e.lat BETWEEN ?4 AND ?5 AND e.lon BETWEEN ?6 AND ?7`
  ).bind(user.Id, user.age, Date.now(), lat - dLat, lat + dLat, lon - dLon, lon + dLon).all();
  const places = results
    .map(e => ({ ...e, distanceKm: haversineKm(lat, lon, e.lat, e.lon) }))
    .filter(e => e.distanceKm <= RADIUS_KM)
    .sort((a, b) => a.distanceKm - b.distanceKm || a.startAt - b.startAt)
    .slice(0, 200)
    .map(e => ({ ...e, distanceKm: Math.round(e.distanceKm * 10) / 10 }));
  return json({ places });
}

async function placeEvents({ env, user, body }) {
  const [latKey, lonKey] = body.placeId == null ? coordKey(...coord(body.lat, body.lon)) : [null, null];
  const { results } = await env.DB.prepare(
    `${EVENT_SELECT} AND ${AGE_OK} AND e.endAt > ?3 AND (pl.id = ?4 OR (pl.latKey = ?5 AND pl.lonKey = ?6))
     ORDER BY participants DESC, e.startAt`
  ).bind(user.Id, user.age, Date.now(), body.placeId == null ? null : id(body.placeId, 'placeId'), latKey, lonKey).all();
  return json({ events: results });
}

async function myEvents({ env, user }) {
  const { results } = await env.DB.prepare(
    `${EVENT_SELECT} AND EXISTS (SELECT 1 FROM Partecipanti p WHERE p.eventId = e.id AND p.userId = ?1 AND p.status <> 'rejected')
     ORDER BY e.startAt`
  ).bind(user.Id).all();
  return json({ events: results });
}

// --- Participation ---

async function participate({ env, ctx, user, body }) {
  const event = await findEvent(env, user, body.eventId);
  if (event.endAt <= Date.now()) fail(410, 'event_ended', 'Questo evento è terminato');
  if (event.myStatus === 'rejected') fail(403, 'rejected', 'La tua richiesta è stata rifiutata');
  if (event.myStatus) return json({ status: event.myStatus });
  const status = event.mode === 'private' ? 'pending' : 'joined';
  await env.DB.prepare('INSERT INTO Partecipanti (userId, eventId, status) VALUES (?,?,?) ON CONFLICT (eventId, userId) DO NOTHING')
    .bind(user.Id, event.id, status).run();
  if (status === 'pending') ctx.waitUntil(telegram(env, `Richiesta di partecipazione all'evento ${event.id}`));
  return json({ status });
}

async function removeParticipant(env, eventId, userId) {
  await env.DB.prepare("DELETE FROM Partecipanti WHERE eventId = ? AND userId = ? AND status <> 'rejected'").bind(eventId, userId).run();
  await chat(env, eventId).kick(userId);
}

async function leave({ env, user, body }) {
  const eventId = id(body.eventId, 'eventId');
  const event = await env.DB.prepare('SELECT userId FROM Evento WHERE id = ?').bind(eventId).first();
  if (event?.userId === user.Id) fail(409, 'admin_cannot_leave', "Hai creato tu l'evento: puoi eliminarlo");
  await removeParticipant(env, eventId, user.Id);
  return json({ ok: true });
}

async function joinRequests({ env, user, body }) {
  const event = await ownEvent(env, user, body.eventId);
  const { results } = await env.DB.prepare(
    `SELECT u.Id, u.nome, u.cognome, u.profile_pic FROM Partecipanti p JOIN User u ON u.Id = p.userId
     WHERE p.eventId = ? AND p.status = 'pending' ORDER BY p.Id`
  ).bind(event.id).all();
  return json({ requests: results.map(person) });
}

const answerRequest = status => async ({ env, user, body }) => {
  const event = await ownEvent(env, user, body.eventId);
  const r = await env.DB.prepare("UPDATE Partecipanti SET status = ? WHERE eventId = ? AND userId = ? AND status = 'pending'")
    .bind(status, event.id, targetId(body)).run();
  if (!r.meta.changes) fail(404, 'request_not_found', 'Richiesta non più disponibile');
  return json({ ok: true });
};

// --- Chat ---

async function sendMessage({ env, user, body }) {
  const event = await joinedEvent(env, user, body.eventId);
  const message = { eventId: event.id, userId: user.Id, nome: user.nome, pic: picUrl(user), text: text(body.text, 'messaggio', { max: 2000 }), ts: Date.now() };
  const r = await env.DB.prepare('INSERT INTO ChatMessage (eventId, userId, text, ts) VALUES (?,?,?,?)')
    .bind(event.id, user.Id, message.text, message.ts).run();
  message.id = r.meta.last_row_id;
  const { results } = await env.DB.prepare('SELECT userId, blockedId FROM Blocked WHERE userId = ?1 OR blockedId = ?1').bind(user.Id).all();
  await chat(env, event.id).broadcast(message, results.map(b => (b.userId === user.Id ? b.blockedId : b.userId)));
  return json(message, 201);
}

// ?after=<id>: newer messages, oldest first. ?before=<id> or nothing: the latest page.
async function getMessages({ env, user, url }) {
  const event = await joinedEvent(env, user, url.searchParams.get('eventId'));
  const after = url.searchParams.get('after');
  const before = url.searchParams.get('before');
  const { results } = await env.DB.prepare(
    `SELECT m.id, m.eventId, m.userId, m.text, m.ts, u.nome, u.profile_pic FROM ChatMessage m JOIN User u ON u.Id = m.userId
     WHERE m.eventId = ?2 AND m.id > ?3 AND m.id < ?4 AND ${NOT_BLOCKED('m.userId')}
     ORDER BY m.id ${after ? 'ASC' : 'DESC'} LIMIT 100`
  ).bind(user.Id, event.id, after ? id(after, 'after') : 0, before ? id(before, 'before') : Number.MAX_SAFE_INTEGER).all();
  if (!after) results.reverse();
  return json({
    messages: results.map(({ profile_pic, ...m }) => ({ ...m, pic: picUrl({ id: m.userId, profile_pic }) })),
    hasMore: results.length === 100,
  });
}

async function chatSocket({ env, user, url, request }) {
  if (request.headers.get('Upgrade') !== 'websocket') fail(426, 'upgrade_required', 'WebSocket richiesto');
  const event = await joinedEvent(env, user, url.searchParams.get('eventId'));
  return chat(env, event.id).fetch('https://chat/', { headers: { Upgrade: 'websocket', 'x-user-id': String(user.Id) } });
}

// --- People ---

async function userInfo({ env, user, body }) {
  const u = await env.DB.prepare(`SELECT * FROM User u WHERE u.Id = ?2 AND ${NOT_BLOCKED('u.Id')}`).bind(user.Id, targetId(body)).first();
  if (!u) fail(404, 'user_not_found', 'Profilo non disponibile');
  return json({ ...person(u), bio: u.bio ?? '', age: u.age });
}

async function uploadPic({ env, user, request }) {
  if (Number(request.headers.get('Content-Length')) > MAX_PIC_BYTES + 10000) fail(413, 'too_large', 'Immagine troppo grande (max 2 MB)');
  const photo = (await request.formData().catch(() => null))?.get('photo');
  if (!photo || typeof photo === 'string') fail(400, 'invalid_photo', 'Immagine mancante');
  if (photo.size > MAX_PIC_BYTES) fail(413, 'too_large', 'Immagine troppo grande (max 2 MB)');
  const bytes = await photo.arrayBuffer();
  const h = new Uint8Array(bytes);
  // Only what the app sends; checked on the content because the declared type is up to the client.
  if (!(h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff)) fail(415, 'invalid_photo', 'Formato immagine non supportato');
  const key = `users/${user.Id}/${Date.now()}`;
  await env.PROFILE_PICS.put(key, bytes, { httpMetadata: { contentType: 'image/jpeg' } });
  await env.DB.prepare('UPDATE User SET profile_pic = ? WHERE Id = ?').bind(key, user.Id).run();
  if (user.profile_pic) await env.PROFILE_PICS.delete(user.profile_pic);
  return json(me({ ...user, profile_pic: key }));
}

async function getPic({ env, user, url }) {
  const u = await env.DB.prepare(`SELECT profile_pic FROM User u WHERE u.Id = ?2 AND ${NOT_BLOCKED('u.Id')}`)
    .bind(user.Id, id(url.pathname.split('/')[2])).first();
  const object = u?.profile_pic && await env.PROFILE_PICS.get(u.profile_pic);
  if (!object) fail(404, 'no_photo', 'Nessuna foto');
  return new Response(object.body, {
    headers: { 'Content-Type': 'image/jpeg', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=604800' },
  });
}

// Address books stay on the phone: the app only sends SHA-256 of lowercase emails.
async function matchContacts({ env, user, body }) {
  const hashes = [...new Set(Array.isArray(body.emailHashes) ? body.emailHashes : [])].filter(h => /^[0-9a-f]{64}$/.test(h)).slice(0, 1000);
  if (!hashes.length) return json({ matches: [] });
  const { results } = await env.DB.prepare(
    `SELECT Id, nome, cognome, profile_pic FROM User u
     WHERE emailHash IN (SELECT value FROM json_each(?2)) AND u.Id <> ?1 AND ${NOT_BLOCKED('u.Id')} ORDER BY nome`
  ).bind(user.Id, JSON.stringify(hashes)).all();
  return json({ matches: results.map(person) });
}

// --- Moderation ---

async function report({ env, ctx, user, body }) {
  const type = body.targetType;
  if (type !== 'user' && type !== 'event') fail(400, 'invalid_target', 'Segnalazione non valida');
  const target = id(body.targetId, 'targetId');
  const reason = text(body.reason, 'motivo', { max: 500 });
  await env.DB.prepare('INSERT INTO Report (reporterId, targetType, targetId, reason, ts) VALUES (?,?,?,?,?)')
    .bind(user.Id, type, target, reason, Date.now()).run();
  ctx.waitUntil(telegram(env, `Segnalazione swipeNgo: ${type === 'user' ? 'utente' : 'evento'} ${target}, motivo: ${reason}`));
  return json({ ok: true }, 201);
}

async function block({ env, user, body }) {
  const target = targetId(body);
  if (target === user.Id) fail(400, 'invalid_target', 'Non puoi bloccare te stesso');
  await env.DB.prepare('INSERT OR IGNORE INTO Blocked (userId, blockedId) VALUES (?,?)').bind(user.Id, target).run();
  // Each one leaves the events organised by the other
  const { results } = await env.DB.prepare(
    `SELECT p.eventId, p.userId FROM Partecipanti p JOIN Evento e ON e.id = p.eventId
     WHERE (e.userId = ?1 AND p.userId = ?2) OR (e.userId = ?2 AND p.userId = ?1)`
  ).bind(user.Id, target).all();
  for (const p of results) await removeParticipant(env, p.eventId, p.userId);
  return json({ ok: true });
}
async function unblock({ env, user, body }) {
  await env.DB.prepare('DELETE FROM Blocked WHERE userId = ? AND blockedId = ?').bind(user.Id, targetId(body)).run();
  return json({ ok: true });
}
async function blocked({ env, user }) {
  const { results } = await env.DB.prepare(
    'SELECT u.Id, u.nome, u.cognome, NULL AS profile_pic FROM Blocked b JOIN User u ON u.Id = b.blockedId WHERE b.userId = ? ORDER BY u.nome'
  ).bind(user.Id).all();
  return json({ blocked: results.map(person) });
}

async function deleteAccount({ env, user }) {
  const { results } = await env.DB.prepare('SELECT id FROM Evento WHERE userId = ?').bind(user.Id).all();
  await destroyEvents(env, results.map(e => e.id));
  const joined = await env.DB.prepare("SELECT eventId FROM Partecipanti WHERE userId = ? AND status = 'joined'").bind(user.Id).all();
  await env.DB.batch([
    'DELETE FROM Partecipanti WHERE userId = ?1', 'DELETE FROM ChatMessage WHERE userId = ?1',
    'DELETE FROM Blocked WHERE userId = ?1 OR blockedId = ?1', 'UPDATE User SET invitedBy = NULL WHERE invitedBy = ?1',
    'DELETE FROM Session WHERE userId = ?1', 'DELETE FROM User WHERE Id = ?1',
  ].map(sql => env.DB.prepare(sql).bind(user.Id)));
  for (const p of joined.results) await chat(env, p.eventId).kick(user.Id);
  if (user.profile_pic) await env.PROFILE_PICS.delete(user.profile_pic);
  return json({ ok: true });
}

// --- Routing ---

const PUBLIC = { 'POST /signup': signup, 'POST /login': login, 'POST /googlelogin': googleLogin };
const ROUTES = {
  'GET /me': getMe, 'POST /updateprofile': updateProfile, 'POST /logout': logout, 'POST /deleteaccount': deleteAccount,
  'POST /uploadprofilepic': uploadPic, 'POST /getuserinfo': userInfo, 'POST /matchcontacts': matchContacts,
  'POST /getrecommended': recommended, 'POST /placeevents': placeEvents, 'GET /myevents': myEvents, 'POST /event': getEvent,
  'POST /addevent': addEvent, 'POST /editevent': editEvent, 'POST /deleteevent': deleteEvent,
  'POST /participate': participate, 'POST /leave': leave,
  'POST /joinrequests': joinRequests, 'POST /approvejoin': answerRequest('joined'), 'POST /rejectjoin': answerRequest('rejected'),
  'POST /chatmessage': sendMessage, 'GET /chatmessages': getMessages, 'GET /chatsocket': chatSocket,
  'POST /report': report, 'POST /block': block, 'POST /unblock': unblock, 'GET /blocked': blocked,
};

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const key = `${request.method} ${url.pathname}`;
  if (key === 'GET /') return json({ service: 'sngworker', ok: true });
  const handler = PUBLIC[key] ?? ROUTES[key] ?? (/^GET \/profilepic\/\d+$/.test(key) ? getPic : null);
  if (!handler) fail(404, 'not_found', 'Not found');

  const c = { request, env, ctx, url, body: {} };
  const tooMany = () => fail(429, 'rate_limited', 'Troppi tentativi, riprova tra un minuto');
  if (key in PUBLIC) {
    const ip = request.headers.get('CF-Connecting-IP') ?? 'local';
    if (!(await env.AUTH_LIMIT.limit({ key: ip })).success) tooMany();
  } else {
    c.user = await authenticate(request, env);
    if (request.method === 'POST' && !(await env.WRITE_LIMIT.limit({ key: String(c.user.Id) })).success) tooMany();
  }
  if (request.method === 'POST' && handler !== uploadPic) {
    const body = await request.json().catch(() => ({}));
    c.body = body && typeof body === 'object' ? body : {};
  }
  return handler(c);
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (e) {
      if (e instanceof ApiError) return json({ error: e.code, message: e.message }, e.status);
      console.error('unhandled', new URL(request.url).pathname, e);
      return json({ error: 'internal', message: 'Errore del server, riprova' }, 500);
    }
  },
  async scheduled(controller, env) {
    const { results } = await env.DB.prepare('SELECT id FROM Evento WHERE endAt < ? LIMIT 100').bind(Date.now() - CLEANUP_AFTER_MS).all();
    await destroyEvents(env, results.map(e => e.id));
    await env.DB.prepare('DELETE FROM Session WHERE expiresAt < ?').bind(Date.now()).run();
    await upgradeLegacyUsers(env);
  },
};
