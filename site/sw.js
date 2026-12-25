/* YETKAZ: narx, qoldiq va zakaz holati doim serverdan — ular xotiraga olinmaydi.
   Faqat mahsulot rasmlari telefonda saqlanadi: manzilida versiya bor, rasm o'zgarsa manzili ham o'zgaradi.
   Internet bo'lmasa, sahifa o'rniga ogohlantirish ko'rsatiladi. */
var PHOTOS = "yetkaz-rasm-v1", MAX = 900;
self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (e) { e.waitUntil(self.clients.claim()); });
function savedPhoto(req) {
  return caches.open(PHOTOS).then(function (box) {
    return box.match(req).then(function (hit) {
      if (hit) return hit;
      return fetch(req).then(function (res) {
        if (res.ok && res.type !== "opaqueredirect") {
          var copy = res.clone(), url = new URL(req.url);
          box.put(req, copy).then(function () { return box.keys(); }).then(function (keys) {
            keys.forEach(function (k, i) {
              var u = new URL(k.url);
              var old = u.pathname === url.pathname && u.searchParams.get("n") === url.searchParams.get("n") && u.href !== url.href;
              if (old || i < keys.length - MAX) box.delete(k);
            });
          }).catch(function () {});
        }
        return res;
      });
    });
  }, function () { return fetch(req); });
}
self.addEventListener("fetch", function (e) {
  var u = new URL(e.request.url);
  if (e.request.method === "GET" && u.origin === self.location.origin && u.pathname.indexOf("/photo/") === 0) { e.respondWith(savedPhoto(e.request)); return; }
  if (e.request.mode !== "navigate") return;
  e.respondWith(fetch(e.request).catch(function () {
    return new Response(
      '<!DOCTYPE html><html lang="uz"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>YETKAZ</title>' +
      '<body style="margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;background:#064e3b;color:#fff;font-family:system-ui,sans-serif;text-align:center;padding:24px;box-sizing:border-box">' +
      '<h1 style="margin:0;font-size:30px">Internet yo‘q</h1><p style="margin:0;color:#d1fae5">Ulanib, qayta urinib ko‘ring. Savatingiz saqlanib turibdi.</p>' +
      '<button onclick="location.reload()" style="border:0;border-radius:18px;padding:18px 34px;font-size:18px;font-weight:800;color:#065f46;background:#fff">Qayta urinish</button></body></html>',
      { headers: { "content-type": "text/html; charset=utf-8" } });
  }));
});
