// 对单匹配离线测试：纯逻辑（index.html MATCH 段）+ API（edge-functions 内存 KV）
// 跑法：node test/match.test.mjs
import { readFileSync } from "node:fs";
import assert from "node:assert";

let pass = 0;
const ok = (cond, name) => { assert(cond, name); pass++; console.log("ok -", name); };

// ---- 纯逻辑：从 index.html 抽 MATCH 段原样执行 ----
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const seg = html.split("// MATCH-BEGIN")[1].split("// MATCH-END")[0];
const { matchAdd, matchRemove, matchIsComplete, matchTotals, matchRemaining } =
  new Function(seg + ";return{matchAdd,matchRemove,matchIsComplete,matchTotals,matchRemaining}")();

const s = { status: "open", entries: [], rows: [
  { material: "301107200901", qty: 2, description: "硒鼓", location: "3511" },
  { material: "301107200901", qty: 1, description: "硒鼓（第二行同物料）", location: "3512" },
  { material: "201051004101", qty: 1, description: "墨粉", location: "3511" },
]};
ok(matchTotals(s).need === 4 && matchTotals(s).rowCount === 3, "总行数/总台数");
ok(!matchIsComplete(s), "未齐不可确认");

let r = matchAdd(s, "3011072009", "sn001"); // 10 位补 01
ok(r.ok && r.rowIndex === 0 && r.left === 1, "正常计入（10位物料补01）");
r = matchAdd(s, "301107200901", "SN001");
ok(!r.ok && r.code === "duplicate" && s.entries.length === 1, "重复SN拒绝不计");
r = matchAdd(s, "999999999901", "SN999");
ok(!r.ok && r.code === "outside" && s.entries.length === 1, "单外物料警告不计");
r = matchAdd(s, "", "SN002");
ok(!r.ok && r.code === "missing", "缺物料不计");
r = matchAdd(s, "301107200901", "");
ok(!r.ok && r.code === "missing", "缺SN不计");
r = matchAdd(s, "301107200901", "SN002");
ok(r.ok && r.left === 0, "第一行扫满");
r = matchAdd(s, "301107200901", "SN003");
ok(r.ok && r.rowIndex === 1, "同物料第二行继续计入");
r = matchAdd(s, "301107200901", "SN004");
ok(!r.ok && r.code === "over", "行已满超量警告不计");
ok(matchRemaining(s).length === 1 && matchRemaining(s)[0].material === "201051004101", "还差哪行即时可见");
r = matchRemove(s, "SN003");
ok(r.ok && s.entries.length === 2, "撤销一台");
ok(!matchRemove(s, "NOPE").ok, "撤销不存在SN报错");
matchAdd(s, "301107200901", "SN003");
ok(!matchIsComplete(s), "差一台仍不可确认");
matchAdd(s, "201051004101", "SN100");
ok(matchIsComplete(s) && matchTotals(s).left === 0, "全部齐了才可确认");
s.status = "completed";
ok(!matchAdd(s, "201051004101", "SN101").ok && !matchRemove(s, "SN100").ok, "已完成只读");

// ---- API：内存 KV（未绑 label_kv 时回落内存）----
const { onRequest } = await import("../edge-functions/api/[[default]].js");
async function call(path, { method = "GET", body, cookie } = {}) {
  const res = await onRequest({ request: new Request("https://label.anglesya.win/api/" + path, {
    method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })});
  return { status: res.status, data: await res.json(), cookie: res.headers.get("set-cookie") };
}
const reg = async (u) => {
  const r = await call("register", { method: "POST", body: { username: u, password: "secret1" } });
  assert(r.status === 200, "register " + u + " " + JSON.stringify(r.data));
  return r.cookie.split(";")[0];
};
const alice = await reg("alice_match");
const bob = await reg("bob_match");

let r2 = await call("match/sessions", { method: "POST", cookie: alice, body: {
  title: "测试退料单", doc: { docType: "SAP费用性退料申请单", dept: "一部OQC", applicant: "张三" },
  rows: [
    { material: "301107200901", qty: 2, description: "硒鼓", unit: "PCS", location: "3511", factory: "6013" },
    { material: "201051004101", qty: 1, description: "墨粉", unit: "PCS", location: "3511" },
  ]}});
ok(r2.status === 200 && r2.data.session.status === "open", "新建对单会话");
const sid = r2.data.session.id;
let upd = r2.data.session.updatedAt;

r2 = await call("match/sessions", { cookie: bob });
ok(r2.data.sessions.length === 0, "账号隔离：他人列表看不到");
r2 = await call("match/sessions/" + sid, { cookie: bob });
ok(r2.status === 404, "账号隔离：他人打不开");

r2 = await call("match/sessions/" + sid, { method: "PUT", cookie: alice, body: {
  baseUpdatedAt: upd, entries: [{ rowIndex: 0, material: "301107200901", sn: "SN001" }] }});
ok(r2.status === 200 && r2.data.session.entries.length === 1, "逐台保存已扫清单");
upd = r2.data.session.updatedAt;

r2 = await call("match/sessions/" + sid, { method: "PUT", cookie: alice, body: {
  baseUpdatedAt: upd, entries: [
    { rowIndex: 0, material: "301107200901", sn: "SN001" },
    { rowIndex: 0, material: "301107200901", sn: "SN001" }] }});
ok(r2.status === 400, "服务端复验拒绝重复SN");
r2 = await call("match/sessions/" + sid, { method: "PUT", cookie: alice, body: {
  baseUpdatedAt: upd, entries: [{ rowIndex: 0, material: "999999999901", sn: "SN009" }] }});
ok(r2.status === 400, "服务端复验拒绝单外物料");
r2 = await call("match/sessions/" + sid, { method: "PUT", cookie: alice, body: {
  baseUpdatedAt: 1, entries: [] }});
ok(r2.status === 409, "旧版本保存被拒（防覆盖）");

r2 = await call("match/sessions/" + sid + "/confirm", { method: "POST", cookie: alice, body: {} });
ok(r2.status === 400 && /还差/.test(r2.data.error), "未齐确认被拒并报差额");

r2 = await call("match/sessions/" + sid, { method: "PUT", cookie: alice, body: {
  baseUpdatedAt: upd, entries: [
    { rowIndex: 0, material: "301107200901", sn: "SN001" },
    { rowIndex: 0, material: "301107200901", sn: "SN002" },
    { rowIndex: 1, material: "201051004101", sn: "SN100" }] }});
ok(r2.status === 200, "扫齐保存");

r2 = await call("match/sessions/" + sid + "/confirm", { method: "POST", cookie: alice, body: {} });
ok(r2.status === 200 && r2.data.count === 3 && r2.data.session.status === "completed"
  && !!r2.data.session.confirmedAt, "齐了确认签名入库");
r2 = await call("match/sessions/" + sid + "/confirm", { method: "POST", cookie: alice, body: {} });
ok(r2.status === 200 && r2.data.already === true, "重复确认不重复入库");
r2 = await call("records?q=" + encodeURIComponent("对单"), { cookie: alice });
ok(r2.data.records.length === 3 && r2.data.records.every((x) => x.source === "match" && x.sn && x.qty === 1),
  "每SN一行入库且source标注对单");
r2 = await call("records", { cookie: bob });
ok(r2.data.records.length === 0, "入库记录账号隔离");
r2 = await call("match/sessions/" + sid, { method: "DELETE", cookie: alice });
ok(r2.status === 409, "已完成不可删/只读");

// 未完成可删
r2 = await call("match/sessions", { method: "POST", cookie: alice, body: {
  title: "待删", rows: [{ material: "301107200901", qty: 1 }] }});
const sid2 = r2.data.session.id;
r2 = await call("match/sessions/" + sid2, { method: "DELETE", cookie: alice });
ok(r2.status === 200, "删除未完成会话");

// ---- 单据解析：退料单列序（PCS 后需求数量）+ 多帧共识 ----
const hl = html.split("\n");
const hi = hl.findIndex((l) => l.startsWith("function fixOcrDigits"));
const helpers = hl.slice(hi, hi + 33).join("\n");
const docSeg = html.split("// DOCPARSER-BEGIN")[1].split("// DOCPARSER-END")[0];
const { parseDocText, consensusDoc, reconstructDocText } = new Function(
  helpers + docSeg + ";return{parseDocText,consensusDoc,reconstructDocText}")();
const slip = [
  "1 301061006301 B1-P2509NW-I-220-2700-CD-V1 PCS 2 2 2122",
  "2 301061025101 B1-P2506W PCS 6 6 2122",
  "25 301183000201 F3-CM2100ADN PCS 2 2 2122",
  "小计 38",
].join("\n");
const parsed = parseDocText(slip);
ok(parsed.rows.length === 3 && parsed.rows[0].qty === 2 &&
   parsed.rows[1].qty === 6 && parsed.rows[2].qty === 2 &&
   parsed.rows[0].location === "2122", "退料单PCS后需求数量/仓位，小计不挂行");
const frame = (q1, q2) => ({ rows: [
  { material: "301061006301", qty: q1 },
  { material: "301061025101", qty: q2 },
]});
const cons = consensusDoc([frame(2, 6), frame(2, 1), frame(3, 6)]);
ok(cons.rows[0].qty === 2 && cons.rows[1].qty === 6, "数量多帧一致才定");
const tie = consensusDoc([frame(2, 6), frame(3, 6)]);
ok(!tie.rows[0].qty && tie.rows[1].qty === 6, "数量打平留空不猜");

// ---- words 坐标锚点行重组：倾斜表格右列 y 随 x 下移，words 按列块乱序 ----
{
  const rows3 = [
    ["301061006301", "B1-AAA", "2", "2122"],
    ["301061025101", "B1-BBB", "6", "2123"],
    ["301183000201", "F3-CCC", "3", "2124"],
  ];
  const slope = 0.05, spacing = 56, anchorCx = 130;
  const W = (text, x0, cy) => ({ text, bbox: { x0, y0: cy - 9, x1: x0 + text.length * 11, y1: cy + 9 } });
  const cols = []; // 按列块输出：物料列、描述列、PCS列、数量列、仓位列
  rows3.forEach((r, i) => cols.push(W(r[0], 60, 100 + i * spacing)));
  rows3.forEach((r, i) => cols.push(W(r[1], 260, 100 + i * spacing + slope * (293 - anchorCx))));
  rows3.forEach((r, i) => cols.push(W("PCS", 620, 100 + i * spacing + slope * (636 - anchorCx))));
  rows3.forEach((r, i) => cols.push(W(r[2], 700, 100 + i * spacing + slope * (705 - anchorCx))));
  rows3.forEach((r, i) => cols.push(W(r[3], 780, 100 + i * spacing + slope * (802 - anchorCx))));
  const fallback = cols.map((w) => w.text).join("\n");
  const doc = parseDocText(reconstructDocText(cols, fallback));
  ok(doc.rows.length === 3 && rows3.every((r, i) =>
    doc.rows[i].material === r[0] && doc.rows[i].description === r[1] &&
    doc.rows[i].qty === +r[2] && doc.rows[i].location === r[3]),
    "倾斜表格重组后物料-描述-数量-仓位对位不错行");
  // 倾斜位移≈行距：右列（仓位 cx≈802）下移约一个行距（0.083×676≈56=spacing），
  // residual 估法会把右列吸进下一行、斜率估≈0；列内按序对位须保住不错行。
  const steep = 0.083, cols2 = [];
  rows3.forEach((r, i) => cols2.push(W(r[0], 60, 100 + i * spacing)));
  rows3.forEach((r, i) => cols2.push(W(r[1], 260, 100 + i * spacing + steep * (293 - anchorCx))));
  rows3.forEach((r, i) => cols2.push(W("PCS", 620, 100 + i * spacing + steep * (636 - anchorCx))));
  rows3.forEach((r, i) => cols2.push(W(r[2], 700, 100 + i * spacing + steep * (705 - anchorCx))));
  rows3.forEach((r, i) => cols2.push(W(r[3], 780, 100 + i * spacing + steep * (802 - anchorCx))));
  const doc2 = parseDocText(reconstructDocText(cols2, cols2.map((w) => w.text).join("\n")));
  ok(doc2.rows.length === 3 && rows3.every((r, i) =>
    doc2.rows[i].material === r[0] && doc2.rows[i].description === r[1] &&
    doc2.rows[i].qty === +r[2] && doc2.rows[i].location === r[3]),
    "倾斜位移≈行距时列内对位保描述/数量/仓位不错行");
  ok(reconstructDocText([], "原文") === "原文" &&
     reconstructDocText([W("301061006301", 60, 100)], "原文") === "原文",
     "无words/锚<2回落原文");
}
const numDesc = parseDocText(
  "301061006301 2 PCS 2 2122\n301061025101 2122 PCS 6 2123\n301183000201 B1-220 PCS 3 2124");
ok(numDesc.rows[0].description === "" && numDesc.rows[1].description === "" &&
   numDesc.rows[2].description === "B1-220" && numDesc.rows[0].qty === 2,
   "纯数字描述置空、真描述保留");

console.log("\n全部 " + pass + " 项通过");
