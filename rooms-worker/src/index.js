/**
 * ghomayda-rooms — live-room registry + presence/friends/invites for the hide-and-seek game.
 *
 * One Worker + one Durable Object (SQLite backend) holds open rooms, player presence,
 * and pending invites. Everything is serialized through a single DO instance
 * (idFromName('global')) so reads and writes never race.
 *
 * Routes (all JSON, CORS open):
 *   GET    /api/health                        -> {ok:true, now, service, liveMs}
 *   GET    /api/rooms                         -> {ok:true, now, liveMs, rooms:[{code,name,players,created,lastSeen,age}]}
 *   POST   /api/rooms   {code,name,players}   -> register or refresh a room  {ok:true, created, room}
 *   POST   /api/rooms/leave {code}            -> remove a room {ok:true, removed, code}
 *   DELETE /api/rooms/<code>                  -> remove a room {ok:true, removed, code}
 *
 *   POST   /api/player  {pid,name,room}       -> presence heartbeat  {ok:true}
 *   GET    /api/friends?pids=AAA,BBB          -> [{pid,name,online,room}]   (bare array)
 *   POST   /api/invite  {from,to:[pid...],room,name} -> {ok:true, sent:int}
 *   GET    /api/invites?pid=X                 -> [{from,name,room,at}]      (bare array, newest first)
 *
 * Rooms are "live" while now - lastSeen < 30s. Players are "online" while now - lastSeen < 45s.
 * Expired rows are pruned lazily on read.
 */

const LIVE_MS = 30 * 1000;
const PRUNE_MS = 10 * 60 * 1000;

const ONLINE_MS = 45 * 1000;
const PLAYER_PRUNE_MS = 24 * 60 * 60 * 1000;

const INVITE_TTL_MS = 10 * 60 * 1000;
const MAX_INVITES_PER_PID = 20;

const MAX_ROOMS = 200;
const MAX_FRIEND_PIDS = 50;
const MAX_INVITE_TARGETS = 20;

const CODE_RE = /^[0-9]{4,8}$/;
const PID_RE = /^[A-Za-z0-9_-]{4,24}$/;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '86400',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS },
  });
}

function bad(msg, status = 400) {
  return json({ ok: false, error: msg }, status);
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) {
      return json(
        {
          ok: true,
          service: 'ghomayda-rooms',
          routes: [
            '/api/health',
            '/api/rooms',
            '/api/player',
            '/api/friends',
            '/api/invite',
            '/api/invites',
          ],
        },
        200
      );
    }
    // Everything is serialized through a single Durable Object instance.
    const stub = env.ROOMS.get(env.ROOMS.idFromName('global'));
    try {
      return await stub.fetch(request);
    } catch (err) {
      return bad('registry error: ' + (err && err.message ? err.message : String(err)), 500);
    }
  },
};

export class Rooms {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS rooms (
      code      TEXT PRIMARY KEY,
      name      TEXT NOT NULL DEFAULT '',
      players   INTEGER NOT NULL DEFAULT 1,
      created   INTEGER NOT NULL,
      last_seen INTEGER NOT NULL
    )`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS rooms_last_seen ON rooms(last_seen)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS players (
      pid       TEXT PRIMARY KEY,
      name      TEXT NOT NULL DEFAULT '',
      room      TEXT NOT NULL DEFAULT '',
      last_seen INTEGER NOT NULL
    )`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS players_last_seen ON players(last_seen)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS invites (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      from_pid TEXT NOT NULL,
      to_pid   TEXT NOT NULL,
      room     TEXT NOT NULL DEFAULT '',
      name     TEXT NOT NULL DEFAULT '',
      at       INTEGER NOT NULL
    )`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS invites_to ON invites(to_pid, at)`);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '');
    const method = request.method;
    const now = Date.now();

    if (path === '/api/health' && method === 'GET') {
      return json({ ok: true, now, service: 'ghomayda-rooms', liveMs: LIVE_MS });
    }

    /* ---------------- rooms ---------------- */

    if (path === '/api/rooms' && method === 'GET') {
      this.prune(now);
      const rows = [...this.sql.exec(
        `SELECT code, name, players, created, last_seen FROM rooms
          WHERE last_seen > ? ORDER BY created DESC LIMIT ?`,
        now - LIVE_MS, MAX_ROOMS
      )];
      return json({
        ok: true,
        now,
        liveMs: LIVE_MS,
        rooms: rows.map((r) => ({
          code: r.code,
          name: r.name,
          players: r.players,
          created: r.created,
          lastSeen: r.last_seen,
          age: now - r.last_seen,
        })),
      });
    }

    if (path === '/api/rooms' && method === 'POST') {
      const body = await readJson(request);
      if (!body) return bad('invalid JSON body');
      const code = String(body.code == null ? '' : body.code).trim();
      if (!CODE_RE.test(code)) return bad('code must be 4-8 digits');
      const name = cleanName(body.name);
      const players = clampPlayers(body.players);

      this.prune(now);
      const existing = [...this.sql.exec('SELECT created FROM rooms WHERE code = ?', code)][0];
      if (!existing) {
        const count = [...this.sql.exec('SELECT COUNT(*) AS n FROM rooms WHERE last_seen > ?', now - LIVE_MS)][0].n;
        if (count >= MAX_ROOMS) return bad('registry full, try again later', 429);
        this.sql.exec(
          'INSERT INTO rooms (code, name, players, created, last_seen) VALUES (?, ?, ?, ?, ?)',
          code, name, players, now, now
        );
      } else {
        this.sql.exec(
          'UPDATE rooms SET name = ?, players = ?, last_seen = ? WHERE code = ?',
          name, players, now, code
        );
      }
      const row = [...this.sql.exec('SELECT code, name, players, created, last_seen FROM rooms WHERE code = ?', code)][0];
      return json({
        ok: true,
        created: !existing,
        room: { code: row.code, name: row.name, players: row.players, created: row.created, lastSeen: row.last_seen, age: 0 },
      });
    }

    let leaveCode = null;
    if (path === '/api/rooms/leave' && method === 'POST') {
      const body = await readJson(request);
      if (!body) return bad('invalid JSON body');
      leaveCode = String(body.code == null ? '' : body.code).trim();
    } else if (path.startsWith('/api/rooms/') && (method === 'DELETE' || method === 'POST')) {
      leaveCode = decodeURIComponent(path.slice('/api/rooms/'.length));
    }
    if (leaveCode !== null) {
      if (!CODE_RE.test(leaveCode)) return bad('code must be 4-8 digits');
      const before = [...this.sql.exec('SELECT code FROM rooms WHERE code = ?', leaveCode)][0];
      this.sql.exec('DELETE FROM rooms WHERE code = ?', leaveCode);
      return json({ ok: true, removed: !!before, code: leaveCode });
    }

    /* ---------------- player presence ---------------- */

    if (path === '/api/player' && method === 'POST') {
      const body = await readJson(request);
      if (!body) return bad('invalid JSON body');
      const pid = cleanPid(body.pid);
      if (!pid) return bad('pid must be 4-24 chars of A-Z a-z 0-9 _ -');
      const name = cleanName(body.name);
      const room = cleanRoom(body.room);
      if (String(body.room == null ? '' : body.room).trim() && !room) {
        return bad('room must be 4-8 digits or empty');
      }

      this.prunePlayers(now);
      const existing = [...this.sql.exec('SELECT pid FROM players WHERE pid = ?', pid)][0];
      if (existing) {
        this.sql.exec('UPDATE players SET name = ?, room = ?, last_seen = ? WHERE pid = ?', name, room, now, pid);
      } else {
        this.sql.exec('INSERT INTO players (pid, name, room, last_seen) VALUES (?, ?, ?, ?)', pid, name, room, now);
      }
      return json({ ok: true });
    }

    if (path === '/api/friends' && method === 'GET') {
      const raw = url.searchParams.get('pids') || '';
      const wanted = [];
      for (const part of raw.split(',')) {
        const pid = cleanPid(part);
        if (pid && !wanted.includes(pid)) wanted.push(pid);
        if (wanted.length >= MAX_FRIEND_PIDS) break;
      }
      if (!wanted.length) return json([]);
      const placeholders = wanted.map(() => '?').join(',');
      const rows = [...this.sql.exec(
        `SELECT pid, name, room, last_seen FROM players WHERE pid IN (${placeholders})`,
        ...wanted
      )];
      const byPid = new Map(rows.map((r) => [r.pid, r]));
      return json(
        wanted.map((pid) => {
          const r = byPid.get(pid);
          if (!r) return { pid, name: '', online: false, room: '' };
          return {
            pid,
            name: r.name,
            online: now - r.last_seen < ONLINE_MS,
            room: r.room,
          };
        })
      );
    }

    /* ---------------- invites ---------------- */

    if (path === '/api/invite' && method === 'POST') {
      const body = await readJson(request);
      if (!body) return bad('invalid JSON body');
      const from = cleanPid(body.from);
      if (!from) return bad('from must be a valid pid');
      const room = cleanRoom(body.room);
      if (!room) return bad('room must be 4-8 digits');
      const name = cleanName(body.name);

      let list = body.to;
      if (typeof list === 'string') list = list.split(',');
      if (!Array.isArray(list)) return bad('to must be an array of pids');
      const targets = [];
      for (const t of list) {
        const pid = cleanPid(t);
        if (pid && pid !== from && !targets.includes(pid)) targets.push(pid);
        if (targets.length >= MAX_INVITE_TARGETS) break;
      }
      if (!targets.length) return bad('to must contain at least one valid pid');

      this.pruneInvites(now);
      for (const to of targets) {
        this.sql.exec(
          'INSERT INTO invites (from_pid, to_pid, room, name, at) VALUES (?, ?, ?, ?, ?)',
          from, to, room, name, now
        );
        // keep only the newest MAX_INVITES_PER_PID per recipient
        this.sql.exec(
          `DELETE FROM invites WHERE to_pid = ? AND id NOT IN (
             SELECT id FROM invites WHERE to_pid = ? ORDER BY at DESC, id DESC LIMIT ?
           )`,
          to, to, MAX_INVITES_PER_PID
        );
      }
      return json({ ok: true, sent: targets.length });
    }

    if (path === '/api/invites' && method === 'GET') {
      const pid = cleanPid(url.searchParams.get('pid'));
      if (!pid) return bad('pid is required');
      this.pruneInvites(now);
      const rows = [...this.sql.exec(
        `SELECT from_pid, name, room, at FROM invites
          WHERE to_pid = ? AND at > ? ORDER BY at DESC, id DESC LIMIT ?`,
        pid, now - INVITE_TTL_MS, MAX_INVITES_PER_PID
      )];
      return json(rows.map((r) => ({ from: r.from_pid, name: r.name, room: r.room, at: r.at })));
    }

    return bad('not found', 404);
  }

  prune(now) {
    this.sql.exec('DELETE FROM rooms WHERE last_seen < ?', now - PRUNE_MS);
  }

  prunePlayers(now) {
    this.sql.exec('DELETE FROM players WHERE last_seen < ?', now - PLAYER_PRUNE_MS);
  }

  pruneInvites(now) {
    this.sql.exec('DELETE FROM invites WHERE at < ?', now - INVITE_TTL_MS);
  }
}

async function readJson(request) {
  try {
    const text = await request.text();
    if (!text) return {};
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function cleanName(v) {
  // control chars and angle brackets never leave here: names are user-supplied and a client
  // that renders them with innerHTML must not be able to run anything.
  const s = String(v == null ? '' : v)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[<>]/g, '')
    .trim();
  return s.slice(0, 40);
}

function cleanPid(v) {
  const s = String(v == null ? '' : v).trim();
  return PID_RE.test(s) ? s : '';
}

function cleanRoom(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  return CODE_RE.test(s) ? s : '';
}

function clampPlayers(v) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(n, 99);
}
