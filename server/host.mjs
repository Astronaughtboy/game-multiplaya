// TASKFORCE game server. Serves the built game and passes messages between players in a match.
// Run: node server/host.mjs [--share]   (--share also opens a public https link through Cloudflare)
import http from 'node:http';
import { createHash, randomInt } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { gzipSync } from 'node:zlib';
import { spawn } from 'node:child_process';
import { ALL, HOST, LIMITS, MAX_SEATS, VERSION, makeCode, validCode } from '../src/protocol.js';

const PORT = Number(process.env.PORT) || 5200, DIST = fileURLToPath(new URL('../dist/', import.meta.url)), MAX_ROOMS = 20, MAX_MSG = 25000;
// Online relay: serves no game files and takes players from the pages listed in ALLOWED_ORIGINS.
const RELAY = process.env.RELAY_ONLY === '1';
const ALLOWED = (process.env.ALLOWED_ORIGINS || '').split(',').map((o) => o.trim().replace(/\/$/, '')).filter(Boolean);
if (!RELAY && !existsSync(join(DIST, 'index.html'))) { console.error('The game is not built yet. Run "npm run build" first.'); process.exit(1); }

// The address friends use, so invite links work even when the host plays on localhost.
const SHARE = process.argv.includes('--share'); let PUBLIC = process.env.PUBLIC_URL || '';
PUBLIC = /^https?:\/\/[\w.:-]+$/.test(PUBLIC) ? PUBLIC : '';

// ------------------------------------------------------------------ files
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.glb': 'model/gltf-binary', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg' };
const zipped = new Map();
function file(req, res) {
  let p; try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400).end(); return; }
  if (RELAY && p === '/') { res.writeHead(200, { 'content-type': 'text/plain' }).end('TASKFORCE relay is running.'); return; }
  if (p === '/quick') { if (ALLOWED.includes(req.headers.origin)) res.setHeader('access-control-allow-origin', req.headers.origin); const r = [...rooms.values()].find((q) => q.pub && q.seats.size < MAX_SEATS); res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ code: r?.code ?? null })); return; }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
  if (p.endsWith('/')) p += 'index.html';
  const f = normalize(join(DIST, p)); let st; try { if (p.includes('\0') || !f.startsWith(DIST.endsWith(sep) ? DIST : DIST + sep)) throw 0; st = statSync(f); if (!st.isFile()) throw 0; } catch { res.writeHead(404).end('Not found'); return; }
  const x = extname(f), tag = `"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}-${PUBLIC.length.toString(36)}${PUBLIC.slice(8, 24)}"`, h = { 'content-type': TYPES[x] || 'application/octet-stream', 'cache-control': /-[\w-]{8}\.\w+$/.test(p) && p.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache', etag: tag, 'x-content-type-options': 'nosniff' };
  if (req.headers['if-none-match'] === tag) { res.writeHead(304, h).end(); return; }
  if (['.html', '.js', '.css', '.json', '.svg'].includes(x)) {
    let z = zipped.get(f); if (!z || z.tag !== tag) { let b = readFileSync(f); if (x === '.html') b = Buffer.from(b.toString('utf8').replace('<head>', `<head>\n<meta name="tf-relay" content="${PUBLIC}">`)); zipped.set(f, z = { tag, raw: b, gz: gzipSync(b) }); }
    const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || ''), b = gz ? z.gz : z.raw; if (gz) h['content-encoding'] = 'gzip'; h.vary = 'accept-encoding'; h['content-length'] = b.length; res.writeHead(200, h); res.end(req.method === 'HEAD' ? undefined : b); return;
  }
  h['content-length'] = st.size; res.writeHead(200, h); if (req.method === 'HEAD') res.end(); else createReadStream(f).on('error', () => res.destroy()).pipe(res);
}

// ------------------------------------------------------------------ rooms
const rooms = new Map();
const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);
function enter(peer, url) {
  const q = url.searchParams, no = (why) => { peer.text({ t: 'no', why }); peer.end(); };
  if (q.get('v') !== String(VERSION)) return no('This page is out of date. Reload it and try again.');
  let code = url.pathname.split('/')[2], room;
  if (code === 'NEW') { if (q.get('make') !== '1') return no('Enter a match code.'); if (rooms.size >= MAX_ROOMS) return no('The server is full.'); do code = makeCode(() => randomInt(1 << 30) / (1 << 30)); while (rooms.has(code)); room = { code, seats: new Map(), host: 0, pub: q.get('pub') === '1' }; rooms.set(code, room); log(`Match ${code} opened`); }
  else { room = validCode(code) ? rooms.get(code) : null; if (!room) return no('No match with that code. Check it with the host.'); if (room.seats.size >= MAX_SEATS) return no('That match is full.'); }
  let seat = 0; while (room.seats.has(seat)) seat++;
  room.seats.set(seat, peer); peer.room = room; peer.seat = seat; peer.text({ t: 'welcome', seat, host: room.host, code });
  tell(room, { t: 'join', seat }, seat); log(`Match ${code}: player joined (${room.seats.size} in)`);
}
function tell(room, m, but = -1) { for (const [s, p] of room.seats) if (s !== but) p.text(m); }
function newHost(room, not) { const s = [...room.seats.keys()].find((k) => k !== not); if (s === undefined) return; room.host = s; tell(room, { t: 'host', seat: s }); }
function leave(peer) {
  const r = peer.room; if (!r || r.seats.get(peer.seat) !== peer) return; peer.room = null; r.seats.delete(peer.seat); log(`Match ${r.code}: player left (${r.seats.size} in)`);
  if (!r.seats.size) { rooms.delete(r.code); log(`Match ${r.code} closed`); return; }
  if (r.host === peer.seat) newHost(r, peer.seat); tell(r, { t: 'leave', seat: peer.seat });
}
function message(peer, data, isText) {
  const r = peer.room; if (!r) return;
  if (isText) { let m; try { m = JSON.parse(data.toString('utf8')); } catch { return; } if (m?.t === 'away' && peer.seat === r.host && r.seats.size > 1) newHost(r, peer.seat); return; }
  if (data.length < 2) return; const dest = data[0], kind = data[1], L = LIMITS[kind]; if (!L || data.length - 2 > L.bytes || (L.host && peer.seat !== r.host)) return;
  const now = Date.now(), c = peer.rate[kind] ||= { t: now, n: L.rate }; c.n = Math.min(L.rate, c.n + (now - c.t) * L.rate / 1000); c.t = now; if (c.n < 1) return; c.n--;
  data[0] = peer.seat; const f = frame(2, data);
  if (dest === ALL) { for (const [s, p] of r.seats) if (s !== peer.seat) p.raw(f, kind !== 3); } else { const s = dest === HOST ? r.host : dest; if (s !== peer.seat) r.seats.get(s)?.raw(f, kind !== 3); }
}

// ------------------------------------------------------------------ WebSocket (RFC 6455, no extensions)
function frame(op, b) { const n = b.length, h = n < 126 ? Buffer.from([128 | op, n]) : n < 65536 ? Buffer.from([128 | op, 126, n >> 8, n & 255]) : null; if (!h) throw new Error('frame too large'); return Buffer.concat([h, b]); }
class Peer {
  constructor(s) {
    this.s = s; this.rate = {}; this.room = null; this.seat = -1; this.alive = true; this.buf = Buffer.alloc(0); this.parts = []; this.size = 0; this.op = 0; this.over = false;
    s.setNoDelay(true); s.setTimeout(0); s.on('data', (d) => { try { this.read(d); } catch { this.kill(); } }); s.on('error', () => this.kill()); s.on('close', () => this.gone()); s.on('end', () => this.kill());
  }
  /** Position updates are dropped for a player whose line is behind; a line that stays far behind is closed. */
  raw(f, skip) { if (this.over) return; const w = this.s.writableLength; if (skip && w > 200000) return; if (w > 4e6) { this.kill(); return; } this.s.write(f); }
  text(o) { this.raw(frame(1, Buffer.from(JSON.stringify(o)))); }
  end() { if (this.over) return; this.s.write(frame(8, Buffer.from([3, 232]))); this.over = true; this.s.end(); setTimeout(() => this.s.destroy(), 2000).unref(); this.gone(); }
  kill() { this.over = true; this.s.destroy(); this.gone(); }
  gone() { peers.delete(this); leave(this); }
  read(d) {
    if (this.over) return; this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    while (!this.over) {
      const b = this.buf; if (b.length < 2) return; const fin = b[0] & 128, op = b[0] & 15; let n = b[1] & 127, o = 2; if (b[0] & 112 || !(b[1] & 128)) throw 0;
      if (n === 126) { if (b.length < 4) return; n = b.readUInt16BE(2); o = 4; } else if (n === 127) throw 0; if (n > MAX_MSG) throw 0; if (b.length < o + 4 + n) return;
      const body = Buffer.allocUnsafe(n); for (let i = 0; i < n; i++) body[i] = b[o + 4 + i] ^ b[o + (i & 3)]; this.buf = b.subarray(o + 4 + n);
      if (op >= 8) { if (!fin || n > 125) throw 0; if (op === 8) { this.end(); return; } if (op === 9) this.raw(frame(10, body)); else if (op === 10) this.alive = true; continue; }
      if (op) { if (this.parts.length || op > 2) throw 0; this.op = op; } else if (!this.parts.length) throw 0;
      this.parts.push(body); this.size += n; if (this.size > MAX_MSG || this.parts.length > 64) throw 0;
      if (fin) { const m = this.parts.length > 1 ? Buffer.concat(this.parts) : body, t = this.op === 1; this.parts = []; this.size = 0; this.alive = true; message(this, m, t); }
    }
  }
}
const peers = new Set();
setInterval(() => { for (const p of peers) { if (!p.alive) p.kill(); else { p.alive = false; p.raw(frame(9, Buffer.alloc(0))); } } }, 20000).unref();

const server = http.createServer(file);
server.on('upgrade', (req, s, head) => {
  s.on('error', () => {}); const bad = (c) => s.end(`HTTP/1.1 ${c}\r\nConnection: close\r\n\r\n`); let url, from; try { url = new URL(req.url, 'http://x'); from = new URL(req.headers.origin).host; } catch { bad('403 Forbidden'); return; }
  const key = req.headers['sec-websocket-key']; if (from !== req.headers.host && !(PUBLIC && from === new URL(PUBLIC).host) && !ALLOWED.includes(req.headers.origin)) { log(`Refused a page from ${req.headers.origin}. Add it to ALLOWED_ORIGINS if it is your game.`); bad('403 Forbidden'); return; } // this server's own pages, or listed ones
  if (!url.pathname.startsWith('/room/') || !key || req.headers['sec-websocket-version'] !== '13' || peers.size >= 200) { bad('400 Bad Request'); return; }
  s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')}\r\n\r\n`);
  const p = new Peer(s); peers.add(p); enter(p, url); if (head.length) try { p.read(head); } catch { p.kill(); }
});
server.on('error', (e) => { console.error(e.code === 'EADDRINUSE' ? `The server is already running (port ${PORT} is in use).` : e.message); process.exit(1); });
// Only this computer can reach the port directly; friends come in through the https link.
server.listen(PORT, RELAY ? '0.0.0.0' : '127.0.0.1', () => {
  if (RELAY) { console.log(`TASKFORCE relay on port ${PORT}. Allowed pages: ${ALLOWED.join(', ') || 'none yet'}`); return; }
  console.log(`\n  TASKFORCE server is running.\n  On this computer:  http://localhost:${PORT}\n  Keep this window open while you play. Ctrl+C stops it.\n`);
  if (!SHARE) return;
  const open = (u) => { if (process.platform === 'win32') spawn('explorer.exe', [u], { stdio: 'ignore' }).on('error', () => {}); };
  console.log('  Opening the friends link through Cloudflare. Wait for it below...\n');
  // Look in this project folder and in Downloads; otherwise use one installed on the PATH.
  const exe = [new URL('../', import.meta.url), join(homedir(), 'Downloads')].map((d) => (d instanceof URL ? fileURLToPath(d) : d))
    .flatMap((d) => ['amd64', '386'].map((a) => join(d, `cloudflared-windows-${a}.exe`))).find((f) => existsSync(f)) || 'cloudflared';
  const t = spawn(exe, ['tunnel', '--url', `http://127.0.0.1:${PORT}`], { stdio: ['ignore', 'ignore', 'pipe'] });
  let out = '', found = false;
  t.stderr.on('data', (d) => {
    if (found) return; out = (out + d).slice(-4000);
    const u = out.match(/https:\/\/(?!api\.)[\w-]+\.trycloudflare\.com/)?.[0]; if (!u) return;
    found = true; PUBLIC = u; zipped.clear();
    console.log(`  Friends link: ${u}\n  In the game: Play online > Co-op with friends > Open lobby > Copy invite link.\n`);
    open(`http://localhost:${PORT}`);
  });
  t.on('error', () => console.error('  cloudflared was not found. Put it in the taskforce folder or in Downloads.'));
  t.on('exit', (c) => { if (c) console.error(`${out}\n  The friends link is closed. The game still works on this computer.`); });
  process.on('exit', () => t.kill());
});
