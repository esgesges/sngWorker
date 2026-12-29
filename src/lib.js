export const RADIUS_KM = 15;
const PLACE_PRECISION = 4; // ~11 m: same address, same place

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export const fail = (status, code, message) => {
  throw new ApiError(status, code, message);
};
export const json = (data, status = 200) => Response.json(data, { status });

export function text(value, field, { max, min = 1 }) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (s.length < min) fail(400, 'invalid_' + field, min > 1 ? `${field}: minimo ${min} caratteri` : `Campo obbligatorio: ${field}`);
  if (s.length > max) fail(400, 'invalid_' + field, `${field}: massimo ${max} caratteri`);
  return s;
}
export function id(value, field = 'id') {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) fail(400, 'invalid_' + field, `Valore non valido: ${field}`);
  return n;
}
export function coord(lat, lon) {
  if (lat == null || lon == null || lat === '' || lon === '') fail(400, 'invalid_position', 'Posizione mancante');
  const a = Number(lat);
  const b = Number(lon);
  if (!(Math.abs(a) <= 90) || !(Math.abs(b) <= 180)) fail(400, 'invalid_position', 'Posizione non valida');
  return [a, b];
}
export const coordKey = (lat, lon) => [lat.toFixed(PLACE_PRECISION), lon.toFixed(PLACE_PRECISION)];

export function haversineKm(lat1, lon1, lat2, lon2) {
  const rad = d => (d * Math.PI) / 180;
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
export const sha256 = async s => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
export const randomHex = n => hex(crypto.getRandomValues(new Uint8Array(n)));

export async function telegram(env, message) {
  if (!env.TELEGRAM_BOT_TOKEN) return;
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: 716727488, text: message }),
    });
    if (!r.ok) console.error('telegram status', r.status);
    await r.body?.cancel();
  } catch {
    console.error('telegram failed'); // the error text could contain the token URL
  }
}
