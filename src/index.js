// ChessLearn – Cloudflare Worker
// Serves the website from ./public and runs online play:
//   /api/lobby          WebSocket: matchmaking by Elo and time control
//   /api/game/<id>      WebSocket: one live game (moves checked on the server, clocks, resign, draw)
//   /api/nick           nickname check (GET) and claim (POST) – every nickname is unique for all players
//   /api/signup|signin|me|save|rename|signout|delete   accounts: nickname + password, progress saved on the server
import { DurableObject } from 'cloudflare:workers';
import { Chess } from './engine.js';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const TIME_CONTROLS = [3, 5, 10];
const ABANDON_MS = 40000;          // a player who disconnects this long loses
const FIRST_MOVE_MS = 45000;       // white must make the first move in time or the game is cancelled
const KEEP_ENDED_MS = 3600000;     // a finished game is deleted from the server one hour after it ends
const SESSION_MS = 180 * 86400000; // sign-ins expire after 180 days

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/api/lobby' || url.pathname.startsWith('/api/game/')) {
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
      if (url.pathname === '/api/lobby') return env.LOBBY.get(env.LOBBY.idFromName('lobby')).fetch(req);
      const id = url.pathname.slice('/api/game/'.length);
      if (!/^[a-f0-9-]{36}$/.test(id)) return new Response('Bad game id', { status: 400 });
      return env.GAME.get(env.GAME.idFromName(id)).fetch(req);
    }
    if (['/api/nick', '/api/signup', '/api/signin', '/api/me', '/api/save', '/api/rename', '/api/signout', '/api/delete'].includes(url.pathname))
      return env.NAMES.get(env.NAMES.idFromName('names')).fetch(req);
    if (url.pathname.startsWith('/api/')) return new Response('Not found', { status: 404 });
    return env.ASSETS.fetch(req);
  },
};

const send = (ws, obj) => { try { ws.send(JSON.stringify(obj)); } catch (e) {} };
const clampElo = v => Math.max(100, Math.min(3200, Math.round(+v) || 200));
const cleanNick = v => String(v || 'Player').replace(/[<>]/g, '').trim().slice(0, 20) || 'Player';

/* ---------- Lobby: pairs players with a similar Elo ---------- */
export class Lobby extends DurableObject {
  async fetch(req) {
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ seeking: false });
    send(server, { t: 'count', n: this.ctx.getWebSockets().length });
    return new Response(null, { status: 101, webSocket: client });
  }
  async webSocketMessage(ws, raw) {
    let msg; try { msg = JSON.parse(raw); } catch (e) { return; }
    const a = ws.deserializeAttachment() || {};
    if (msg.t === 'seek') {
      Object.assign(a, { seeking: true, nick: cleanNick(msg.nick), elo: clampElo(msg.elo), tc: TIME_CONTROLS.includes(msg.tc) ? msg.tc : 10, since: Date.now() });
      ws.serializeAttachment(a);
      await this.match();
    } else if (msg.t === 'cancel') {
      a.seeking = false; ws.serializeAttachment(a);
    } else if (msg.t === 'ping') {
      if (a.seeking) await this.match();
      send(ws, { t: 'count', n: this.ctx.getWebSockets().length });
    }
  }
  async match() {
    const now = Date.now();
    const seekers = this.ctx.getWebSockets().map(ws => ({ ws, a: ws.deserializeAttachment() })).filter(x => x.a && x.a.seeking).sort((x, y) => x.a.since - y.a.since);
    const used = new Set();
    for (const x of seekers) {
      if (used.has(x)) continue;
      let best = null, bestGap = Infinity;
      for (const y of seekers) {
        if (y === x || used.has(y) || y.a.tc !== x.a.tc) continue;
        // the search range grows the longer someone waits (150 Elo + 25 per second)
        const range = Math.max(150 + (now - x.a.since) / 40, 150 + (now - y.a.since) / 40);
        const gap = Math.abs(x.a.elo - y.a.elo);
        if (gap <= range && gap < bestGap) { best = y; bestGap = gap; }
      }
      if (best) { used.add(x); used.add(best); await this.start(x, best); }
    }
  }
  async start(x, y) {
    const id = crypto.randomUUID();
    const [white, black] = Math.random() < .5 ? [x, y] : [y, x];
    const tw = crypto.randomUUID(), tb = crypto.randomUUID();
    const stub = this.env.GAME.get(this.env.GAME.idFromName(id));
    await stub.fetch('https://game/init', { method: 'POST', body: JSON.stringify({
      tc: x.a.tc, white: { nick: white.a.nick, elo: white.a.elo, token: tw }, black: { nick: black.a.nick, elo: black.a.elo, token: tb } }) });
    for (const [p, color, token, opp] of [[white, 'w', tw, black], [black, 'b', tb, white]]) {
      p.a.seeking = false; p.ws.serializeAttachment(p.a);
      send(p.ws, { t: 'match', id, color, token, tc: x.a.tc, opp: { nick: opp.a.nick, elo: opp.a.elo } });
    }
  }
  async webSocketClose(ws) { try { ws.close(); } catch (e) {} }
  async webSocketError(ws) { try { ws.close(); } catch (e) {} }
}

/* ---------- Game: one live game, state kept in storage so it survives hibernation ---------- */
function san(s, m) {
  if (m.flag === 'castleK') return 'O-O'; if (m.flag === 'castleQ') return 'O-O-O';
  const type = m.piece.toUpperCase(); let out = '';
  if (type === 'P') { if (m.captured) out = 'abcdefgh'[m.from % 8] + 'x'; out += Chess.sqName(m.to); if (m.promo) out += '=' + m.promo.toUpperCase(); }
  else {
    out = type;
    const others = Chess.legal(s).filter(x => x.piece === m.piece && x.to === m.to && x.from !== m.from);
    if (others.length) out += others.some(x => x.from % 8 === m.from % 8) ? Chess.sqName(m.from)[1] : Chess.sqName(m.from)[0];
    if (m.captured) out += 'x'; out += Chess.sqName(m.to);
  }
  const n = Chess.make(s, m);
  if (Chess.inCheck(n)) out += Chess.legal(n).length ? '+' : '#';
  return out;
}
const onlyKing = (board, color) => !board.some(p => p && Chess.colorOf(p) === color && p.toLowerCase() !== 'k');

export class Game extends DurableObject {
  async load() { if (!this.g) this.g = await this.ctx.storage.get('g'); return this.g; }
  async persist() { await this.ctx.storage.put('g', this.g); }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/init') {
      const d = await req.json(), ms = d.tc * 60000, now = Date.now();
      this.g = { fen: START, sans: [], ucis: [], keys: [START.split(' ').slice(0, 4).join(' ')], tc: d.tc, clocks: { w: ms, b: ms },
        turnStart: now, white: d.white, black: d.black, result: null, reason: null, drawOffer: null, gone: {}, created: now };
      await this.persist(); await this.schedule();
      return new Response('ok');
    }
    const g = await this.load();
    if (!g) return new Response('No such game', { status: 404 });
    const token = url.searchParams.get('token');
    const color = token && g.white.token === token ? 'w' : token && g.black.token === token ? 'b' : null;
    if (!color) return new Response('Forbidden', { status: 403 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ color });
    if (g.gone[color]) { delete g.gone[color]; await this.persist(); await this.schedule(); this.broadcast({ t: 'oppBack' }, color); }
    send(server, this.sync(color));
    return new Response(null, { status: 101, webSocket: client });
  }

  sync(color) {
    const g = this.g, turn = g.fen.split(' ')[1], now = Date.now();
    const clocks = { ...g.clocks }; if (!g.result && g.ucis.length) clocks[turn] -= now - g.turnStart;
    return { t: 'sync', color, fen: g.fen, sans: g.sans, ucis: g.ucis, clocks, running: !g.result && g.ucis.length > 0, turn, serverNow: now, tc: g.tc,
      white: { nick: g.white.nick, elo: g.white.elo }, black: { nick: g.black.nick, elo: g.black.elo }, result: g.result, reason: g.reason, drawOffer: g.drawOffer };
  }
  broadcast(obj, except) { for (const ws of this.ctx.getWebSockets()) { const a = ws.deserializeAttachment(); if (!except || !a || a.color !== except) send(ws, obj); } }

  async end(result, reason) {
    const g = this.g; if (g.result) return;
    const turn = g.fen.split(' ')[1];
    if (g.ucis.length) g.clocks[turn] = Math.max(0, g.clocks[turn] - (Date.now() - g.turnStart));
    g.result = result; g.reason = reason; g.drawOffer = null; g.endedAt = Date.now();
    await this.persist(); await this.ctx.storage.setAlarm(Date.now() + KEEP_ENDED_MS); // finished games are erased after an hour
    this.broadcast({ t: 'end', result, reason, clocks: g.clocks });
  }
  // Checks the clock and disconnects; returns true if the game ended
  async checkTime() {
    const g = this.g; if (!g || g.result) return !!(g && g.result);
    const now = Date.now(), turn = g.fen.split(' ')[1];
    if (!g.ucis.length && now - g.created > FIRST_MOVE_MS) { await this.end('*', 'aborted'); return true; }
    if (g.ucis.length && g.clocks[turn] - (now - g.turnStart) <= 0) {
      const board = Chess.parseFEN(g.fen).board, winner = turn === 'w' ? 'b' : 'w';
      await this.end(onlyKing(board, winner) ? '1/2-1/2' : winner === 'w' ? '1-0' : '0-1', 'timeout'); return true;
    }
    for (const c of ['w', 'b']) if (g.gone[c] && now - g.gone[c] >= ABANDON_MS) { await this.end(c === 'w' ? '0-1' : '1-0', 'abandon'); return true; }
    return false;
  }
  async schedule() {
    const g = this.g; if (!g || g.result) return;
    const turn = g.fen.split(' ')[1], times = [];
    times.push(g.ucis.length ? g.turnStart + g.clocks[turn] : g.created + FIRST_MOVE_MS);
    for (const c of ['w', 'b']) if (g.gone[c]) times.push(g.gone[c] + ABANDON_MS);
    await this.ctx.storage.setAlarm(Math.min(...times) + 50);
  }
  async alarm() {
    await this.load();
    if (!this.g || (this.g.result && Date.now() - (this.g.endedAt || 0) >= KEEP_ENDED_MS - 1000)) { this.g = null; await this.ctx.storage.deleteAll(); return; }
    if (this.g.result) { await this.ctx.storage.setAlarm(this.g.endedAt + KEEP_ENDED_MS); return; }
    if (!(await this.checkTime())) await this.schedule();
  }

  async webSocketMessage(ws, raw) {
    let msg; try { msg = JSON.parse(raw); } catch (e) { return; }
    const g = await this.load(); if (!g) return;
    const { color } = ws.deserializeAttachment() || {};
    if (msg.t === 'sync') return send(ws, this.sync(color));
    if (g.result) return send(ws, this.sync(color));
    if (await this.checkTime()) return;
    const opp = color === 'w' ? 'b' : 'w';
    if (msg.t === 'move') {
      const s = Chess.parseFEN(g.fen);
      if (s.turn !== color) return send(ws, this.sync(color));
      const m = Chess.legal(s).find(x => Chess.sqName(x.from) === msg.from && Chess.sqName(x.to) === msg.to && (!x.promo || x.promo.toLowerCase() === String(msg.promo || 'q').toLowerCase()));
      if (!m) return send(ws, this.sync(color));
      const now = Date.now();
      if (g.ucis.length) g.clocks[color] -= now - g.turnStart;
      g.turnStart = now;
      const sanTxt = san(s, m), n = Chess.make(s, m), uci = msg.from + msg.to + (m.promo ? m.promo.toLowerCase() : '');
      g.fen = Chess.toFEN(n); g.sans.push(sanTxt); g.ucis.push(uci); g.keys.push(g.fen.split(' ').slice(0, 4).join(' ')); g.drawOffer = null;
      await this.persist();
      this.broadcast({ t: 'move', uci, san: sanTxt, fen: g.fen, clocks: g.clocks, running: true, turn: n.turn, serverNow: now });
      const st = Chess.status(n, g.keys);
      if (st === 'checkmate') return this.end(color === 'w' ? '1-0' : '0-1', 'checkmate');
      if (st !== 'ok') return this.end('1/2-1/2', st);
      return this.schedule();
    }
    if (msg.t === 'resign') return this.end(color === 'w' ? '0-1' : '1-0', 'resign');
    if (msg.t === 'draw') {
      if (g.drawOffer === opp) return this.end('1/2-1/2', 'agreement');
      g.drawOffer = color; await this.persist(); this.broadcast({ t: 'drawOffer', by: color });
    }
    if (msg.t === 'declineDraw' && g.drawOffer === opp) { g.drawOffer = null; await this.persist(); this.broadcast({ t: 'drawDeclined', by: color }); }
    if (msg.t === 'flag') { if (!(await this.checkTime())) send(ws, this.sync(color)); }
  }
  async webSocketClose(ws) {
    const g = await this.load(); const a = ws.deserializeAttachment();
    try { ws.close(); } catch (e) {}
    if (!g || g.result || !a) return;
    const still = this.ctx.getWebSockets().some(x => x !== ws && (x.deserializeAttachment() || {}).color === a.color);
    if (still) return;
    g.gone[a.color] = Date.now(); await this.persist(); await this.schedule();
    this.broadcast({ t: 'oppGone' }, a.color);
  }
  async webSocketError(ws) { return this.webSocketClose(ws); }
}

/* ---------- Names + accounts: one nickname = one player, across all devices and languages ---------- */
const nickKey = n => String(n || '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
const json = (obj, status) => new Response(JSON.stringify(obj), { status: status || 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const PBKDF2_ITER = 30000; // kept modest so sign-in fits the free plan's CPU limit; stored per user so it can be raised later
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
async function hashPassword(password, saltBytes, iter) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations: iter }, key, 256));
}
const newToken = () => crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');

export class Names extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS names (key TEXT PRIMARY KEY, nick TEXT, owner TEXT, ts INTEGER)');
    sql.exec('CREATE TABLE IF NOT EXISTS users (key TEXT PRIMARY KEY, nick TEXT, pw TEXT, data TEXT, updated INTEGER, created INTEGER)');
    sql.exec('CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, key TEXT, created INTEGER)');
    sql.exec('CREATE TABLE IF NOT EXISTS fails (key TEXT PRIMARY KEY, n INTEGER, ts INTEGER)');
  }
  row(q, ...a) { const r = this.ctx.storage.sql.exec(q, ...a).toArray(); return r[0] || null; }
  exec(q, ...a) { this.ctx.storage.sql.exec(q, ...a); }
  available(key, owner) {
    if (!key || key.length > 20) return false;
    if (this.row('SELECT key FROM users WHERE key = ?', key)) return false;
    const n = this.row('SELECT owner FROM names WHERE key = ?', key);
    return !n || (owner && n.owner === owner);
  }
  user(req) {
    const tok = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (!tok) return null;
    const s = this.row('SELECT key, created FROM sessions WHERE token = ?', tok);
    if (!s) return null;
    if (Date.now() - s.created > SESSION_MS) { this.exec('DELETE FROM sessions WHERE token = ?', tok); return null; }
    const u = this.row('SELECT * FROM users WHERE key = ?', s.key);
    return u ? Object.assign(u, { token: tok }) : null;
  }
  async fetch(req) {
    const url = new URL(req.url), p = url.pathname, now = Date.now();
    let d = {};
    if (req.method === 'POST' || req.method === 'PUT') { try { d = await req.json(); } catch (e) { return json({ error: 'bad json' }, 400); } }

    if (p === '/api/nick' && req.method === 'GET')
      return json({ available: this.available(nickKey(url.searchParams.get('name')), String(url.searchParams.get('owner') || '')) });

    if (p === '/api/nick' && req.method === 'POST') { // device-only profiles reserve their nickname too
      const key = nickKey(d.name), owner = String(d.owner || '').slice(0, 64), nick = String(d.name || '').trim().slice(0, 20);
      if (!key || key.length > 20 || owner.length < 8) return json({ error: 'bad name' }, 400);
      if (!this.available(key, owner)) return json({ available: false }, 409);
      this.exec('INSERT OR REPLACE INTO names (key, nick, owner, ts) VALUES (?, ?, ?, ?)', key, nick, owner, now);
      const oldKey = nickKey(d.old);
      if (oldKey && oldKey !== key) this.exec('DELETE FROM names WHERE key = ? AND owner = ?', oldKey, owner);
      return json({ ok: true });
    }

    if (p === '/api/signup') {
      const nick = String(d.nick || '').trim().slice(0, 20), key = nickKey(nick), pw = String(d.password || '');
      if (!key) return json({ error: 'nick' }, 400);
      if (pw.length < 6 || pw.length > 200) return json({ error: 'password' }, 400);
      if (!this.available(key, String(d.owner || ''))) return json({ error: 'taken' }, 409);
      const salt = crypto.getRandomValues(new Uint8Array(16)), hash = await hashPassword(pw, salt, PBKDF2_ITER);
      const data = JSON.stringify(d.data || {}).slice(0, 300000);
      this.exec('INSERT INTO users (key, nick, pw, data, updated, created) VALUES (?, ?, ?, ?, ?, ?)', key, nick, `pbkdf2$${PBKDF2_ITER}$${b64(salt)}$${b64(hash)}`, data, now, now);
      this.exec('DELETE FROM names WHERE key = ?', key);
      const token = newToken(); this.exec('INSERT INTO sessions (token, key, created) VALUES (?, ?, ?)', token, key, now);
      return json({ token, nick, updated: now });
    }

    if (p === '/api/signin') {
      this.exec('DELETE FROM sessions WHERE created < ?', now - SESSION_MS); this.exec('DELETE FROM fails WHERE ts < ?', now - 86400000);
      const key = nickKey(d.nick), pw = String(d.password || '');
      const f = this.row('SELECT n, ts FROM fails WHERE key = ?', key);
      if (f && f.n >= 8 && now - f.ts < 10 * 60000) return json({ error: 'locked' }, 429); // too many wrong passwords: wait 10 min
      const u = key && this.row('SELECT * FROM users WHERE key = ?', key);
      let ok = false;
      if (u) {
        const [, iter, salt, hash] = u.pw.split('$');
        const got = await hashPassword(pw, unb64(salt), +iter), want = unb64(hash);
        ok = got.length === want.length && crypto.subtle.timingSafeEqual(got, want);
      }
      if (!ok) { this.exec('INSERT INTO fails (key, n, ts) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET n = CASE WHEN ? - ts > 600000 THEN 1 ELSE n + 1 END, ts = ?', key || '-', now, now, now); return json({ error: 'wrong' }, 401); }
      this.exec('DELETE FROM fails WHERE key = ?', key);
      const token = newToken(); this.exec('INSERT INTO sessions (token, key, created) VALUES (?, ?, ?)', token, key, now);
      return json({ token, nick: u.nick, data: JSON.parse(u.data || '{}'), updated: u.updated });
    }

    const u = this.user(req);
    if (!u) return json({ error: 'auth' }, 401);
    if (p === '/api/me') return json({ nick: u.nick, data: JSON.parse(u.data || '{}'), updated: u.updated });
    if (p === '/api/save') {
      const data = JSON.stringify(d.data || {});
      if (data.length > 300000) return json({ error: 'too big' }, 413);
      this.exec('UPDATE users SET data = ?, updated = ? WHERE key = ?', data, now, u.key);
      return json({ ok: true, updated: now });
    }
    if (p === '/api/rename') {
      const nick = String(d.nick || '').trim().slice(0, 20), key = nickKey(nick);
      if (!key) return json({ error: 'nick' }, 400);
      if (key !== u.key && !this.available(key, '')) return json({ error: 'taken' }, 409);
      if (key !== u.key) {
        this.exec('INSERT INTO users (key, nick, pw, data, updated, created) VALUES (?, ?, ?, ?, ?, ?)', key, nick, u.pw, u.data, now, u.created);
        this.exec('DELETE FROM users WHERE key = ?', u.key);
        this.exec('UPDATE sessions SET key = ? WHERE key = ?', key, u.key);
      } else this.exec('UPDATE users SET nick = ? WHERE key = ?', nick, key);
      return json({ ok: true, nick });
    }
    if (p === '/api/delete') { // delete the account and everything stored for it; needs the password again
      const [, iter, salt, hash] = u.pw.split('$');
      const got = await hashPassword(String(d.password || ''), unb64(salt), +iter), want = unb64(hash);
      if (!(got.length === want.length && crypto.subtle.timingSafeEqual(got, want))) return json({ error: 'wrong' }, 401);
      this.exec('DELETE FROM sessions WHERE key = ?', u.key); this.exec('DELETE FROM users WHERE key = ?', u.key);
      this.exec('DELETE FROM names WHERE key = ?', u.key); this.exec('DELETE FROM fails WHERE key = ?', u.key);
      return json({ ok: true });
    }
    if (p === '/api/signout') { this.exec('DELETE FROM sessions WHERE token = ?', u.token); return json({ ok: true }); }
    return json({ error: 'not found' }, 404);
  }
}
