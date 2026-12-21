// 더빙방 — 마이크 없이 대사를 써서 투표하는 친구용 더빙 파티 게임
// Cloudflare Worker + Durable Objects (Room: 방 / Library: 클립 저장소)
import { SCENES } from './scenes.js';
import { SEEDS, seedClip } from './seeds.js';

const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json; charset=utf-8' } });

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/ws/')) {
      const code = url.pathname.slice(4).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      if (!code) return new Response('bad code', { status: 400 });
      return env.ROOM.get(env.ROOM.idFromName(code)).fetch(req);
    }
    if (url.pathname.startsWith('/api/')) {
      return env.LIB.get(env.LIB.idFromName('library')).fetch(req);
    }
    return env.ASSETS.fetch(req);
  }
};

// ───────────────────────── 클립 라이브러리 ─────────────────────────
export class Library {
  constructor(state, env) { this.storage = state.storage; this.env = env; }
  async fetch(req) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (p.startsWith('/api/yt/') && req.method === 'GET') {
      const id = p.slice(8);
      if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return json({ ok: false, error: '링크 아님' });
      return json(await ytInfo(id));
    }
    if (p === '/api/transcribe' && req.method === 'POST') {
      if (!this.env.AI) return json({ error: 'AI 없음' }, 400);
      const buf = new Uint8Array(await req.arrayBuffer());
      if (buf.length > 8 * 1024 * 1024) return json({ error: '너무 김' }, 400);
      try {
        let bin = ''; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
        const out = await this.env.AI.run('@cf/openai/whisper-large-v3-turbo', { audio: btoa(bin), language: 'ko' });
        const segs = (out.segments || []).map(x => ({ start: +x.start, end: +x.end, text: String(x.text || '').trim() })).filter(x => x.text);
        return json({ segments: segs, text: out.text || '' });
      } catch (e) { return json({ error: String(e.message || e) }, 500); }
    }
    if (p === '/api/clips' && req.method === 'GET') {
      await this.ensureSeeded();
      const map = await this.storage.list({ prefix: 'clip:' });
      const list = [...map.values()].sort((a, b) => (b.updated || 0) - (a.updated || 0));
      return json(list);
    }
    if (p === '/api/clips' && req.method === 'POST') {
      let c;
      try { c = await req.json(); } catch { return json({ error: 'bad json' }, 400); }
      const err = validateClip(c);
      if (err) return json({ error: err }, 400);
      c.id = c.id && /^[a-z0-9]{6,20}$/.test(c.id) ? c.id : rid(10);
      c.updated = Date.now();
      await this.storage.put('clip:' + c.id, c);
      return json(c);
    }
    const om = p.match(/^\/api\/clips\/([a-z0-9]+)\/offset$/);
    if (om && req.method === 'POST') {
      const c = await this.storage.get('clip:' + om[1]);
      if (!c) return json({ error: 'not found' }, 404);
      let o = 0; try { o = +(await req.json()).offset || 0; } catch {}
      c.offset = Math.max(-10, Math.min(10, o)); c.updated = c.updated || Date.now();
      await this.storage.put('clip:' + om[1], c);
      return json({ ok: true, offset: c.offset });
    }
    const m = p.match(/^\/api\/clips\/([a-z0-9]+)$/);
    if (m && req.method === 'DELETE') {
      const c = await this.storage.get('clip:' + m[1]);
      if (c) { for (const mid of [c.mediaId, c.bgmId]) if (mid) await this.delMedia(mid); }
      await this.storage.delete('clip:' + m[1]);
      return json({ ok: true });
    }
    // ── 영상/배경음 파일 (1MB 조각으로 저장) ──
    if (p === '/api/media' && req.method === 'POST') {
      const size = +req.headers.get('x-size') || 0;
      const type = String(req.headers.get('x-type') || 'application/octet-stream').slice(0, 60);
      if (!size || size > MAX_MEDIA) return json({ error: '파일이 너무 커요 (최대 60MB)' }, 400);
      const id = rid(12);
      const chunks = Math.ceil(size / CHUNK);
      await this.storage.put('mmeta:' + id, { size, type, chunks, got: 0, at: Date.now() });
      return json({ id, chunk: CHUNK, chunks });
    }
    if (p === '/api/media/fromurl' && req.method === 'POST') {
      // 영상 파일 주소(.mp4 등)를 서버가 대신 받아서 저장
      let u; try { u = new URL((await req.json()).url); } catch { return json({ error: '주소가 이상해요' }, 400); }
      if (!/^https?:$/.test(u.protocol)) return json({ error: 'http(s) 주소만 돼요' }, 400);
      let r;
      try { r = await fetch(u.toString(), { headers: { 'user-agent': 'Mozilla/5.0' }, redirect: 'follow' }); } catch { return json({ error: '그 주소에 접속이 안 돼요' }, 400); }
      const type = (r.headers.get('content-type') || '').split(';')[0];
      if (!r.ok) return json({ error: '가져오기 실패 (' + r.status + ')' }, 400);
      if (!/^(video|audio)\//.test(type) && type !== 'application/octet-stream') return json({ error: '영상 파일 주소가 아니에요 (웹페이지 주소 말고 .mp4 같은 파일 주소가 필요해요)' }, 400);
      const buf = await r.arrayBuffer();
      if (!buf.byteLength || buf.byteLength > MAX_MEDIA) return json({ error: '파일이 너무 크거나 비어 있어요 (최대 60MB)' }, 400);
      const id = rid(12); const chunks = Math.ceil(buf.byteLength / CHUNK);
      for (let i = 0; i < chunks; i++) await this.storage.put(`mdata:${id}:${i}`, buf.slice(i * CHUNK, (i + 1) * CHUNK));
      await this.storage.put('mmeta:' + id, { size: buf.byteLength, type: type === 'application/octet-stream' ? 'video/mp4' : type, chunks, at: Date.now() });
      return json({ id, size: buf.byteLength, type });
    }
    const mm = p.match(/^\/api\/media\/([a-z0-9]+)(?:\/(\d+))?$/);
    if (mm && req.method === 'PUT' && mm[2] !== undefined) {
      const meta = await this.storage.get('mmeta:' + mm[1]);
      const n = +mm[2];
      if (!meta || n >= meta.chunks) return json({ error: 'bad chunk' }, 400);
      const buf = await req.arrayBuffer();
      if (buf.byteLength > CHUNK) return json({ error: 'chunk too big' }, 400);
      await this.storage.put(`mdata:${mm[1]}:${n}`, buf);
      return json({ ok: true });
    }
    if (mm && req.method === 'GET' && mm[2] === undefined) {
      const meta = await this.storage.get('mmeta:' + mm[1]);
      if (!meta) return new Response('not found', { status: 404 });
      const st = this.storage;
      const stream = new ReadableStream({
        async start(ctrl) {
          for (let i = 0; i < meta.chunks; i++) {
            const b = await st.get(`mdata:${mm[1]}:${i}`);
            if (b) ctrl.enqueue(new Uint8Array(b));
          }
          ctrl.close();
        }
      });
      return new Response(stream, { headers: { 'content-type': meta.type, 'content-length': String(meta.size), 'cache-control': 'public, max-age=31536000, immutable' } });
    }
    return json({ error: 'not found' }, 404);
  }
  async ensureSeeded() {
    if (await this.storage.get('seeded:v4')) return;
    await this.storage.put('seeded:v4', true);
    // 기존 클립은 전부 지우고 2인 이상 대화 장면 세트로 싹 교체
    const old = await this.storage.list({ prefix: 'clip:' });
    for (const k of old.keys()) await this.storage.delete(k);
    let n = 0;
    for (const sd of SEEDS) {
      const info = await ytInfo(sd.id);
      if (info.ok === false && info.blocked) continue; // 퍼가기 금지·삭제된 영상은 빼기
      const c = seedClip(sd);
      c.id = 'seed' + String(n++).padStart(2, '0') + sd.id.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8);
      c.updated = Date.now() - n * 10;
      await this.storage.put('clip:' + c.id, c);
    }
  }
  async delMedia(id) {
    const meta = await this.storage.get('mmeta:' + id);
    if (!meta) return;
    const keys = Array.from({ length: meta.chunks }, (_, i) => `mdata:${id}:${i}`);
    for (let i = 0; i < keys.length; i += 100) await this.storage.delete(keys.slice(i, i + 100));
    await this.storage.delete('mmeta:' + id);
  }
}
const CHUNK = 1024 * 1024;
const MAX_MEDIA = 60 * 1024 * 1024;

async function ytInfo(id) {
  try {
    const r = await fetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + id));
    if (r.status === 401 || r.status === 403 || r.status === 404) return { ok: false, blocked: true, error: '퍼가기 금지이거나 없는 영상' };
    if (!r.ok) return { ok: true };
    const j = await r.json();
    return { ok: true, title: j.title || '' };
  } catch { return { ok: true }; } // 확인 못 하면 일단 통과
}

function validateClip(c) {
  if (!c || typeof c !== 'object') return '형식 오류';
  if (c.kind === 'video') {
    if (!/^[a-z0-9]{12}$/.test(c.mediaId || '')) return '영상 파일을 올려 주세요';
    if (c.bgmId && !/^[a-z0-9]{12}$/.test(c.bgmId)) c.bgmId = null;
    c.videoId = null;
  } else {
    c.kind = 'youtube';
    if (!/^[A-Za-z0-9_-]{11}$/.test(c.videoId || '')) return '유튜브 영상 ID가 이상해요';
    c.muteAll = !!c.muteAll;
  }
  c.title = String(c.title || '제목 없음').slice(0, 60);
  c.start = +c.start || 0; c.end = +c.end || 0; c.offset = Math.max(-10, Math.min(10, +c.offset || 0));
  if (!(c.end > c.start)) return '클립 끝 시간이 시작보다 커야 해요';
  if (c.end - c.start > 180) return '클립은 3분 이하로';
  if (!Array.isArray(c.blanks) || !c.blanks.length) return '빈 대사 구간을 1개 이상 만들어 주세요';
  if (c.blanks.length > 10) return '빈 대사는 최대 10개';
  c.blanks = c.blanks.map(b => ({
    start: +b.start, end: +b.end,
    speaker: String(b.speaker || '').slice(0, 20),
    hint: String(b.hint || '').slice(0, 80),
    text: String(b.text || '').slice(0, 200),
    voice: ['man', 'woman', 'kid', 'old', 'robot'].includes(b.voice) ? b.voice : 'man'
  })).filter(b => b.end > b.start).sort((a, b) => a.start - b.start);
  if (!c.blanks.length) return '빈 대사 구간 시간이 이상해요';
  return null;
}

// ───────────────────────────── 방 ─────────────────────────────
const COLORS = ['#ff5d8f', '#ffb000', '#3ddc97', '#4cc9f0', '#b388ff', '#ff7a45', '#f15bb5', '#00bbf9', '#9ef01a', '#e0aaff', '#ffd166', '#06d6a0'];

export class Room {
  constructor(state, env) {
    this.state = state; this.env = env;
    this.sockets = new Map(); // ws -> pid
    this.g = {
      hostId: null, phase: 'lobby',
      players: {}, // pid -> {name,color,score,online,joined}
      settings: { rounds: 5, writeSec: 75, source: 'clip', tts: true, mode: 'act' },
      round: 0, current: null, answers: {}, order: [], showIdx: -1,
      votes: {}, deadline: 0, lastResult: null, chat: [], usedScenes: [], usedClips: []
    };
  }

  async fetch(req) {
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('websocket only', { status: 426 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    server.addEventListener('message', e => this.onMsg(server, e.data));
    const bye = () => this.onClose(server);
    server.addEventListener('close', bye);
    server.addEventListener('error', bye);
    return new Response(null, { status: 101, webSocket: client });
  }

  send(ws, o) { try { ws.send(JSON.stringify(o)); } catch {} }
  broadcast(o) { const s = JSON.stringify(o); for (const ws of this.sockets.keys()) { try { ws.send(s); } catch {} } }
  online() { return Object.entries(this.g.players).filter(([, p]) => p.online).map(([id]) => id); }

  onClose(ws) {
    const pid = this.sockets.get(ws);
    this.sockets.delete(ws);
    if (!pid) return;
    const still = [...this.sockets.values()].includes(pid);
    if (!still && this.g.players[pid]) {
      this.g.players[pid].online = false;
      if (this.g.hostId === pid) {
        const on = this.online();
        if (on.length) this.g.hostId = on[0];
      }
      this.checkAdvance();
      this.push();
    }
  }

  // 클라이언트에 보낼 상태(답안 작성자는 결과 전까지 숨김)
  view(forPid) {
    const g = this.g;
    const v = {
      hostId: g.hostId, phase: g.phase, players: g.players, settings: g.settings,
      round: g.round, current: g.current, showIdx: g.showIdx, deadline: g.deadline,
      now: Date.now(), lastResult: g.lastResult, chat: g.chat.slice(-60)
    };
    v.submitted = Object.keys(g.answers);
    v.watchedList = Object.keys(g.watched || {});
    v.myAnswer = g.answers[forPid] || null;
    if (['show', 'vote', 'result'].includes(g.phase)) {
      const act = g.settings.mode === 'act';
      if (act) v.entries = (g.teams || []).map((t, i) => ({ idx: i, cast: t.cast, lines: null, mine: Object.values(t.cast).includes(forPid), author: null }));
      else v.entries = g.order.map((pid, i) => ({
        idx: i, lines: act ? null : g.answers[pid],
        mine: pid === forPid,
        author: (act || g.phase === 'result') ? pid : null
      }));
    }
    v.teams = g.teams || null; v.roles = g.roles || null;
    v.voted = Object.keys(g.votes);
    v.myVote = g.votes[forPid] ?? null;
    return v;
  }
  push() {
    for (const [ws, pid] of this.sockets) this.send(ws, { t: 'state', s: this.view(pid) });
  }

  async onMsg(ws, raw) {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const g = this.g;
    if (m.t === 'join') {
      const pid = String(m.pid || '').slice(0, 24) || rid(8);
      const name = String(m.name || '').trim().slice(0, 12) || '손님';
      this.sockets.set(ws, pid);
      const used = Object.values(g.players).map(p => p.color);
      if (!g.players[pid]) {
        g.players[pid] = { name, color: COLORS.find(c => !used.includes(c)) || COLORS[Object.keys(g.players).length % COLORS.length], score: 0, online: true, joined: Date.now() };
      } else { g.players[pid].name = name; g.players[pid].online = true; }
      if (!g.hostId || !g.players[g.hostId]?.online) g.hostId = pid;
      this.send(ws, { t: 'hello', pid });
      this.sys(`${name} 님 입장`);
      this.push();
      return;
    }
    const pid = this.sockets.get(ws);
    if (!pid || !g.players[pid]) return;
    const isHost = pid === g.hostId;

    switch (m.t) {
      case 'chat': {
        const text = String(m.text || '').trim().slice(0, 200);
        if (!text) return;
        g.chat.push({ pid, name: g.players[pid].name, text, at: Date.now() });
        if (g.chat.length > 120) g.chat.splice(0, 40);
        this.broadcast({ t: 'chat', c: g.chat[g.chat.length - 1] });
        return;
      }
      case 'emoji': {
        const e = String(m.e || '').slice(0, 8);
        this.broadcast({ t: 'emoji', e, pid });
        return;
      }
      case 'settings': {
        if (!isHost || g.phase !== 'lobby') return;
        const s = m.s || {};
        g.settings = {
          rounds: clamp(+s.rounds || 5, 1, 15),
          writeSec: clamp(+s.writeSec || 75, 20, 300),
          source: ['mix', 'scene', 'clip'].includes(s.source) ? s.source : 'mix',
          tts: !!s.tts,
          mode: s.mode === 'write' ? 'write' : 'act'
        };
        this.push();
        return;
      }
      case 'kick': {
        if (!isHost || m.pid === pid) return;
        delete g.players[m.pid];
        for (const [w, p] of this.sockets) if (p === m.pid) { this.send(w, { t: 'kicked' }); try { w.close(); } catch {} this.sockets.delete(w); }
        this.push();
        return;
      }
      case 'host': {
        if (!isHost || !g.players[m.pid]) return;
        g.hostId = m.pid; this.push(); return;
      }
      case 'start': {
        if (!isHost || g.phase !== 'lobby') return;
        for (const p of Object.values(g.players)) p.score = 0;
        g.round = 0; g.usedScenes = []; g.usedClips = [];
        g.clipPool = null;
        if (g.settings.source !== 'scene') {
          try {
            const r = await this.env.LIB.get(this.env.LIB.idFromName('library')).fetch('https://lib/api/clips');
            g.clipPool = await r.json();
          } catch { g.clipPool = []; }
        }
        if (m.clipIds && Array.isArray(m.clipIds) && m.clipIds.length && g.clipPool) {
          const pick = g.clipPool.filter(c => m.clipIds.includes(c.id));
          if (pick.length) g.clipPool = pick;
        }
        const usable = (g.clipPool || []).filter(c => g.settings.mode !== 'act' || (c.blanks || []).some(b => b.text));
        if (g.settings.source === 'clip' && !usable.length) {
          this.send(ws, { t: 'toast', text: '저장된 유튜브 클립이 없어요. 클립을 먼저 만들거나 상황극 카드로 해 주세요.' });
          return;
        }
        await this.nextRound();
        return;
      }
      case 'answer': {
        if (g.phase !== 'write') return;
        const n = g.current.blanks.length;
        const lines = Array.from({ length: n }, (_, i) => String((m.lines || [])[i] || '').trim().slice(0, 120));
        if (lines.every(x => !x)) return;
        g.answers[pid] = lines;
        this.push();
        this.checkAdvance();
        return;
      }
      case 'unanswer': {
        if (g.phase !== 'write') return;
        delete g.answers[pid]; this.push(); return;
      }
      case 'show': { // 호스트: 상영 제어 (재생 신호)
        if (!isHost || g.phase !== 'show') return;
        if (m.dir === 'next') {
          if (g.showIdx < g.order.length - 1) g.showIdx++;
          else { g.phase = 'vote'; g.votes = {}; }
        } else if (m.dir === 'prev') { g.showIdx = Math.max(0, g.showIdx - 1); }
        this.push();
        if (g.phase === 'show' && g.settings.mode !== 'act') this.broadcast({ t: 'play', idx: g.showIdx });
        return;
      }
      case 'perfStart': { // 연기 시작: 방장이나 지금 차례인 사람
        if (g.phase !== 'show' || g.settings.mode !== 'act') return;
        if (!isHost && !Object.values(g.teams?.[g.showIdx]?.cast || {}).includes(pid)) return;
        this.broadcast({ t: 'play', idx: g.showIdx, countdown: 3 });
        return;
      }
      case 'replay': {
        if (!isHost || !['show', 'vote', 'result'].includes(g.phase)) return;
        this.broadcast({ t: 'play', idx: +m.idx || 0 });
        return;
      }
      case 'vote': {
        if (g.phase !== 'vote') return;
        const idx = +m.idx;
        if (!(idx >= 0 && idx < g.order.length)) return;
        if (g.settings.mode === 'act') { if (g.order.length > 1 && Object.values(g.teams[idx].cast).includes(pid)) return; }
        else if (g.order[idx] === pid && g.order.length > 1) return; // 자기 답 투표 금지
        g.votes[pid] = idx;
        this.push();
        this.checkAdvance();
        return;
      }
      case 'endVote': { if (isHost && g.phase === 'vote') this.finishVote(); return; }
      case 'offset': { // 방장: 자막 타이밍 조절 → 클립에 저장
        if (!isHost || !g.current || g.current.type !== 'clip') return;
        const o = Math.max(-10, Math.min(10, Math.round(((+g.current.offset || 0) + (+m.d || 0)) * 10) / 10));
        g.current.offset = o;
        this.push();
        if (g.current.id) { try { await this.env.LIB.get(this.env.LIB.idFromName('library')).fetch('https://lib/api/clips/' + g.current.id + '/offset', { method: 'POST', body: JSON.stringify({ offset: o }) }); } catch {} }
        return;
      }
      case 'watched': {
        if (g.phase !== 'watch') return;
        g.watched[pid] = true; this.push(); this.checkAdvance(); return;
      }
      case 'skipWatch': { if (isHost && g.phase === 'watch') await this.afterWatch(); return; }
      case 'skipWrite': { if (isHost && g.phase === 'write') this.toShow(); return; }
      case 'next': {
        if (!isHost || g.phase !== 'result') return;
        if (g.round >= g.settings.rounds) { g.phase = 'final'; this.push(); }
        else await this.nextRound();
        return;
      }
      case 'lobby': {
        if (!isHost) return;
        g.phase = 'lobby'; g.current = null; g.answers = {}; g.votes = {}; g.order = []; g.showIdx = -1; g.lastResult = null;
        await this.state.storage.deleteAlarm();
        this.push();
        return;
      }
    }
  }

  sys(text) {
    this.g.chat.push({ pid: null, name: '📢', text, at: Date.now() });
    this.broadcast({ t: 'chat', c: this.g.chat[this.g.chat.length - 1] });
  }

  async nextRound() {
    const g = this.g;
    g.round++;
    let pool = g.clipPool || [];
    if (g.settings.mode === 'act') pool = pool.filter(c => (c.blanks || []).some(b => b.text));
    const freshClips = pool.filter(c => !g.usedClips.includes(c.id));
    let useClip = false;
    if (g.settings.source === 'clip') useClip = true;
    else if (g.settings.source === 'mix') useClip = freshClips.length > 0 && (g.round % 2 === 1 || g.usedScenes.length >= SCENES.length);
    if (useClip && pool.length) {
      const list = freshClips.length ? freshClips : pool;
      const c = list[Math.floor(Math.random() * list.length)];
      g.usedClips.push(c.id);
      g.current = { ...c, type: 'clip', kind: c.kind || 'youtube' };
    } else {
      let idxs = SCENES.map((_, i) => i).filter(i => !g.usedScenes.includes(i));
      if (!idxs.length) { g.usedScenes = []; idxs = SCENES.map((_, i) => i); }
      const i = idxs[Math.floor(Math.random() * idxs.length)];
      g.usedScenes.push(i);
      g.current = { type: 'scene', ...SCENES[i] };
    }
    g.answers = {}; g.votes = {}; g.order = []; g.showIdx = -1; g.lastResult = null; g.watched = {};
    g.teams = null; g.roles = null;
    if (g.settings.mode === 'act') {
      const cur = g.current;
      const names = cur.type === 'scene' ? cur.script.map(l => l.who) : (cur.blanks || []).filter(b => b.text).map(b => b.speaker || '');
      let roles = [...new Set(names.filter(Boolean))];
      if (!roles.length) roles = ['배우'];
      g.roles = roles.slice(0, 4);
      g.teams = makeTeams(this.online(), g.roles);
    }
    if (g.current.type === 'clip') {
      // 원본 먼저 한 번 감상 (불러오는 시간 포함)
      g.phase = 'watch';
      g.deadline = Date.now() + (Math.min(90, g.current.end - g.current.start) + 30) * 1000;
      await this.state.storage.setAlarm(g.deadline + 300);
      this.push();
      return;
    }
    await this.afterWatch();
  }

  async afterWatch() {
    if (this.g.settings.mode === 'act') return this.toPerform();
    return this.toWrite();
  }

  toPerform() {
    const g = this.g;
    this.state.storage.deleteAlarm();
    if (!g.teams || !g.teams.length) g.teams = makeTeams(this.online(), g.roles || ['배우']);
    g.order = g.teams.map((_, i) => i);
    g.answers = {};
    g.phase = 'show'; g.showIdx = 0;
    this.push();
  }

  async toWrite() {
    const g = this.g;
    g.phase = 'write';
    g.deadline = Date.now() + g.settings.writeSec * 1000;
    await this.state.storage.setAlarm(g.deadline + 300);
    this.push();
  }

  async alarm() {
    const g = this.g;
    if (Date.now() < g.deadline - 50) return;
    if (g.phase === 'watch') await this.afterWatch();
    else if (g.phase === 'write') this.toShow();
  }

  checkAdvance() {
    const g = this.g; const on = this.online();
    if (g.phase === 'watch') {
      if (on.length && on.every(id => g.watched[id])) this.afterWatch();
    } else if (g.phase === 'write') {
      if (on.length && on.every(id => g.answers[id])) this.toShow();
    } else if (g.phase === 'vote') {
      const voters = on;
      if (voters.length && voters.every(id => g.votes[id] !== undefined)) this.finishVote();
    }
  }

  toShow() {
    const g = this.g;
    g.order = shuffle(Object.keys(g.answers));
    this.state.storage.deleteAlarm();
    if (!g.order.length) { // 아무도 안 씀
      g.phase = 'result';
      g.lastResult = { gains: {}, votes: [], empty: true };
      this.push(); return;
    }
    g.phase = 'show'; g.showIdx = 0;
    this.push();
    this.broadcast({ t: 'play', idx: 0 });
  }

  finishVote() {
    const g = this.g;
    const counts = g.order.map(() => 0);
    for (const idx of Object.values(g.votes)) counts[idx]++;
    const total = Object.keys(g.votes).length;
    const gains = {};
    const max = Math.max(...counts);
    if (g.settings.mode === 'act') {
      g.order.forEach((ti, i) => {
        let pts = counts[i] * 100;
        if (counts[i] > 0 && counts[i] === max && counts.filter(c => c === max).length === 1) pts += 50;
        if (total >= 2 && counts[i] === total) pts += 100;
        for (const pid of new Set(Object.values(g.teams[ti].cast))) { gains[pid] = (gains[pid] || 0) + pts; if (g.players[pid]) g.players[pid].score += pts; }
      });
      g.lastResult = { gains, votes: counts, voters: { ...g.votes } };
      g.phase = 'result'; this.push(); return;
    }
    g.order.forEach((pid, i) => {
      let pts = counts[i] * 100;
      if (counts[i] > 0 && counts[i] === max && counts.filter(c => c === max).length === 1) pts += 50; // 단독 1위 보너스
      if (total >= 2 && counts[i] === total) pts += 100; // 만장일치 보너스
      gains[pid] = pts;
      if (g.players[pid]) g.players[pid].score += pts;
    });
    g.lastResult = { gains, votes: counts, voters: { ...g.votes } };
    g.phase = 'result';
    this.push();
  }
}

// 배역별로 팀 짜기: 역할 수만큼 묶고, 모자라면 다른 사람이 한 번 더 (혼자면 1인 다역)
function makeTeams(pids, roles) {
  const ps = shuffle(pids); const R = roles.length; const teams = [];
  if (!ps.length) return teams;
  const nTeams = Math.max(1, Math.ceil(ps.length / R));
  for (let t = 0; t < nTeams; t++) {
    const group = ps.slice(t * R, t * R + R);
    const others = ps.filter(p => !group.includes(p));
    let k = 0;
    while (group.length < R) group.push(others.length ? others[k++ % others.length] : group[group.length % Math.max(1, group.length)]);
    const cast = {}; roles.forEach((r, i) => { cast[r] = group[i]; });
    teams.push({ cast });
  }
  return teams;
}

function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
function rid(n) { const c = 'abcdefghijkmnpqrstuvwxyz23456789'; let s = ''; for (let i = 0; i < n; i++) s += c[Math.floor(Math.random() * c.length)]; return s; }
function shuffle(a) { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
