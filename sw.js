/* YETKAZ: hech narsa xotiraga olinmaydi — narx, qoldiq va zakaz holati doim serverdan.
   Internet bo'lmasa, faqat ogohlantirish sahifasi ko'rsatiladi. */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (e) => {
  if (e.request.mode !== "navigate") return;
  e.respondWith(fetch(e.request).catch(() => new Response(
    '<!DOCTYPE html><html lang="uz"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>YETKAZ</title>' +
    '<body style="margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;background:#064e3b;color:#fff;font-family:system-ui,sans-serif;text-align:center;padding:24px;box-sizing:border-box">' +
    '<h1 style="margin:0;font-size:30px">Internet yo‘q</h1><p style="margin:0;color:#d1fae5">Ulanib, qayta urinib ko‘ring.</p>' +
    '<button onclick="location.reload()" style="border:0;border-radius:18px;padding:18px 34px;font-size:18px;font-weight:800;color:#065f46;background:#fff">Qayta urinish</button></body></html>',
    { headers: { "content-type": "text/html; charset=utf-8" } })));
});
