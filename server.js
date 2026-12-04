const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const CFG = {
  port: Number(process.env.PORT) || 3000,
  base: (process.env.BCR_BASE || 'https://aibcr.me').replace(/\/+$/, ''),
  game: process.env.BCR_GAME || 'ae',
  user: process.env.BCR_USER || 'duy11912',
  pass: process.env.BCR_PASS || 'duy11912',
  cacheMs: Number(process.env.CACHE_MS) || 5000,     // cache cầu
  formulaTtlMs: Number(process.env.FORMULA_TTL_MS) || 6 * 60 * 60 * 1000,
  resultTtlMs: Number(process.env.RESULT_TTL_MS) || 6 * 60 * 60 * 1000, // nhớ cầu cũ để backtest dày hơn
  formulasFile: path.join(__dirname, 'formulas.json'),
};

// ------------------------------------------------------------------ HTTP client

class Client {
  constructor(base) {
    this.base = base;
    this.jar = new Map();
    this.token = '';
    this.loggingIn = null;
  }

  cookieHeader() {
    return [...this.jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  storeCookies(res) {
    const list = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [res.headers.get('set-cookie')].filter(Boolean);
    for (const raw of list) {
      const [pair] = raw.split(';');
      const i = pair.indexOf('=');
      if (i < 0) continue;
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      if (/expires=Thu, 01 Jan 1970/i.test(raw) || value === '') this.jar.delete(name);
      else this.jar.set(name, value);
    }
  }

  async request(pathname, { method = 'GET', form = null, retry = true } = {}) {
    const headers = {
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      Accept: 'application/json, text/html;q=0.9',
      'X-Requested-With': 'XMLHttpRequest',
      Referer: this.base + '/',
    };
    if (this.jar.size) headers.Cookie = this.cookieHeader();
    if (this.token) headers['X-CSRF-TOKEN'] = this.token;

    let body;
    if (form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
      body = new URLSearchParams(form).toString();
    }

    const res = await fetch(this.base + pathname, { method, headers, body, redirect: 'manual' });
    this.storeCookies(res);

    if (res.status >= 300 && res.status < 400) {
      return { status: res.status, location: res.headers.get('location'), json: null };
    }
    const text = await res.text();

    if (retry && (res.status === 419 || /Page Expired/i.test(text))) {
      await this.refreshToken();
      return this.request(pathname, { method, form, retry: false });
    }

    let json = null;
    try { json = JSON.parse(text); } catch { /* html */ }
    return { status: res.status, json, text };
  }

  async refreshToken() {
    const res = await fetch(this.base + '/login', {
      headers: { 'User-Agent': 'Mozilla/5.0', Cookie: this.cookieHeader() },
      redirect: 'manual',
    });
    this.storeCookies(res);
    const html = await res.text();
    const m = html.match(/name="csrf-token"\s+content="([^"]+)"/);
    if (m) this.token = m[1];
  }

  async login(force = false) {
    if (!force && this.token && this.jar.size) return;
    if (this.loggingIn) return this.loggingIn;
    this.loggingIn = (async () => {
      await this.refreshToken();
      const r = await this.request('/login', {
        method: 'POST',
        form: { username: CFG.user, password: CFG.pass, action: 'Login' },
      });
      const ok = r.json && Number(r.json.code) === 200;
      if (!ok) {
        const err = new Error('Đăng nhập thất bại: ' + ((r.json && r.json.message) || 'HTTP ' + r.status));
        err.code = r.json && r.json.code;
        throw err;
      }
      this.loggedAt = Date.now();
      return r.json;
    })();
    try {
      return await this.loggingIn;
    } finally {
      this.loggingIn = null;
    }
  }

  async authed(pathname, opts = {}) {
    if (!this.token || !this.jar.size) await this.login();
    let r = await this.request(pathname, opts);
    if (r.status >= 300 && r.status < 400) {
      await this.login(true);
      r = await this.request(pathname, opts);
    }
    return r;
  }

  async formulaSet(type) {
    const r = await this.authed('/get_formula_data', {
      method: 'POST',
      form: { url: CFG.game, type: String(type) },
    });
    if (!Array.isArray(r.json)) throw new Error(`Bộ ${type}: dữ liệu không hợp lệ`);
    return r.json.map((x) => String(x.data || '').toLowerCase()).filter((s) => /^[bp]+$/.test(s));
  }

  async results() {
    const r = await this.authed('/baccarat/getnewresult', {
      method: 'POST',
      form: { gameCode: CFG.game },
    });
    if (!r.json || Number(r.json.code) !== 200) {
      throw new Error('Không lấy được cầu: ' + ((r.json && r.json.message) || r.status));
    }
    return Array.isArray(r.json.data) ? r.json.data : [];
  }
}

const client = new Client(CFG.base);

// ------------------------------------------------------------------ công thức

let SETS = null;            // { 1: [...], ... }
let formulasLoadedAt = 0;

function loadFormulasFromDisk() {
  try {
    const raw = JSON.parse(fs.readFileSync(CFG.formulasFile, 'utf8'));
    const sets = {};
    for (const [k, v] of Object.entries(raw.sets || raw)) sets[Number(k)] = v.map((x) => String(x).toLowerCase());
    return Object.keys(sets).length ? sets : null;
  } catch {
    return null;
  }
}

async function ensureFormulas(force = false) {
  const fresh = SETS && !force && Date.now() - formulasLoadedAt < CFG.formulaTtlMs;
  if (fresh) return SETS;

  const disk = loadFormulasFromDisk();
  if (disk && !force) {
    SETS = disk;
    formulasLoadedAt = Date.now();
    return SETS;
  }

  const sets = {};
  for (let t = 1; t <= 11; t++) sets[t] = await client.formulaSet(t);
  SETS = sets;
  formulasLoadedAt = Date.now();
  try {
    fs.writeFileSync(CFG.formulasFile, JSON.stringify({
      fetchedAt: new Date().toISOString(), game: CFG.game, source: '/get_formula_data',
      total: Object.values(sets).reduce((s, a) => s + a.length, 0), sets,
    }, null, 1));
  } catch { /* read-only fs thì thôi */ }
  return SETS;
}

// ------------------------------------------------------------------ cầu + lịch sử

let snapshot = { at: 0, tables: [] };
let history = new Map();     // table_id -> chuỗi b/p dài nhất từng thấy

function toBP(s) {
  return String(s || '').toLowerCase().replace(/[^bp]/g, '');
}

async function getTables(force = false) {
  if (!force && snapshot.at && Date.now() - snapshot.at < CFG.cacheMs) return snapshot.tables;

  const data = await client.results();
  const tables = data.map((t) => {
    const id = String(t.table_id || t.tableId || '');
    return {
      id,
      name: String(t.table_name || id),
      road: String(t.goodRoad || ''),
      raw: String(t.result || ''),
      seq: toBP(t.result),
    };
  }).filter((t) => t.seq.length > 0);

  // giữ chuỗi dài nhất đã từng thấy, để backtest dày dữ liệu hơn trong 1 phiên chạy
  for (const t of tables) {
    const old = history.get(t.id);
    if (!old || t.seq.length >= old.length) {
      history.set(t.id, t.seq);
    } else if (old.startsWith(t.seq)) {
      // bàn bị reset cầu -> dùng bản mới
      history.set(t.id, t.seq);
    }
  }

  const merged = tables.map((t) => {
    const hist = history.get(t.id);
    return { ...t, seqLong: hist && hist.length > t.seq.length ? hist : t.seq };
  });

  snapshot = { at: Date.now(), tables: merged };
  return snapshot.tables;
}

// ------------------------------------------------------------------ thuật toán

/** Mẫu khớp dài nhất của một bộ tại vị trí cuối chuỗi. */
function matchSet(seq, patterns) {
  let best = '';
  for (const pat of patterns) {
    if (pat.length < 2 || pat.length > seq.length + 1) continue;
    const head = pat.slice(0, -1);
    if (!head || !seq.endsWith(head)) continue;
    if (pat.length > best.length) best = pat;
  }
  return best;
}

/** Dự đoán cho 1 bàn bằng 1 bộ. */
function predictWithSet(seq, patterns) {
  const pat = matchSet(seq, patterns);
  if (!pat) return { pick: null, pattern: null, matched: 0 };
  return { pick: pat.slice(-1), pattern: pat, matched: pat.length - 1 };
}

/** Chấm điểm 1 bộ trên toàn bộ cầu đang có: mỗi vị trí i>=2 là 1 ván. */
function scoreSet(tables, patterns) {
  let wins = 0, losses = 0, skipped = 0;
  for (const t of tables) {
    const seq = t.seqLong || t.seq;
    for (let i = 2; i < seq.length; i++) {
      const m = matchSet(seq.slice(0, i), patterns);
      if (!m) { skipped++; continue; }
      if (m.slice(-1) === seq[i]) wins++;
      else losses++;
    }
  }
  const n = wins + losses;
  const rate = n ? wins / n : 0;
  const se = n ? Math.sqrt((rate * (1 - rate)) / n) : 0;
  return {
    wins,
    losses,
    graded: n,
    skipped,
    rate: +(rate * 100).toFixed(2),
    ci95: n ? [+((rate - 1.96 * se) * 100).toFixed(2), +((rate + 1.96 * se) * 100).toFixed(2)] : null,
  };
}

/** Chấm điểm kiểu gộp phiếu (dùng để so sánh). */
function scoreCombined(tables) {
  const types = Object.keys(SETS).map(Number).sort((a, b) => a - b);
  let wins = 0, losses = 0;
  for (const t of tables) {
    const seq = t.seqLong || t.seq;
    for (let i = 2; i < seq.length; i++) {
      const prefix = seq.slice(0, i);
      let vb = 0, vp = 0;
      for (const type of types) {
        const m = matchSet(prefix, SETS[type]);
        if (!m) continue;
        const w = Math.max(1, m.length - 1);
        if (m.slice(-1) === 'b') vb += w; else vp += w;
      }
      if (vb === vp) continue;
      const pick = vb > vp ? 'b' : 'p';
      if (pick === seq[i]) wins++; else losses++;
    }
  }
  const n = wins + losses;
  const rate = n ? wins / n : 0;
  return { wins, losses, graded: n, rate: +(rate * 100).toFixed(2) };
}

// ------------------------------------------------------------------ handlers

function json(res, code, data) {
  const body = JSON.stringify(data, null, 1);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function fmt(tables) {
  return {
    tables: tables.length,
    games: tables.reduce((s, t) => s + (t.seqLong || t.seq).length, 0),
    updated: new Date(snapshot.at).toISOString(),
  };
}

async function handleRates(res) {
  const tables = await getTables();
  const types = Object.keys(SETS).map(Number).sort((a, b) => a - b);

  const sets = types.map((t) => {
    const patterns = SETS[t];
    const s = scoreSet(tables, patterns);
    return {
      set: t,
      name: `Bộ ${t}`,
      patterns: patterns.length,
      pattern_len: [...new Set(patterns.map((p) => p.length))].sort((a, b) => a - b),
      wins: s.wins,
      losses: s.losses,
      graded: s.graded,
      skipped: s.skipped,
      win_rate: s.rate,
      lose_rate: +((s.graded ? (s.losses / s.graded) * 100 : 0)).toFixed(2),
      ci95: s.ci95,
      net_edge: +(s.rate - 50).toFixed(2),
    };
  });

  const ranked = [...sets].sort((a, b) => b.win_rate - a.win_rate);
  const combined = scoreCombined(tables);

  json(res, 200, {
    ok: true,
    game: CFG.game,
    ...fmt(tables),
    method: 'mỗi ván so mẫu dài nhất của bộ với cầu trước đó; thắng = đoán đúng b/p (bỏ Hòa)',
    sets: ranked,
    best: ranked[0] ? { set: ranked[0].set, win_rate: ranked[0].win_rate } : null,
    worst: ranked.length ? { set: ranked[ranked.length - 1].set, win_rate: ranked[ranked.length - 1].win_rate } : null,
    combined: {
      note: 'gộp 11 bộ có trọng số theo độ dài cầu',
      wins: combined.wins,
      losses: combined.losses,
      graded: combined.graded,
      win_rate: combined.rate,
    },
    disclaimer: 'Tỉ lệ tính trên cầu đã ra trong phiên chạy này, sai số còn lớn; không phải cam kết thắng.',
  });
}

async function handlePredict(res, n, query) {
  const tables = await getTables();
  const patterns = SETS[n];
  if (!patterns) {
    return json(res, 404, { ok: false, error: `Không có bộ ${n}. Chỉ có 1..${Object.keys(SETS).length}` });
  }

  const filter = (query.get('table') || '').toLowerCase();
  let list = tables;
  if (filter) {
    const exact = tables.filter((t) => t.id.toLowerCase() === filter || t.name.toLowerCase() === filter);
    list = exact.length ? exact : tables.filter((t) => t.id.includes(filter) || t.name.toLowerCase().includes(filter));
  }

  const predictions = list.map((t) => {
    const seq = t.seq;
    const p = predictWithSet(seq, patterns);
    return {
      table_id: t.id,
      table_name: t.name,
      road: t.road,
      cau_len: seq.length,
      cau: seq.slice(-30),
      pick: p.pick,
      pick_name: p.pick === 'b' ? 'BANKER' : p.pick === 'p' ? 'PLAYER' : null,
      pattern: p.pattern,
      matched: p.matched,
      note: p.pick ? null : 'không mẫu nào khớp',
    };
  });

  const stats = scoreSet(tables, patterns);
  const summary = {
    player: predictions.filter((p) => p.pick === 'p').length,
    banker: predictions.filter((p) => p.pick === 'b').length,
    no_signal: predictions.filter((p) => !p.pick).length,
  };

  json(res, 200, {
    ok: true,
    game: CFG.game,
    set: n,
    patterns: patterns.length,
    pattern_len: [...new Set(patterns.map((p) => p.length))].sort((a, b) => a - b),
    win_rate: stats.rate,
    wins: stats.wins,
    losses: stats.losses,
    graded: stats.graded,
    signal: summary.banker + summary.player,
    summary,
    predictions,
    disclaimer: 'tham khảo, không đảm bảo thắng.',
  });
}

// ------------------------------------------------------------------ server

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,OPTIONS',
      'Access-Control-Allow-Headers': '*',
    });
    return res.end();
  }

  try {
    if (u.pathname === '/' || u.pathname === '') {
      return json(res, 200, {
        ok: true,
        service: 'BCR API',
        endpoints: {
          '/bcr': 'tỉ lệ thắng/thua của 11 bộ',
          '/bcr/{1..11}': 'dự đoán của một bộ (?table=11 để lọc bàn)',
          '/refresh': 'tải lại công thức + cầu',
          '/health': 'kiểm tra sống',
        },
      });
    }

    if (u.pathname === '/health') {
      await ensureFormulas();
      return json(res, 200, { ok: true, sets: Object.keys(SETS).length, uptime: Math.round(process.uptime()) });
    }

    if (u.pathname === '/refresh') {
      await ensureFormulas(true);
      await getTables(true);
      return json(res, 200, { ok: true, sets: Object.keys(SETS).length, ...fmt(snapshot.tables) });
    }

    const m = u.pathname.match(/^\/bcr(?:\/(\d+))?\/?$/);
    if (m) {
      await ensureFormulas();
      if (!m[1]) return await handleRates(res);
      const n = Number(m[1]);
      return await handlePredict(res, n, u.searchParams);
    }

    json(res, 404, { ok: false, error: 'Không có endpoint này. Xem / để biết danh sách.' });
  } catch (e) {
    json(res, 502, { ok: false, error: e.message });
  }
});

server.listen(CFG.port, '0.0.0.0', async () => {
  console.log(`BCR API chạy ở cổng ${CFG.port} — game ${CFG.game}`);
  try {
    await ensureFormulas();
    await getTables(true);
    console.log(`Sẵn sàng: ${Object.keys(SETS).length} bộ, ${snapshot.tables.length} bàn`);
  } catch (e) {
    console.error('Khởi động: ' + e.message + ' (sẽ thử lại khi có request)');
  }
});

module.exports = server;
