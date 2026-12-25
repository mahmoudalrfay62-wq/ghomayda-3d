/**
 * ghomayda-rooms — tiny live-room registry for the hide-and-seek game.
 *
 * One Worker + one Durable Object (SQLite backend) holds a list of open rooms.
 * Clients poll GET /api/rooms every 3-5s to see rooms whose heartbeat is <30s old.
 *
 * Routes (all JSON, CORS open):
 *   GET    /api/health                  -> {ok:true, now}
 *   GET    /api/rooms                   -> {ok:true, now, liveMs:30000, rooms:[{code,name,players,created,lastSeen,age}]}
 *   POST   /api/rooms   {code,name,players}   -> register or refresh a room (heartbeat) {ok:true, room, created:bool}
 *   POST   /api/rooms/leave {code}            -> remove a room {ok:true, removed:bool}
 *   DELETE /api/rooms/<code>                  -> remove a room {ok:true, removed:bool}
 *
 * A room is "live" while now - lastSeen < LIVE_MS (30s). Expired rows are pruned
 * lazily on read (anything older than PRUNE_MS = 10 minutes is deleted).
 */

const LIVE_MS = 30 * 1000;
const PRUNE_MS = 10 * 60 * 1000;
const MAX_ROOMS = 200;
const CODE_RE = /^[0-9]{4,8}$/;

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
      return json({ ok: true, service: 'ghomayda-rooms', routes: ['/api/health', '/api/rooms'] }, 200);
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
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '');
    const method = request.method;
    const now = Date.now();

    if (path === '/api/health' && method === 'GET') {
      return json({ ok: true, now, service: 'ghomayda-rooms', liveMs: LIVE_MS });
    }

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

    return bad('not found', 404);
  }

  prune(now) {
    this.sql.exec('DELETE FROM rooms WHERE last_seen < ?', now - PRUNE_MS);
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
  const s = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return s.slice(0, 40);
}

function clampPlayers(v) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(n, 99);
}
