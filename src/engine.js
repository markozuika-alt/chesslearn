// Chess Learn engine: move generation, rules, simple AI
const Chess = (() => {
  const FILES = 'abcdefgh';
  const sqName = i => FILES[i % 8] + (8 - Math.floor(i / 8));
  const sqIndex = n => (8 - parseInt(n[1])) * 8 + FILES.indexOf(n[0]);
  const colorOf = p => (p ? (p === p.toUpperCase() ? 'w' : 'b') : null);

  function parseFEN(fen) {
    const [pos, turn, castle, ep, hm, fm] = fen.split(' ');
    const board = [];
    for (const ch of pos) {
      if (ch === '/') continue;
      if (/\d/.test(ch)) for (let k = 0; k < +ch; k++) board.push(null);
      else board.push(ch);
    }
    return { board, turn, castle: castle === '-' ? '' : castle, ep: ep === '-' ? -1 : sqIndex(ep), hm: +hm || 0, fm: +fm || 1 };
  }
  function toFEN(s) {
    let out = '';
    for (let r = 0; r < 8; r++) {
      let e = 0;
      for (let f = 0; f < 8; f++) {
        const p = s.board[r * 8 + f];
        if (!p) e++; else { if (e) { out += e; e = 0; } out += p; }
      }
      if (e) out += e;
      if (r < 7) out += '/';
    }
    return `${out} ${s.turn} ${s.castle || '-'} ${s.ep < 0 ? '-' : sqName(s.ep)} ${s.hm} ${s.fm}`;
  }

  const KN = [[-2,-1],[-2,1],[-1,-2],[-1,2],[1,-2],[1,2],[2,-1],[2,1]];
  const KG = [[-1,-1],[-1,0],[-1,1],[0,-1],[0,1],[1,-1],[1,0],[1,1]];
  const DIAG = [[-1,-1],[-1,1],[1,-1],[1,1]];
  const ORTH = [[-1,0],[1,0],[0,-1],[0,1]];

  function attacked(board, sq, by) {
    if (sq < 0) return false;
    const r = Math.floor(sq / 8), f = sq % 8;
    const P = by === 'w' ? 'P' : 'p', N = by === 'w' ? 'N' : 'n', B = by === 'w' ? 'B' : 'b',
          R = by === 'w' ? 'R' : 'r', Q = by === 'w' ? 'Q' : 'q', K = by === 'w' ? 'K' : 'k';
    const pr = by === 'w' ? r + 1 : r - 1;
    if (pr >= 0 && pr < 8) for (const df of [-1, 1]) { const ff = f + df; if (ff >= 0 && ff < 8 && board[pr * 8 + ff] === P) return true; }
    for (const [dr, df] of KN) { const rr = r + dr, ff = f + df; if (rr >= 0 && rr < 8 && ff >= 0 && ff < 8 && board[rr * 8 + ff] === N) return true; }
    for (const [dr, df] of KG) { const rr = r + dr, ff = f + df; if (rr >= 0 && rr < 8 && ff >= 0 && ff < 8 && board[rr * 8 + ff] === K) return true; }
    for (const [dr, df] of DIAG) { let rr = r + dr, ff = f + df; while (rr >= 0 && rr < 8 && ff >= 0 && ff < 8) { const p = board[rr * 8 + ff]; if (p) { if (p === B || p === Q) return true; break; } rr += dr; ff += df; } }
    for (const [dr, df] of ORTH) { let rr = r + dr, ff = f + df; while (rr >= 0 && rr < 8 && ff >= 0 && ff < 8) { const p = board[rr * 8 + ff]; if (p) { if (p === R || p === Q) return true; break; } rr += dr; ff += df; } }
    return false;
  }
  const kingSq = (board, c) => board.indexOf(c === 'w' ? 'K' : 'k');
  const inCheck = s => attacked(s.board, kingSq(s.board, s.turn), s.turn === 'w' ? 'b' : 'w');

  function pseudo(s) {
    const moves = [], b = s.board, me = s.turn, opp = me === 'w' ? 'b' : 'w';
    const add = (from, to, extra) => moves.push(Object.assign({ from, to, piece: b[from], captured: b[to] }, extra));
    for (let sq = 0; sq < 64; sq++) {
      const p = b[sq]; if (!p || colorOf(p) !== me) continue;
      const r = Math.floor(sq / 8), f = sq % 8, t = p.toLowerCase();
      if (t === 'p') {
        const dir = me === 'w' ? -1 : 1, start = me === 'w' ? 6 : 1, last = me === 'w' ? 0 : 7;
        const one = sq + dir * 8;
        const pushP = (to, extra) => {
          if (Math.floor(to / 8) === last) for (const pr of ['q', 'r', 'b', 'n']) add(sq, to, Object.assign({ promo: me === 'w' ? pr.toUpperCase() : pr }, extra));
          else add(sq, to, extra);
        };
        if (r + dir >= 0 && r + dir < 8 && !b[one]) {
          pushP(one);
          if (r === start && !b[one + dir * 8]) add(sq, one + dir * 8, { flag: 'double' });
        }
        for (const df of [-1, 1]) {
          const ff = f + df, rr = r + dir; if (ff < 0 || ff > 7 || rr < 0 || rr > 7) continue;
          const to = rr * 8 + ff;
          if (b[to] && colorOf(b[to]) === opp) pushP(to);
          else if (to === s.ep) add(sq, to, { flag: 'ep', captured: me === 'w' ? 'p' : 'P' });
        }
      } else if (t === 'n' || t === 'k') {
        for (const [dr, df] of t === 'n' ? KN : KG) {
          const rr = r + dr, ff = f + df; if (rr < 0 || rr > 7 || ff < 0 || ff > 7) continue;
          const to = rr * 8 + ff; if (colorOf(b[to]) !== me) add(sq, to);
        }
        if (t === 'k') {
          const rank = me === 'w' ? 7 : 0, home = rank * 8 + 4;
          if (sq === home && !attacked(b, sq, opp)) {
            const kS = me === 'w' ? 'K' : 'k', qS = me === 'w' ? 'Q' : 'q', rook = me === 'w' ? 'R' : 'r';
            if (s.castle.includes(kS) && !b[home + 1] && !b[home + 2] && b[home + 3] === rook && !attacked(b, home + 1, opp) && !attacked(b, home + 2, opp)) add(sq, home + 2, { flag: 'castleK' });
            if (s.castle.includes(qS) && !b[home - 1] && !b[home - 2] && !b[home - 3] && b[home - 4] === rook && !attacked(b, home - 1, opp) && !attacked(b, home - 2, opp)) add(sq, home - 2, { flag: 'castleQ' });
          }
        }
      } else {
        const dirs = t === 'b' ? DIAG : t === 'r' ? ORTH : DIAG.concat(ORTH);
        for (const [dr, df] of dirs) {
          let rr = r + dr, ff = f + df;
          while (rr >= 0 && rr < 8 && ff >= 0 && ff < 8) {
            const to = rr * 8 + ff;
            if (!b[to]) add(sq, to);
            else { if (colorOf(b[to]) === opp) add(sq, to); break; }
            rr += dr; ff += df;
          }
        }
      }
    }
    return moves;
  }

  function make(s, m) {
    const b = s.board.slice(), me = s.turn;
    b[m.to] = m.promo || b[m.from]; b[m.from] = null;
    if (m.flag === 'ep') b[m.to + (me === 'w' ? 8 : -8)] = null;
    if (m.flag === 'castleK') { b[m.to - 1] = b[m.to + 1]; b[m.to + 1] = null; }
    if (m.flag === 'castleQ') { b[m.to + 1] = b[m.to - 2]; b[m.to - 2] = null; }
    let c = s.castle;
    const strip = (sq) => {
      if (sq === 60) c = c.replace('K', '').replace('Q', '');
      if (sq === 4) c = c.replace('k', '').replace('q', '');
      if (sq === 63) c = c.replace('K', ''); if (sq === 56) c = c.replace('Q', '');
      if (sq === 7) c = c.replace('k', ''); if (sq === 0) c = c.replace('q', '');
    };
    strip(m.from); strip(m.to);
    return {
      board: b, turn: me === 'w' ? 'b' : 'w', castle: c,
      ep: m.flag === 'double' ? (m.from + m.to) / 2 : -1,
      hm: (m.piece.toLowerCase() === 'p' || m.captured) ? 0 : s.hm + 1,
      fm: me === 'b' ? s.fm + 1 : s.fm,
    };
  }

  function legal(s) {
    const me = s.turn, opp = me === 'w' ? 'b' : 'w';
    return pseudo(s).filter(m => { const n = make(s, m); return !attacked(n.board, kingSq(n.board, me), opp); });
  }

  function insufficient(b) {
    const rest = b.filter(p => p && p.toLowerCase() !== 'k');
    if (rest.length === 0) return true;
    if (rest.length === 1 && 'nb'.includes(rest[0].toLowerCase())) return true;
    return false;
  }
  function status(s, history) {
    const moves = legal(s);
    if (moves.length === 0) return inCheck(s) ? 'checkmate' : 'stalemate';
    if (insufficient(s.board)) return 'insufficient';
    if (s.hm >= 100) return 'fifty';
    if (history) { const key = toFEN(s).split(' ').slice(0, 4).join(' '); if (history.filter(h => h === key).length >= 3) return 'repetition'; }
    return 'ok';
  }
  const isMate = s => legal(s).length === 0 && inCheck(s);

  // Does side to move have a forced mate in n (n = 1 or 2)?
  function mateMoves(s) { return legal(s).filter(m => isMate(make(s, m))); }
  function forcesMate2(s, m) {
    const n = make(s, m);
    if (isMate(n)) return true;
    const replies = legal(n);
    if (!replies.length) return false; // stalemate
    return replies.every(r => mateMoves(make(n, r)).length > 0);
  }

  // ---- AI ----
  const VAL = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };
  const PST = {
    p: [0,0,0,0,0,0,0,0, 50,50,50,50,50,50,50,50, 10,10,20,30,30,20,10,10, 5,5,10,25,25,10,5,5, 0,0,0,20,20,0,0,0, 5,-5,-10,0,0,-10,-5,5, 5,10,10,-20,-20,10,10,5, 0,0,0,0,0,0,0,0],
    n: [-50,-40,-30,-30,-30,-30,-40,-50, -40,-20,0,0,0,0,-20,-40, -30,0,10,15,15,10,0,-30, -30,5,15,20,20,15,5,-30, -30,0,15,20,20,15,0,-30, -30,5,10,15,15,10,5,-30, -40,-20,0,5,5,0,-20,-40, -50,-40,-30,-30,-30,-30,-40,-50],
    b: [-20,-10,-10,-10,-10,-10,-10,-20, -10,0,0,0,0,0,0,-10, -10,0,5,10,10,5,0,-10, -10,5,5,10,10,5,5,-10, -10,0,10,10,10,10,0,-10, -10,10,10,10,10,10,10,-10, -10,5,0,0,0,0,5,-10, -20,-10,-10,-10,-10,-10,-10,-20],
    r: [0,0,0,0,0,0,0,0, 5,10,10,10,10,10,10,5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, 0,0,0,5,5,0,0,0],
    q: [-20,-10,-10,-5,-5,-10,-10,-20, -10,0,0,0,0,0,0,-10, -10,0,5,5,5,5,0,-10, -5,0,5,5,5,5,0,-5, 0,0,5,5,5,5,0,-5, -10,5,5,5,5,5,0,-10, -10,0,5,0,0,0,0,-10, -20,-10,-10,-5,-5,-10,-10,-20],
    k: [-30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30, -20,-30,-30,-40,-40,-30,-30,-20, -10,-20,-20,-20,-20,-20,-20,-10, 20,20,0,0,0,0,20,20, 20,30,10,0,0,10,30,20],
  };
  function evaluate(s) { // from white's view
    let sc = 0;
    for (let i = 0; i < 64; i++) {
      const p = s.board[i]; if (!p) continue;
      const t = p.toLowerCase();
      if (p === t) sc -= VAL[t] + PST[t][(7 - Math.floor(i / 8)) * 8 + (i % 8)];
      else sc += VAL[t] + PST[t][i];
    }
    return sc;
  }
  const order = ms => ms.sort((a, b) => ((b.captured ? VAL[b.captured.toLowerCase()] * 10 - VAL[b.piece.toLowerCase()] : 0) + (b.promo ? 800 : 0)) - ((a.captured ? VAL[a.captured.toLowerCase()] * 10 - VAL[a.piece.toLowerCase()] : 0) + (a.promo ? 800 : 0)));

  let nodes = 0;
  function quiesce(s, alpha, beta, depth) {
    nodes++;
    const stand = evaluate(s) * (s.turn === 'w' ? 1 : -1);
    if (stand >= beta) return beta;
    if (alpha < stand) alpha = stand;
    if (depth <= 0) return alpha;
    const caps = order(legal(s).filter(m => m.captured || m.promo));
    for (const m of caps) {
      const v = -quiesce(make(s, m), -beta, -alpha, depth - 1);
      if (v >= beta) return beta;
      if (v > alpha) alpha = v;
    }
    return alpha;
  }
  function search(s, depth, alpha, beta, ply, qdepth) {
    nodes++;
    const moves = legal(s);
    if (!moves.length) return inCheck(s) ? -100000 + ply : 0;
    if (depth === 0) return qdepth ? quiesce(s, alpha, beta, qdepth) : evaluate(s) * (s.turn === 'w' ? 1 : -1);
    for (const m of order(moves)) {
      const v = -search(make(s, m), depth - 1, -beta, -alpha, ply + 1, qdepth);
      if (v >= beta) return beta;
      if (v > alpha) alpha = v;
    }
    return alpha;
  }
  // level: 0 beginner .. 3 advanced
  function bestMove(s, level) {
    const cfg = [{ d: 1, q: 0, noise: 220, blunder: 0.35 }, { d: 2, q: 2, noise: 90, blunder: 0.12 }, { d: 2, q: 4, noise: 25, blunder: 0.03 }, { d: 3, q: 6, noise: 0, blunder: 0 }][level] || { d: 2, q: 2, noise: 50, blunder: 0 };
    const moves = order(legal(s));
    if (!moves.length) return null;
    if (Math.random() < cfg.blunder) return moves[Math.floor(Math.random() * moves.length)];
    let best = null, bestV = -Infinity;
    for (const m of moves) {
      let v = -search(make(s, m), cfg.d - 1, -Infinity, Infinity, 1, cfg.q);
      if (cfg.noise) v += (Math.random() - 0.5) * cfg.noise;
      if (v > bestV) { bestV = v; best = m; }
    }
    return best;
  }

  // Score every root move (side-to-move view). Returns { moves:[{m, v}], best, bestV, whiteV }
  function analyse(s, depth, q) {
    const moves = order(legal(s));
    if (!moves.length) { const v = inCheck(s) ? -100000 : 0; return { moves: [], best: null, bestV: v, whiteV: s.turn === 'w' ? v : -v }; }
    const out = moves.map(m => ({ m, v: -search(make(s, m), depth - 1, -Infinity, Infinity, 1, q) }));
    out.sort((a, b) => b.v - a.v);
    const bestV = out[0].v;
    return { moves: out, best: out[0].m, bestV, whiteV: s.turn === 'w' ? bestV : -bestV };
  }

  return { parseFEN, toFEN, legal, make, status, inCheck, isMate, mateMoves, forcesMate2, bestMove, analyse, sqName, sqIndex, colorOf, evaluate, attacked };
})();


export { Chess };
