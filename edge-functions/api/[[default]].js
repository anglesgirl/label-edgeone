// EdgeOne 版标签扫码录入 API（Edge Functions + KV）
// KV 全局变量名 label_kv（控制台绑定）；未绑定时回落内存（仅本地调试）。
// 数据模型：
//   user:<username> -> {username, passHash, salt, role, disabled, createdAt}
//   rec:<id>        -> {id, owner, material, model, ean69, date, qty, tray, sn, box, note, createdAt, updatedAt}
//   meta:seq        -> 记录自增序号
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
async function klist(prefix) {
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
        if (!key) continue;
        const v = await kget(key);
        if (v) out.push(v);
      }
      cursor = r.cursor || "";
      if (r.list_complete) break;
    } while (cursor);
    return out;
  }
  for (const [k, v] of mem) if (k.startsWith(prefix)) out.push(JSON.parse(v));
  return out;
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
  if (!String(r.tray || "").trim()) return "先扫托盘号";
  if (r.date && !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) return "日期格式不对";
  r.qty = Math.max(1, Math.min(100000, parseInt(r.qty, 10) || 1));
  for (const f of ["model", "tray", "sn", "box", "note"]) r[f] = String(r[f] || "").trim().slice(0, 120);
  return null;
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
  if (path === "health") {
    const s = kv(); let kvTest = "unbound";
    if (s) { try { await s.put("meta_health", "1"); kvTest = (await s.get("meta_health")) === "1" ? "ok" : "get-mismatch";
      const l = await s.list({ prefix: "user_", limit: 5 }); kvTest += " list:" + JSON.stringify(l).slice(0,200);
    } catch(e) { kvTest = "error: " + (e && e.message || e); } }
    return json({ ok:true, kvBound: !!s, kvTest, crypto: !!(globalThis.crypto && crypto.subtle) });
  }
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
    return { "set-cookie": `le_session=${encodeURIComponent(t)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000` };
  }
  const pub = (u) => ({ username: u.username, role: u.role, disabled: !!u.disabled, createdAt: u.createdAt });

  if (path === "register" && method === "POST") {
    const username = String(body.username || "").trim().toLowerCase();
    const password = String(body.password || "");
    if (!/^[a-z0-9_.-]{2,32}$/.test(username)) return err("用户名 2-32 位字母数字");
    if (password.length < 6) return err("密码至少 6 位");
    if (await kget(ukey(username))) return err("用户名已被注册", 409);
    const users = await klist("user_");
    const salt = rand(16);
    const u = {
      username, salt, passHash: await hashPass(password, salt),
      role: users.length === 0 ? "admin" : "user",
      disabled: false, createdAt: Date.now(),
    };
    await kput(ukey(username), u);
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
    return json({ ok: true }, 200, { "set-cookie": "le_session=; Path=/; HttpOnly; Max-Age=0" });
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
      const all = await klist("lookup69_");
      hit = all.find((x) => x.material === mat) || null;
    }
    return json({ ok: true, ean69: hit?.ean69 || "", material: hit?.material || "", model: hit?.model || "" });
  }
  if (path === "records" && method === "GET") {
    let recs = await klist("rec_");
    if (me.role !== "admin") recs = recs.filter((r) => r.owner === me.username);
    else if (url.searchParams.get("owner")) recs = recs.filter((r) => r.owner === url.searchParams.get("owner"));
    recs.sort((a, b) => b.id - a.id);
    return json({ ok: true, records: recs.slice(0, 1000) });
  }
  if (path === "records" && method === "POST") {
    const r = { ...body };
    const bad = validRecord(r);
    if (bad) return err(bad);
    const seq = (await kget("meta_seq")) || { v: 0 };
    seq.v += 1;
    await kput("meta_seq", seq);
    const rec = {
      id: seq.v, owner: me.username,
      material: r.material, model: r.model, ean69: r.ean69 || "", date: r.date || "",
      qty: r.qty, tray: r.tray, sn: r.sn, box: r.box, note: r.note,
      createdAt: Date.now(), updatedAt: Date.now(),
    };
    await kput("rec_" + rec.id, rec);
    // learn 对照表：69 与物料都有且无不一致警告时才学，防误识别污染
    if (body.learn !== false && rec.ean69 && rec.material && rec.ean69 !== rec.material) {
      const old = await kget("lookup69_" + rec.ean69);
      await kput("lookup69_" + rec.ean69, {
        ean69: rec.ean69, material: rec.material,
        model: rec.model || old?.model || "", updatedAt: Date.now(),
      });
    }
    return json({ ok: true, record: rec });
  }
  const recMatch = path.match(/^records\/(\d+)$/);
  if (recMatch && (method === "PUT" || method === "DELETE")) {
    const rec = await kget("rec_" + recMatch[1]);
    if (!rec) return err("记录不存在", 404);
    if (me.role !== "admin" && rec.owner !== me.username) return err("只能操作自己的数据", 403);
    if (method === "DELETE") { await kdel("rec_" + rec.id); return json({ ok: true }); }
    const r = { ...rec, ...body, id: rec.id, owner: rec.owner };
    const bad = validRecord(r);
    if (bad) return err(bad);
    r.updatedAt = Date.now();
    await kput("rec_" + rec.id, r);
    return json({ ok: true, record: r });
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
