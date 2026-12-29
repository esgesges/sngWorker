// Haversine distance in km
function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const toRad = x => (x * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Notify Telegram when new event is created (fire-and-forget)
async function notifyTelegram(name, userId) {
  try {
    await fetch('https://api.telegram.org/bot8642017775:***/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: 716727488, text: `${name} - ${userId}` })
    });
  } catch { /* ignore notification failures */ }
}

// --- Helpers ---
function badRequest(body) {
  return Response.json(body || { error: 'Missing required fields' }, { status: 400 });
}

// --- Endpoint handlers ---
async function getUsers(env) {
  const { results } = await env.DB.prepare('SELECT * FROM user').all();
  return Response.json(results);
}

async function signup(env, request) {
  const { name, surname, password, email } = await request.json();
  if (!name || !surname || !password || !email) {
    return Response.json({ userid: null, error: 'Missing required fields' }, { status: 400 });
  }
  try {
    const result = await env.DB
      .prepare('INSERT INTO User (nome, cognome, password, email) VALUES (?,?,?,?)')
      .bind(name, surname, password, email)
      .run();
    return Response.json({ userid: result.meta.last_row_id }, { status: 201 });
  } catch (err) {
    return Response.json({ userid: null, error: err.message }, { status: 500 });
  }
}

async function login(env, request) {
  const { nome, password } = await request.json();
  if (!nome || !password) return badRequest({ userid: null, error: 'Missing required fields' });
  try {
    // Return the full user row: the app's LoginResponse expects nome/cognome/email/userId
    const row = await env.DB
      .prepare('SELECT Id, nome, cognome, email FROM User WHERE nome = ? AND password = ?')
      .bind(nome, password).first();
    return row
      ? Response.json({ userId: row.Id, nome: row.nome, cognome: row.cognome, email: row.email }, { status: 200 })
      : Response.json({ userid: null }, { status: 404 });
  } catch (err) {
    return Response.json({ userid: null, error: err.message }, { status: 500 });
  }
}

async function getEvents(env) {
  const { results } = await env.DB.prepare('SELECT * FROM Evento').all();
  return Response.json(results);
}

async function addEvent(env, request) {
  const { name, lat, lon, userId } = await request.json();
  if (!name || lat == null || lon == null || userId == null) {
    return badRequest({ error: 'Missing required fields' });
  }
  try {
    const result = await env.DB
      .prepare('INSERT INTO Evento (name, lat, lon) VALUES (?, ?, ?)')
      .bind(name, lat, lon).run();

    await env.DB
      .prepare('INSERT INTO Partecipanti (UserId, EventId) VALUES (?,?)')
      .bind(userId, result.meta.last_row_id).run();

    notifyTelegram(name, userId); // non-blocking
    return Response.json({ message: 'Place added successfully' }, { status: 201 });
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}

async function participate(env, request) {
  const { userId, eventId } = await request.json();
  if (userId == null || eventId == null) {
    return badRequest({ error: 'Missing required fields' });
  }
  try {
    const result = await env.DB
      .prepare('INSERT INTO Partecipanti (UserId, EventId) VALUES (?,?)')
      .bind(userId, eventId).run();
    return Response.json({ response: 'Participate added successfully' }, { status: 201 });
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}

async function placeExists(env, request) {
  const { lat, lon } = await request.json();
  if (lat == null || lon == null) {
    return badRequest({ error: 'Missing required fields' });
  }
  try {
    const row = await env.DB
      .prepare('SELECT * FROM Evento WHERE lat = ? AND lon = ?')
      .bind(lat, lon).first();

    if (!row) {
      return Response.json({ exists: false, event: null }, { status: 200 });
    }

    const { results: participants } = await env.DB
      .prepare(
        'SELECT p.UserId AS id, u.nome AS name FROM Partecipanti p ' +
        'JOIN User u ON p.UserId = u.id WHERE p.EventId = ?'
      )
      .bind(row.id).all();

    return Response.json({
      exists: true,
      event: {
        id: row.id, name: row.name, desc: row.desc,
        date: row.date, time: row.time, lat: row.lat, lon: row.lon,
        participants: participants.map(p => ({ id: p.id, name: p.name || 'Unknown' }))
      }
    }, { status: 200 });
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}

async function getRecommended(env, request) {
  const { lat, lon, pos } = await request.json();
  if (lat == null || lon == null || pos == null) {
    return badRequest({ error: 'Missing required fields' });
  }

  const userLat = parseFloat(lat);
  const userLon = parseFloat(lon);
  const pageIndex = parseInt(pos, 10);
  const pageSize = 20;

  const { results: places } = await env.DB.prepare('SELECT * FROM Evento').all();
  if (!places || !places.length) {
    return Response.json({ places: [], hasMore: false }, { status: 200 });
  }

  // Calculate distances, sort nearest-first, paginate
  const sorted = places
    .map(p => ({ ...p, distance: Math.round(haversine(userLat, userLon, p.lat, p.lon) * 100) / 100 }))
    .sort((a, b) => a.distance - b.distance);

  const start = pageIndex * pageSize;
  return Response.json({ places: sorted.slice(start, start + pageSize) }, { status: 200 });
}

// --- Profile pictures (R2-backed) ---
const MAX_PIC_BYTES = 2 * 1024 * 1024;

async function uploadProfilePic(env, request) {
  let form;
  try { form = await request.formData(); }
  catch { return badRequest({ error: 'Expected multipart/form-data' }); }

  const userId = form.get('userId');
  const photo = form.get('photo');
  if (!userId || !(photo instanceof File)) {
    return badRequest({ error: 'Missing userId or photo' });
  }
  if (!photo.type || !photo.type.startsWith('image/')) {
    return Response.json({ error: 'Only image uploads allowed' }, { status: 400 });
  }
  if (photo.size > MAX_PIC_BYTES) {
    return Response.json({ error: 'Image too large (max 2MB)' }, { status: 400 });
  }
  try {
    const key = `users/${userId}`;
    await env.PROFILE_PICS.put(key, await photo.arrayBuffer(), {
      httpMetadata: { contentType: photo.type }
    });
    // Verified against live D1 (placesdb) 2026-12-18: table "User" (Id, nome, cognome, email, password, profile_pic)
    await env.DB
      .prepare('UPDATE "User" SET profile_pic = ? WHERE id = ?')
      .bind(key, userId).run();
    return Response.json({ response: 'Profile picture saved' }, { status: 200 });
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}

async function getProfilePic(env, userId) {
  const obj = await env.PROFILE_PICS.get(`users/${userId}`);
  if (!obj) return new Response('Not Found', { status: 404 });
  return new Response(obj.body, {
    headers: {
      'Content-Type': obj.httpMetadata?.contentType || 'image/jpeg',
      'Cache-Control': 'public, max-age=3600'
    }
  });
}

async function getUserInfo(env, request) {
  const { userId } = await request.json();
  if (userId == null) return badRequest({ error: 'Missing required fields' });
  try {
    const row = await env.DB
      .prepare('SELECT nome, cognome, email FROM User WHERE id = ?')
      .bind(userId).first();
    return row
      ? Response.json(row, { status: 200 })
      : Response.json({ error: 'User not found' }, { status: 404 });
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}

// --- Router ---
const routes = {
  'GET /users': getUsers,
  'POST /signup': signup,
  'POST /login': login,
  'POST /getuserinfo': getUserInfo,
  'GET /events': getEvents,
  'POST /addevent': addEvent,
  'POST /participate': participate,
  'POST /placeexists': placeExists,
  'POST /getrecommended': getRecommended,
  'POST /uploadprofilepic': uploadProfilePic,
};

const PIC_ROUTE = /^\/profilepic\/(\d+)$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    const handler = routes[route];
    if (handler) return handler(env, request);

    const picMatch = url.pathname.match(PIC_ROUTE);
    if (picMatch && request.method === 'GET') return getProfilePic(env, picMatch[1]);

    return new Response('Not Found', { status: 404 });
  }
};
