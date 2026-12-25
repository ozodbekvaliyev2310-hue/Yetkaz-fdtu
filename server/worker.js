/* =====================================================================
   YETKAZ FDTU — server (Cloudflare Worker)
   Vazifalari: sayt fayllari, tezkor katalog va rasmlar, Telegram xabarlari, haftalik nusxa, arxiv, limit nazorati.

   Kalitlar BU FAYLGA YOZILMAYDI, Cloudflare'da Secret bo'lib turadi:
     BOT_TOKEN     — Telegram bot kaliti (@BotFather)
     FIREBASE_KEY  — Firebase xizmat kaliti (JSON matni): cron, nusxa, arxiv va parol almashtirish uchun
     PRO_PAROL     — ixtiyoriy: PRO hisobi birinchi marta shu parol bilan ochiladi
   Bazalar (D1): DB — katalog va nusxa, ARXIV — 90 kundan oshgan yopilgan zakazlar.
   Cron: har daqiqada bir marta.

   Soxta zakaz o'tmaydi: xabar matni brauzerdan emas, Firebase'dagi haqiqiy zakazdan olinadi, narxlar qayta tekshiriladi.
   ===================================================================== */

const OWNER = "8406768307";                                     // limit va nusxa xabarlari shu odamga boradi (Ozodbek)
const COURIERS = ["8406768307", "8082362109", "6300784188"];   // ikkinchisi — Abdulaziz, uchinchisi — Isroilov
const ADMINS = ["8406768307", "9045490174"];                   // ikkinchisi — FDTU
const OLD_SITE = "https://ozodbekvaliyev2310-hue.github.io/Yetkaz-fdtu/";
const PROJECT = "yetkaz-fdtu-53c5e";
const ARCHIVE_DAYS = 90;
const WARN = 0.8;                                               // kunlik limitning shuncha qismi ketsa, ogohlantirish
/* Bepul tarif chegaralari (bir kunda) */
const LIMITS = {
  fr: [50000, "Firebase o\u2018qish"], fw: [20000, "Firebase yozish"], fd: [20000, "Firebase o\u2018chirish"],
  req: [100000, "Cloudflare so\u2018rovlar"], dr: [5000000, "Cloudflare baza o\u2018qish"], dw: [100000, "Cloudflare baza yozish"]
};

const LOGINS = { milliy: "milliy@yetkaz-fdtu.app", eco: "eco@yetkaz-fdtu.app", courier: "kuryer@yetkaz-fdtu.app", admin: "admin@yetkaz-fdtu.app", pro: "pro@yetkaz-fdtu.app" };
const siteOf = (env) => String(env.SITE || OLD_SITE).replace(/\/?$/, "/");
const DB = "https://firestore.googleapis.com/v1/projects/" + PROJECT + "/databases/(default)/documents";
const FRESH_MS = 15 * 60 * 1000;
const CRON_MS = 60 * 60 * 1000; // 1 soatdan eski zakaz xabari endi yuborilmaydi
const DOCS = "projects/" + PROJECT + "/databases/(default)/documents";
const sent = new Map(); // D1 ulanmagan bo'lsa, takror xabardan vaqtinchalik himoya

export default {
  async fetch(req, env0, ctx) {
    const env = meter(env0), u = new URL(req.url);
    env.ctx = ctx;
    const done = (res) => { ctx.waitUntil(saveUse(env, 1).catch(() => {})); return withCors(res, req, u); };
    if (req.method === "OPTIONS") return done(new Response(null, { status: 204 }));
    if (req.method === "GET") {
      try {
        if (u.pathname === "/catalog") return done(await catalog(u, env, ctx));
        if (u.pathname.startsWith("/photo/")) return done(await photo(u, env));
        if (u.pathname === "/holat") return done(json(await health(env)));
      } catch (e) {
        if (e instanceof Stop) return done(json({ ok: false, error: e.message }, e.status));
        console.error(e && e.message);
        return done(json({ ok: false, error: "Katalog vaqtincha ishlamayapti" }, 503));
      }
      return done(new Response("Sahifa topilmadi", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } }));
    }
    if (req.method !== "POST") return done(json({ ok: false }, 405));
    /* Katalog yangilash bot kalitiga bog'liq emas */
    if (u.pathname === "/pro-setup") return done(await proSetup(env).catch((e) => fail(e)));
    const token = (req.headers.get("authorization") || "").replace(/^Bearer /, "");
    const uid = uidOf(token);
    if (!uid) return done(json({ ok: false, error: "Kirish kerak" }, 401));
    let b = {};
    try { b = (await req.json()) || {}; } catch (e) {}
    /* Mijoz sahifani yopib qo'ysa ham ish oxirigacha bajariladi */
    const job = route(u.pathname, b, token, uid, env).catch((e) => fail(e));
    ctx.waitUntil(job);
    return done(await job);
  },
  /* Har daqiqada: 1) Telegramga yetmagan zakaz qolmasin; 2) navbatdagi bitta xizmat ishi (nusxa, arxiv, limit) */
  async scheduled(event, env0, ctx) {
    const env = meter(env0), now = Date.now();
    env.ctx = ctx;
    ctx.waitUntil((async () => {
      try { await sweep(env, now); } catch (e) { console.error("sweep: " + (e && e.message)); }
      try { await chore(env, now); } catch (e) { console.error("ish: " + (e && e.message)); }
      await saveUse(env, 1, true).catch(() => {});
    })());
  }
};

/* ---------- Sarf hisobi ----------
   Har 20 so'rovdan bittasi 20 taga hisoblanadi: aniqlik yetarli, bazaga ortiqcha yozilmaydi. Cron har doim yoziladi */
const SAMPLE = 20;
function meter(env) {
  if (env.use) return env;
  const c = { fr: 0, fw: 0, fd: 0, dr: 0, dw: 0, size: 0 };
  const add = (r) => { const m = (r && r.meta) || {}; c.dr += m.rows_read || 0; c.dw += m.rows_written || 0; return r; };
  const S = (s, main) => ({ _s: s, bind: (...a) => S(s.bind(...a), main), all: async () => note(add(await s.all()), main), run: async () => note(add(await s.run()), main) });
  const note = (r, main) => { if (main && r && r.meta && r.meta.size_after) c.size = r.meta.size_after; return r; };
  const D = (db, main) => db && ({ prepare: (q) => S(db.prepare(q), main), batch: async (l) => { const r = await db.batch(l.map((x) => x._s)); r.forEach((x) => note(add(x), main)); return r; } });
  return Object.assign(Object.create(null), env, { DB: D(env.DB, true), ARXIV: D(env.ARXIV, false), use: c, exact: {} });
}
const utcDay = (t) => new Date(t).toISOString().slice(0, 10);
/* Firebase hisobi Kaliforniya vaqti bilan yarim tunda yangilanadi */
const fireDay = (t) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t));
async function saveUse(env, reqs, exact) {
  if (!env.DB) return;
  const k = exact ? 1 : (Math.random() < 1 / SAMPLE ? SAMPLE : 0), now = Date.now(), rows = [];
  const put = (day, key, n) => { if (n > 0) rows.push([day, key, Math.round(n)]); };
  if (k) {
    put(utcDay(now), "req", reqs * k); put(utcDay(now), "dr", env.use.dr * k); put(utcDay(now), "dw", (env.use.dw + 3) * k);
    put(fireDay(now), "fr", env.use.fr * k); put(fireDay(now), "fw", env.use.fw * k); put(fireDay(now), "fd", env.use.fd * k);
  }
  /* Telefonlar o'zi aytgan sarf to'liq qo'shiladi */
  put(fireDay(now), "fr", env.exact.fr || 0); put(fireDay(now), "fw", env.exact.fw || 0);
  if (!rows.length) return;
  await tables(env);
  await env.DB.prepare("INSERT INTO sarf (d, k, n) SELECT json_extract(value,'$[0]'), json_extract(value,'$[1]'), json_extract(value,'$[2]') FROM json_each(?1) WHERE true ON CONFLICT(d, k) DO UPDATE SET n = n + excluded.n").bind(JSON.stringify(rows)).run();
}
async function usageNow(env, now) {
  const q = (await env.DB.prepare("SELECT d, k, n FROM sarf WHERE d IN (?1, ?2)").bind(utcDay(now), fireDay(now)).all()).results, o = {};
  for (const k in LIMITS) { const d = k[0] === "f" ? fireDay(now) : utcDay(now), x = q.find((y) => y.k === k && y.d === d); o[k] = x ? x.n : 0; }
  return o;
}
/* Google'ning o'z hisoblagichi (xizmat kalitiga ruxsat berilgan bo'lsa). Bo'lmasa, o'zimizning hisob ishlatiladi */
async function googleUse(env, now) {
  const out = {}, tok = await serviceToken(env);
  const [y, m, d] = fireDay(now).split("-").map(Number);
  let from = Date.UTC(y, m - 1, d, 7); if (fireDay(from) !== fireDay(now)) from += 3600000;
  if (now - from < 60000) return out;
  for (const [k, name] of [["fr", "read_count"], ["fw", "write_count"], ["fd", "delete_count"]]) {
    const p = new URLSearchParams({ filter: 'metric.type="firestore.googleapis.com/document/' + name + '"', "interval.startTime": new Date(from).toISOString(), "interval.endTime": new Date(now).toISOString(), "aggregation.alignmentPeriod": Math.max(60, Math.ceil((now - from) / 1000)) + "s", "aggregation.perSeriesAligner": "ALIGN_SUM", "aggregation.crossSeriesReducer": "REDUCE_SUM" });
    const r = await fetch("https://monitoring.googleapis.com/v3/projects/" + PROJECT + "/timeSeries?" + p, { headers: { authorization: "Bearer " + tok } });
    if (!r.ok) return out;
    for (const s of (await r.json()).timeSeries || []) for (const x of s.points || []) out[k] = (out[k] || 0) + Number(x.value.int64Value || x.value.doubleValue || 0);
  }
  return out;
}
const spaced = (n) => Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ");
async function checkUse(env, now) {
  const o = await usageNow(env, now), g = await googleUse(env, now).catch(() => ({})), kv = await kvAll(env), out = [];
  for (const k in g) o[k] = Math.max(o[k], g[k]);
  for (const k in LIMITS) if (o[k] >= LIMITS[k][0] * WARN) {
    const day = k[0] === "f" ? fireDay(now) : utcDay(now), key = "warn:" + k;
    if (kv[key] !== day) out.push([key, day, LIMITS[k][1] + ": " + spaced(o[k]) + " / " + spaced(LIMITS[k][0]) + " (" + Math.round(o[k] / LIMITS[k][0] * 100) + "%)"]);
  }
  const size = env.use.size, max = 500 * 1024 * 1024;
  if (size > max * WARN && kv["warn:size"] !== utcDay(now)) out.push(["warn:size", utcDay(now), "Cloudflare baza hajmi: " + Math.round(size / 1048576) + " / 500 MB"]);
  if (!out.length) return;
  const r = await sendAll(env, [OWNER], "\u26A0\uFE0F YETKAZ FDTU: bepul limitning 80 foizi ishlatildi\n\n" + out.map((x) => "\u2022 " + x[2]).join("\n") + "\n\nLimit tugasa, sayt ertasi kungacha sekinlashishi yoki to\u2018xtashi mumkin.");
  if (r.yetdi) for (const x of out) await kvSet(env, x[0], x[1]);
}
async function health(env) {
  const o = { ok: true, xizmat: "YETKAZ", kalit: !!env.BOT_TOKEN, baza: !!env.DB, arxiv: !!env.ARXIV, firebase: !!env.FIREBASE_KEY, cron: await cronOk(env) };
  if (!env.DB) return o;
  const kv = await kvAll(env), u = await usageNow(env, Date.now());
  o.nusxa = kv.last ? JSON.parse(kv.last) : null;
  o.xato = kv.err || "";
  o.sarf = Object.fromEntries(Object.keys(LIMITS).map((k) => [LIMITS[k][1], spaced(u[k]) + " / " + spaced(LIMITS[k][0])]));
  return o;
}

function fail(e) {
  if (e instanceof Stop) return json({ ok: false, error: e.message }, e.status);
  console.error(e && e.message);
  return json({ ok: false, error: "Server xatosi" }, 502);
}

class Stop extends Error { constructor(status, msg) { super(msg); this.status = status; } }

async function route(path, b, token, uid, env) {
  if (path === "/password") return changePassword(b, token, uid, env);
  if (path === "/sync") {
    await needRole(token, uid, ["seller", "admin"], env);
    if (b.cfg) { await refreshCfg(env); return json({ ok: true }); }
    const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).map(docId))].slice(0, 30);
    await syncProducts(ids, env);
    return json({ ok: true, soni: ids.length });
  }
  if (path === "/order") return newOrder(b, token, uid, env);
  if (!env.BOT_TOKEN) throw new Stop(400, "BOT_TOKEN qo‘yilmagan");
  if (path === "/stage") return stage(b, token, uid, env);
  if (path === "/find") {
    await needRole(token, uid, ["admin"], env);
    const j = await tg(env, "getUpdates", { limit: 100 });
    if (!j.ok) return json({ ok: false, error: j.description || "Telegram javob bermadi" }, 502);
    const seen = {}, people = [];
    for (const up of j.result || []) {
      const m = up.message || up.edited_message || up.my_chat_member, ch = m && m.chat;
      if (!ch || ch.type !== "private" || seen[ch.id]) continue;
      seen[ch.id] = true;
      people.push({ id: String(ch.id), name: [ch.first_name, ch.last_name].filter(Boolean).join(" ") || "Nomsiz", username: ch.username || "" });
    }
    return json({ ok: true, people });
  }
  if (path === "/test") {
    await needRole(token, uid, ["admin"], env);
    const r = await sendAll(env, await targets(env, token), "\u2705 YETKAZ: sinov xabari. Yangi buyurtmalar shu yerga keladi.");
    return json({ ok: true, ...r });
  }
  if (path === "/hello") {
    await needRole(token, uid, ["admin"], env);
    if (env.DB) { await tables(env); await kvSet(env, "tg", ""); }
    const chat = String(b.chat || "");
    if (!/^-?\d{3,20}$/.test(chat)) throw new Stop(400, "Chat ID noto‘g‘ri");
    const r = await sendAll(env, [chat], "\u2705 Siz YETKAZ " + (b.role === "admin" ? "admini" : "yetkazuvchisi") + " sifatida ulandingiz. Yangi zakazlar shu yerga keladi.");
    return json({ ok: true, ...r });
  }
  throw new Stop(404, "Bunday manzil yo‘q");
}

/* ---------- Yangi zakaz ---------- */
async function newOrder(b, token, uid, env) {
  const id = docId(b.id);
  const o = await getOrder(id, token, uid, env);
  if (o.customerUid !== uid) throw new Stop(403, "Bu zakaz sizniki emas");
  if (o.cancelled || Number(o.stageIndex) !== 0 || Date.now() - Date.parse(o.createdAt) > FRESH_MS) throw new Stop(409, "Zakaz yangi emas");
  return json({ ok: true, ...(await announce(id, o, env, token)) });
}
/* Narx va summa Firebase'dagi hozirgi narx bilan qayta solishtiriladi. Mos kelmasa, xabarda ogohlantirish chiqadi */
function priceCheck(o, rows) {
  const items = Array.isArray(o.items) ? o.items : [], sum = items.reduce((a, it) => a + Number(it.price) * Number(it.qty), 0), bad = [];
  for (const it of items) { const p = rows.find((x) => x.id === String(it.productId)); if (p && p.price !== Number(it.price)) bad.push(it.name + ": bazada " + som(p.price) + ", zakazda " + som(it.price)); }
  if (sum !== Number(o.grandTotal)) bad.push("Jami: hisobda " + som(sum) + ", zakazda " + som(o.grandTotal));
  return bad;
}
async function announce(id, o, env, token, light) {
  if (!env.BOT_TOKEN) throw new Stop(400, "BOT_TOKEN qo‘yilmagan");
  const items = Array.isArray(o.items) ? o.items : [];
  const lines = ["\u{1F514} YANGI " + label(o).toUpperCase(), "\u{1F3EA} " + (o.storeLabel || ""), ""];
  /* Sotilgan mahsulotlar qoldig'i katalogda yangilanadi (xato bersa ham xabar ketadi) */
  const rows = await syncStock(items.map((it) => String(it.productId)), env).catch((e) => { console.error(e && e.message); return []; });
  const bad = priceCheck(o, rows);
  if (bad.length) lines.push("\u26A0\uFE0F NARX MOS EMAS, berishdan oldin tekshiring:", ...bad, "");
  for (const it of items) lines.push("\u2022 " + it.name + " \u00D7 " + it.qty + " = " + som(it.price * it.qty));
  lines.push("", "\u{1F4B0} Jami: " + som(o.grandTotal) + " (" + o.paymentMethod + ")", "\u{1F4CD} " + o.addressText, "\u{1F464} " + o.customerName + " \u2022 " + o.customerPhone);
  const url = siteOf(env) + "?panel=1&rol=courier&order=" + encodeURIComponent(id);
  return deliver(env, "new:" + id, () => targets(env, token, o.store), lines.join("\n").slice(0, 4000), async () => ({ photo: light ? null : await photoOf(items, env), url }));
}

/* Bitta xabar bir marta ketadi. Kimgadir vaqtincha yetmasa, faqat o'sha odamga keyingi daqiqada qayta yuboriladi */
async function deliver(env, key, who, text, opt) {
  const c = await claim(env, key);
  if (!c) return { takror: true };
  try {
    const r = await sendAll(env, c.left || (await who()), text, opt ? await opt() : {});
    if (!r.yetdi) throw new Error("Hech kimga yetmadi: " + r.yetmadi.join(", "));
    await settle(env, key, r.qayta);
    return { yetdi: r.yetdi, yetmadi: r.yetmadi };
  } catch (e) { await release(env, key); throw e; }
}
async function cronOk(env) {
  try { await tables(env); const m = await meta(env); return Date.now() - (m.cron || 0) < 5 * 60000; } catch (e) { return false; }
}
async function claim(env, key) {
  if (!env.DB) return once(key) ? {} : null;
  await tables(env);
  const now = Date.now();
  const r = await env.DB.prepare("INSERT INTO sent (k, t, done, rest) VALUES (?1, ?2, 0, '') ON CONFLICT(k) DO UPDATE SET t = excluded.t WHERE sent.done = 0 AND sent.t < ?3").bind(key, now, now - 50000).run();
  if (!r.meta || !r.meta.changes) return null;
  const x = (await env.DB.prepare("SELECT rest FROM sent WHERE k = ?1").bind(key).all()).results[0];
  return { left: x && x.rest ? JSON.parse(x.rest) : null };
}
async function settle(env, key, left) {
  if (!env.DB) { if (left.length) sent.delete(key); return; }
  await env.DB.prepare("UPDATE sent SET done = ?2, rest = ?3, t = ?4 WHERE k = ?1").bind(key, left.length ? 0 : 1, left.length ? JSON.stringify(left) : "", Date.now()).run();
}
async function release(env, key) {
  if (!env.DB) { sent.delete(key); return; }
  await env.DB.prepare("UPDATE sent SET t = 0 WHERE k = ?1 AND done = 0").bind(key).run().catch(() => {});
}
/* Har zakaz Firebase'dan faqat bir marta o'qiladi: "shu joygacha ko'rdim" belgisi bazada turadi.
   Xabari yetmaganlari pend jadvalida qayta uriniladi */
function anyOpen(kv, now) {
  let s = {};
  try { s = JSON.parse(kv.cfg || "{}").s || {}; } catch (e) {}
  const m = new Date(now + 5 * 3600000), t = m.getUTCHours() * 60 + m.getUTCMinutes();
  return ["milliy", "eco"].some((id) => {
    const c = s[id] || {}, open = typeof c.open === "number" ? c.open : 420, close = ((typeof c.close === "number" ? c.close : 1380) + 10) % 1440;
    return open < close ? t >= open && t < close : t >= open || t < close;
  });
}
async function sweep(env, now) {
  if (!env.DB || !env.FIREBASE_KEY || !env.BOT_TOKEN) throw new Error("Cron uchun DB, FIREBASE_KEY va BOT_TOKEN kerak");
  await tables(env);
  await env.DB.prepare("INSERT INTO meta (k, v) VALUES ('cron', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(now).run();
  const kv = await kvAll(env);
  if (anyOpen(kv, now)) {
    const cur = kv.seen ? JSON.parse(kv.seen) : { t: new Date(now - CRON_MS).toISOString(), n: "" };
    /* 20 soniya kutamiz: odatda xabarni mijozning o'zi darhol yuborib bo'ladi */
    const docs = await after(env, "orders", "createdAt", cur, now - 20000, 100);
    if (docs.length) {
      const q = docs.map((d) => ({ id: d.name.split("/").pop(), o: plain(d) })).filter((x) => !x.o.cancelled && Number(x.o.stageIndex) === 0).map((x) => ({ id: x.id, t: Date.parse(x.o.createdAt), j: JSON.stringify(x.o) }));
      await env.DB.batch([
        env.DB.prepare("INSERT OR IGNORE INTO pend (id, t, j) SELECT json_extract(value,'$.id'), json_extract(value,'$.t'), json_extract(value,'$.j') FROM json_each(?1) WHERE NOT EXISTS (SELECT 1 FROM sent WHERE k = 'new:' || json_extract(value,'$.id') AND done = 1)").bind(JSON.stringify(q)),
        kvPut(env, "seen", JSON.stringify(mark(docs, "createdAt")))
      ]);
    }
  }
  let n = 0;
  const wait = (await env.DB.prepare("SELECT pend.id, pend.t, pend.j, sent.done FROM pend LEFT JOIN sent ON sent.k = 'new:' || pend.id ORDER BY pend.t LIMIT 5").all()).results; /* bepul tarif chegarasi: bir daqiqada 5 tagacha */
  for (const x of wait) {
    let drop = x.done === 1 || now - x.t > CRON_MS;
    if (!drop) try {
      let o = JSON.parse(x.j);
      if (now - x.t > 120000) { o = await getOrder(x.id, await serviceToken(env), "", env); } /* kechikkanida holati qayta ko'riladi */
      if (o.cancelled || Number(o.stageIndex) !== 0) drop = true;
      else { const a = await announce(x.id, o, env, await serviceToken(env), true); if (!a.takror) { n++; drop = !(a.yetmadi || []).length; } }
    } catch (e) { if (e instanceof Stop && e.status === 404) drop = true; else console.error(e && e.message); }
    if (drop) await env.DB.prepare("DELETE FROM pend WHERE id = ?1").bind(x.id).run();
  }
  return n;
}

/* ---------- Firebase'dan tartib bilan o'qish (belgi: vaqt + nom, bir xil vaqtli zakazlar ham tushib qolmaydi) ---------- */
async function query(env, q) {
  const r = await fetch(DB + ":runQuery", { method: "POST", headers: { authorization: "Bearer " + (await serviceToken(env)), "content-type": "application/json" }, body: JSON.stringify({ structuredQuery: q }) });
  if (!r.ok) throw new Error("Firestore so\u2018rov " + r.status);
  const l = (await r.json()).filter((x) => x.document).map((x) => x.document);
  env.use.fr += Math.max(1, l.length);
  return l;
}
function after(env, col, field, cur, until, limit) {
  const f = { fieldPath: field }, q = {
    from: [{ collectionId: col }], where: { fieldFilter: { field: f, op: "LESS_THAN_OR_EQUAL", value: { timestampValue: new Date(until).toISOString() } } },
    orderBy: [{ field: f, direction: "ASCENDING" }, { field: { fieldPath: "__name__" }, direction: "ASCENDING" }], limit
  };
  if (cur) q.startAt = { values: [{ timestampValue: cur.t }, { referenceValue: cur.n || DOCS + "/" + col + "/0" }], before: !cur.n };
  return query(env, q);
}
const mark = (docs, field) => { const d = docs[docs.length - 1]; return { t: d.fields[field].timestampValue, n: DOCS + "/" + d.name.split("/documents/").pop() }; };

/* ---------- Xizmat ishlari: har daqiqada navbatdagi bittasi ---------- */
const WEEK = ["staff", "stores", "meta", "blocked", "products"];
const uzNow = (now) => new Date(now + 5 * 3600000);
/* Nusxa haftasi: yakshanba 03:00 (Toshkent) dan boshlanadi */
function weekId(now) { const d = uzNow(now - 3 * 3600000); return new Date(d - d.getUTCDay() * 86400000).toISOString().slice(0, 10); }
async function chore(env, now) {
  await tables(env);
  const kv = await kvAll(env), due = (k) => now >= (Number(kv["next:" + k]) || 0), next = (k, ms) => kvSet(env, "next:" + k, String(now + ms));
  const step = async (name, wait, fn) => {
    /* Xato bo'lsa 10 daqiqadan keyin qayta uriniladi, boshqa ishlar to'xtab qolmaydi */
    await next(name, 600000);
    try { const more = await fn(); await next(name, more ? 0 : wait); if (kv.err && kv.err.startsWith(name + ":")) await kvSet(env, "err", ""); }
    catch (e) { await kvSet(env, "err", name + ": " + String((e && e.message) || e).slice(0, 200) + " (" + new Date(now).toISOString() + ")"); throw e; }
    return name;
  };
  if (due("use")) return step("use", 600000, () => checkUse(env, now));
  if (due("cfg")) return step("cfg", 3600000, () => refreshCfg(env));
  if (due("sent")) return step("sent", 86400000, () => env.DB.batch([env.DB.prepare("DELETE FROM sent WHERE t > 0 AND t < ?1").bind(now - 3 * 86400000), env.DB.prepare("DELETE FROM sarf WHERE d < ?1").bind(utcDay(now - 40 * 86400000))]).then(() => false));
  if (due("list")) return step("list", FULL_MS / 2, () => fullSync(env).then(() => false));
  /* Og'ir ishlar mijozlarga xalaqit bermasin: kunlik o'qishning yarmi ketgan bo'lsa, ertaga davom etadi */
  if (["orders", "comments", "audit", "arx", "week"].some(due) && (await usageNow(env, now)).fr > LIMITS.fr[0] * 0.5) return "";
  if (due("orders")) return step("orders", 3600000, () => mirror(env, "orders", "createdAt", now - 86400000));
  if (due("comments")) return step("comments", 6 * 3600000, () => mirror(env, "comments", "at", now - 60000));
  if (kv.weekDone !== weekId(now) && due("week")) return step("week", 0, () => weekly(env, now, kv));
  if (due("arx")) return step("arx", 86400000, () => archive(env, now));
  if (due("audit")) return step("audit", 3600000, () => mirror(env, "audit", "at", now - 60000));
  return "";
}
const wipe = (d) => JSON.stringify(d.fields || {});
/* Har zakaz, izoh va jurnal yozuvi bir marta nusxalanadi (Firebase'dagi ko'rinishida, qayta tiklash uchun) */
async function mirror(env, col, field, until) {
  const kv = await kvAll(env), cur = kv["cur:" + col] ? JSON.parse(kv["cur:" + col]) : { t: "2020-01-01T00:00:00Z", n: "" };
  const docs = await after(env, col, field, cur, until, 30);
  if (!docs.length) return false;
  await env.DB.batch([copyRows(env, col, docs, field), kvPut(env, "cur:" + col, JSON.stringify(mark(docs, field)))]);
  return docs.length === 30;
}
function copyRows(env, col, docs, field) {
  return env.DB.prepare("INSERT INTO nusxa (col, id, t, j) SELECT ?1, json_extract(value,'$[0]'), json_extract(value,'$[1]'), json_extract(value,'$[2]') FROM json_each(?2) WHERE true ON CONFLICT(col, id) DO UPDATE SET t = excluded.t, j = excluded.j")
    .bind(col, JSON.stringify(docs.map((d) => [d.name.split("/").pop(), Date.parse((d.fields[field] || {}).timestampValue || "") || 0, wipe(d)])));
}
async function sha(x) { return b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(x))).slice(0, 22); }
/* Haftalik to'liq nusxa: mahsulotlar (rasmi bilan), xodimlar, do'kon sozlamalari, qora ro'yxat. Oxirgi 8 hafta saqlanadi */
async function weekly(env, now, kv) {
  const w = weekId(now);
  let st = kv.week ? JSON.parse(kv.week) : null;
  if (!st || st.w !== w) st = { w, i: 0, page: "", n: {} };
  if (st.i < WEEK.length) {
    const col = WEEK[st.i], size = col === "products" ? 3 : 100;
    const r = await fetch(DB + "/" + col + "?pageSize=" + size + (st.page ? "&pageToken=" + encodeURIComponent(st.page) : ""), { headers: { authorization: "Bearer " + (await serviceToken(env)) } });
    if (!r.ok) throw new Error("Nusxa " + col + " " + r.status);
    const j = await r.json(), docs = j.documents || [], rows = [], imgs = [], live = [];
    env.use.fr += Math.max(1, docs.length);
    for (const d of docs) {
      const id = d.name.split("/").pop();
      let h = "";
      if (col === "products") {
        const img = ((d.fields || {}).img || {}).stringValue || "", l = shots(img);
        if (img) { h = await sha(img); imgs.push([h, img]); d.fields.img = { stringValue: "@" + h }; }
        live.push({ id, ut: normUt(d.updateTime), v: l.length ? hash(l.join("|")) : "", n: l.length, prep: prepOf(img) });
      }
      rows.push([id, h, wipe(d)]);
    }
    const q = [];
    if (rows.length) q.push(env.DB.prepare("INSERT OR REPLACE INTO hafta (w, col, id, h, j) SELECT ?1, ?2, json_extract(value,'$[0]'), json_extract(value,'$[1]'), json_extract(value,'$[2]') FROM json_each(?3)").bind(w, col, JSON.stringify(rows)));
    for (const x of imgs) q.push(env.DB.prepare("INSERT OR IGNORE INTO rasm (h, d) VALUES (?1, ?2)").bind(x[0], x[1]));
    /* Sotuvchi rasmni almashtirgan, lekin katalogga xabar yetmagan bo'lsa, shu yerda tuzaladi */
    if (live.length) q.push(env.DB.prepare("UPDATE p SET v = x.v, n = x.n, prep = x.prep FROM (SELECT json_extract(value,'$.id') id, json_extract(value,'$.ut') ut, json_extract(value,'$.v') v, json_extract(value,'$.n') n, json_extract(value,'$.prep') prep FROM json_each(?1)) x WHERE p.id = x.id AND p.ut <= x.ut AND p.v <> x.v").bind(JSON.stringify(live)));
    st.n[col] = (st.n[col] || 0) + docs.length;
    if (j.nextPageToken) st.page = j.nextPageToken; else { st.i++; st.page = ""; }
    q.push(kvPut(env, "week", JSON.stringify(st)));
    const res = await env.DB.batch(q), ch = live.length ? res[q.length - 2] : null;
    if (ch && ch.meta && ch.meta.changes) await bump(env).run();
    return true;
  }
  /* Tekshiruv: Firebase'dagi zakazlar soni nusxadagidan ko'p bo'lmasligi kerak. Kam chiqsa, zakazlar boshidan qayta nusxalanadi */
  const cur = kv["cur:orders"] ? JSON.parse(kv["cur:orders"]) : null;
  if (cur) {
    const r = await fetch(DB + ":runAggregationQuery", { method: "POST", headers: { authorization: "Bearer " + (await serviceToken(env)), "content-type": "application/json" }, body: JSON.stringify({ structuredAggregationQuery: { aggregations: [{ alias: "n", count: {} }], structuredQuery: { from: [{ collectionId: "orders" }], where: { fieldFilter: { field: { fieldPath: "createdAt" }, op: "LESS_THAN_OR_EQUAL", value: { timestampValue: cur.t } } } } } }) });
    if (!r.ok) throw new Error("Nusxa sanog‘i " + r.status);
    const real = Number((((await r.json())[0] || {}).result || {}).aggregateFields?.n?.integerValue || 0), mine = (await env.DB.prepare("SELECT COUNT(*) n FROM nusxa WHERE col = 'orders'").all()).results[0].n;
    env.use.fr += Math.max(1, Math.ceil(real / 1000));
    if (mine < real) { await kvSet(env, "cur:orders", ""); await kvSet(env, "next:orders", "0"); throw new Error("Nusxada zakaz kam: " + mine + " / " + real + ", qayta nusxalanadi"); }
  }
  const have = (await env.DB.prepare("SELECT col, COUNT(*) n FROM nusxa GROUP BY col").all()).results, h = Object.fromEntries(have.map((x) => [x.col, x.n]));
  const last = { sana: new Date(now).toISOString(), mahsulot: st.n.products || 0, zakaz: h.orders || 0, izoh: h.comments || 0, jurnal: h.audit || 0 };
  await env.DB.batch([
    env.DB.prepare("DELETE FROM hafta WHERE w < ?1").bind(new Date(Date.parse(w) - 7 * 7 * 86400000).toISOString().slice(0, 10)),
    env.DB.prepare("DELETE FROM rasm WHERE h NOT IN (SELECT h FROM hafta)"),
    kvPut(env, "last", JSON.stringify(last)), kvPut(env, "weekDone", w), kvPut(env, "week", "")
  ]);
  await sendAll(env, [OWNER], "\u{1F4BE} YETKAZ FDTU: haftalik nusxa tayyor\n\nMahsulot: " + spaced(last.mahsulot) + "\nZakaz: " + spaced(last.zakaz) + "\nIzoh: " + spaced(last.izoh)).catch(() => {});
  return false;
}
/* 90 kundan oshgan yopilgan zakaz: nusxaga va alohida arxivga yoziladi, ikkalasi qayta o'qib solishtiriladi, shundan keyingina Firebase'dan olinadi */
async function archive(env, now) {
  if (!env.ARXIV) return false;
  await tables(env);
  const kv = await kvAll(env), cur = kv["cur:arx"] ? JSON.parse(kv["cur:arx"]) : { t: "2020-01-01T00:00:00Z", n: "" };
  const docs = await after(env, "orders", "createdAt", cur, now - ARCHIVE_DAYS * 86400000, 20);
  const shut = docs.filter((d) => { const o = plain(d); return o.cancelled === true || Number(o.stageIndex) >= 4; });
  if (shut.length) {
    const rows = shut.map((d) => {
      const o = plain(d), t = Date.parse(o.createdAt), at = Date.parse(o.deliveredAt || "") || t;
      return { id: d.name.split("/").pop(), t, store: String(o.store || ""), sum: num(o.grandTotal), ok: o.cancelled ? 0 : 1, day: Math.floor((at + 5 * 3600000) / 86400000), j: wipe(d) };
    });
    await env.DB.batch([copyRows(env, "orders", shut, "createdAt")]);
    await env.ARXIV.batch([env.ARXIV.prepare("INSERT INTO zakaz (id, t, store, sum, ok, day, j) SELECT json_extract(value,'$.id'), json_extract(value,'$.t'), json_extract(value,'$.store'), json_extract(value,'$.sum'), json_extract(value,'$.ok'), json_extract(value,'$.day'), json_extract(value,'$.j') FROM json_each(?1) WHERE true ON CONFLICT(id) DO UPDATE SET j = excluded.j, sum = excluded.sum, ok = excluded.ok, day = excluded.day").bind(JSON.stringify(rows))]);
    const ids = JSON.stringify(rows.map((x) => x.id));
    const a = (await env.ARXIV.prepare("SELECT id, j FROM zakaz WHERE id IN (SELECT value FROM json_each(?1))").bind(ids).all()).results;
    const b = (await env.DB.prepare("SELECT id, j FROM nusxa WHERE col = 'orders' AND id IN (SELECT value FROM json_each(?1))").bind(ids).all()).results;
    const same = (l, x) => l.some((y) => y.id === x.id && y.j === x.j);
    const sure = rows.filter((x) => same(a, x) && same(b, x));
    if (sure.length !== rows.length) throw new Error("Arxiv nusxasi mos kelmadi, zakazlar o\u2018chirilmadi");
    const r = await fetch(DB + ":commit", { method: "POST", headers: { authorization: "Bearer " + (await serviceToken(env)), "content-type": "application/json" }, body: JSON.stringify({ writes: shut.map((d) => ({ delete: d.name, currentDocument: { updateTime: d.updateTime } })) }) });
    if (!r.ok) throw new Error("Arxiv: Firebase " + r.status + ", zakazlar o\u2018chirilmadi");
    env.use.fd += shut.length;
  }
  const more = docs.length === 20;
  await kvSet(env, "cur:arx", more ? JSON.stringify(mark(docs, "createdAt")) : "");
  return more;
}

/* ---------- Qabul qilindi / Yetkazildi ---------- */
async function stage(b, token, uid, env) {
  await needRole(token, uid, ["courier", "admin"], env);
  const id = docId(b.id), st = Number(b.stage);
  if (st !== 1 && st !== 4) throw new Stop(400, "Status noto‘g‘ri");
  const o = await getOrder(id, token, uid, env);
  if (o.cancelled || Number(o.stageIndex) < st) throw new Stop(409, "Status hali o‘zgarmagan");
  const who = String((st === 1 && o.acceptedBy) || b.who || "Xodim").replace(/[\r\n]/g, " ").slice(0, 40);
  const text = st === 1
    ? ["\u2705 " + label(o).toUpperCase() + " QABUL QILINDI", "\u{1F464} Qabul qildi: " + who, "\u{1F3EA} " + (o.storeLabel || "") + " \u2022 " + som(o.grandTotal), "\u{1F4CD} " + (o.addressText || ""), "", "Boshqalar bu zakazga bormasin."]
    : ["\u{1F4E6} " + label(o).toUpperCase() + " YETKAZILDI", "\u{1F464} Topshirdi: " + who, "\u{1F3EA} " + (o.storeLabel || "")];
  return json({ ok: true, ...(await deliver(env, st + ":" + id, () => targets(env, token), text.join("\n"))) });
}

/* ---------- Firebase (foydalanuvchining o'z ruxsati bilan o'qiladi) ---------- */
async function fsGet(path, token, env) {
  if (env) env.use.fr++;
  const r = await fetch(DB + "/" + path, { headers: { authorization: "Bearer " + token } });
  if (r.status === 404) return null;
  if (r.status === 401) throw new Stop(401, "Kirish muddati tugagan");
  if (r.status === 403) throw new Stop(403, "Ruxsat yo‘q");
  if (!r.ok) throw new Error("Firestore " + r.status);
  return plain(await r.json());
}
async function getOrder(id, token, uid, env) {
  try {
    const o = await fsGet("orders/" + id, token, env);
    if (!o) throw new Stop(404, "Zakaz topilmadi");
    return o;
  } catch (e) {
    if (!(e instanceof Stop) || e.status !== 403) throw e;
  }
  /* Qoida bitta hujjatni emas, faqat "o'z zakazlarim" ro'yxatini ochsa */
  const r = await fetch(DB + ":runQuery", {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ structuredQuery: { from: [{ collectionId: "orders" }], where: { fieldFilter: { field: { fieldPath: "customerUid" }, op: "EQUAL", value: { stringValue: uid } } }, limit: 20 } })
  });
  if (!r.ok) throw new Stop(403, "Ruxsat yo‘q");
  const hit = (await r.json()).find((x) => x.document && x.document.name.endsWith("/orders/" + id));
  if (env) env.use.fr += 10;
  if (!hit) throw new Stop(404, "Zakaz topilmadi");
  return plain(hit.document);
}
async function needRole(token, uid, roles, env) {
  const s = await fsGet("staff/" + uid, token, env);
  if (!s || roles.indexOf(s.role) === -1) throw new Stop(403, "Ruxsat yo‘q");
  /* Parol almashtirilgandan oldingi kirish o'tmaydi */
  if ((Number(claims(token).auth_time) || 0) < (Number(s.validAfter) || 0)) throw new Stop(401, "Parol almashtirilgan. Qayta kiring");
}
async function targets(env, token, store) {
  let c = null;
  /* Qabul qiluvchilar ro'yxati 10 daqiqa eslab turiladi: har xabarda Firebase o'qilmaydi */
  try {
    if (env.DB) { await tables(env); const x = JSON.parse((await kvAll(env)).tg || "null"); if (x && Date.now() - x.at < 600000) c = x.c; }
    if (!c) { c = (await fsGet("meta/telegram", env.FIREBASE_KEY ? await serviceToken(env) : token, env)) || {}; if (env.DB) await kvSet(env, "tg", JSON.stringify({ at: Date.now(), c })); }
  } catch (e) {} /* asosiy odamlarga baribir boradi */
  const all = [].concat(COURIERS, ADMINS, (c && c.courier) || [], (c && c.admin) || [], (store && c && c.stores && c.stores[store]) || []);
  return [...new Set(all.map(String))].filter((x) => /^-?\d{3,20}$/.test(x));
}
async function photoOf(items, env) {
  for (const it of items.slice(0, 5)) {
    try {
      const img = shots(await loadPhoto(env, docId(it.productId)))[0] || "";
      if (img.startsWith("https://")) return img;
      const m = /^data:(image\/[a-z+.-]+);base64,(.+)$/i.exec(img);
      if (m) return new Blob([bytes(m[2])], { type: m[1] });
    } catch (e) {}
  }
  return null;
}

/* ---------- Xizmat kaliti: faqat shu serverda, Cloudflare Secret'da ---------- */
const b64u = (x) => btoa(typeof x === "string" ? x : String.fromCharCode(...new Uint8Array(x))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
let svc = null;
async function serviceToken(env) {
  if (!env.FIREBASE_KEY) throw new Stop(400, "FIREBASE_KEY qo‘yilmagan");
  const now = Math.floor(Date.now() / 1000);
  if (svc && svc.exp > now + 60) return svc.token;
  let k;
  try { k = JSON.parse(env.FIREBASE_KEY); } catch (e) { throw new Stop(400, "FIREBASE_KEY noto‘g‘ri: JSON faylni to‘liq nusxalang"); }
  if (k.project_id !== PROJECT || !k.private_key || !k.client_email) throw new Stop(400, "FIREBASE_KEY boshqa loyihaniki yoki to‘liq emas");
  const der = Uint8Array.from(atob(k.private_key.replace(/-----[^-]+-----|\s/g, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const body = b64u(JSON.stringify({ alg: "RS256", typ: "JWT" })) + "." + b64u(JSON.stringify({
    iss: k.client_email, scope: "https://www.googleapis.com/auth/identitytoolkit https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/monitoring.read",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600
  }));
  const jwt = body + "." + b64u(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(body)));
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=" + encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer") + "&assertion=" + jwt });
  const j = await r.json();
  if (!r.ok || !j.access_token) throw new Error("Google kaliti qabul qilinmadi " + r.status);
  svc = { token: j.access_token, exp: now + (Number(j.expires_in) || 3600) };
  return svc.token;
}
async function accounts(env, op, body) {
  const r = await fetch("https://identitytoolkit.googleapis.com/v1/projects/" + PROJECT + "/accounts" + op, {
    method: "POST", headers: { authorization: "Bearer " + (await serviceToken(env)), "content-type": "application/json" }, body: JSON.stringify(body)
  });
  const j = await r.json();
  if (!r.ok) {
    if (/WEAK_PASSWORD|PASSWORD_DOES_NOT_MEET/.test(JSON.stringify(j))) throw new Stop(400, "Firebase bu parolni qabul qilmadi: kuchliroq parol yozing");
    throw new Error("Auth " + op + " " + r.status);
  }
  return j;
}
async function accountOf(env, email) { const j = await accounts(env, ":lookup", { email: [email] }); return (j.users && j.users[0]) || null; }
async function patchStaff(env, uid, fields) {
  const r = await fetch(DB + "/staff/" + uid + "?" + Object.keys(fields).map((f) => "updateMask.fieldPaths=" + f).join("&"), {
    method: "PATCH", headers: { authorization: "Bearer " + (await serviceToken(env)), "content-type": "application/json" }, body: JSON.stringify({ fields })
  });
  if (!r.ok) throw new Error("staff yozilmadi " + r.status);
}

/* Admin — jamoa va o'z parolini, PRO — faqat o'zinikini. Admin PRO parolini almashtira olmaydi, aks holda tushumni ochib olardi.
   Parol hech qayerga yozilmaydi va jurnalga tushmaydi */
async function changePassword(b, token, uid, env) {
  await needRole(token, uid, b.target === "pro" ? ["pro"] : ["admin"], env);
  const email = Object.prototype.hasOwnProperty.call(LOGINS, b.target) ? LOGINS[b.target] : "", pw = b.password;
  if (!email) throw new Stop(400, "Bunday hisob yo‘q");
  if (typeof pw !== "string" || pw.length < 8 || pw.length > 64 || pw !== pw.trim()) throw new Stop(400, "Parol 8 dan 64 belgigacha bo‘lsin");
  const u = await accountOf(env, email);
  if (!u) throw new Stop(404, "Firebase’da " + email + " hisobi topilmadi");
  const now = Math.floor(Date.now() / 1000); /* pastda 2 soniya zaxira: serverlar soati biroz farq qilishi mumkin */
  await accounts(env, ":update", { localId: u.localId, password: pw, validSince: String(now) });
  await patchStaff(env, u.localId, { validAfter: { integerValue: String(now - 2) } }); /* ochiq panellar shu orqali chiqib ketadi */
  return json({ ok: true });
}

/* PRO hisobini bir marta ochish. Parol so'rovdan emas, faqat Cloudflare Secret'dan olinadi */
async function proSetup(env) {
  const pw = env.PRO_PAROL;
  if (!pw || pw.length < 8) throw new Stop(400, "PRO_PAROL qo‘yilmagan yoki 8 belgidan qisqa");
  let u = await accountOf(env, LOGINS.pro);
  if (u) {
    const s = await fetch(DB + "/staff/" + u.localId, { headers: { authorization: "Bearer " + (await serviceToken(env)) } });
    if (s.ok) throw new Stop(409, "PRO hisobi allaqachon bor");
    if (s.status !== 404) throw new Error("staff o‘qilmadi " + s.status);
    /* Kimdir shu nomga oldindan hisob ochib qo'ygan bo'lsa ham, paroli egasinikiga almashadi */
    await accounts(env, ":update", { localId: u.localId, password: pw, validSince: String(Math.floor(Date.now() / 1000)) });
  } else u = await accounts(env, "", { email: LOGINS.pro, password: pw, emailVerified: true });
  await patchStaff(env, u.localId, { role: { stringValue: "pro" }, name: { stringValue: "PRO" }, validAfter: { integerValue: String(Math.floor(Date.now() / 1000) - 2) } });
  return json({ ok: true });
}

/* ---------- Tezkor katalog (D1) ----------
   Mijoz Firebase'dan 400 ta hujjatni rasmi bilan tortmaydi: ro'yxat bitta yengil javobda keladi,
   rasmlar faqat ekranda ko'ringanda yuklanadi. Asl ma'lumot baribir Firebase'da. */
const FULL_MS = 12 * 3600 * 1000; // zaxira: 12 soatda bir marta hammasi solishtiriladi
const FIELDS = ["name", "store", "category", "oldPrice", "price", "stock", "low", "createdAt"];
let tablesReady = null;
function tables(env) {
  if (!env.DB) throw new Stop(503, "D1 baza ulanmagan");
  if (!tablesReady) {
    tablesReady = env.DB.batch([
      env.DB.prepare("CREATE TABLE IF NOT EXISTS p (id TEXT PRIMARY KEY, store TEXT, name TEXT, cat TEXT, old INTEGER, price INTEGER, stock INTEGER, c INTEGER, v TEXT, n INTEGER, prep INTEGER, ut TEXT, low INTEGER)"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS img (id TEXT PRIMARY KEY, v TEXT, d TEXT)"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS sent (k TEXT PRIMARY KEY, t INTEGER, done INTEGER, rest TEXT)"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER)"),
      env.DB.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES ('rev', ?1), ('full', 0), ('done', 0)").bind(Math.floor(Date.now() / 1000)),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS cat (store TEXT PRIMARY KEY, rev INTEGER, j TEXT)"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS pend (id TEXT PRIMARY KEY, t INTEGER, j TEXT)"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS sarf (d TEXT, k TEXT, n INTEGER, PRIMARY KEY (d, k)) WITHOUT ROWID"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS nusxa (col TEXT, id TEXT, t INTEGER, j TEXT, PRIMARY KEY (col, id)) WITHOUT ROWID"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS hafta (w TEXT, col TEXT, id TEXT, h TEXT, j TEXT, PRIMARY KEY (w, col, id)) WITHOUT ROWID"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS rasm (h TEXT PRIMARY KEY, d TEXT)")
    ]).then(() => env.ARXIV && env.ARXIV.prepare("CREATE TABLE IF NOT EXISTS zakaz (id TEXT PRIMARY KEY, t INTEGER, store TEXT, sum INTEGER, ok INTEGER, day INTEGER, j TEXT)").run()).then(async () => {
      /* Oldingi versiyada ochilgan jadvalga yangi ustunlar qo'shiladi (bor bo'lsa — e'tiborsiz) */
      if (!env.DB) return;
      const cols = (await env.DB.prepare("SELECT name FROM pragma_table_info('p')").all()).results.map((x) => x.name);
      for (const c of ["n", "prep", "low"].filter((x) => cols.indexOf(x) === -1)) { try { await env.DB.prepare("ALTER TABLE p ADD COLUMN " + c + " INTEGER").run(); } catch (e) {} }
    }).catch((e) => { tablesReady = null; throw e; });
  }
  return tablesReady;
}
async function kvAll(env) { const o = {}; for (const x of (await env.DB.prepare("SELECT k, v FROM kv").all()).results) o[x.k] = x.v; return o; }
const kvPut = (env, k, v) => env.DB.prepare("INSERT INTO kv (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(k, v);
const kvSet = (env, k, v) => kvPut(env, k, v).run();
/* Do'kon vaqti/telefoni. "n" — Firebase'ga yangi qoidalar qo'yilganmi (stores hammaga ochiq bo'lsa — ha) */
async function refreshCfg(env) {
  await tables(env);
  const r = await fetch(DB + "/stores?pageSize=20");
  env.use.fr += 2;
  if (!r.ok && r.status !== 403) throw new Error("stores " + r.status);
  const s = {};
  if (r.ok) for (const d of (await r.json()).documents || []) s[d.name.split("/").pop()] = plain(d);
  await kvSet(env, "cfg", JSON.stringify({ s, n: r.ok }));
  return false;
}
async function meta(env) {
  const o = {};
  for (const x of (await env.DB.prepare("SELECT k, v FROM meta").all()).results) o[x.k] = x.v;
  return o;
}
function bytes(b64) { if (Uint8Array.fromBase64) return Uint8Array.fromBase64(b64); const x = atob(b64), n = x.length, a = new Uint8Array(n); for (let i = 0; i < n; i++) a[i] = x.charCodeAt(i); return a; }
const normUt = (t) => { const m = /^(.*?)(?:\.(\d+))?Z$/.exec(String(t || "")); return m ? m[1] + "." + (m[2] || "").padEnd(9, "0").slice(0, 9) : ""; };
function hash(str) { let h = 5381; for (let i = 0; i < str.length; i++) h = (h * 33 ^ str.charCodeAt(i)) >>> 0; return h.toString(36) + str.length.toString(36); }
/* Mahsulotning 1-3 ta rasmi bitta maydonda "|" bilan ajratilgan */
const shots = (img) => String(img || "").split("|").map((x) => x.trim()).filter((x) => x && !x.startsWith("prep:")).slice(0, 3);
/* Taom necha daqiqada tayyor bo'lishi shu maydon oxirida "prep:15" bo'lib turadi */
const prepOf = (img) => { const m = /(?:^|\|)prep:(\d{1,3})$/.exec(String(img || "")); return m ? Number(m[1]) : 0; };
const num = (x) => Math.max(0, Math.round(Number(x) || 0));
function row(d, v, n, prep) {
  const o = plain(d);
  return { id: d.name.split("/").pop(), store: String(o.store || ""), name: String(o.name || ""), cat: String(o.category || ""), old: num(o.oldPrice), price: num(o.price), stock: num(o.stock), c: Date.parse(o.createdAt || d.createTime) || 0, v, n, prep, low: typeof o.low === "number" ? o.low : null, ut: normUt(d.updateTime) };
}
/* Eski ma'lumot yangisining ustidan yozilmaydi: Firebase vaqti solishtiriladi */
function upsert(env, rows) {
  return env.DB.prepare(
    "INSERT INTO p (id, store, name, cat, old, price, stock, c, v, n, prep, ut, low) " +
    "SELECT json_extract(value,'$.id'), json_extract(value,'$.store'), json_extract(value,'$.name'), json_extract(value,'$.cat'), json_extract(value,'$.old'), json_extract(value,'$.price'), json_extract(value,'$.stock'), json_extract(value,'$.c'), json_extract(value,'$.v'), json_extract(value,'$.n'), json_extract(value,'$.prep'), json_extract(value,'$.ut'), json_extract(value,'$.low') FROM json_each(?1) WHERE true " +
    "ON CONFLICT(id) DO UPDATE SET store=excluded.store, name=excluded.name, cat=excluded.cat, old=excluded.old, price=excluded.price, stock=excluded.stock, c=excluded.c, v=excluded.v, n=excluded.n, prep=excluded.prep, ut=excluded.ut, low=excluded.low WHERE excluded.ut > p.ut"
  ).bind(JSON.stringify(rows));
}
const bump = (env) => env.DB.prepare("UPDATE meta SET v = v + 1 WHERE k = 'rev'");

/* Zakazdan keyin faqat son va narxlar yangilanadi: bitta so'rov, rasmlar tortilmaydi */
async function syncStock(ids, env) {
  ids = [...new Set(ids)].filter((x) => /^[A-Za-z0-9_-]{1,60}$/.test(x)).slice(0, 30);
  if (!ids.length) return [];
  const r = await fetch(DB + ":batchGet", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ documents: ids.map((x) => DOCS + "/products/" + x), mask: { fieldPaths: FIELDS } }) });
  if (!r.ok) throw new Error("Firestore " + r.status);
  env.use.fr += ids.length;
  const rows = (await r.json()).filter((x) => x.found).map((x) => row(x.found, "", 0, 0));
  if (env.DB && rows.length) {
    await tables(env);
    const u = await env.DB.prepare("UPDATE p SET store = x.store, name = x.name, cat = x.cat, old = x.old, price = x.price, stock = x.stock, low = x.low, ut = x.ut FROM (SELECT json_extract(value,'$.id') id, json_extract(value,'$.store') store, json_extract(value,'$.name') name, json_extract(value,'$.cat') cat, json_extract(value,'$.old') old, json_extract(value,'$.price') price, json_extract(value,'$.stock') stock, json_extract(value,'$.low') low, json_extract(value,'$.ut') ut FROM json_each(?1)) x WHERE p.id = x.id AND p.ut < x.ut").bind(JSON.stringify(rows)).run();
    if (u.meta && u.meta.changes) await bump(env).run();
  }
  return rows;
}
async function syncProducts(ids, env) {
  if (!env.DB) return;
  ids = [...new Set(ids)].filter((x) => /^[A-Za-z0-9_-]{1,60}$/.test(x));
  if (!ids.length) return;
  await tables(env);
  const rows = [], gone = [];
  await Promise.all(ids.map(async (id) => {
    const r = await fetch(DB + "/products/" + id);
    if (r.status === 404) { gone.push(id); return; }
    if (!r.ok) throw new Error("Firestore " + r.status);
    env.use.fr++;
    const d = await r.json(), f = d.fields || {}, img = (f.img && f.img.stringValue) || "";
    delete f.img;
    rows.push(row(d, shots(img).length ? hash(shots(img).join("|")) : "", shots(img).length, prepOf(img)));
  }));
  const q = [];
  if (rows.length) q.push(upsert(env, rows));
  if (gone.length) for (const t of ["p", "img"]) q.push(env.DB.prepare("DELETE FROM " + t + " WHERE id IN (SELECT value FROM json_each(?1))").bind(JSON.stringify(gone)));
  q.push(bump(env));
  await env.DB.batch(q);
}

async function fullSync(env) {
  const now = Date.now();
  const lock = await env.DB.prepare("UPDATE meta SET v = ?1 WHERE k = 'full' AND v < ?2").bind(now, now - FULL_MS).run();
  if (!lock.meta || !lock.meta.changes) return;
  try {
    const rows = [];
    let page = "";
    do {
      const r = await fetch(DB + "/products?pageSize=300" + FIELDS.map((f) => "&mask.fieldPaths=" + f).join("") + (page ? "&pageToken=" + encodeURIComponent(page) : ""));
      if (!r.ok) throw new Error("Firestore " + r.status);
      const j = await r.json();
      env.use.fr += (j.documents || []).length;
      for (const d of j.documents || []) rows.push(row(d, "u" + hash(d.updateTime || ""), 1, 0));
      page = j.nextPageToken || "";
    } while (page);
    const q = [];
    if (rows.length) q.push(upsert(env, rows));
    /* Firebase'da o'chirilganlar olib tashlanadi (hozirgina qo'shilganlarga tegmaymiz) */
    q.push(env.DB.prepare("DELETE FROM p WHERE ut < ?1 AND id NOT IN (SELECT value FROM json_each(?2))").bind(normUt(new Date(now - 60000).toISOString()), JSON.stringify(rows.map((x) => x.id))));
    q.push(env.DB.prepare("DELETE FROM img WHERE id NOT IN (SELECT id FROM p)"));
    q.push(env.DB.prepare("UPDATE meta SET v = 1 WHERE k = 'done'"), bump(env));
    await env.DB.batch(q);
  } catch (e) {
    await env.DB.prepare("UPDATE meta SET v = ?1 WHERE k = 'full'").bind(now - FULL_MS + 60000).run(); /* 1 daqiqadan keyin qayta */
    throw e;
  }
}

async function catalog(u, env, ctx) {
  await tables(env);
  const g = (k) => u.searchParams.get(k), used = (k) => Math.min(5000, Math.max(0, Math.floor(Number(g(k)) || 0)));
  env.exact = { fr: used("fr"), fw: used("fw") };
  const head = async () => { const c = (await env.DB.prepare("SELECT v FROM kv WHERE k = 'cfg'").all()).results[0], x = c ? JSON.parse(c.v) : { s: {}, n: false }; return { ok: true, now: Date.now(), s: x.s, n: x.n }; };
  if (g("cfg")) return json(await head());
  if (g("ids")) {
    const ids = g("ids").split(",").slice(0, 50).map(docId);
    const q = (await env.DB.prepare("SELECT id, name, cat, old, price, stock, c, v, n, prep, low, store FROM p WHERE id IN (SELECT value FROM json_each(?1))").bind(JSON.stringify(ids)).all()).results;
    return json({ ok: true, now: Date.now(), p: q.map((x) => [x.id, x.name, x.cat, x.old, x.price, x.stock, x.c, x.v, x.n, x.prep || 0, x.low, x.store]) });
  }
  const store = docId(g("store"));
  let m = await meta(env);
  if (!m.done) { await fullSync(env); m = await meta(env); if (!m.done) throw new Stop(503, "Katalog tayyorlanmoqda"); }
  const h = await head();
  h.r = String(m.rev);
  if (g("r") === h.r) return json({ ...h, same: true });
  /* Tayyor ro'yxat matni bazada turadi: o'zgarish bo'lmaguncha 400 qator qayta o'qilmaydi */
  const c = (await env.DB.prepare("SELECT j FROM cat WHERE store = ?1 AND rev = ?2").bind(store, m.rev).all()).results[0];
  let j = c && c.j;
  if (!j) {
    const q = await env.DB.prepare("SELECT id, name, cat, old, price, stock, c, v, n, prep, low FROM p WHERE store = ?1 ORDER BY c DESC").bind(store).all();
    j = JSON.stringify(q.results.map((x) => [x.id, x.name, x.cat, x.old, x.price, x.stock, x.c, x.v, x.n, x.prep || 0, x.low]));
    if (q.results.length) await env.DB.prepare("INSERT INTO cat (store, rev, j) VALUES (?1, ?2, ?3) ON CONFLICT(store) DO UPDATE SET rev = excluded.rev, j = excluded.j").bind(store, m.rev, j).run();
  }
  return new Response(JSON.stringify(h).slice(0, -1) + ',"p":' + j + "}", { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

/* Mahsulot rasmlari matni: bazada bo'lmasa, Firebase'dan bir marta olinadi */
async function loadPhoto(env, id) {
  await tables(env);
  const [a, b] = await env.DB.batch([
    env.DB.prepare("SELECT v, n, prep FROM p WHERE id = ?1").bind(id),
    env.DB.prepare("SELECT v, d FROM img WHERE id = ?1").bind(id)
  ]);
  const p = a.results[0], im = b.results[0];
  if (!p || !p.v) throw new Stop(404, "Rasm yo\u2018q");
  let d = im && im.v === p.v ? im.d : null;
  if (d === null) {
    const r = await fetch(DB + "/products/" + id + "?mask.fieldPaths=img");
    env.use.fr++;
    if (!r.ok) throw new Error("Firestore " + r.status);
    d = plain(await r.json()).img || "";
    if (!shots(d).length) { await env.DB.batch([env.DB.prepare("UPDATE p SET v = '', prep = ?3 WHERE id = ?1 AND v = ?2").bind(id, p.v, prepOf(d)), bump(env)]); throw new Stop(404, "Rasm yo‘q"); }
    await env.DB.prepare("INSERT INTO img (id, v, d) VALUES (?1, ?2, ?3) ON CONFLICT(id) DO UPDATE SET v = excluded.v, d = excluded.d").bind(id, p.v, d).run();
    const count = shots(d).length;
    if (count !== p.n || prepOf(d) !== (p.prep || 0)) await env.DB.batch([env.DB.prepare("UPDATE p SET n = ?1, prep = ?4 WHERE id = ?2 AND v = ?3").bind(count, id, p.v, prepOf(d)), bump(env)]);
  }
  env.photoV = p.v;
  return d;
}
async function photo(u, env) {
  const id = docId(u.pathname.slice(7));
  const d = shots(await loadPhoto(env, id))[Number(u.searchParams.get("n")) || 0] || "";
  /* Manzilda versiya bor: rasm o'zgarsa manzil ham o'zgaradi, shuning uchun telefon rasmni bir marta yuklaydi */
  const cache = u.searchParams.get("v") === env.photoV ? "public, max-age=31536000, immutable" : "public, max-age=60";
  const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,(.+)$/i.exec(d);
  if (m) return new Response(bytes(m[2]), { headers: { "content-type": m[1], "cache-control": cache, "x-content-type-options": "nosniff" } });
  if (/^https:\/\//.test(d) && new URL(d).host !== u.host) return new Response(null, { status: 302, headers: { location: d, "cache-control": cache } });
  throw new Stop(404, "Rasm yo‘q");
}

/* ---------- Telegram ---------- */
async function tg(env, method, body) {
  const form = body instanceof FormData;
  for (let i = 0; ; i++) {
    let j;
    try {
      const r = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/" + method, form ? { method: "POST", body } : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      j = await r.json();
    } catch (e) { j = { ok: false, error_code: 500, description: "Telegram'ga ulanib bo‘lmadi" }; }
    if (j.ok || i >= 2 || !(j.error_code === 429 || j.error_code >= 500)) return j;
    await new Promise((res) => setTimeout(res, Math.min(8, (j.parameters && j.parameters.retry_after) || i + 1) * 1000));
  }
}
async function sendOne(env, chat, text, opt, photo) {
  const kb = opt.url ? { inline_keyboard: [[Number(chat) > 0 ? { text: "\u{1F4E6} Zakazni ochish", web_app: { url: opt.url } } : { text: "\u{1F4E6} Zakazni ochish", url: opt.url }]] } : null;
  if (photo && text.length <= 1000) {
    const f = new FormData();
    f.append("chat_id", chat); f.append("caption", text);
    if (kb) f.append("reply_markup", JSON.stringify(kb));
    if (typeof photo === "string") f.append("photo", photo); else f.append("photo", photo, "mahsulot.jpg");
    const j = await tg(env, "sendPhoto", f);
    if (j.ok || j.error_code !== 400) return j;
  }
  const msg = { chat_id: chat, text, disable_web_page_preview: true };
  let j = await tg(env, "sendMessage", kb ? { ...msg, reply_markup: kb } : msg);
  if (!j.ok && j.error_code === 400 && kb) j = await tg(env, "sendMessage", msg);
  return j;
}
async function sendAll(env, chats, text, opt = {}) {
  let photo = opt.photo || null, yetdi = 0;
  const yetmadi = [], qayta = [];
  /* 400/403: odam botda Start bosmagan yoki bloklagan — qayta urinish foydasiz */
  const add = (c, j) => { if (j.ok) yetdi++; else { yetmadi.push(c); if (j.error_code === 429 || j.error_code >= 500) qayta.push(c); } };
  const rest = chats.slice();
  /* Rasm bir marta yuklanadi, qolganlarga Telegram'dagi tayyor nusxasi ketadi */
  while (photo && typeof photo !== "string" && rest.length) {
    const c = rest.shift(), j = await sendOne(env, c, text, opt, photo);
    add(c, j);
    const ph = j.ok && j.result && j.result.photo;
    if (ph && ph.length) photo = ph[ph.length - 1].file_id;
    else if (j.ok) photo = null;
  }
  await Promise.all(rest.map(async (c) => add(c, await sendOne(env, c, text, opt, photo))));
  return { yetdi, yetmadi, qayta };
}

/* ---------- Yordamchi ---------- */
/* Sayt va server bitta manzilda. Eski GitHub manzilidagi sahifaga ham ruxsat bor (ko'chish davri uchun) */
function withCors(res, req, u) {
  const o = req.headers.get("origin");
  if (!o || o === u.origin || o !== new URL(OLD_SITE).origin) return res;
  const h = new Headers(res.headers);
  h.set("access-control-allow-origin", o); h.set("vary", "origin");
  h.set("access-control-allow-methods", "GET, POST, OPTIONS"); h.set("access-control-allow-headers", "authorization, content-type"); h.set("access-control-max-age", "86400");
  return new Response(res.body, { status: res.status, headers: h });
}
function json(o, status = 200) { return new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } }); }
function docId(v) { const s = String(v || ""); if (!/^[A-Za-z0-9_-]{1,60}$/.test(s)) throw new Stop(400, "ID noto‘g‘ri"); return s; }
/* Imzoni Firebase'ning o'zi tekshiradi: soxta token bilan baza hech narsa bermaydi */
function claims(t) { try { return JSON.parse(atob(t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))) || {}; } catch (e) { return {}; } }
function uidOf(t) {
  try { const p = claims(t); const u = String(p.user_id || p.sub || ""); return /^[A-Za-z0-9_-]{1,128}$/.test(u) ? u : ""; } catch (e) { return ""; }
}
function once(k) { if (sent.has(k)) return false; if (sent.size > 2000) sent.clear(); sent.set(k, 1); return true; }
function val(v) {
  if (!v) return null;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(val);
  if ("mapValue" in v) return plain(v.mapValue);
  return Object.values(v)[0];
}
function plain(d) { const o = {}; for (const k in d.fields || {}) o[k] = val(d.fields[k]); return o; }
function som(n) { return Math.round(Number(n) || 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ") + " so‘m"; }
function label(o) { const m = /(\d+)\s*$/.exec(String(o.orderNumber || "")); if (!m) return "Zakaz"; let n = Number(m[1]); if (/YTK-/.test(o.orderNumber) && n > 1000) n -= 1000; return "Zakaz " + n; }
