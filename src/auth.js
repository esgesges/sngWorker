import { fail, id, json, randomHex, sha256, text } from './lib.js';

const SESSION_MS = 60 * 24 * 3600 * 1000;
export const MIN_AGE = 14; // Italian digital-consent age
const isHashed = p => p.startsWith('pbkdf2$');
const hasher = env => env.HASHER.get(env.HASHER.idFromName('h' + Math.floor(Math.random() * 8)));

export const picUrl = u => (u.profile_pic ? `profilepic/${u.Id ?? u.id}?v=${encodeURIComponent(u.profile_pic.split('/').pop())}` : null);

export const me = u => ({
  id: u.Id, nome: u.nome ?? '', cognome: u.cognome ?? '', email: u.email, bio: u.bio ?? '', age: u.age,
  pic: picUrl(u), inviteCode: u.inviteCode, hasPassword: u.password !== '',
});

export function parseAge(value) {
  const age = Number(value);
  if (!Number.isInteger(age) || age < 1 || age > 120) fail(400, 'invalid_age', 'Inserisci la tua età');
  if (age < MIN_AGE) fail(403, 'too_young', `Devi avere almeno ${MIN_AGE} anni per usare swipeNgo`);
  return age;
}
function parseEmail(value) {
  const email = text(value, 'email', { max: 254 }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'invalid_email', 'Email non valida');
  return email;
}
const parsePassword = v => {
  if (typeof v !== 'string' || v.length < 8) fail(400, 'invalid_password', 'La password deve avere almeno 8 caratteri');
  if (v.length > 200) fail(400, 'invalid_password', 'Password troppo lunga');
  return v;
};

async function openSession(env, userId, status = 200) {
  const token = randomHex(32);
  await env.DB.prepare('INSERT INTO Session (tokenHash, userId, expiresAt) VALUES (?,?,?)')
    .bind(await sha256(token), userId, Date.now() + SESSION_MS).run();
  const user = await env.DB.prepare('SELECT * FROM User WHERE Id = ?').bind(userId).first();
  return json({ token, user: me(user) }, status);
}

export async function authenticate(request, env) {
  const token = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get('Authorization') ?? '')?.[1];
  const user = token && await env.DB
    .prepare('SELECT u.*, s.tokenHash FROM Session s JOIN User u ON u.Id = s.userId WHERE s.tokenHash = ? AND s.expiresAt > ?')
    .bind(await sha256(token), Date.now()).first();
  if (!user) fail(401, 'unauthorized', 'Sessione scaduta, accedi di nuovo');
  return user;
}

async function createUser(env, { nome, cognome, email, password, age, googleSub = null, inviteCode }) {
  const code = typeof inviteCode === 'string' ? inviteCode.trim().toUpperCase() : '';
  const inviter = code ? await env.DB.prepare('SELECT Id FROM User WHERE inviteCode = ?').bind(code).first() : null;
  if (code && !inviter) fail(400, 'invalid_invite', 'Codice invito non valido');
  try {
    const r = await env.DB.prepare(
      'INSERT INTO User (nome, cognome, email, password, age, emailHash, googleSub, inviteCode, invitedBy) VALUES (?,?,?,?,?,?,?,?,?)'
    ).bind(nome, cognome, email, password, age, await sha256(email), googleSub, randomHex(4).toUpperCase(), inviter?.Id ?? null).run();
    return r.meta.last_row_id;
  } catch (e) {
    if (String(e.message).includes('User.email')) fail(409, 'email_taken', 'Esiste già un account con questa email');
    throw e;
  }
}

export async function signup({ env, body }) {
  const user = {
    nome: text(body.name, 'nome', { max: 40 }),
    cognome: text(body.surname, 'cognome', { max: 40 }),
    email: parseEmail(body.email),
    age: parseAge(body.age),
    inviteCode: body.inviteCode,
  };
  user.password = await hasher(env).hash(parsePassword(body.password));
  return openSession(env, await createUser(env, user), 201);
}

export async function login({ env, body }) {
  const email = parseEmail(body.email);
  const password = typeof body.password === 'string' ? body.password.slice(0, 200) : '';
  const user = await env.DB.prepare('SELECT Id, password FROM User WHERE email = ?').bind(email).first();
  const h = hasher(env);
  let ok = false;
  if (user?.password && !isHashed(user.password)) {
    ok = user.password === password;
    if (ok) await env.DB.prepare('UPDATE User SET password = ? WHERE Id = ?').bind(await h.hash(password), user.Id).run();
  } else if (user?.password) {
    ok = await h.verify(password, user.password);
  } else {
    await h.hash(password); // same cost when the account does not exist
  }
  if (!ok) fail(401, 'bad_credentials', 'Email o password non corretti');
  return openSession(env, user.Id);
}

const fromB64url = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

async function verifyGoogleToken(env, idToken) {
  try {
    const [h, p, s] = idToken.split('.');
    const header = JSON.parse(new TextDecoder().decode(fromB64url(h)));
    const claims = JSON.parse(new TextDecoder().decode(fromB64url(p)));
    const { keys } = await (await fetch('https://www.googleapis.com/oauth2/v3/certs', { cf: { cacheTtl: 3600 } })).json();
    const jwk = keys.find(k => k.kid === header.kid);
    const alg = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
    const key = await crypto.subtle.importKey('jwk', jwk, alg, false, ['verify']);
    const valid = header.alg === 'RS256' &&
      await crypto.subtle.verify(alg, key, fromB64url(s), new TextEncoder().encode(`${h}.${p}`)) &&
      ['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss) &&
      claims.aud === env.GOOGLE_CLIENT_ID && claims.exp * 1000 > Date.now() && claims.email_verified === true;
    if (valid) return claims;
  } catch (e) {
    console.error('google token rejected', e.name);
  }
  fail(401, 'google_invalid', 'Accesso con Google non riuscito');
}

export async function googleLogin({ env, body }) {
  if (!env.GOOGLE_CLIENT_ID) fail(503, 'google_disabled', 'Accesso con Google non ancora disponibile');
  const claims = await verifyGoogleToken(env, String(body.idToken ?? ''));
  const email = claims.email.toLowerCase();
  const linked = await env.DB.prepare('SELECT Id FROM User WHERE googleSub = ?').bind(claims.sub).first();
  if (linked) return openSession(env, linked.Id);

  const sameEmail = await env.DB.prepare('SELECT Id FROM User WHERE email = ?').bind(email).first();
  if (sameEmail) {
    // Signup emails are not verified: whoever set the old password may not own the address, so drop it.
    await env.DB.batch([
      env.DB.prepare("UPDATE User SET googleSub = ?, password = '' WHERE Id = ?").bind(claims.sub, sameEmail.Id),
      env.DB.prepare('DELETE FROM Session WHERE userId = ?').bind(sameEmail.Id),
    ]);
    return openSession(env, sameEmail.Id);
  }
  if (body.age == null) fail(409, 'age_required', 'Quanti anni hai?');
  const userId = await createUser(env, {
    nome: (claims.given_name || claims.name || 'Utente').slice(0, 40), cognome: (claims.family_name ?? '').slice(0, 40),
    email, password: '', age: parseAge(body.age), googleSub: claims.sub, inviteCode: body.inviteCode,
  });
  return openSession(env, userId, 201);
}

export async function logout({ env, user }) {
  await env.DB.prepare('DELETE FROM Session WHERE tokenHash = ?').bind(user.tokenHash).run();
  return json({ ok: true });
}

// Cron: finish what login does lazily, a few rows at a time.
export async function upgradeLegacyUsers(env) {
  const { results } = await env.DB.prepare(
    "SELECT Id, email, password, emailHash FROM User WHERE emailHash IS NULL OR (password <> '' AND password NOT LIKE 'pbkdf2$%') LIMIT 20"
  ).all();
  for (const u of results) {
    const password = u.password === '' || isHashed(u.password) ? u.password : await hasher(env).hash(u.password);
    // The WHERE keeps a concurrent login's hash
    await env.DB.prepare('UPDATE User SET password = ?, emailHash = ? WHERE Id = ? AND password = ?')
      .bind(password, u.email ? await sha256(u.email) : '', u.Id, u.password).run();
  }
}

export async function getMe({ env, user }) {
  return json(me(user));
}

export async function updateProfile({ env, user, body }) {
  await env.DB.prepare('UPDATE User SET nome = ?, cognome = ?, bio = ?, age = ? WHERE Id = ?').bind(
    text(body.nome, 'nome', { max: 40 }), text(body.cognome, 'cognome', { max: 40, min: 0 }),
    text(body.bio, 'bio', { max: 300, min: 0 }), parseAge(body.age), user.Id,
  ).run();
  return json(me(await env.DB.prepare('SELECT * FROM User WHERE Id = ?').bind(user.Id).first()));
}

export const targetId = body => id(body.userId, 'userId');
