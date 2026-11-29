/* GACN 小鎮重播 — 純靜態、無外部函式庫的 Canvas2D 重播器
 * 載入 data/replay.json（+ data/tilemap.json），格式見 build_replay.py。
 * 時間單位：遊戲「分鐘」；steps[j] 於 [gt[j], gt[j+1]) 期間沿 path 走到 (x,y)。 */
(() => {
'use strict';
const $ = (id) => document.getElementById(id);
const TS = 32;                       // tile size
const CHUNK = 16;                    // tiles per baked chunk side
const MIN_PER_REAL_SEC_1X = 10 / 3;  // 1x：每 3 秒走完一個 10 分鐘的步
const SPEEDS = [1, 2, 4, 8];
const MOVE_FRAC = 0.7;               // 每步前 70% 時間在走路
const EMOJI_RE = /\p{Extended_Pictographic}/u;

const S = {                          // state
  meta: null, agents: [], byName: {}, steps: [], N: 0,
  gt: [], t0: 0, t1: 0, stride: 10,
  m: 0, playing: false, speed: 1,
  follow: -1, tab: 'agents',
  cam: { x: 0, y: 0, z: 0.2, zt: 0.2 },
  tile: null, dirty: true,
  lastJ: -1, lastSig: '',
};
let W = 4480, H = 3200;
let cv, ctx, vw = 0, vh = 0, dpr = 1;

/* ---------- 小工具 ---------- */
function h(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
function parseGT(s) { // "20240214-13:00" -> minutes (UTC-based)
  const m = /^(\d{4})(\d\d)(\d\d)-(\d\d):(\d\d)/.exec(s || ''); if (!m) return NaN;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 60000;
}
const WD = ['日', '一', '二', '三', '四', '五', '六'];
function period(hr) { return hr < 5 ? '凌晨' : hr < 11 ? '早上' : hr < 13 ? '中午' : hr < 18 ? '下午' : '晚上'; }
function fmtHM(min) {
  const d = new Date(min * 60000), hr = d.getUTCHours(), mi = d.getUTCMinutes();
  const h12 = hr % 12 === 0 ? 12 : hr % 12;
  return `${period(hr)} ${h12}:${String(mi).padStart(2, '0')}`;
}
function fmtFull(min) {
  const d = new Date(min * 60000);
  return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日（${WD[d.getUTCDay()]}）${fmtHM(min)}`;
}
function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
function toast(msg) { const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => t.hidden = true, 1600); }
function trLoc(s) { return (s || '').replace(/^the Ville\s*[:：·]?\s*/, '').replace(/:/g, ' · '); }
function pick(o, k) { const v = o[k + '_tw']; return (v !== undefined && v !== null && v !== '') ? v : (o[k] || ''); }

/* ---------- 載入 ---------- */
function setMsg(t) { $('loadmsg').textContent = t; }
function fail(e) {
  console.error(e);
  $('loading').querySelector('.spin').style.display = 'none';
  setMsg('載入失敗');
  const el = $('loaderr'); el.hidden = false;
  el.textContent = String(e && e.message || e) + (location.protocol === 'file:' ? '\n（請用網頁伺服器開啟，例如 python -m http.server，不能直接雙擊 index.html）' : '');
}
async function getJSON(url, label) {
  setMsg(`載入${label}…`);
  const r = await fetch(url, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`);
  return r.json();
}
function loadImg(src) {
  return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('圖片載入失敗：' + src)); i.src = src; });
}

async function boot() {
  try {
    const data = await getJSON('data/replay.json', '重播資料');
    init(data);
    const tmUrl = 'data/tilemap.json';
    const tm = await getJSON(tmUrl, '地圖');
    let done = 0;
    const ts = await Promise.all(tm.tilesets.map(async (t) => {
      const img = await loadImg(t.image); setMsg(`載入地圖圖塊… ${++done}/${tm.tilesets.length}`); return img;
    }));
    S.tile = { tm, imgs: ts, below: new Map(), above: new Map() };
    W = tm.width * tm.tilewidth; H = tm.height * tm.tileheight;
    setMsg('載入角色圖片…');
    await Promise.all(S.agents.map(async (a) => {
      a.img = a.texture ? await loadImg(a.texture).catch(() => null) : null;
    }));
    $('loading').classList.add('done');
    resize(); resetView(true); buildUI(); applyQuery(); S.dirty = true;
    requestAnimationFrame(loop);
  } catch (e) { fail(e); }
}

/* ---------- 資料正規化 ---------- */
function init(data) {
  const meta = data.meta; S.meta = meta;
  S.stride = meta.stride_min || 10;
  S.agents = (meta.agents || []).map((a, i) => ({
    i, name: a.name, tw: a.name_tw || a.name, age: a.age, init: a.init,
    innate: pick(a, 'innate'), learned: pick(a, 'learned'), lifestyle: pick(a, 'lifestyle'), currently: pick(a, 'currently'),
    portrait: a.portrait, texture: a.texture, dir: 0, moving: false, px: 0, py: 0, img: null,
  }));
  S.agents.forEach((a) => S.byName[a.name] = a);
  const twName = {}; S.agents.forEach((a) => twName[a.name] = a.tw);
  S.twName = twName;
  const raw = data.steps; S.N = raw.length;
  const prev = S.agents.map((a) => ({ x: a.init ? a.init.x : 0, y: a.init ? a.init.y : 0, action: '', loc: '', emoji: '', awake: true, cur: a.currently, path: null }));
  S.steps = raw.map((st, j) => {
    const ag = S.agents.map((a, i) => {
      const r = st.agents && st.agents[a.name];
      const p = prev[i];
      if (!r) return Object.assign({}, p, { path: null });
      const o = {
        x: r.x, y: r.y, path: (r.path && r.path.length) ? r.path : null,
        action: pick(r, 'action'), loc: trLoc(pick(r, 'location')),
        emoji: (r.emoji && EMOJI_RE.test(r.emoji)) ? r.emoji : '',
        awake: r.awake !== false,
        cur: pick(r, 'currently') || p.cur,
      };
      prev[i] = o; return o;
    });
    const chats = (st.chats || []).map((c) => ({
      key: c.key || '', a: c.a, b: c.b, step: j,
      where: (c.where_tw !== undefined && c.where_tw !== '') ? c.where_tw : trLoc((c.where || '').replace(/，/g, ' · ')),
      lines: (c.lines_tw || c.lines || []).map((l) => [S.twName[l[0]] || l[0], l[1]]),
    }));
    return { ag, chats, gt: parseGT(st.game_time) };
  });
  S.steps.forEach((s, j) => { if (!isFinite(s.gt)) s.gt = (j ? S.steps[j - 1].gt + S.stride : parseGT(meta.start)); });
  S.gt = S.steps.map((s) => s.gt);
  S.t0 = S.gt[0];
  S.t1 = S.gt[S.N - 1] + S.stride;
  S.m = S.t0;
  S.allChats = S.steps.flatMap((s) => s.chats);
  // 每步段落結束時間
  S.endT = S.gt.map((g, j) => j + 1 < S.N ? S.gt[j + 1] : g + S.stride);
  // 預先組好每步每人的折線
  S.steps.forEach((s, j) => {
    s.poly = s.ag.map((a, i) => {
      const pv = j > 0 ? S.steps[j - 1].ag[i] : a;
      const pts = [[pv.x, pv.y]];
      if (a.path) for (const q of a.path) pts.push(q);
      const l = pts[pts.length - 1];
      if (l[0] !== a.x || l[1] !== a.y) pts.push([a.x, a.y]);
      const cum = [0];
      for (let k = 1; k < pts.length; k++) cum.push(cum[k - 1] + Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]));
      return { pts, cum };
    });
    const set = new Set(); s.chats.forEach((c) => { set.add(c.a); set.add(c.b); });
    s.chatting = set;
  });
  document.title = `${meta.sim_name || 'GACN'} 重播`;
  $('title').textContent = 'GACN 小鎮重播';
  $('subtitle').textContent = `${meta.sim_name || ''}・${S.agents.length} 位居民・${S.N > 1 ? S.N - 1 : S.N} 步`;
  const sl = $('slider'); sl.max = Math.max(1, Math.round((S.t1 - S.t0) * 10)); sl.value = 0;
}

/* 時間 → 步 j 與步內比例 f */
function locate(m) {
  let lo = 0, hi = S.N - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (S.gt[mid] <= m) lo = mid; else hi = mid - 1; }
  const j = lo, d = S.endT[j] - S.gt[j];
  return { j, f: d > 0 ? clamp((m - S.gt[j]) / d, 0, 1) : 1 };
}
function agentPos(i, j, f) {
  const poly = S.steps[j].poly[i], pts = poly.pts;
  const tot = poly.cum[poly.cum.length - 1];
  if (tot === 0) { const l = pts[pts.length - 1]; return { x: l[0], y: l[1], dx: 0, dy: 0, moving: false }; }
  const p = clamp(f / MOVE_FRAC, 0, 1), d = p * tot;
  let k = 1; while (k < pts.length - 1 && poly.cum[k] < d) k++;
  const seg = poly.cum[k] - poly.cum[k - 1] || 1, u = clamp((d - poly.cum[k - 1]) / seg, 0, 1);
  const a = pts[k - 1], b = pts[k];
  return { x: a[0] + (b[0] - a[0]) * u, y: a[1] + (b[1] - a[1]) * u, dx: b[0] - a[0], dy: b[1] - a[1], moving: p < 1 };
}

/* ---------- 地圖烘焙 ---------- */
function gidInfo(gid) {
  const flags = gid >>> 29, id = gid & 0x1FFFFFFF;
  const ts = S.tile.tm.tilesets;
  let lo = 0, hi = ts.length - 1, idx = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (ts[mid].firstgid <= id) { idx = mid; lo = mid + 1; } else hi = mid - 1; }
  return { flags, id, idx };
}
function bakeChunk(cx, cy, above) {
  const T = S.tile, tm = T.tm, cache = above ? T.above : T.below, key = cy * 1000 + cx;
  if (cache.has(key)) return cache.get(key);
  let c = null;
  const x0 = cx * CHUNK, y0 = cy * CHUNK;
  for (const L of tm.layers) {
    if (!!L.above !== above) continue;
    for (let ty = y0; ty < Math.min(tm.height, y0 + CHUNK); ty++) {
      for (let tx = x0; tx < Math.min(tm.width, x0 + CHUNK); tx++) {
        const gid = L.data[ty * tm.width + tx]; if (!gid) continue;
        const gi = gidInfo(gid); if (gi.idx < 0) continue;
        const set = tm.tilesets[gi.idx], local = gi.id - set.firstgid;
        if (local >= set.tilecount) continue;
        if (!c) { c = document.createElement('canvas'); c.width = c.height = CHUNK * TS; }
        const g = c.getContext('2d');
        const sx = (local % set.columns) * TS, sy = Math.floor(local / set.columns) * TS;
        const dx = (tx - x0) * TS, dy = (ty - y0) * TS;
        if (gi.flags) {
          g.save(); g.translate(dx + TS / 2, dy + TS / 2);
          if (gi.flags & 2) g.scale(1, -1);
          if (gi.flags & 4) g.scale(-1, 1);
          if (gi.flags & 1) g.transform(0, 1, 1, 0, 0, 0);
          g.drawImage(T.imgs[gi.idx], sx, sy, TS, TS, -TS / 2, -TS / 2, TS, TS); g.restore();
        } else g.drawImage(T.imgs[gi.idx], sx, sy, TS, TS, dx, dy, TS, TS);
      }
    }
  }
  cache.set(key, c); return c;
}
function drawChunks(above) {
  const z = S.cam.z, cs = CHUNK * TS;
  const x0 = S.cam.x - vw / 2 / z, y0 = S.cam.y - vh / 2 / z, x1 = S.cam.x + vw / 2 / z, y1 = S.cam.y + vh / 2 / z;
  const cx0 = Math.max(0, Math.floor(x0 / cs)), cx1 = Math.min(Math.ceil(W / cs) - 1, Math.floor(x1 / cs));
  const cy0 = Math.max(0, Math.floor(y0 / cs)), cy1 = Math.min(Math.ceil(H / cs) - 1, Math.floor(y1 / cs));
  for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) {
    const c = bakeChunk(cx, cy, above); if (!c) continue;
    ctx.drawImage(c, cx * cs, cy * cs);
  }
}

/* ---------- 渲染 ---------- */
function resize() {
  const r = cv.getBoundingClientRect();
  dpr = Math.min(window.devicePixelRatio || 1, 3);
  vw = Math.max(1, r.width); vh = Math.max(1, r.height);
  cv.width = Math.round(vw * dpr); cv.height = Math.round(vh * dpr);
  clampCam(); S.dirty = true;
}
function minZoom() { return Math.min(vw / W, vh / H) * 0.95; }
function clampCam() {
  const c = S.cam, mz = minZoom();
  c.z = clamp(c.z, mz, 4); c.zt = clamp(c.zt, mz, 4);
  const hw = vw / 2 / c.z, hh = vh / 2 / c.z;
  c.x = hw * 2 >= W ? W / 2 : clamp(c.x, hw, W - hw);
  c.y = hh * 2 >= H ? H / 2 : clamp(c.y, hh, H - hh);
}
function curState() { return locate(S.m); }
function agentsNow() {
  const { j, f } = curState();
  return S.agents.map((a, i) => {
    const p = agentPos(i, j, f);
    return { a, px: p.x * TS + TS / 2, py: p.y * TS + TS / 2, p, st: S.steps[j].ag[i], chatting: S.steps[j].chatting.has(a.name) };
  });
}
function resetView(initial) {
  S.follow = -1;
  const list = agentsNow(); let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
  for (const e of list) { x0 = Math.min(x0, e.px); x1 = Math.max(x1, e.px); y0 = Math.min(y0, e.py); y1 = Math.max(y1, e.py); }
  if (!list.length) { x0 = 0; y0 = 0; x1 = W; y1 = H; }
  const mg = 8 * TS;
  x0 -= mg; y0 -= mg; x1 += mg; y1 += mg;
  const z = clamp(Math.min(vw / (x1 - x0), vh / (y1 - y0)), minZoom(), 2);
  S.cam.zt = z; S.cam.x = (x0 + x1) / 2; S.cam.y = (y0 + y1) / 2;
  if (initial) S.cam.z = z;
  updateFollowUI(); S.dirty = true;
}
function startFollow(i) {
  S.follow = i;
  if (S.cam.zt < 1.1) S.cam.zt = 1.3;
  updateFollowUI(); renderAgentList(true); S.dirty = true;
}
function stopFollow() { S.follow = -1; updateFollowUI(); renderAgentList(true); S.dirty = true; }

function glyphFor(e) {
  if (!e.st.awake) return '💤';
  if (e.chatting) return '💬';
  return e.st.emoji || '';
}
function render(now) {
  const c = S.cam;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#0d0f15'; ctx.fillRect(0, 0, vw, vh);
  ctx.save();
  ctx.translate(vw / 2, vh / 2); ctx.scale(c.z, c.z); ctx.translate(-c.x, -c.y);
  ctx.imageSmoothingEnabled = c.z < 1; ctx.imageSmoothingQuality = 'high';
  drawChunks(false);
  const list = agentsNow();
  list.sort((p, q) => p.py - q.py);
  const sc = clamp(0.9 / c.z, 1, 4);
  const walkT = Math.floor(now / 120) % 4, cols = [0, 1, 2, 1];
  ctx.imageSmoothingEnabled = false;
  for (const e of list) {
    const a = e.a;
    if (e.p.moving && (e.p.dx || e.p.dy)) a.dir = Math.abs(e.p.dx) >= Math.abs(e.p.dy) ? (e.p.dx < 0 ? 1 : 2) : (e.p.dy < 0 ? 3 : 0);
    const walking = e.p.moving && S.playing;
    const col = walking ? cols[walkT] : 1;
    // 影子 + 選取圈
    ctx.fillStyle = 'rgba(0,0,0,.28)';
    ctx.beginPath(); ctx.ellipse(e.px, e.py + 12 * sc, 9 * sc, 4 * sc, 0, 0, 7); ctx.fill();
    if (S.follow === a.i) {
      ctx.strokeStyle = '#ffd166'; ctx.lineWidth = 2.5 / c.z;
      ctx.beginPath(); ctx.ellipse(e.px, e.py + 12 * sc, (13 + 2 * Math.sin(now / 200)) * sc, 6 * sc, 0, 0, 7); ctx.stroke();
    }
    ctx.globalAlpha = e.st.awake ? 1 : 0.7;
    if (a.img) ctx.drawImage(a.img, col * 32, a.dir * 32, 32, 32, e.px - 16 * sc, e.py - 20 * sc, 32 * sc, 32 * sc);
    else { ctx.fillStyle = '#ffd166'; ctx.fillRect(e.px - 6 * sc, e.py - 14 * sc, 12 * sc, 24 * sc); }
    ctx.globalAlpha = 1;
    e.sy = e.py - 20 * sc; e.sx = e.px; e.sc = sc;
  }
  drawChunks(true);
  ctx.restore();
  // 螢幕空間：名字標籤
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const fs = c.z < 0.3 ? 10 : 12;
  ctx.font = `700 ${fs}px "Noto Sans TC","PingFang TC","Microsoft JhengHei",sans-serif`;
  for (const e of list) {
    const sx = (e.sx - c.x) * c.z + vw / 2, sy = (e.sy - c.y) * c.z + vh / 2;
    if (sx < -60 || sx > vw + 60 || sy < -40 || sy > vh + 40) continue;
    const g = glyphFor(e), sel = S.follow === e.a.i;
    const label = (g ? g + ' ' : '') + e.a.tw;
    const tw = ctx.measureText(label).width + 10, th = fs + 7, ty = sy - 8;
    ctx.fillStyle = sel ? 'rgba(255,209,102,.95)' : 'rgba(18,20,28,.72)';
    roundRect(sx - tw / 2, ty - th / 2, tw, th, 6); ctx.fill();
    ctx.fillStyle = sel ? '#2b2200' : '#fff'; ctx.fillText(label, sx, ty + 0.5);
    e.scrX = sx; e.scrY = sy + (e.sc * 12 * c.z) / 2;
  }
  S.screenAgents = list;
}
function roundRect(x, y, w, h, r) {
  ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}

/* ---------- 主迴圈 ---------- */
let lastNow = 0, dragging = false, seeking = false;
function loop(now) {
  const dt = Math.min(0.1, (now - lastNow) / 1000 || 0.016); lastNow = now;
  if (S.playing) {
    S.m += dt * MIN_PER_REAL_SEC_1X * S.speed;
    if (S.m >= S.t1) { S.m = S.t1; setPlaying(false); }
    S.dirty = true;
  }
  // 鏡頭
  const c = S.cam;
  if (Math.abs(c.zt - c.z) > 1e-4) { c.z += (c.zt - c.z) * Math.min(1, dt * 8); S.dirty = true; }
  if (S.follow >= 0 && !dragging) {
    const { j, f } = curState(); const p = agentPos(S.follow, j, f);
    const tx = p.x * TS + TS / 2, ty = p.y * TS + TS / 2;
    const k = Math.min(1, dt * 6);
    if (Math.abs(tx - c.x) + Math.abs(ty - c.y) > 0.3) { c.x += (tx - c.x) * k; c.y += (ty - c.y) * k; S.dirty = true; }
  }
  clampCam();
  if (S.dirty || S.playing) { render(now); S.dirty = false; updateUI(); }
  requestAnimationFrame(loop);
}

/* ---------- UI ---------- */
function setPlaying(on) {
  if (on && S.m >= S.t1 - 0.01) S.m = S.t0;
  S.playing = on; $('btnPlay').textContent = on ? '⏸' : '▶'; $('btnPlay').setAttribute('aria-label', on ? '暫停' : '播放');
  S.dirty = true;
}
function seek(m, pause) { S.m = clamp(m, S.t0, S.t1); if (pause) setPlaying(false); S.dirty = true; updateUI(true); }
function stepTo(dir) {
  const { j } = curState();
  let k = dir > 0 ? j + 1 : (S.m - S.gt[j] > 0.5 ? j : j - 1);
  k = clamp(k, 0, S.N - 1);
  seek(S.gt[k] === S.gt[Math.max(0, k - 1)] && k > 0 && dir < 0 ? S.gt[k] : S.gt[k], true);
}
function buildUI() {
  $('btnPlay').onclick = () => setPlaying(!S.playing);
  $('btnPrev').onclick = () => stepTo(-1);
  $('btnNext').onclick = () => stepTo(1);
  const sp = $('speeds');
  sp.querySelectorAll('button').forEach((b) => b.onclick = () => setSpeed(+b.dataset.s));
  setSpeed(1);
  const sl = $('slider');
  sl.addEventListener('input', () => { S.m = S.t0 + sl.value / 10; S.dirty = true; updateUI(true); });
  sl.addEventListener('pointerdown', () => seeking = true);
  window.addEventListener('pointerup', () => seeking = false);
  $('btnZoomIn').onclick = () => zoomBy(1.4);
  $('btnZoomOut').onclick = () => zoomBy(1 / 1.4);
  $('btnReset').onclick = () => resetView();
  $('fcStop').onclick = stopFollow;
  document.querySelectorAll('#tabs button').forEach((b) => b.onclick = () => setTab(b.dataset.tab));
  $('logOnlyFollow').onchange = () => renderLog(true);
  // 對話分布刻度
  const tk = $('ticks'); tk.textContent = '';
  const seen = new Set();
  S.allChats.forEach((c) => {
    const t = S.gt[c.step]; const pos = ((t - S.t0) / (S.t1 - S.t0) * 100).toFixed(2);
    if (seen.has(pos)) return; seen.add(pos);
    const i = document.createElement('i'); i.style.left = pos + '%'; tk.appendChild(i);
  });
  renderAgentList(true); renderLog(true); renderChatNow(true);
  setTimeout(() => $('maphint').classList.add('gone'), 7000);
  updateUI(true);
}
function setSpeed(s) {
  S.speed = s;
  $('speeds').querySelectorAll('button').forEach((b) => b.classList.toggle('on', +b.dataset.s === s));
}
function setTab(t) {
  S.tab = t;
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
  ['agents', 'chat', 'log'].forEach((k) => $('pane-' + k).classList.toggle('on', k === t));
  if (t === 'chat') renderChatNow(true);
}
function zoomBy(k, sx, sy) {
  const c = S.cam; const old = c.z; const nz = clamp(c.zt * k, minZoom(), 4);
  if (sx != null && S.follow < 0) { // 以手指/滑鼠位置為中心
    const wx = c.x + (sx - vw / 2) / old, wy = c.y + (sy - vh / 2) / old;
    c.z = c.zt = nz; c.x = wx - (sx - vw / 2) / nz; c.y = wy - (sy - vh / 2) / nz;
  } else c.zt = nz;
  S.dirty = true;
}

function actText(st) { return st.awake ? (st.action || '（待命）') : '睡覺中'; }
function renderAgentList(force) {
  const { j } = curState(); const ul = $('agentlist');
  if (!ul.children.length) {
    S.agents.forEach((a) => {
      const li = h('li'); li.dataset.i = a.i;
      const img = h('img'); if (a.portrait) img.src = a.portrait; img.alt = ''; img.loading = 'lazy'; img.draggable = false;
      const inf = h('div', 'ainfo'); const b = h('b', '', a.tw); const act = h('span', 'act'); const loc = h('span', 'loc');
      inf.append(b, act, loc);
      const fl = h('span', 'aflag');
      li.append(img, inf, fl);
      li.onclick = () => { S.follow === a.i ? stopFollow() : startFollow(a.i); };
      ul.appendChild(li);
    });
    force = true;
  }
  if (!force) return;
  const st = S.steps[j];
  [...ul.children].forEach((li, i) => {
    const s = st.ag[i], chatting = st.chatting.has(S.agents[i].name);
    li.querySelector('.act').textContent = (s.emoji && s.awake ? s.emoji + ' ' : '') + actText(s);
    li.querySelector('.loc').textContent = '📍 ' + (s.loc || '—');
    li.querySelector('.aflag').textContent = !s.awake ? '💤' : chatting ? '💬' : '';
    li.classList.toggle('sel', S.follow === i);
    li.classList.toggle('sleep', !s.awake);
  });
  renderAgentCard(j);
}
function renderAgentCard(j) {
  const el = $('agentcard');
  if (S.follow < 0) { el.hidden = true; return; }
  const a = S.agents[S.follow], s = S.steps[j].ag[S.follow];
  el.hidden = false; el.textContent = '';
  el.append(h('h3', '', `${a.tw}${a.age ? `（${a.age} 歲）` : ''}`));
  const row = (k, v) => { const p = h('p'); p.append(h('span', 'k', k + '：'), document.createTextNode(v)); el.append(p); };
  row('現在', (s.emoji && s.awake ? s.emoji + ' ' : '') + actText(s));
  row('地點', s.loc || '—');
  if (a.innate) row('個性', a.innate);
  const d = h('details'); d.append(h('summary', '', '背景與近況'));
  [['簡介', a.learned], ['作息', a.lifestyle], ['目前狀態', s.cur || a.currently]].forEach(([k, v]) => { if (v) { const p = h('p'); p.append(h('span', 'k', k + '：'), document.createTextNode(v)); d.append(p); } });
  el.append(d);
}
function updateFollowUI() {
  const chip = $('followchip');
  if (S.follow < 0) { chip.hidden = true; return; }
  chip.hidden = false; $('fcName').textContent = S.agents[S.follow].tw;
  updateFollowText();
}
function chatNowFor(name, j, f) {
  const cs = S.steps[j].chats.filter((c) => c.a === name || c.b === name);
  if (!cs.length) return '';
  const c = cs[cs.length - 1]; const n = Math.max(1, Math.ceil(clamp(f / 0.8, 0, 1) * c.lines.length));
  const l = c.lines[n - 1]; return l ? `💬 ${l[0]}：${l[1]}` : '';
}
function updateFollowText() {
  if (S.follow < 0) return;
  const { j, f } = curState(); const s = S.steps[j].ag[S.follow];
  $('fcAct').textContent = (s.emoji && s.awake ? s.emoji + ' ' : '') + actText(s);
  $('fcLoc').textContent = '📍 ' + (s.loc || '—');
  $('fcSay').textContent = chatNowFor(S.agents[S.follow].name, j, f);
}
function chatEl(c, opt) {
  const box = h('div', 'chat' + (opt.hl ? ' hl' : ''));
  const hd = h('div', 'chead');
  hd.append(h('span', 't', fmtHM(isFinite(parseGT(c.key)) ? parseGT(c.key) : S.gt[c.step])));
  hd.append(h('b', '', `${S.twName[c.a] || c.a} ↔ ${S.twName[c.b] || c.b}`));
  if (c.where) hd.append(h('span', 'where', '📍 ' + c.where));
  box.append(hd);
  const n = opt.upto == null ? c.lines.length : opt.upto;
  c.lines.slice(0, n).forEach((l) => {
    const d = h('div', 'line' + (l[0] === (S.twName[c.b] || c.b) ? ' b' : ''));
    d.append(h('span', 'who', l[0] + '：'), document.createTextNode(l[1])); box.append(d);
  });
  return box;
}
let chatSig = '';
function renderChatNow(force) {
  const { j, f } = curState();
  const cur = [];
  if (j > 0) S.steps[j - 1].chats.forEach((c) => cur.push({ c, upto: null }));
  S.steps[j].chats.forEach((c) => cur.push({ c, upto: Math.max(1, Math.ceil(clamp(f / 0.8, 0, 1) * c.lines.length)) }));
  $('chatbadge').hidden = !cur.length;
  const sig = cur.map((x) => x.c.step + x.c.a + x.upto).join('|');
  if (!force && sig === chatSig) return; chatSig = sig;
  if (S.tab !== 'chat') return;
  const pane = $('pane-chat'); pane.textContent = '';
  if (!cur.length) {
    pane.append(h('div', 'empty', `此刻（${fmtHM(S.m)}）沒有人在聊天。`));
    // 最近一次
    let last = null; for (let k = j; k >= 0 && !last; k--) if (S.steps[k].chats.length) last = S.steps[k].chats[S.steps[k].chats.length - 1];
    if (last) { pane.append(h('div', 'empty', '最近一次對話：')); const e = chatEl(last, {}); e.onclick = () => seek(S.gt[last.step], true); pane.append(e); }
    return;
  }
  cur.forEach((x) => pane.append(chatEl(x.c, { upto: x.upto, hl: x.c.step === j })));
}
let logBuilt = false, logEls = [];
function renderLog(rebuild) {
  const box = $('loglist'); const only = $('logOnlyFollow').checked && S.follow >= 0;
  if (rebuild) {
    box.textContent = ''; logEls = [];
    const fn = S.follow >= 0 ? S.agents[S.follow].name : null;
    const list = S.allChats.filter((c) => !only || c.a === fn || c.b === fn);
    $('logCount').textContent = `${list.length} 段對話`;
    if (!list.length) box.append(h('div', 'empty', S.allChats.length ? '跟隨的角色沒有對話。' : '這次模擬沒有任何對話。'));
    list.forEach((c) => {
      const e = chatEl(c, {}); e.append(h('div', 'jump', '👆 點一下跳到這個時間'));
      e.onclick = () => { seek(S.gt[c.step], true); toast('已跳到 ' + fmtHM(S.gt[c.step])); };
      e.dataset.step = c.step; box.append(e); logEls.push(e);
    });
  }
  const { j } = curState();
  logEls.forEach((e) => e.classList.toggle('hl', +e.dataset.step === j));
}
function updateUI(force) {
  const { j, f } = curState();
  const mm = Math.floor(S.m);
  if (force || mm !== updateUI.mm) { updateUI.mm = mm; $('clock').textContent = fmtFull(mm); }
  $('stepinfo').textContent = `第 ${Math.max(j, 0)} / ${S.N - 1} 步`;
  if (!seeking) $('slider').value = Math.round((S.m - S.t0) * 10);
  if (j !== S.lastJ || force) {
    S.lastJ = j; renderAgentList(true); renderLog(false);
  }
  updateFollowText();
  renderChatNow(false);
}

/* ---------- 手勢：拖曳 / 雙指縮放 / 雙擊重設 / 滾輪 / 鍵盤 ---------- */
function setupInput() {
  const ptrs = new Map(); let lastTap = { t: 0, x: 0, y: 0 }; let pinch = null; let moved = 0;
  const pos = (e) => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  cv.addEventListener('pointerdown', (e) => {
    cv.setPointerCapture(e.pointerId); ptrs.set(e.pointerId, pos(e)); moved = 0; cv.focus({ preventScroll: true });
    if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), z: S.cam.zt }; }
  });
  cv.addEventListener('pointermove', (e) => {
    if (!ptrs.has(e.pointerId)) return;
    const [x, y] = pos(e), [px, py] = ptrs.get(e.pointerId);
    ptrs.set(e.pointerId, [x, y]);
    if (ptrs.size === 1) {
      moved += Math.abs(x - px) + Math.abs(y - py);
      if (moved > 6) {
        if (!dragging) { dragging = true; cv.classList.add('drag'); if (S.follow >= 0) stopFollow(); }
        S.cam.x -= (x - px) / S.cam.z; S.cam.y -= (y - py) / S.cam.z; S.dirty = true;
      }
    } else if (ptrs.size === 2 && pinch) {
      const [a, b] = [...ptrs.values()]; const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
      const c = S.cam, old = c.z, nz = clamp(pinch.z * d / (pinch.d || 1), minZoom(), 4);
      const wx = c.x + (mx - vw / 2) / old, wy = c.y + (my - vh / 2) / old;
      c.z = c.zt = nz;
      if (S.follow < 0) { c.x = wx - (mx - vw / 2) / nz; c.y = wy - (my - vh / 2) / nz; }
      dragging = true; S.dirty = true;
    }
  });
  const up = (e) => {
    if (!ptrs.has(e.pointerId)) return;
    const wasOnly = ptrs.size === 1; const [x, y] = ptrs.get(e.pointerId);
    ptrs.delete(e.pointerId); if (ptrs.size < 2) pinch = null;
    if (wasOnly && moved <= 6 && e.type === 'pointerup') {
      const now = performance.now();
      if (now - lastTap.t < 320 && Math.hypot(x - lastTap.x, y - lastTap.y) < 30) { resetView(); lastTap.t = 0; }
      else { lastTap = { t: now, x, y }; tapAt(x, y); }
    }
    if (!ptrs.size) { dragging = false; cv.classList.remove('drag'); }
  };
  cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
  cv.addEventListener('dblclick', (e) => { e.preventDefault(); });
  cv.addEventListener('wheel', (e) => { e.preventDefault(); const [x, y] = pos(e); zoomBy(e.deltaY < 0 ? 1.15 : 1 / 1.15, x, y); }, { passive: false });
  cv.addEventListener('keydown', (e) => keyHandler(e));
  window.addEventListener('keydown', (e) => { if (e.target === document.body) keyHandler(e); });
  new ResizeObserver(() => { if (S.tile) resize(); }).observe($('stage'));
  window.addEventListener('orientationchange', () => setTimeout(() => S.tile && resize(), 250));
}
function tapAt(x, y) {
  let best = -1, bd = 34 * 34;
  for (const e of (S.screenAgents || [])) {
    const dx = x - e.scrX, dy = y - (e.scrY - 10 * S.cam.z * e.sc * 0.3 - 6);
    const d = dx * dx + dy * dy; if (d < bd) { bd = d; best = e.a.i; }
  }
  if (best >= 0) { if (S.follow === best) stopFollow(); else { startFollow(best); toast('跟隨：' + S.agents[best].tw); } }
}
function keyHandler(e) {
  const step = 80 / S.cam.z; let handled = true;
  switch (e.key) {
    case 'ArrowLeft': S.follow >= 0 && stopFollow(); S.cam.x -= step; break;
    case 'ArrowRight': S.follow >= 0 && stopFollow(); S.cam.x += step; break;
    case 'ArrowUp': S.follow >= 0 && stopFollow(); S.cam.y -= step; break;
    case 'ArrowDown': S.follow >= 0 && stopFollow(); S.cam.y += step; break;
    case '+': case '=': zoomBy(1.25); break;
    case '-': case '_': zoomBy(0.8); break;
    case '0': case 'Home': resetView(); break;
    case ' ': setPlaying(!S.playing); break;
    case ',': case '<': stepTo(-1); break;
    case '.': case '>': stepTo(1); break;
    case '1': setSpeed(1); break; case '2': setSpeed(2); break; case '3': setSpeed(4); break; case '4': setSpeed(8); break;
    case 'Escape': stopFollow(); break;
    default: handled = false;
  }
  if (handled) { e.preventDefault(); S.dirty = true; }
}
function applyQuery() { // ?step=12&follow=玛丽亚&speed=4&play=1&tab=chat（測試/分享用）
  const q = new URLSearchParams(location.search);
  if (q.has('step')) seek(S.gt[clamp(+q.get('step'), 0, S.N - 1)] + (+q.get('f') || 0) * S.stride, true);
  if (q.has('speed')) setSpeed(+q.get('speed'));
  if (q.has('follow')) { const a = S.byName[q.get('follow')] || S.agents.find((x) => x.tw === q.get('follow')); if (a) startFollow(a.i); }
  if (q.has('tab')) setTab(q.get('tab'));
  if (q.get('play') === '1') setPlaying(true);
}

window.__replay = S;   // 除錯／自動測試用
window.addEventListener('DOMContentLoaded', () => {
  cv = $('map'); ctx = cv.getContext('2d');
  setupInput();
  boot();
});
})();
