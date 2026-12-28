// EdgeOne 版标签扫码录入 API（Edge Functions + KV）
// KV 全局变量名 label_kv（控制台绑定）；未绑定时回落内存（仅本地调试）。
// 数据模型：
//   user:<username> -> {username, passHash, salt, role, disabled, createdAt}
//   rec_<owner>_<id> -> {id, owner, material, model, ean69, date, qty, tray, sn, box, note, createdAt, updatedAt}
// 权限：普通用户只能读写自己的记录；admin 可读写全部 + 管理账号。
// 第一个注册的账号自动成为 admin。

const mem = new Map();
const kv = () => globalThis.label_kv || null;
async function kget(k) {
  const s = kv();
  if (s) { const v = await s.get(k); return v ? JSON.parse(v) : null; }
  return mem.has(k) ? JSON.parse(mem.get(k)) : null;
}
async function kput(k, v) {
  const s = kv();
  if (s) return s.put(k, JSON.stringify(v));
  mem.set(k, JSON.stringify(v));
}
async function kdel(k) {
  const s = kv();
  if (s) return s.delete(k);
  mem.delete(k);
}
async function klistKeys(prefix, maxKeys = 5000) {
  const s = kv();
  const out = [];
  if (s) {
    let cursor = "";
    do {
      const opts = { prefix, limit: 100 };
      if (cursor) opts.cursor = cursor;
      const r = await s.list(opts);
      for (const it of r.keys || []) {
        const key = typeof it === "string" ? it : (it.key || it.name);
        if (key) out.push(key);
      }
      cursor = r.cursor || "";
      if (r.list_complete || out.length >= maxKeys) break;
    } while (cursor);
    return out.slice(0, maxKeys);
  }
  for (const k of mem.keys()) if (k.startsWith(prefix)) out.push(k);
  return out.slice(0, maxKeys);
}
async function kgetMany(keys) {
  const out = [];
  for (let i = 0; i < keys.length; i += 20) {
    const vals = await Promise.all(keys.slice(i, i + 20).map((k) => kget(k)));
    for (const v of vals) if (v) out.push(v);
  }
  return out;
}
async function klist(prefix, maxKeys) {
  return kgetMany(await klistKeys(prefix, maxKeys));
}
const ukey = (u) => "user_" + [...String(u)].map(c=>/[a-z0-9_]/.test(c)?c:"_x"+c.charCodeAt(0).toString(16)).join("");
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
async function sha256(s) { return hex(await crypto.subtle.digest("SHA-256", enc.encode(s))); }
async function hashPass(password, salt) {
  let h = salt + ":" + password;
  for (let i = 0; i < 2000; i++) h = await sha256(h);
  return h;
}
function rand(n) {
  const a = new Uint8Array(n); crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function sign(payload, secret) {
  const body = btoa(unescape(encodeURIComponent(JSON.stringify(payload))))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const sig = await sha256(secret + "." + body);
  return body + "." + sig;
}
async function verify(token, secret) {
  try {
    const [body, sig] = String(token || "").split(".");
    if (!body || (await sha256(secret + "." + body)) !== sig) return null;
    const p = JSON.parse(decodeURIComponent(escape(atob(body.replace(/-/g, "+").replace(/_/g, "/")))));
    if (!p.u || p.exp * 1000 < Date.now()) return null;
    return p;
  } catch { return null; }
}
async function secret() {
  let s = await kget("meta_secret");
  if (!s) { s = { v: rand(32) }; await kput("meta_secret", s); }
  return s.v;
}
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });
const err = (msg, status = 400) => json({ ok: false, error: msg }, status);

function normMaterial(m) {
  m = String(m || "").trim().replace(/\s+/g, "");
  if (/^\d{10}$/.test(m)) return m + "01";
  return m;
}
function validRecord(r) {
  r.material = normMaterial(r.material);
  if (!/^(\d{12}|\d{9}01)$/.test(r.material)) return "物料编码须为 10 位（自动补 01）或 12 位";
  if (r.ean69 && !/^69\d{11}$/.test(r.ean69)) return "69 码须为 13 位 69 开头";
  // 单据/对单入库没有托盘，仓位顶托盘位；扫标签仍必须先扫托盘
  if ((r.source === "doc" || r.source === "match") && !String(r.tray || "").trim())
    r.tray = String(r.location || "").trim();
  if (!String(r.tray || "").trim())
    return r.source === "doc" ? "仓位不能为空" : r.source === "match" ? "仓位不能为空" : "先扫托盘号";
  if (r.date && !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) return "日期格式不对";
  r.qty = Math.max(1, Math.min(100000, parseInt(r.qty, 10) || 1));
  for (const f of ["model", "tray", "sn", "box", "note", "source", "docType", "dept",
    "description", "unit", "factory", "location", "applicant"])
    r[f] = String(r[f] || "").trim().slice(0, f === "description" || f === "note" ? 300 : 120);
  return null;
}
function toRecord(r, owner, i = 0) {
  return {
    id: Date.now().toString(36) + i.toString(36) + rand(4), owner,
    material: r.material, model: r.model || "", ean69: r.ean69 || "", date: r.date || "",
    qty: r.qty, tray: r.tray, sn: r.sn || "", box: r.box || "", note: r.note || "",
    source: r.source || "label", docType: r.docType || "", dept: r.dept || "",
    description: r.description || "", unit: r.unit || "", factory: r.factory || "",
    location: r.location || "", applicant: r.applicant || "",
    createdAt: Date.now(), updatedAt: Date.now(),
  };
}

export async function onRequest(context) {
  try { return await handle(context); }
  catch (e) { return json({ ok:false, error:"服务器错误: "+(e && e.message || e) }, 500); }
}
async function handle(context) {
  const req = context.request;
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api\/?/, "");
  const method = req.method;
  let body = {};
  if (method !== "GET") { try { body = await req.json(); } catch {} }
  if (path === "health") return json({ ok: true, kvBound: !!kv() });
  const sec = await secret();

  async function currentUser() {
    const cookie = req.headers.get("cookie") || "";
    const m = cookie.match(/le_session=([^;]+)/);
    const p = m && (await verify(decodeURIComponent(m[1]), sec));
    if (!p) return null;
    const u = await kget(ukey(p.u));
    if (!u || u.disabled) return null;
    return u;
  }
  async function sessionCookie(u) {
    const t = await sign({ u: u.username, exp: Math.floor(Date.now() / 1000) + 2592000 }, sec);
    return { "set-cookie": `le_session=${encodeURIComponent(t)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000` };
  }
  const pub = (u) => ({ username: u.username, role: u.role, disabled: !!u.disabled, createdAt: u.createdAt });

  if (path === "register" && method === "POST") {
    const username = String(body.username || "").trim().toLowerCase();
    const password = String(body.password || "");
    if (!/^[a-z0-9_.-]{2,32}$/.test(username)) return err("用户名 2-32 位字母数字");
    if (password.length < 6) return err("密码至少 6 位");
    if (await kget(ukey(username))) return err("用户名已被注册", 409);
    let hasAdmin = await kget("meta_has_admin");
    if (!hasAdmin) {
      hasAdmin = { v: (await klistKeys("user_", 1)).length > 0 };
      await kput("meta_has_admin", hasAdmin);
    }
    const salt = rand(16);
    const u = {
      username, salt, passHash: await hashPass(password, salt),
      role: hasAdmin.v ? "user" : "admin",
      disabled: false, createdAt: Date.now(),
    };
    await kput(ukey(username), u);
    if (u.role === "admin") await kput("meta_has_admin", { v: true });
    return json({ ok: true, user: pub(u) }, 200, await sessionCookie(u));
  }
  if (path === "login" && method === "POST") {
    const username = String(body.username || "").trim().toLowerCase();
    const u = await kget(ukey(username));
    if (!u || u.disabled || (await hashPass(String(body.password || ""), u.salt)) !== u.passHash)
      return err("用户名或密码不对", 401);
    return json({ ok: true, user: pub(u) }, 200, await sessionCookie(u));
  }
  if (path === "logout" && method === "POST") {
    return json({ ok: true }, 200, { "set-cookie": "le_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0" });
  }

  const me = await currentUser();
  if (!me) return err("未登录", 401);
  if (path === "me") return json({ ok: true, user: pub(me) });

  // 69↔物料↔型号对照表（共享主数据，同 App barcode69_lookup）
  if (path === "lookup" && method === "GET") {
    const ean = url.searchParams.get("ean") || "";
    const mat = normMaterial(url.searchParams.get("material") || "");
    let hit = null;
    if (ean) hit = await kget("lookup69_" + ean);
    if (!hit && mat) {
      const rev = await kget("lookupmat_" + mat);
      if (rev?.ean69) hit = await kget("lookup69_" + rev.ean69);
      if (!hit) {
        const all = await klist("lookup69_");
        hit = all.find((x) => x.material === mat) || null;
      }
    }
    return json({ ok: true, ean69: hit?.ean69 || "", material: hit?.material || "", model: hit?.model || "" });
  }
  // 记录 key: rec_<owner编码>_<id>，按人前缀查；id=时间戳36进制+随机，防并发撞号
  const recPrefix = (owner) => "rec_" + ukey(owner).slice(5) + "_";
  async function migrateLegacyRecs() {
    if (await kget("meta_rec_v2")) return;
    const keys = (await klistKeys("rec_")).filter((k) => /^rec_\d+$/.test(k));
    for (const rec of await kgetMany(keys)) {
      rec.id = String(rec.id);
      await kput(recPrefix(rec.owner) + rec.id, rec);
      await kdel("rec_" + rec.id);
    }
    await kput("meta_rec_v2", { v: true });
  }
  if (path === "records" && method === "GET") {
    await migrateLegacyRecs();
    const q = (url.searchParams.get("q") || "").trim().toLowerCase();
    const limit = Math.max(1, Math.min(500, parseInt(url.searchParams.get("limit"), 10) || 200));
    const owner = me.role === "admin" ? (url.searchParams.get("owner") || "") : me.username;
    let keys = await klistKeys(owner ? recPrefix(owner) : "rec_");
    keys.sort((a, b) => b.split("_").pop().localeCompare(a.split("_").pop()));
    let recs = await kgetMany(keys.slice(0, q ? 1000 : limit));
    if (q) recs = recs.filter((r) => [r.material, r.model, r.ean69, r.tray, r.sn, r.box, r.note, r.owner, r.date, r.dept, r.description, r.factory, r.location, r.applicant, r.docType, r.source]
      .some((f) => String(f || "").toLowerCase().includes(q)));
    recs.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return json({ ok: true, records: recs.slice(0, limit) });
  }
  // 单据识别入库：预览确认后整单按行存，全部校验通过才写（不写半单）
  if (path === "records/batch" && method === "POST") {
    const doc = body.doc || {};
    const rows = Array.isArray(body.rows) ? body.rows : [];
    if (!rows.length) return err("没有可入库的行");
    if (rows.length > 100) return err("一行单据最多 100 行");
    const prepared = [];
    for (let i = 0; i < rows.length; i++) {
      const r = { ...rows[i], source: "doc",
        docType: doc.docType, dept: doc.dept, applicant: doc.applicant,
        note: rows[i].note || doc.remark || "" };
      const bad = validRecord(r);
      if (bad) return err("第 " + (i + 1) + " 行：" + bad);
      prepared.push(r);
    }
    const recs = prepared.map((r, i) => toRecord(r, me.username, i));
    for (const rec of recs) await kput(recPrefix(me.username) + rec.id, rec);
    return json({ ok: true, count: recs.length, records: recs });
  }
  if (path === "records" && method === "POST") {
    const r = { ...body };
    const bad = validRecord(r);
    if (bad) return err(bad);
    const rec = toRecord(r, me.username);
    await kput(recPrefix(me.username) + rec.id, rec);
    // learn 对照表：69 与物料都有且无不一致警告时才学，防误识别污染
    if (body.learn !== false && rec.ean69 && rec.material && rec.ean69 !== rec.material && !/^69\d{11}$/.test(rec.material)) {
      const old = await kget("lookup69_" + rec.ean69);
      await kput("lookup69_" + rec.ean69, {
        ean69: rec.ean69, material: rec.material,
        model: rec.model || old?.model || "", updatedAt: Date.now(),
      });
      await kput("lookupmat_" + rec.material, { ean69: rec.ean69 });
    }
    return json({ ok: true, record: rec });
  }
  const recMatch = path.match(/^records\/([\w-]+)$/);
  if (recMatch && (method === "PUT" || method === "DELETE")) {
    await migrateLegacyRecs();
    const id = recMatch[1];
    let key = recPrefix(me.username) + id;
    let rec = await kget(key);
    if (!rec && me.role === "admin") {
      key = (await klistKeys("rec_")).find((k) => k.endsWith("_" + id)) || key;
      rec = await kget(key);
    }
    if (!rec) return err("记录不存在", 404);
    if (me.role !== "admin" && rec.owner !== me.username) return err("只能操作自己的数据", 403);
    if (method === "DELETE") { await kdel(key); return json({ ok: true }); }
    const r = { ...rec, ...body, id: rec.id, owner: rec.owner };
    const bad = validRecord(r);
    if (bad) return err(bad);
    r.updatedAt = Date.now();
    await kput(key, r);
    return json({ ok: true, record: r });
  }

  // ===== 对单匹配会话：match_<owner编码>_<id>，只操作自己的（admin 也不看他人对单）=====
  const matchPrefix = (owner) => "match_" + ukey(owner).slice(5) + "_";
  const cleanStr = (v, n = 120) => String(v || "").trim().slice(0, n);
  function validMatchRows(rows) {
    if (!Array.isArray(rows) || !rows.length) return "对单表没有物料行";
    if (rows.length > 200) return "一张单最多 200 行";
    let total = 0;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      r.material = normMaterial(r.material);
      if (!/^(\d{12}|\d{9}01)$/.test(r.material)) return "第 " + (i + 1) + " 行物料编码须为 10 位（自动补 01）或 12 位";
      r.qty = parseInt(r.qty, 10);
      if (!(r.qty >= 1 && r.qty <= 100000)) return "第 " + (i + 1) + " 行数量至少 1";
      total += r.qty;
      if (r.date && !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) return "第 " + (i + 1) + " 行日期格式不对";
      for (const f of ["unit", "factory", "location"]) r[f] = cleanStr(r[f]);
      r.description = cleanStr(r.description, 300); r.date = cleanStr(r.date, 10);
    }
    if (total > 5000) return "一张单应收总数最多 5000 台";
    return null;
  }
  // entries 服务端复验：与前端 matchAdd 同规则，防绕过/脏数据落 KV
  function validMatchEntries(s, entries) {
    if (!Array.isArray(entries)) return "已扫清单格式不对";
    if (entries.length > 5000) return "已扫台数超限";
    const sns = new Set(), perRow = s.rows.map(() => 0);
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      e.material = normMaterial(e.material);
      e.sn = cleanStr(e.sn, 64).replace(/\s+/g, "").toUpperCase();
      if (!e.material || !e.sn) return "第 " + (i + 1) + " 台物料号和序列号必须齐全";
      if (!/^[A-Za-z0-9._-]+$/.test(e.sn)) return "序列号 " + e.sn + " 含非法字符";
      if (sns.has(e.sn)) return "序列号 " + e.sn + " 重复";
      sns.add(e.sn);
      e.rowIndex = parseInt(e.rowIndex, 10);
      const row = s.rows[e.rowIndex];
      if (!row || normMaterial(row.material) !== e.material)
        return "物料 " + e.material + " 不在这张单上或行号不对";
      if (++perRow[e.rowIndex] > row.qty) return "物料 " + e.material + " 超过单上数量";
      if (e.date && !/^\d{4}-\d{2}-\d{2}$/.test(e.date)) return "第 " + (i + 1) + " 台日期格式不对";
      if (e.ean69 && !/^69\d{11}$/.test(e.ean69)) return "第 " + (i + 1) + " 台 69 码不对";
      e.date = cleanStr(e.date, 10); e.model = cleanStr(e.model); e.ean69 = cleanStr(e.ean69, 13);
      e.at = +e.at || Date.now();
    }
    return null;
  }
  const matchComplete = (s) => s.rows.length > 0 &&
    s.rows.every((r, i) => s.entries.filter((e) => e.rowIndex === i).length >= r.qty);
  async function getOwnMatch(id) {
    const key = matchPrefix(me.username) + id;
    const s = await kget(key);
    return s && s.owner === me.username ? { key, s } : { key, s: null };
  }
  if (path === "match/sessions" && method === "GET") {
    const sessions = await klist(matchPrefix(me.username));
    sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return json({ ok: true, sessions });
  }
  if (path === "match/sessions" && method === "POST") {
    const rows = Array.isArray(body.rows) ? body.rows.map((r) => ({ ...r })) : [];
    const bad = validMatchRows(rows);
    if (bad) return err(bad);
    const doc = body.doc || {};
    const s = {
      id: Date.now().toString(36) + rand(4), owner: me.username,
      title: cleanStr(body.title) || cleanStr(doc.docType) || "未命名对单",
      doc: { docType: cleanStr(doc.docType), dept: cleanStr(doc.dept),
        applicant: cleanStr(doc.applicant), remark: cleanStr(doc.remark, 300) },
      rows, entries: [], status: "open",
      createdAt: Date.now(), updatedAt: Date.now(), confirmedAt: null, recordCount: 0,
    };
    await kput(matchPrefix(me.username) + s.id, s);
    return json({ ok: true, session: s });
  }
  const matchConfirm = path.match(/^match\/sessions\/([\w-]+)\/confirm$/);
  if (matchConfirm && method === "POST") {
    const { key, s } = await getOwnMatch(matchConfirm[1]);
    if (!s) return err("对单会话不存在", 404);
    // 防重复提交：已确认直接回原结果，不再入库
    if (s.status === "completed")
      return json({ ok: true, already: true, count: s.recordCount || s.entries.length, session: s });
    const badE = validMatchEntries(s, s.entries);
    if (badE) return err(badE);
    if (!matchComplete(s)) {
      const need = s.rows.reduce((a, r) => a + r.qty, 0);
      return err("还没对齐：应收 " + need + " 台，已扫 " + s.entries.length + " 台，还差 " + (need - s.entries.length) + " 台");
    }
    // 确认时才入库：每 SN 一行，同 records/batch 口径，source=match 标注对单；
    // record id 由会话 id+序号确定，中途失败重试覆盖同一批，不产生重复记录
    const recs = [];
    for (let i = 0; i < s.entries.length; i++) {
      const e = s.entries[i], row = s.rows[e.rowIndex];
      const r = {
        material: e.material, sn: e.sn, qty: 1, unit: row.unit || "PCS",
        description: row.description || "", factory: row.factory || "",
        location: row.location || "", tray: row.location || s.title || "对单",
        date: e.date || row.date || "", model: e.model || "", ean69: e.ean69 || "",
        source: "match", docType: s.doc.docType || "", dept: s.doc.dept || "",
        applicant: s.doc.applicant || "",
        note: "对单匹配确认：" + s.title + (s.doc.remark ? "；" + s.doc.remark : ""),
      };
      const bad = validRecord(r);
      if (bad) return err("第 " + (i + 1) + " 台（" + e.sn + "）：" + bad);
      const rec = toRecord(r, me.username, i);
      rec.id = "m" + s.id + "_" + i;
      recs.push(rec);
    }
    for (const rec of recs) await kput(recPrefix(me.username) + rec.id, rec);
    s.status = "completed"; s.confirmedAt = Date.now();
    s.recordCount = recs.length; s.updatedAt = Date.now();
    await kput(key, s);
    return json({ ok: true, count: recs.length, session: s });
  }
  const matchOne = path.match(/^match\/sessions\/([\w-]+)$/);
  if (matchOne && (method === "GET" || method === "PUT" || method === "DELETE")) {
    const { key, s } = await getOwnMatch(matchOne[1]);
    if (!s) return err("对单会话不存在", 404);
    if (method === "GET") return json({ ok: true, session: s });
    if (s.status === "completed") return err("已确认完成，只读，不能修改或删除", 409);
    if (method === "DELETE") { await kdel(key); return json({ ok: true }); }
    // PUT 只更新已扫清单；baseUpdatedAt 防两个页面互相覆盖
    if (body.baseUpdatedAt && body.baseUpdatedAt !== s.updatedAt)
      return err("会话已被别处更新，请刷新后继续", 409);
    const entries = Array.isArray(body.entries) ? body.entries.map((e) => ({ ...e })) : null;
    const bad = validMatchEntries(s, entries);
    if (bad) return err(bad);
    s.entries = entries; s.updatedAt = Date.now();
    await kput(key, s);
    return json({ ok: true, session: s });
  }

  if (path.startsWith("admin/")) {
    if (me.role !== "admin") return err("需要管理员", 403);
    if (path === "admin/users" && method === "GET") {
      const users = (await klist("user_")).map(pub).sort((a, b) => a.createdAt - b.createdAt);
      return json({ ok: true, users });
    }
    const um = path.match(/^admin\/users\/([a-z0-9_.-]+)$/);
    if (um && method === "PUT") {
      const u = await kget(ukey(um[1]));
      if (!u) return err("用户不存在", 404);
      if (body.role === "admin" || body.role === "user") u.role = body.role;
      if (typeof body.disabled === "boolean") u.disabled = body.disabled;
      if (body.password) { u.salt = rand(16); u.passHash = await hashPass(String(body.password), u.salt); }
      if (u.username === me.username) { u.role = "admin"; u.disabled = false; }
      await kput(ukey(u.username), u);
      return json({ ok: true, user: pub(u) });
    }
    if (um && method === "DELETE") {
      if (um[1] === me.username) return err("不能删除自己");
      await kdel(ukey(um[1]));
      return json({ ok: true });
    }
  }
  return err("接口不存在", 404);
}
