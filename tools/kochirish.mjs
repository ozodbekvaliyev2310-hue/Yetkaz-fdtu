// Eski GitHub manzilini yangi Cloudflare manziliga yo'naltiradi:  node tools/kochirish.mjs https://yetkaz-fdtu.xxxx.workers.dev
import fs from "node:fs";
const url = new URL(process.argv[2] || "").origin + "/";
if (!url.startsWith("https://")) throw new Error("https manzil kerak");
/* 12 soat ichida zakaz bergan mijoz uni eski sahifada kuzatib tugatadi (zakaz shu telefondagi eski kirishga bog'langan) */
const app = fs.readFileSync("site/index.html", "utf8").replace(/ {2}<script>if \(\/github[^\n]*\n/, "").replace("server: window.location.origin", "server: " + JSON.stringify(url.slice(0, -1)));
if (!app.includes(JSON.stringify(url.slice(0, -1)))) throw new Error("server manzili qo'yilmadi");
fs.writeFileSync("eski.html", app);
fs.writeFileSync("index.html", `<!DOCTYPE html>
<html lang="uz">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>YETKAZ — FDTU</title>
  <link rel="canonical" href="${url}">
  <script>
    /* Sayt yangi manzilga ko'chdi. Chop etilgan QR kod va eski havolalar shu sahifadan o'zi o'tkaziladi */
    (function () {
      var to = ${JSON.stringify(url)}, ui = {}, q = location.search, hash = location.hash;
      try { ui = JSON.parse(localStorage.getItem("yetkaz_ui_v5") || "{}") || {}; } catch (e) {}
      if (!/panel=1/.test(q) && ui.myOrderIds && ui.myOrderIds.length && Date.now() - (Number(ui.lastOrderAt) || 0) < 12 * 3600000) { location.replace("eski.html" + q + hash); return; }
      var cart = (Array.isArray(ui.cart) ? ui.cart : []).slice(0, 60).map(function (x) { return { p: x.productId, q: x.qty, s: x.store }; });
      if (cart.length && !hash) hash = "#savat=" + encodeURIComponent(JSON.stringify(cart));
      location.replace(to + q + hash);
    })();
  </script>
  <noscript><meta http-equiv="refresh" content="0; url=${url}"></noscript>
</head>
<body style="margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;background:#064e3b;color:#fff;font-family:system-ui,sans-serif;text-align:center;padding:24px;box-sizing:border-box">
  <h1 style="margin:0;font-size:28px">YETKAZ</h1>
  <a href="${url}" style="border-radius:18px;padding:18px 34px;font-size:18px;font-weight:800;color:#065f46;background:#fff;text-decoration:none">Saytga o‘tish</a>
</body>
</html>
`);
const w = fs.readFileSync("wrangler.jsonc", "utf8");
if (!w.includes('"SITE"')) fs.writeFileSync("wrangler.jsonc", w.replace('  "observability"', `  "vars": { "SITE": ${JSON.stringify(url)} },\n  "observability"`));
console.log("Tayyor:", url);
