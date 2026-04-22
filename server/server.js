// ============================================================
// Bon Bon: Chico's First Rodeo — Game Server
// Express + WebSocket + NeDB (pure JS, no native deps)
// ============================================================
'use strict';

// Load .env if present
try {
  require('fs').readFileSync(require('path').join(__dirname,'.env'),'utf8')
    .split('\n').forEach(l => {
      const [k,...v]=l.split('=');
      if(k&&k.trim()&&!k.startsWith('#')) process.env[k.trim()]=v.join('=').trim();
    });
} catch(_) {}

const express  = require('express');
const http     = require('http');
const { WebSocketServer, WebSocket } = require('ws');
const bcrypt   = require('bcryptjs');
const jwt      = require('jsonwebtoken');
const cors     = require('cors');
const { v4: uuid } = require('uuid');
const db       = require('./db');

const PORT         = parseInt(process.env.PORT || '3000', 10);
const JWT_SECRET   = process.env.JWT_SECRET || 'bonbon_dev_secret_CHANGE_ME';
const STARTING_BAL = parseFloat(process.env.STARTING_BALANCE || '100');
const ADMIN_TOKEN  = process.env.ADMIN_TOKEN || 'bonbon_admin_CHANGE_ME';
const SALT_ROUNDS  = 10;

// ── Anti-cheat: in-memory win streak tracker ─────────────────
const winStreaks = new Map(); // userId → { streak, lastAt }
function recordResult(userId, isWin) {
  const cur = winStreaks.get(userId) || { streak: 0, lastAt: 0 };
  cur.streak = isWin ? cur.streak + 1 : 0;
  cur.lastAt = Date.now();
  winStreaks.set(userId, cur);
  return cur.streak;
}

if (JWT_SECRET === 'bonbon_dev_secret_CHANGE_ME') {
  console.warn('[WARN] Using default JWT_SECRET — set JWT_SECRET in .env before deploying!');
}

// ── Payout formula (mirrors frontend) ───────────────────────
function calcPayout(lvlsCleared, bet, diffMult, maxMult) {
  if (!bet) return 0;
  const effective = Math.max(0, lvlsCleared - 9);
  if (effective === 0) return 0;
  const base  = effective * 0.12 * diffMult;
  const bonus = Math.floor(effective / 5) * 0.35;
  const gross = (base + bonus) * bet;
  return +Math.min(gross * 0.70, bet * maxMult).toFixed(2);
}

const BET_TIERS = [
  { amt:0,  diff:1.0,  maxMult:0 },
  { amt:1,  diff:1.2,  maxMult:8 },
  { amt:5,  diff:1.45, maxMult:8 },
  { amt:10, diff:1.8,  maxMult:8 },
  { amt:25, diff:2.2,  maxMult:8 },
  { amt:50, diff:2.8,  maxMult:8 },
];

async function computeHouseMult(userId, tierAmt) {
  if (tierAmt < 5) return 1.0;
  const st = await db.betStats.get(userId, tierAmt);
  if (!st || st.runs < 4) return 0.88;
  const wr = st.wins / st.runs;
  if (wr > 0.70) return 1.5;
  if (wr > 0.55) return 1.2;
  return 1.0;
}

// ── Express ──────────────────────────────────────────────────
const app = express();
app.use(cors({ origin: '*' }));
app.use(express.json());
app.use(express.static(require('path').join(__dirname, '..'))); // serves bonbon.html

// Auth middleware
async function auth(req, res, next) {
  const hdr = req.headers.authorization || '';
  const token = hdr.startsWith('Bearer ') ? hdr.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'No token' });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = await db.users.findById(payload.id);
    if (!user) return res.status(401).json({ error: 'User not found' });
    req.user = user;
    next();
  } catch (e) {
    return res.status(401).json({ error: 'Invalid token' });
  }
}

// ── Routes ───────────────────────────────────────────────────

// POST /api/register
app.post('/api/register', async (req, res) => {
  try {
    const { username='', email='', password='' } = req.body || {};
    if (!username || !email || !password)
      return res.status(400).json({ error: 'username, email and password required' });
    if (username.length < 3 || username.length > 20)
      return res.status(400).json({ error: 'Username must be 3–20 characters' });
    if (!/^[a-zA-Z0-9_]+$/.test(username))
      return res.status(400).json({ error: 'Username: letters, numbers, underscores only' });
    if (password.length < 6)
      return res.status(400).json({ error: 'Password must be at least 6 characters' });

    const existing = await db.users.findByUsername(username) || await db.users.findByEmail(email);
    if (existing) return res.status(409).json({ error: 'Username or email already taken' });

    const hash = await bcrypt.hash(password, SALT_ROUNDS);
    const doc = await db.users.create({
      username, usernameLower: username.toLowerCase(),
      email, emailLower: email.toLowerCase(),
      password_hash: hash, balance: STARTING_BAL,
      created_at: Date.now(),
    });

    const token = jwt.sign({ id: doc._id, username }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ token, username, balance: STARTING_BAL });
  } catch (e) {
    if (e.errorType === 'uniqueViolated')
      return res.status(409).json({ error: 'Username or email already taken' });
    console.error(e);
    res.status(500).json({ error: 'Registration failed' });
  }
});

// POST /api/login
app.post('/api/login', async (req, res) => {
  try {
    const { username='', password='' } = req.body || {};
    if (!username || !password)
      return res.status(400).json({ error: 'username and password required' });
    const user = await db.users.findByUsername(username);
    if (!user) return res.status(401).json({ error: 'Invalid username or password' });
    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) return res.status(401).json({ error: 'Invalid username or password' });
    const token = jwt.sign({ id: user._id, username: user.username }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ token, username: user.username, balance: user.balance });
  } catch (e) {
    res.status(500).json({ error: 'Login failed' });
  }
});

// GET /api/me
app.get('/api/me', auth, (req, res) => {
  const u = req.user;
  res.json({ id: u._id, username: u.username, balance: u.balance });
});

// GET /api/leaderboard
app.get('/api/leaderboard', async (req, res) => {
  try { res.json(await db.leaderboard.top50()); }
  catch (e) { res.status(500).json({ error: 'Failed' }); }
});

// GET /api/stats
app.get('/api/stats', auth, async (req, res) => {
  const stats = {};
  for (const t of BET_TIERS) {
    const s = await db.betStats.get(req.user._id, t.amt);
    stats[t.amt] = s || { runs:0, wins:0, total_wagered:0, total_won:0 };
  }
  res.json(stats);
});

// POST /api/match/start  — VS House
app.post('/api/match/start', auth, async (req, res) => {
  try {
    const { tier_amt } = req.body || {};
    const tier = BET_TIERS.find(t => t.amt === tier_amt);
    if (!tier) return res.status(400).json({ error: 'Invalid tier' });
    const user = req.user;
    if (tier.amt > 0 && user.balance < tier.amt)
      return res.status(400).json({ error: 'Insufficient balance' });

    if (tier.amt > 0) {
      await db.users.updateBalance(user._id, +(user.balance - tier.amt).toFixed(2));
    }

    const matchId = uuid();
    await db.matches.create({ id: matchId, mode:'house', p1_id: user._id, bet_amount: tier.amt, status:'active', created_at: Date.now() });

    const houseMult = await computeHouseMult(user._id, tier.amt);
    res.json({
      match_id: matchId,
      balance: tier.amt > 0 ? +(user.balance - tier.amt).toFixed(2) : user.balance,
      house_mult: houseMult,
      diff_mult: tier.diff,
      max_mult: tier.maxMult,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to start match' });
  }
});

// POST /api/match/finish  — VS House result
app.post('/api/match/finish', auth, async (req, res) => {
  try {
    const { match_id, levels_cleared=0, score=0 } = req.body || {};
    const match = await db.matches.findById(match_id);
    if (!match) return res.status(404).json({ error: 'Match not found' });
    if (match.p1_id !== req.user._id) return res.status(403).json({ error: 'Not your match' });
    if (match.status !== 'active') return res.status(409).json({ error: 'Match already complete' });

    const tier = BET_TIERS.find(t => t.amt === match.bet_amount) || BET_TIERS[0];
    const houseMult = await computeHouseMult(req.user._id, match.bet_amount);
    const payout = calcPayout(levels_cleared, match.bet_amount, tier.diff / houseMult, tier.maxMult);
    const isWin  = payout > match.bet_amount;
    const user   = req.user;

    const newBal = +(user.balance + payout).toFixed(2);
    await db.users.updateBalance(user._id, newBal);
    await db.betStats.upsert(user._id, match.bet_amount, isWin, match.bet_amount, payout);
    await db.leaderboard.upsert(user._id, user.username, score, levels_cleared || 1, isWin);
    await db.matches.update(match_id, { status:'complete', p1_level: levels_cleared, p1_score: score, payout, completed_at: Date.now() });

    // ── Anti-cheat checks ──
    const streak = recordResult(user._id, isWin);
    const flags = [];
    if (match.bet_amount >= 5 && streak >= 3)
      flags.push(`win_streak_${streak}_at_$${match.bet_amount}`);
    if (levels_cleared >= 20 && match.bet_amount > 0)
      flags.push(`reached_level_${levels_cleared}_bet_$${match.bet_amount}`);
    const sessionMs = Date.now() - match.created_at;
    const minExpected = levels_cleared * 25000; // 25s min per level
    if (levels_cleared >= 5 && match.bet_amount > 0 && sessionMs < minExpected)
      flags.push(`suspiciously_fast_${Math.round(sessionMs/1000)}s_for_${levels_cleared}_levels`);

    if (flags.length) {
      const alert = { user_id: user._id, username: user.username, match_id, bet: match.bet_amount, payout, levels_cleared, score, flags, flagged_at: Date.now() };
      await db.suspicious.flag(alert).catch(()=>{});
      console.warn('[ANTI-CHEAT]', JSON.stringify(alert));
    }

    // Store replay for high-level money games
    if (levels_cleared >= 20 && match.bet_amount > 0) {
      await db.replays.store({ match_id, user_id: user._id, username: user.username, bet: match.bet_amount, payout, levels_cleared, score, flags, created_at: Date.now() }).catch(()=>{});
    }

    res.json({ payout, balance: newBal, win: isWin, streak: isWin ? streak : 0 });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to finish match' });
  }
});

// GET /api/health
app.get('/api/health', (req, res) => {
  res.json({ status:'ok', players_online: clients.size, queue_length: queue.length, active_rooms: rooms.size });
});

// POST /api/match/telemetry — client anti-cheat data
app.post('/api/match/telemetry', auth, async (req, res) => {
  try {
    const { match_id, mouse_flags=[], input_flags=[], max_mouse_speed=0, key_timing_sigma=999 } = req.body || {};
    const flags = [...mouse_flags, ...input_flags];
    if (!flags.length) return res.json({ ok: true });
    const alert = {
      user_id: req.user._id, username: req.user.username, match_id,
      source: 'client', flags, max_mouse_speed, key_timing_sigma,
      flagged_at: Date.now(),
    };
    await db.suspicious.flag(alert).catch(()=>{});
    console.warn('[ANTI-CHEAT CLIENT]', JSON.stringify(alert));
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'Failed' }); }
});

// Admin middleware — requires X-Admin-Token header
function adminAuth(req, res, next) {
  if (req.headers['x-admin-token'] !== ADMIN_TOKEN)
    return res.status(403).json({ error: 'Forbidden' });
  next();
}

// GET /api/admin/suspicious — list flagged sessions
app.get('/api/admin/suspicious', adminAuth, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit||'100'),500);
    const flags = await db.suspicious.recent(limit);
    res.json({ count: flags.length, flags });
  } catch(e) { res.status(500).json({ error: 'Failed' }); }
});

// GET /api/admin/replays — list high-level session replays
app.get('/api/admin/replays', adminAuth, async (req, res) => {
  try {
    const list = await db.replays.list(100);
    res.json({ count: list.length, replays: list });
  } catch(e) { res.status(500).json({ error: 'Failed' }); }
});

// GET /api/admin/win-streaks — current in-memory streaks
app.get('/api/admin/win-streaks', adminAuth, (req, res) => {
  const streaks = [];
  for (const [userId, data] of winStreaks) {
    if (data.streak >= 2) streaks.push({ userId, ...data });
  }
  streaks.sort((a,b) => b.streak - a.streak);
  res.json({ streaks });
});

// ── WebSocket — Online PvP Matchmaking ───────────────────────
const httpServer = http.createServer(app);
const wss = new WebSocketServer({ server: httpServer });

const clients = new Map();   // userId → ws
const queue   = [];          // [ { userId, username, bet, ws } ]
const rooms   = new Map();   // roomId → room

function wsAuth(token) {
  try { return jwt.verify(token, JWT_SECRET); } catch (_) { return null; }
}
function send(ws, data) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}

wss.on('connection', (ws) => {
  let me = null;

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return; }

    // ── auth ──
    if (msg.type === 'auth') {
      const payload = wsAuth(msg.token);
      if (!payload) return send(ws, { type:'error', msg:'Invalid token' });
      me = await db.users.findById(payload.id);
      if (!me) return send(ws, { type:'error', msg:'User not found' });
      clients.set(me._id, ws);
      send(ws, { type:'authed', username: me.username });
      return;
    }

    if (!me) return send(ws, { type:'error', msg:'Not authenticated' });

    // ── join queue ──
    if (msg.type === 'join_queue') {
      const bet = Number(msg.bet) || 0;
      const freshUser = await db.users.findById(me._id);
      if (bet > 0 && freshUser.balance < bet)
        return send(ws, { type:'error', msg:'Insufficient balance' });

      // Remove from any existing queue slot
      const qi = queue.findIndex(q => q.userId === me._id);
      if (qi !== -1) queue.splice(qi, 1);

      const oppIdx = queue.findIndex(q => q.bet === bet && q.userId !== me._id);
      if (oppIdx !== -1) {
        const opp = queue.splice(oppIdx, 1)[0];
        const roomId   = uuid();
        const matchId  = uuid();

        // Deduct bets
        if (bet > 0) {
          const myUser  = await db.users.findById(me._id);
          const oppUser = await db.users.findById(opp.userId);
          await db.users.updateBalance(me._id,  +(myUser.balance  - bet).toFixed(2));
          await db.users.updateBalance(opp.userId, +(oppUser.balance - bet).toFixed(2));
        }

        await db.matches.create({ id: matchId, mode:'pvp', p1_id: opp.userId, p2_id: me._id, bet_amount: bet, status:'active', created_at: Date.now() });

        const room = {
          roomId, matchId, bet,
          p1: { userId: opp.userId, username: opp.username, ws: opp.ws, level:null, score:null },
          p2: { userId: me._id,     username: me.username,  ws,          level:null, score:null },
          complete: false,
        };
        rooms.set(roomId, room);

        send(opp.ws, { type:'match_found', room_id:roomId, match_id:matchId, opponent:me.username,  bet, you:'p1' });
        send(ws,     { type:'match_found', room_id:roomId, match_id:matchId, opponent:opp.username, bet, you:'p2' });
        console.log(`[PvP] ${roomId}: ${opp.username} vs ${me.username} @ $${bet}`);
      } else {
        queue.push({ userId: me._id, username: me.username, bet, ws });
        send(ws, { type:'in_queue', bet, queue_pos: queue.length });
        console.log(`[Queue] ${me.username} waiting @ $${bet} (total: ${queue.length})`);
      }
      return;
    }

    // ── leave queue ──
    if (msg.type === 'leave_queue') {
      const qi = queue.findIndex(q => q.userId === me._id);
      if (qi !== -1) queue.splice(qi, 1);
      send(ws, { type:'left_queue' });
      return;
    }

    // ── submit result ──
    if (msg.type === 'pvp_result') {
      const room = rooms.get(msg.room_id);
      if (!room || room.complete) return;
      const isP1 = room.p1.userId === me._id;
      const isP2 = room.p2 && room.p2.userId === me._id;
      if (!isP1 && !isP2) return;
      const mySlot  = isP1 ? room.p1 : room.p2;
      const oppSlot = isP1 ? room.p2 : room.p1;
      mySlot.level = Number(msg.levels_cleared) || 0;
      mySlot.score = Number(msg.score) || 0;
      send(oppSlot.ws, { type:'opponent_done', opponent: me.username, level: mySlot.level, score: mySlot.score });
      send(ws, { type:'result_received', level: mySlot.level });
      if (room.p1.level !== null && room.p2 && room.p2.level !== null) {
        room.complete = true;
        resolvePvP(room).catch(console.error);
      }
      return;
    }

    if (msg.type === 'ping') send(ws, { type:'pong' });
  });

  ws.on('close', async () => {
    if (!me) return;
    clients.delete(me._id);
    const qi = queue.findIndex(q => q.userId === me._id);
    if (qi !== -1) queue.splice(qi, 1);

    for (const [roomId, room] of rooms) {
      if (room.complete) continue;
      const isP1 = room.p1.userId === me._id;
      const isP2 = room.p2 && room.p2.userId === me._id;
      if (!isP1 && !isP2) continue;
      room.complete = true;
      const winner = isP1 ? room.p2 : room.p1;
      if (winner && room.bet > 0) {
        const pot = +(room.bet * 2 * 0.90).toFixed(2);
        const wu  = await db.users.findById(winner.userId);
        await db.users.updateBalance(winner.userId, +(wu.balance + pot).toFixed(2));
        send(winner.ws, { type:'pvp_over', result:'win', reason:'opponent_disconnected', payout:pot, your_level: winner.level||0, opp_level:0 });
      }
      rooms.delete(roomId);
    }
    console.log(`[WS] Disconnected: ${me.username}`);
  });
});

async function resolvePvP(room) {
  const { p1, p2, bet, matchId } = room;
  const pot = +(bet * 2 * 0.90).toFixed(2);

  let winnerId = null, winnerSlot = null, loserSlot = null, result = 'tie';
  if      (p1.level > p2.level)  { winnerId = p1.userId; winnerSlot = p1; loserSlot = p2; result = 'win'; }
  else if (p2.level > p1.level)  { winnerId = p2.userId; winnerSlot = p2; loserSlot = p1; result = 'win'; }
  else if (p1.score > p2.score)  { winnerId = p1.userId; winnerSlot = p1; loserSlot = p2; result = 'win'; }
  else if (p2.score > p1.score)  { winnerId = p2.userId; winnerSlot = p2; loserSlot = p1; result = 'win'; }

  if (result === 'win') {
    const wu = await db.users.findById(winnerSlot.userId);
    await db.users.updateBalance(winnerSlot.userId, +(wu.balance + pot).toFixed(2));
    await db.leaderboard.upsert(winnerSlot.userId, winnerSlot.username, winnerSlot.score||0, winnerSlot.level||1, true);
    await db.leaderboard.upsert(loserSlot.userId,  loserSlot.username,  loserSlot.score||0,  loserSlot.level||1,  false);
    send(winnerSlot.ws, { type:'pvp_over', result:'win',  opponent: loserSlot.username,  payout: pot,  your_level: winnerSlot.level, opp_level: loserSlot.level });
    send(loserSlot.ws,  { type:'pvp_over', result:'loss', opponent: winnerSlot.username, payout: 0,    your_level: loserSlot.level,  opp_level: winnerSlot.level });
  } else {
    const refund = +(bet * 0.90).toFixed(2);
    for (const slot of [p1, p2]) {
      const u = await db.users.findById(slot.userId);
      await db.users.updateBalance(slot.userId, +(u.balance + refund).toFixed(2));
      send(slot.ws, { type:'pvp_over', result:'tie', payout: refund, your_level: slot.level, opp_level: slot===p1?p2.level:p1.level });
    }
  }

  await db.betStats.upsert(p1.userId, bet, winnerId===p1.userId, bet, winnerId===p1.userId?pot:0);
  await db.betStats.upsert(p2.userId, bet, winnerId===p2.userId, bet, winnerId===p2.userId?pot:0);
  await db.matches.update(matchId, { status:'complete', p1_level:p1.level, p2_level:p2.level, p1_score:p1.score, p2_score:p2.score, winner_id: winnerId, payout: result==='win'?pot:+(bet*0.90).toFixed(2)*2, completed_at: Date.now() });

  rooms.delete(room.roomId);
  console.log(`[PvP] ${room.roomId} done — ${winnerSlot ? winnerSlot.username+' wins $'+pot : 'TIE'}`);
}

// ── Start ────────────────────────────────────────────────────
httpServer.listen(PORT, () => {
  console.log(`\n🤠 Bon Bon Server → http://localhost:${PORT}`);
  console.log(`   Game    : http://localhost:${PORT}/bonbon.html`);
  console.log(`   API     : http://localhost:${PORT}/api`);
  console.log(`   WS      : ws://localhost:${PORT}\n`);
});
