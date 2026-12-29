import { DurableObject } from 'cloudflare:workers';

const ITERATIONS = 100000; // maximum allowed by Workers
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

// Runs PBKDF2 here because plain Workers get 10 ms of CPU on the free plan, Durable Objects 30 s.
export class Hasher extends DurableObject {
  async #derive(password, salt, iterations) {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
    return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  }
  async hash(password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    return `pbkdf2$${ITERATIONS}$${b64(salt)}$${b64(await this.#derive(password, salt, ITERATIONS))}`;
  }
  async verify(password, stored) {
    const [, iterations, salt, hash] = stored.split('$');
    const actual = await this.#derive(password, unb64(salt), Number(iterations));
    return crypto.subtle.timingSafeEqual(actual, unb64(hash));
  }
}

// One per event. Messages live in D1; this only pushes them to connected participants.
export class EventChat extends DurableObject {
  async fetch(request) {
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [request.headers.get('x-user-id')]);
    return new Response(null, { status: 101, webSocket: client });
  }
  // hiddenFrom: users in a block relation with the author
  broadcast(message, hiddenFrom = []) {
    const hidden = new Set(hiddenFrom.map(String));
    const data = JSON.stringify(message);
    for (const ws of this.ctx.getWebSockets()) {
      if (hidden.has(this.ctx.getTags(ws)[0])) continue;
      try { ws.send(data); } catch { /* already closing */ }
    }
  }
  kick(userId) {
    const sockets = userId == null ? this.ctx.getWebSockets() : this.ctx.getWebSockets(String(userId));
    for (const ws of sockets) {
      try { ws.close(4003, 'removed'); } catch { /* already closing */ }
    }
  }
  webSocketMessage() { /* clients send through POST /chatmessage */ }
  webSocketClose(ws) {
    try { ws.close(); } catch { /* already closed */ }
  }
}
