// End-to-end tests against a local Worker with a throwaway database. Run: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
const W = 'node_modules/.bin/wrangler';
const dir = mkdtempSync(join(tmpdir(), 'sng-'));
const HOUR = 3600e3;
const sql = q => JSON.parse(execFileSync(W, ['d1', 'execute', 'DB', '--local', '--persist-to', dir, '--json', '--command', q], { encoding: 'utf8' }))[0].results;
let server;
const u = {};

async function call(method, path, body, who) {
  const r = await fetch(BASE + path, {
    method, body: body && JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...(who && { Authorization: `Bearer ${who.token}` }) },
  });
  const data = await r.json();
  return { status: r.status, ...data };
}
const post = (path, body, who) => call('POST', path, body, who);
const get = (path, who) => call('GET', path, undefined, who);
const VERONA = { lat: 45.4384, lon: 10.9916 };
const event = extra => ({ name: 'Spritz', desc: 'In piazza', address: 'Piazza Bra 1, Verona', ...VERONA, startAt: Date.now() + HOUR, endAt: Date.now() + 3 * HOUR, mode: 'open', ...extra });
const create = async (who, extra) => {
  const r = await post('/addevent', event(extra), who);
  assert.equal(r.status, 201, JSON.stringify(r));
  return r.eventId;
};
const feed = async who => (await post('/getrecommended', VERONA, who)).places.map(e => e.id);

before(async () => {
  sql("CREATE TABLE User (Id INTEGER PRIMARY KEY AUTOINCREMENT, nome TEXT, cognome TEXT, email TEXT UNIQUE, password TEXT NOT NULL, profile_pic TEXT, age INTEGER, bio TEXT)");
  sql("INSERT INTO User (nome, cognome, email, password) VALUES ('Vecchio','Uno','Old1@Test.it','plain-one'),('Vecchio','Due','old2@test.it','plain-two')");
  execFileSync(W, ['d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', dir], { stdio: 'pipe' });
  server = spawn(W, ['dev', '--local', '--port', PORT, '--persist-to', dir, '--test-scheduled', '--var', 'TELEGRAM_BOT_TOKEN:'], { stdio: 'pipe' });
  let log = '';
  server.stdout.on('data', d => (log += d));
  server.stderr.on('data', d => (log += d));
  for (let i = 0; ; i++) {
    if (await fetch(BASE).then(r => r.ok, () => false)) break;
    if (i > 100) throw new Error(log);
    await new Promise(r => setTimeout(r, 200));
  }
  for (const [name, age] of [['anna', 22], ['bruno', 25], ['carla', 40]]) {
    const r = await post('/signup', { name, surname: 'Test', email: `${name}@test.it`, password: 'password1', age, inviteCode: u.anna?.user.inviteCode });
    assert.equal(r.status, 201, JSON.stringify(r));
    u[name] = r;
  }
});
after(() => {
  server?.kill();
  rmSync(dir, { recursive: true, force: true });
});

test('signup and login rules', async () => {
  assert.equal((await post('/signup', { name: 'x', surname: 'y', email: 'ANNA@test.it', password: 'password1', age: 20 })).error, 'email_taken');
  assert.equal((await post('/signup', { name: 'x', surname: 'y', email: 'kid@test.it', password: 'password1', age: 12 })).error, 'too_young');
  assert.equal((await post('/login', { email: 'anna@test.it', password: 'wrong-one' })).status, 401);
  assert.equal((await post('/login', { email: 'anna@test.it', password: 'password1' })).status, 200);
  assert.equal((await post('/googlelogin', { idToken: 'x' })).error, 'google_disabled');
});

test('no plaintext password survives', async () => {
  assert.equal((await post('/login', { email: 'old1@test.it', password: 'plain-one' })).status, 200);
  assert.equal((await fetch(`${BASE}/__scheduled?cron=*`)).status, 200);
  const rows = sql('SELECT password, emailHash FROM User');
  assert.ok(rows.every(r => r.password.startsWith('pbkdf2$') && r.emailHash.length === 64));
  assert.equal(sql('SELECT invitedBy FROM User WHERE email = \'bruno@test.it\'')[0].invitedBy, u.anna.user.id);
});

test('every other route needs a session', async () => {
  for (const p of ['/addevent', '/participate', '/chatmessage', '/getuserinfo', '/deleteaccount']) assert.equal((await post(p, {})).status, 401, p);
  for (const p of ['/me', '/myevents', '/profilepic/1', '/chatmessages?eventId=1']) assert.equal((await get(p)).status, 401, p);
  assert.equal((await get('/users')).status, 404);
  assert.equal((await get('/events')).status, 404);
});

test('event fields, validation, radius, age and place reuse', async () => {
  const a = await create(u.anna, { ageMin: 20, ageMax: 30, mode: 'private', googlePlaceId: 'gp1' });
  const b = await create(u.anna, { lat: VERONA.lat + 0.000001 });
  const far = await create(u.anna, { lat: 45.0 });
  const { event: e } = await post('/event', { eventId: a }, u.anna);
  assert.deepEqual([e.name, e.desc, e.mode, e.ageMin, e.ageMax, e.participants, e.myStatus, e.googlePlaceId], ['Spritz', 'In piazza', 'private', 20, 30, 1, 'joined', 'gp1']);
  assert.equal(e.placeId, (await post('/event', { eventId: b }, u.anna)).event.placeId);
  const bruno = await feed(u.bruno);
  assert.ok(bruno.includes(a) && bruno.includes(b) && !bruno.includes(far));
  assert.ok(!(await feed(u.carla)).includes(a));
  assert.equal((await post('/participate', { eventId: a }, u.carla)).status, 404);
  assert.equal((await post('/addevent', event({ endAt: Date.now() - 1, startAt: Date.now() - HOUR }), u.anna)).error, 'invalid_dates');
  assert.equal((await post('/addevent', event({ ageMin: 30, ageMax: 20 }), u.anna)).error, 'invalid_age_range');
  await post('/participate', { eventId: b }, u.bruno);
  assert.deepEqual((await post('/placeevents', VERONA, u.bruno)).events.map(x => x.id), [b, a]);
  assert.equal((await post('/editevent', { eventId: a, ...event({ name: 'Nuovo' }) }, u.bruno)).status, 403);
  assert.equal((await post('/editevent', { eventId: a, ...event({ name: 'Nuovo' }) }, u.anna)).status, 200);
  const edited = (await post('/event', { eventId: a }, u.carla)).event;
  assert.deepEqual([edited.name, edited.ageMin], ['Nuovo', null]);
});

test('private events need approval', async () => {
  const e = await create(u.anna, { mode: 'private' });
  assert.equal((await post('/participate', { eventId: e }, u.bruno), await post('/event', { eventId: e }, u.bruno)).event.myStatus, 'pending');
  assert.equal((await post('/chatmessage', { eventId: e, text: 'ciao' }, u.bruno)).status, 403);
  assert.equal((await post('/joinrequests', { eventId: e }, u.bruno)).status, 403);
  assert.equal((await post('/joinrequests', { eventId: e }, u.anna)).requests[0].id, u.bruno.user.id);
  assert.equal((await post('/approvejoin', { eventId: e, userId: u.bruno.user.id }, u.anna)).status, 200);
  await post('/participate', { eventId: e }, u.carla);
  await post('/rejectjoin', { eventId: e, userId: u.carla.user.id }, u.anna);
  assert.equal((await post('/participate', { eventId: e }, u.carla)).error, 'rejected');
  assert.deepEqual((await post('/event', { eventId: e }, u.anna)).participants.map(p => p.nome), ['anna', 'bruno']);
  assert.equal((await post('/leave', { eventId: e }, u.anna)).error, 'admin_cannot_leave');
});

test('chat is delivered live, and blocking cuts it', async () => {
  const e = await create(u.anna);
  await post('/participate', { eventId: e }, u.bruno);
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/chatsocket?eventId=${e}`, { headers: { Authorization: `Bearer ${u.bruno.token}` } });
  await new Promise((ok, ko) => { ws.onopen = ok; ws.onerror = () => ko(new Error('ws refused')); });
  const received = new Promise(r => (ws.onmessage = m => r(JSON.parse(m.data))));
  const sent = await post('/chatmessage', { eventId: e, text: 'Arrivo!' }, u.anna);
  assert.equal(sent.status, 201);
  assert.equal((await received).text, 'Arrivo!');
  const history = await get(`/chatmessages?eventId=${e}`, u.bruno);
  assert.deepEqual(history.messages.map(m => m.text), ['Arrivo!']);
  assert.equal((await get(`/chatmessages?eventId=${e}&after=${sent.id}`, u.bruno)).messages.length, 0);

  await post('/block', { userId: u.bruno.user.id }, u.anna);
  // CLOSING is enough: the local server takes 10 s to drop the TCP connection
  for (let i = 0; ws.readyState === WebSocket.OPEN && i < 100; i++) await new Promise(r => setTimeout(r, 20));
  assert.notEqual(ws.readyState, WebSocket.OPEN);
  assert.ok(!(await feed(u.bruno)).includes(e));
  assert.equal((await post('/getuserinfo', { userId: u.anna.user.id }, u.bruno)).status, 404);
  assert.equal((await get('/blocked', u.anna)).blocked[0].nome, 'bruno');
  await post('/unblock', { userId: u.bruno.user.id }, u.anna);
  assert.ok((await feed(u.bruno)).includes(e));
});

test('profile, photo, contacts, report', async () => {
  const p = await post('/updateprofile', { nome: 'Anna', cognome: 'Test', bio: 'Ciao', age: 23 }, u.anna);
  assert.deepEqual([p.nome, p.bio, p.age], ['Anna', 'Ciao', 23]);
  const pub = await post('/getuserinfo', { userId: u.anna.user.id }, u.bruno);
  assert.ok(pub.bio === 'Ciao' && !('email' in pub));
  const upload = bytes => {
    const f = new FormData();
    f.set('photo', new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' }), 'p.jpg');
    return fetch(`${BASE}/uploadprofilepic`, { method: 'POST', body: f, headers: { Authorization: `Bearer ${u.anna.token}` } });
  };
  assert.equal((await upload([60, 115, 118, 103])).status, 415);
  const { pic } = await (await upload([0xff, 0xd8, 0xff, 1])).json();
  assert.equal((await fetch(`${BASE}/${pic}`, { headers: { Authorization: `Bearer ${u.bruno.token}` } })).status, 200);
  const emailHashes = ['anna@test.it', 'nobody@test.it'].map(e => createHash('sha256').update(e).digest('hex'));
  assert.deepEqual((await post('/matchcontacts', { emailHashes }, u.bruno)).matches.map(m => m.nome), ['Anna']);
  assert.equal((await post('/report', { targetType: 'user', targetId: 1, reason: 'spam' }, u.bruno)).status, 201);
});

test('cron deletes events 48h after the end, with chat and place', async () => {
  const old = await create(u.anna, { lat: 45.5 });
  const recent = await create(u.anna, { lat: 45.51 });
  await post('/chatmessage', { eventId: old, text: 'x' }, u.anna);
  sql(`UPDATE Evento SET endAt = ${Date.now()} - 3600000 * (CASE id WHEN ${old} THEN 49 ELSE 47 END) WHERE id IN (${old}, ${recent})`);
  await fetch(`${BASE}/__scheduled?cron=*`);
  assert.deepEqual(sql(`SELECT id FROM Evento WHERE id IN (${old}, ${recent})`).map(r => r.id), [recent]);
  assert.equal(sql(`SELECT (SELECT COUNT(*) FROM ChatMessage WHERE eventId=${old}) + (SELECT COUNT(*) FROM Partecipanti WHERE eventId=${old}) + (SELECT COUNT(*) FROM Place WHERE lat=45.5) AS n`)[0].n, 0);
});

test('account deletion and logout', async () => {
  const id = u.carla.user.id;
  await create(u.carla);
  assert.equal((await post('/deleteaccount', {}, u.carla)).status, 200);
  assert.equal((await get('/me', u.carla)).status, 401);
  assert.equal(sql(`SELECT (SELECT COUNT(*) FROM User WHERE Id=${id}) + (SELECT COUNT(*) FROM Evento WHERE userId=${id}) + (SELECT COUNT(*) FROM Partecipanti WHERE userId=${id}) AS n`)[0].n, 0);
  await post('/logout', {}, u.bruno);
  assert.equal((await get('/me', u.bruno)).status, 401);
});

test('login attempts are limited', async () => {
  const codes = await Promise.all(Array.from({ length: 12 }, () => post('/login', { email: 'nobody@test.it', password: 'password1' }).then(r => r.status)));
  assert.ok(codes.includes(429), codes.join());
});
