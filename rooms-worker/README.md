# ghomayda-rooms

Live-room registry for the hide-and-seek game (الغميضة). One Worker + one Durable Object
(SQLite-backed) that keeps a small list of open rooms so players can find each other
without the public PeerJS cloud (its `/peerjs/peers` endpoint is disabled / 404).

The game keeps using PeerJS with a 6-digit room code. This service only answers
"which rooms are open right now, and who is in them". PeerJS still carries the media.

## Layout

```
wrangler.toml      worker config: name ghomayda-rooms, DO binding ROOMS, sqlite migration v1
src/index.js       Worker entry + Rooms Durable Object (all logic, ~180 lines)
test.mjs           end-to-end test: register, list, register 2nd, heartbeat, leave, list
```

## API

Deployed at: **https://ghomayda-rooms.mahmoudalrfay62.workers.dev**
(Workers subdomain `mahmoudalrfay62`, account id `6c44703c7bdafcaf45aedaf457841294`)

All responses are JSON, `content-type: application/json`, `cache-control: no-store`,
and CORS `access-control-allow-origin: *` (so the GitHub Pages game can call it directly).

### GET /api/health
```json
{ "ok": true, "now": 1798225700000, "service": "ghomayda-rooms", "liveMs": 30000 }
```

### GET /api/rooms
Returns the rooms seen in the last 30 seconds.
```json
{
  "ok": true,
  "now": 1798225700000,
  "liveMs": 30000,
  "rooms": [
    { "code": "482913", "name": "محمود", "players": 2, "created": 1798225640000, "lastSeen": 1798225698000, "age": 2000 }
  ]
}
```
- `rooms` is newest-first, capped at 200.
- `age` is milliseconds since that room's last heartbeat, so the client can grey out a room
  that is about to expire without trusting its own clock.
- Expired rows (older than 10 minutes) are pruned lazily on read.

### POST /api/rooms
Register a room, or refresh it (heartbeat). Call it every 5s while the room is open.
```json
{ "code": "482913", "name": "محمود", "players": 2 }
```
- `code` (required): 4-8 digits, matched with `/^[0-9]{4,8}$/`. The game uses 6.
- `name` (optional): host display name, trimmed to 40 chars, control chars stripped.
- `players` (optional): integer 1-99, defaults to 1.

Response:
```json
{ "ok": true, "created": true, "room": { "code": "482913", "name": "محمود", "players": 2, "created": 1798225640000, "lastSeen": 1798225640000, "age": 0 } }
```
`created` is `false` when the call refreshed an existing room. `429` when 200 rooms are live.

### POST /api/rooms/leave
```json
{ "code": "482913" }
```
-> `{ "ok": true, "removed": true, "code": "482913" }`

### DELETE /api/rooms/{code}
Same effect, for clients that prefer REST. -> `{ "ok": true, "removed": true, "code": "482913" }`

Errors: `{ "ok": false, "error": "..." }` with 400 (bad input), 404 (unknown route), 429 (full), 500.

## Client pattern (polling, recommended)

```js
const API = 'https://ghomayda-rooms.mahmoudalrfay62.workers.dev';

// host, when the room opens
await fetch(API + '/api/rooms', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ code, name, players }),
});
const beat = setInterval(() => fetch(API + '/api/rooms', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ code, name, players }),
}).catch(() => {}), 5000);

// host, when the room closes / page unloads
function leave() {
  clearInterval(beat);
  navigator.sendBeacon?.(API + '/api/rooms/leave', JSON.stringify({ code }));  // or fetch keepalive
}

// any player, browsing the room list
async function listRooms() {
  const r = await fetch(API + '/api/rooms').then((x) => x.json());
  return r.rooms; // [{ code, name, players, age }]
}
```
- Poll every 3-5s. 3s feels live; 5s is cheaper. Do not poll faster than 3s.
- On `visibilitychange` to hidden, you may pause the room-list poll (not the heartbeat).
- `navigator.sendBeacon` with `content-type` text/plain also works if you accept the body
  as JSON; if the server sees `application/json` it parses normally.

## Why a Durable Object

The public PeerJS cloud does not expose the peer list (`/peerjs/peers` returns 404), so
there is no way to discover rooms without a small registry. A single Durable Object gives
serialized read-modify-write with no database, no KV eventual consistency, and SQLite
storage that is available on the Workers free plan.


## Presence, friends and invites (v2)

Added on the same Worker and the same Durable Object as the room registry. Nothing in the
room endpoints changed.

### POST /api/player — presence heartbeat (every 15s)
```json
{ "pid": "AB12CD", "name": "محمود", "room": "482913" }
```
-> `{ "ok": true }`  (200)

- `pid` (required): 4-24 chars of `A-Z a-z 0-9 _ -`. It is the player's friend code.
- `name` (optional): trimmed to 40 chars; control characters and `<` `>` are stripped.
- `room` (optional): a 4-8 digit room code, or `""` when the player is not in a room.
  Any other non-empty value is a 400, so a client bug shows up instead of being stored.
- Players are "online" while their last beat is under 45 seconds old. Rows older than 24h are pruned.

### GET /api/friends?pids=AAA,BBB
-> bare array, one entry per requested pid, in the order requested:
```json
[ {"pid":"AAA111","name":"محمود","online":true,"room":"482913"},
  {"pid":"ZZZ999","name":"","online":false,"room":""} ]
```
- Max 50 pids per call (extra ones are ignored). Duplicates collapse.
- An unknown pid comes back with `name:""`, `online:false`, `room:""` so the client can keep its list shape.

### POST /api/invite
```json
{ "from": "BBB222", "to": ["AAA111","CCC333"], "room": "482913", "name": "سارة" }
```
-> `{ "ok": true, "sent": 2 }` (200)

- `from` must be a valid pid; `to` may be an array (or a comma string) of up to 20 pids.
  Invalid entries are skipped, a self-invite is skipped, and `sent` counts what was stored.
- `room` is required and must be 4-8 digits. `name` is the sender's display name.
- Invites expire after 10 minutes; the newest 20 per recipient are kept.

### GET /api/invites?pid=X
-> bare array, newest first:
```json
[ {"from":"BBB222","name":"سارة","room":"482913","at":1798238392361} ]
```
- Only pending (under 10 minutes old) invites. `at` is a millisecond timestamp, so the client
  can dedupe the same invite across polls.
- Nothing deletes an invite when it is read: polling is idempotent. It disappears when it expires.

### Client pattern
```js
const API = 'https://ghomayda-rooms.mahmoudalrfay62.workers.dev';
const pid = localStorage.getItem('pid');           // the player's friend code

// presence, every 15s while the game is open
setInterval(() => fetch(API + '/api/player', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ pid, name, room: currentRoom || '' }),
}).catch(() => {}), 15000);

// friends list
const friends = await fetch(API + '/api/friends?pids=' + friendPids.join(','))
  .then(r => r.json());

// invite a friend into your open room
await fetch(API + '/api/invite', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ from: pid, to: [friendPid], room, name }),
});

// check your own invites
const invites = await fetch(API + '/api/invites?pid=' + pid).then(r => r.json());
```

### Budget note
A 15s presence beat is 5,760 requests + 5,760 row writes per player per 24h. A 12-player
evening of 3 hours is about 8,600 of each, well inside the 100k/day free limits. Only if
players stayed connected around the clock would the row-write budget (100k/day) become
the first wall, at roughly 17 always-on players.

## Free plan budget (Workers Free, checked 2026-12-25)

Workers Free: 100,000 requests/day, 10 ms CPU per request.
Durable Objects on Free (SQLite backend only): 100,000 requests/day, 13,000 GB-s/day,
5M rows read/day, 100,000 rows written/day, 5 GB storage. No card, no paid plan.

Practical effect with a 5s heartbeat and a 3-5s room-list poll:

| Activity | Requests/day | Rows written/day |
| --- | --- | --- |
| one host heartbeating every 5s, 24h | 17,280 | 17,280 |
| one client polling the list every 4s, 24h | 21,600 | 0 |
| a 6-player party for 2 hours | ~4,300 | ~1,400 |

So the free tier comfortably holds a party of a dozen players for hours, and roughly
5 rooms can run around the clock before the row-write budget is the binding limit.
If it ever gets tight: poll at 5s instead of 3s, heartbeat every 10s inside a 30s window,
or shard the DO by the first digit of the room code.

## Notes / limits

- All requests go through one DO instance (`idFromName('global')`). Fine for a few hundred
  concurrent players. If it ever needs to scale, shard by first digit of the code.
- WebSocket hibernation is deliberately not used: polling every 5s is simpler and its cost
  is the same order of magnitude, and hibernation only pays off for long-lived idle sockets.
- No auth. Anyone with the URL can register or delete a room. That is acceptable for a
  party game room list; do not put anything private in `name`.
- No secrets are in the deployed code. The API token lives only in the local deploy env.
