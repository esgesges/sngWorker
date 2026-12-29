
// src/worker.js
var DEFAULT_RADIUS_KM = 15;
var PLACE_PRECISION = 4;
var CLEANUP_AFTER_HOURS = 48;
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}
function coordKey(lat, lon) {
  return [lat.toFixed(PLACE_PRECISION), lon.toFixed(PLACE_PRECISION)];
}
function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const toRad = (d) => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
async function sendTelegramMessage(env, message) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) return;
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: 716727488, text: message })
    });
  } catch (e) {
    console.error("Telegram notification failed:", e.message);
  }
}
async function getOrCreatePlace(db, lat, lon) {
  const [latKey, lonKey] = coordKey(lat, lon);
  let row = await db.prepare("SELECT id, lat, lon FROM Place WHERE latKey = ? AND lonKey = ?").bind(latKey, lonKey).first();
  if (row) return row;
  const ins = await db.batch([
    db.prepare("INSERT INTO Place (lat, lon, latKey, lonKey) VALUES (?, ?, ?, ?)").bind(lat, lon, latKey, lonKey)
  ]);
  row = await db.prepare("SELECT id, lat, lon FROM Place WHERE latKey = ? AND lonKey = ?").bind(latKey, lonKey).first();
  return row;
}
async function isBlocked(db, userId, targetId) {
  const row = await db.prepare("SELECT 1 AS b FROM Blocked WHERE userId = ? AND blockedId = ?").bind(userId, targetId).first();
  return !!row;
}
var EVENT_SELECT = `
  SELECT e.id, e.name, e.desc, e.date, e.time, e.endDate, e.endTime,
         e.lat, e.lon, e.userId, e.mode, e.ageMin, e.ageMax, e.placeId,
         COALESCE((SELECT COUNT(*) FROM Partecipanti p
                   WHERE p.eventId = e.id AND p.status = 'joined'), 0) AS participants,
         datetime(e.date || ' ' || e.time) AS startAt,
         datetime(COALESCE(e.endDate || ' ' || e.endTime, e.date || ' ' || e.time)) AS endAt
  FROM Evento e`;
async function handleSignup(request, env) {
  const { name, surname, password, email, age } = await request.json();
  if (!name || !surname || !password || !email) {
    return json({ error: "missing required fields" }, 400);
  }
  try {
    const result = await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO User (nome, cognome, password, email, age) VALUES (?, ?, ?, ?, ?)"
      ).bind(name, surname, password, email, age ?? null)
    ]);
    const userId = result[0].meta.last_row_id;
    return json({ userid: userId }, 201);
  } catch (error) {
    if (String(error?.message || "").includes("UNIQUE")) {
      return json({ error: "email already registered" }, 409);
    }
    return json({ error: error?.message || "signup failed" }, 500);
  }
}
async function handleLogin(request, env) {
  const { nome, password } = await request.json();
  const user = await env.DB.prepare(
    "SELECT id, nome, cognome, email FROM User WHERE nome = ? AND password = ?"
  ).bind(nome, password).first();
  if (!user) return json({ userid: null, error: "invalid credentials" }, 401);
  return json({ userId: user.id, nome: user.nome, cognome: user.cognome, email: user.email }, 200);
}
async function handleGetUserInfo(request, env) {
  const { userId } = await request.json();
  if (!userId) return json({ error: "userId required" }, 400);
  const user = await env.DB.prepare(
    "SELECT id, nome, cognome, email, bio, age, profile_pic FROM User WHERE id = ?"
  ).bind(userId).first();
  if (!user) return json({ error: "user not found" }, 404);
  return json({
    userId: user.id,
    nome: user.nome,
    cognome: user.cognome,
    email: user.email,
    bio: user.bio ?? "",
    age: user.age ?? null,
    profile_pic: user.profile_pic ?? null
  });
}
async function handleAddEvent(request, env) {
  const body = await request.json();
  const { name, lat, lon, desc, date, time, endDate, endTime, userId, mode, ageMin, ageMax } = body;
  if (!name || lat == null || lon == null || !date || !time || !userId) {
    return json({ error: "name, lat, lon, date, time and userId are required" }, 400);
  }
  const creator = await env.DB.prepare("SELECT id FROM User WHERE id = ?").bind(userId).first();
  if (!creator) return json({ error: "unknown userId" }, 404);
  const place = await getOrCreatePlace(env.DB, Number(lat), Number(lon));
  const evMode = mode === "private" ? "private" : "open";
  const result = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO Evento (name, lat, lon, desc, date, time, endDate, endTime, userId, mode, ageMin, ageMax, placeId)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      name,
      lat,
      lon,
      desc ?? null,
      date,
      time,
      endDate ?? null,
      endTime ?? null,
      userId,
      evMode,
      ageMin ?? null,
      ageMax ?? null,
      place?.id ?? null
    )
  ]);
  const eventId = result[0].meta.last_row_id;
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO Partecipanti (userId, eventId, status) VALUES (?, ?, 'joined')"
    ).bind(userId, eventId)
  ]);
  await sendTelegramMessage(env, `New swipeNgo event: ${name} (${date ?? "?"} ${time ?? "?"})`);
  return json({ message: "event added", eventId, placeId: place?.id ?? null }, 201);
}
async function handleGetRecommended(request, env) {
  const { lat, lon, userId } = await request.json();
  if (lat == null || lon == null) return json({ error: "lat and lon required" }, 400);
  let userAge = null;
  if (userId) {
    const u = await env.DB.prepare("SELECT age FROM User WHERE id = ?").bind(userId).first();
    userAge = u?.age ?? null;
  }
  const { results } = await env.DB.prepare(`${EVENT_SELECT}`).all();
  const places = [];
  for (const e of results) {
    const d = haversineKm(lat, lon, e.lat, e.lon);
    if (d > DEFAULT_RADIUS_KM) continue;
    if (userAge != null) {
      if (e.ageMin != null && userAge < e.ageMin) continue;
      if (e.ageMax != null && userAge > e.ageMax) continue;
    }
    places.push({
      ...e,
      distanceKm: Math.round(d * 10) / 10
    });
  }
  places.sort((a, b) => a.distanceKm - b.distanceKm);
  return json({ places, hasMore: places.length > 50 }, 200);
}
async function handlePlaceEvents(request, env) {
  const { placeId, lat, lon } = await request.json();
  let place = null;
  if (placeId) {
    place = await env.DB.prepare("SELECT id, lat, lon FROM Place WHERE id = ?").bind(placeId).first();
  } else if (lat != null && lon != null) {
    const [latKey, lonKey] = coordKey(Number(lat), Number(lon));
    place = await env.DB.prepare("SELECT id, lat, lon FROM Place WHERE latKey = ? AND lonKey = ?").bind(latKey, lonKey).first();
  }
  if (!place) return json({ error: "place not found" }, 404);
  const { results } = await env.DB.prepare(
    `${EVENT_SELECT} WHERE e.placeId = ? ORDER BY participants DESC, startAt ASC`
  ).bind(place.id).all();
  return json({ place, events: results }, 200);
}
async function handlePlaceExists(request, env) {
  const { lat, lon } = await request.json();
  if (lat == null || lon == null) return json({ error: "lat and lon required" }, 400);
  const [latKey, lonKey] = coordKey(Number(lat), Number(lon));
  const place = await env.DB.prepare("SELECT id FROM Place WHERE latKey = ? AND lonKey = ?").bind(latKey, lonKey).first();
  if (!place) return json({ exists: false, event: null });
  const event = await env.DB.prepare(
    `${EVENT_SELECT} WHERE e.placeId = ? ORDER BY participants DESC LIMIT 1`
  ).bind(place.id).first();
  if (!event) return json({ exists: true, placeId: place.id, event: null });
  const { results: participants } = await env.DB.prepare(
    `SELECT p.userId AS id, u.nome AS name FROM Partecipanti p
     JOIN User u ON u.id = p.userId
     WHERE p.eventId = ? AND p.status = 'joined'`
  ).bind(event.id).all();
  return json({
    exists: true,
    placeId: place.id,
    event: { ...event, participants: participants.map((p) => ({ id: p.id, name: p.name || "Unknown" })) }
  });
}
async function handleParticipate(request, env) {
  const { userId, eventId } = await request.json();
  if (!userId || !eventId) return json({ error: "userId and eventId required" }, 400);
  const event = await env.DB.prepare("SELECT id, userId, mode FROM Evento WHERE id = ?").bind(eventId).first();
  if (!event) return json({ error: "event not found" }, 404);
  if (await isBlocked(env.DB, userId, event.userId)) {
    return json({ error: "blocked by event admin" }, 403);
  }
  const existing = await env.DB.prepare(
    "SELECT status FROM Partecipanti WHERE userId = ? AND eventId = ?"
  ).bind(userId, eventId).first();
  if (existing && existing.status === "joined") return json({ response: "already joined" });
  if (existing && existing.status === "pending") return json({ response: "request pending" });
  const status = event.mode === "private" ? "pending" : "joined";
  await env.DB.prepare(
    "INSERT INTO Partecipanti (userId, eventId, status) VALUES (?, ?, ?)"
  ).bind(userId, eventId, status).run();
  if (status === "pending") {
    const admin = await env.DB.prepare("SELECT nome FROM User WHERE id = ?").bind(event.userId).first();
    await sendTelegramMessage(env, `Private event join request (event ${eventId}) by user ${userId}${admin ? " \u2014 admin: " + admin.nome : ""}`);
  }
  return json({ response: status === "pending" ? "pending" : "joined" });
}
async function handleJoinRequests(request, env) {
  const { eventId, userId } = await request.json();
  const event = await env.DB.prepare("SELECT userId FROM Evento WHERE id = ?").bind(eventId).first();
  if (!event) return json({ error: "event not found" }, 404);
  if (event.userId !== userId) return json({ error: "not the event admin" }, 403);
  const { results } = await env.DB.prepare(
    `SELECT p.userId, p.status, u.nome, u.cognome, u.profile_pic
     FROM Partecipanti p JOIN User u ON u.id = p.userId
     WHERE p.eventId = ? AND p.status = 'pending'`
  ).bind(eventId).all();
  return json({ requests: results });
}
async function setJoinStatus(request, env, status) {
  const { eventId, userId, targetUserId } = await request.json();
  const event = await env.DB.prepare("SELECT userId FROM Evento WHERE id = ?").bind(eventId).first();
  if (!event) return json({ error: "event not found" }, 404);
  if (event.userId !== userId) return json({ error: "not the event admin" }, 403);
  if (!["joined", "rejected"].includes(status)) return json({ error: "bad status" }, 400);
  const r = await env.DB.prepare(
    "UPDATE Partecipanti SET status = ? WHERE eventId = ? AND userId = ? AND status = 'pending'"
  ).bind(status, eventId, targetUserId).run();
  if (!r.meta?.changes) return json({ error: "no pending request from that user" }, 404);
  return json({ response: `request ${status}` });
}
async function handleEditEvent(request, env) {
  const { eventId, userId, name, desc, date, time, endDate, endTime, mode, ageMin, ageMax } = await request.json();
  const event = await env.DB.prepare("SELECT userId FROM Evento WHERE id = ?").bind(eventId).first();
  if (!event) return json({ error: "event not found" }, 404);
  if (event.userId !== userId) return json({ error: "not the event admin" }, 403);
  await env.DB.prepare(
    `UPDATE Evento SET name = COALESCE(?, name), desc = COALESCE(?, desc),
       date = COALESCE(?, date), time = COALESCE(?, time),
       endDate = COALESCE(?, endDate), endTime = COALESCE(?, endTime),
       mode = COALESCE(?, mode), ageMin = COALESCE(?, ageMin), ageMax = COALESCE(?, ageMax)
     WHERE id = ?`
  ).bind(
    name ?? null,
    desc ?? null,
    date ?? null,
    time ?? null,
    endDate ?? null,
    endTime ?? null,
    mode ?? null,
    ageMin ?? null,
    ageMax ?? null,
    eventId
  ).run();
  return json({ message: "event updated" });
}
async function handleDeleteEvent(request, env) {
  const { eventId, userId } = await request.json();
  const event = await env.DB.prepare("SELECT userId FROM Evento WHERE id = ?").bind(eventId).first();
  if (!event) return json({ error: "event not found" }, 404);
  if (event.userId !== userId) return json({ error: "not the event admin" }, 403);
  await deleteEventCascade(eventId, env);
  return json({ message: "event deleted" });
}
async function deleteEventCascade(eventId, env) {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM Partecipanti WHERE eventId = ?").bind(eventId),
    env.DB.prepare("DELETE FROM ChatMessage WHERE eventId = ?").bind(eventId),
    env.DB.prepare("DELETE FROM Evento WHERE id = ?").bind(eventId),
    // place lifecycle (spec 3.3): drop the place when no events remain at it
    env.DB.prepare(
      `DELETE FROM Place WHERE id IN (
         SELECT p.id FROM Place p WHERE NOT EXISTS (SELECT 1 FROM Evento e WHERE e.placeId = p.id)
       )`
    )
  ]);
}
async function handleChatSend(request, env) {
  const { eventId, userId, text } = await request.json();
  if (!eventId || !userId || !text) return json({ error: "eventId, userId and text required" }, 400);
  const member = await env.DB.prepare(
    "SELECT status FROM Partecipanti WHERE eventId = ? AND userId = ?"
  ).bind(eventId, userId).first();
  if (!member || member.status !== "joined") return json({ error: "not a participant" }, 403);
  const other = await env.DB.prepare(
    "SELECT userId FROM Evento WHERE id = ?"
  ).bind(eventId).first();
  if (other && (await isBlocked(env.DB, userId, other.userId) || await isBlocked(env.DB, other.userId, userId))) {
    return json({ error: "blocked" }, 403);
  }
  const r = await env.DB.prepare(
    "INSERT INTO ChatMessage (eventId, userId, text) VALUES (?, ?, ?)"
  ).bind(eventId, userId, String(text).slice(0, 2e3)).run();
  return json({ id: r.meta.last_row_id }, 201);
}
async function handleChatPoll(request, env) {
  const url = new URL(request.url);
  const eventId = url.searchParams.get("eventId");
  const after = url.searchParams.get("after");
  if (!eventId) return json({ error: "eventId required" }, 400);
  const { results } = await env.DB.prepare(
    `SELECT m.id, m.userId, m.text, m.ts, u.nome, u.profile_pic
     FROM ChatMessage m JOIN User u ON u.id = m.userId
     WHERE m.eventId = ? AND m.id > COALESCE(?, 0) ORDER BY m.id ASC LIMIT 100`
  ).bind(Number(eventId), after ? Number(after) : 0).all();
  return json({ messages: results });
}
async function handleMatchContacts(request, env) {
  const { emails } = await request.json();
  if (!Array.isArray(emails) || !emails.length) return json({ error: "emails array required" }, 400);
  const limited = emails.slice(0, 500).map((e) => String(e).toLowerCase());
  const placeholders = limited.map(() => "?").join(",");
  const { results } = await env.DB.prepare(
    `SELECT id, nome, cognome, profile_pic FROM User WHERE LOWER(email) IN (${placeholders})`
  ).bind(...limited).all();
  return json({ matches: results });
}
async function handleReport(request, env) {
  const { reporterId, targetType, targetId, reason } = await request.json();
  if (!reporterId || !targetType || !targetId) {
    return json({ error: "reporterId, targetType and targetId required" }, 400);
  }
  if (!["user", "event"].includes(targetType)) return json({ error: "bad targetType" }, 400);
  const r = await env.DB.prepare(
    "INSERT INTO Report (reporterId, targetType, targetId, reason) VALUES (?, ?, ?, ?)"
  ).bind(reporterId, targetType, targetId, reason ?? null).run();
  await sendTelegramMessage(env, `New swipeNgo report: ${targetType} ${targetId} by user ${reporterId}${reason ? " \u2014 " + reason : ""}`);
  return json({ id: r.meta.last_row_id }, 201);
}
async function handleBlock(request, env) {
  const { userId, blockedId } = await request.json();
  if (!userId || !blockedId) return json({ error: "userId and blockedId required" }, 400);
  await env.DB.prepare(
    "INSERT OR IGNORE INTO Blocked (userId, blockedId) VALUES (?, ?)"
  ).bind(userId, blockedId).run();
  return json({ message: "blocked" });
}
async function handleUnblock(request, env) {
  const { userId, blockedId } = await request.json();
  await env.DB.prepare("DELETE FROM Blocked WHERE userId = ? AND blockedId = ?").bind(userId, blockedId).run();
  return json({ message: "unblocked" });
}
async function handleBlocked(request, env) {
  const url = new URL(request.url);
  const userId = url.searchParams.get("userId");
  if (!userId) return json({ error: "userId required" }, 400);
  const { results } = await env.DB.prepare(
    "SELECT blockedId FROM Blocked WHERE userId = ?"
  ).bind(Number(userId)).all();
  return json({ blocked: results.map((r) => r.blockedId) });
}
async function cleanupExpired(env) {
  const cutoff = `datetime('now', '-${CLEANUP_AFTER_HOURS} hours')`;
  const expired = await env.DB.prepare(
    `SELECT id FROM Evento
     WHERE datetime(COALESCE(endDate || ' ' || endTime, date || ' ' || time)) < ${cutoff}`
  ).all();
  for (const row of expired.results) {
    await deleteEventCascade(row.id, env);
  }
  return expired.results.length;
}
async function handleRoute(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  if (method === "GET" && path === "/") {
    return json({
      service: "sngworker",
      endpoints: [
        "GET /users",
        "POST /signup",
        "POST /login",
        "POST /getuserinfo",
        "POST /addevent",
        "POST /placeexists",
        "POST /getrecommended",
        "POST /placeevents",
        "POST /participate",
        "POST /joinrequests",
        "POST /approvejoin",
        "POST /rejectjoin",
        "POST /editevent",
        "POST /deleteevent",
        "POST /chatmessage",
        "GET /chatmessages",
        "POST /matchcontacts",
        "POST /report",
        "POST /block",
        "POST /unblock",
        "GET /blocked"
      ]
    });
  }
  if (method === "GET" && path === "/users") {
    const { results } = await env.DB.prepare(
      "SELECT id, nome, cognome, email, age, bio, profile_pic FROM User"
    ).all();
    return json(results);
  }
  if (method === "GET" && path === "/events") {
    const { results } = await env.DB.prepare(`${EVENT_SELECT} ORDER BY startAt ASC`).all();
    return json(results);
  }
  const routes = {
    "/signup": ["POST", handleSignup],
    "/login": ["POST", handleLogin],
    "/getuserinfo": ["POST", handleGetUserInfo],
    "/addevent": ["POST", handleAddEvent],
    "/getrecommended": ["POST", handleGetRecommended],
    "/placeexists": ["POST", handlePlaceExists],
    "/placeevents": ["POST", handlePlaceEvents],
    "/participate": ["POST", handleParticipate],
    "/joinrequests": ["POST", handleJoinRequests],
    "/approvejoin": ["POST", (r, env2) => setJoinStatus(r, env2, "joined")],
    "/rejectjoin": ["POST", (r, env2) => setJoinStatus(r, env2, "rejected")],
    "/editevent": ["POST", handleEditEvent],
    "/deleteevent": ["POST", handleDeleteEvent],
    "/chatmessage": ["POST", handleChatSend],
    "/matchcontacts": ["POST", handleMatchContacts],
    "/report": ["POST", handleReport],
    "/block": ["POST", handleBlock],
    "/unblock": ["POST", handleUnblock],
    "/blocked": ["GET", handleBlocked],
    "/chatmessages": ["GET", handleChatPoll]
  };
  const route = routes[path];
  if (!route) return json({ error: "not found" }, 404);
  const [allowed, handler] = route;
  if (method !== allowed) return json({ error: "method not allowed" }, 405);
  try {
    return await handler(request, env);
  } catch (error) {
    console.error("handler error", path, error);
    return json({ error: error?.message || "internal error" }, 500);
  }
}
var worker_default = {
  async fetch(request, env, ctx) {
    return handleRoute(request, env);
  },
  async scheduled(controller, env, ctx) {
    const n = await cleanupExpired(env);
    if (n) console.log(`cleanup: deleted ${n} expired events`);
  }
};
export {
  worker_default as default
};
