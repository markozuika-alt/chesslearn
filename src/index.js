// ChessLearn – Cloudflare Worker
// Serves the website from ./public and runs online play:
//   /api/lobby          WebSocket: matchmaking by Elo and time control
//   /api/game/<id>      WebSocket: one live game (moves checked on the server, clocks, resign, draw)
//   /api/nick           nickname check (GET) and claim (POST) – every nickname is unique for all players
import { DurableObject } from 'cloudflare:workers';
import { Chess } from './engine.js';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const TIME_CONTROLS = [3, 5, 10];
const ABANDON_MS = 40000;          // a player who disconnects this long loses
const FIRST_MOVE_MS = 45000;       // white must make the first move in time or the game is cancelled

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
    if (url.pathname === '/api/nick') return env.NAMES.get(env.NAMES.idFromName('names')).fetch(req);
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
    g.result = result; g.reason = reason; g.drawOffer = null;
    await this.persist(); await this.ctx.storage.deleteAlarm();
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
  async alarm() { await this.load(); if (!(await this.checkTime())) await this.schedule(); }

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

/* ---------- Names: one nickname = one player, across all devices and languages ---------- */
const nickKey = n => String(n || '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
const json = (obj, status) => new Response(JSON.stringify(obj), { status: status || 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
export class Names extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS names (key TEXT PRIMARY KEY, nick TEXT, owner TEXT, ts INTEGER)');
  }
  ownerOf(key) { const r = this.ctx.storage.sql.exec('SELECT owner FROM names WHERE key = ?', key).toArray(); return r.length ? r[0].owner : null; }
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === 'GET') {
      const key = nickKey(url.searchParams.get('name')), owner = String(url.searchParams.get('owner') || '');
      if (!key || key.length > 20) return json({ available: false });
      const o = this.ownerOf(key);
      return json({ available: !o || o === owner });
    }
    if (req.method === 'POST') {
      let d; try { d = await req.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
      const key = nickKey(d.name), owner = String(d.owner || '').slice(0, 64), nick = String(d.name || '').trim().slice(0, 20);
      if (!key || key.length > 20 || owner.length < 8) return json({ error: 'bad name' }, 400);
      const o = this.ownerOf(key);
      if (o && o !== owner) return json({ available: false }, 409);
      this.ctx.storage.sql.exec('INSERT OR REPLACE INTO names (key, nick, owner, ts) VALUES (?, ?, ?, ?)', key, nick, owner, Date.now());
      const oldKey = nickKey(d.old);
      if (oldKey && oldKey !== key) this.ctx.storage.sql.exec('DELETE FROM names WHERE key = ? AND owner = ?', oldKey, owner);
      return json({ ok: true });
    }
    return json({ error: 'method' }, 405);
  }
}
