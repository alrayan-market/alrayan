// Netlify Function: إرسال إشعارات الجوال (Web Push) من لوحة مالك منصة الريان
// يقبل الطلب من المالك فقط: يتحقق من رمز دخول Firebase (ID token) وبريد المالك.
// المفاتيح في متغيرات Netlify: VAPID_PUBLIC_KEY و VAPID_PRIVATE_KEY (لا تُكتب هنا أبداً)
//
// الطلب: POST  Authorization: Bearer <Firebase ID token>
//   { items: [ { sub:{endpoint, keys:{p256dh, auth}}, title, body, url, tag } ] }   (حتى 120 عنصراً)
// الرد: { ok, sent, failed, expired:[endpoint...] }

const https = require("https");
const crypto = require("crypto");
let webpush = null;
try { webpush = require("web-push"); } catch (e) { webpush = null; }

const FIREBASE_PROJECT = "alrayan-15db4";
const OWNER_EMAIL = "owner@alrayan-market.app";
const MAX_ITEMS = 120;
const CERTS_URL = "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";

function json(statusCode, obj) {
  return { statusCode, headers: { "Content-Type": "application/json" }, body: JSON.stringify(obj) };
}

function getJSON(url) {
  return new Promise((resolve) => {
    const req = https.get(url, (res) => {
      let data = "";
      res.on("data", (c) => { if (data.length < 100000) data += c; });
      res.on("end", () => { let j = null; try { j = JSON.parse(data); } catch (e) {} resolve({ status: res.statusCode || 0, json: j, headers: res.headers }); });
    });
    req.setTimeout(5000, () => { req.destroy(); resolve({ status: 0, json: null, headers: {} }); });
    req.on("error", () => resolve({ status: 0, json: null, headers: {} }));
  });
}

let certCache = { at: 0, certs: null };
async function googleCerts() {
  if (certCache.certs && Date.now() - certCache.at < 3600 * 1000) return certCache.certs;
  const r = await getJSON(CERTS_URL);
  if (r.status === 200 && r.json) certCache = { at: Date.now(), certs: r.json };
  return certCache.certs;
}

function b64urlDecode(s) {
  s = String(s || "").replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return Buffer.from(s, "base64");
}

// يتحقق من رمز Firebase ويعيد بياناته، أو null
async function verifyIdToken(token, certsOverride) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  let header, payload;
  try { header = JSON.parse(b64urlDecode(parts[0]).toString("utf8")); payload = JSON.parse(b64urlDecode(parts[1]).toString("utf8")); }
  catch (e) { return null; }
  if (header.alg !== "RS256" || !header.kid) return null;
  const certs = certsOverride || await googleCerts();
  const cert = certs && certs[header.kid];
  if (!cert) return null;
  const ok = crypto.verify("RSA-SHA256", Buffer.from(parts[0] + "." + parts[1]), cert, b64urlDecode(parts[2]));
  if (!ok) return null;
  const now = Math.floor(Date.now() / 1000);
  if (payload.aud !== FIREBASE_PROJECT) return null;
  if (payload.iss !== "https://securetoken.google.com/" + FIREBASE_PROJECT) return null;
  if (!payload.sub || typeof payload.exp !== "number" || payload.exp < now) return null;
  if (typeof payload.iat === "number" && payload.iat > now + 300) return null;
  return payload;
}

function cleanItem(it) {
  if (!it || !it.sub || typeof it.sub.endpoint !== "string" || !/^https:\/\//.test(it.sub.endpoint)) return null;
  const k = it.sub.keys || {};
  if (typeof k.p256dh !== "string" || typeof k.auth !== "string") return null;
  return {
    sub: { endpoint: it.sub.endpoint.slice(0, 800), keys: { p256dh: k.p256dh.slice(0, 200), auth: k.auth.slice(0, 100) } },
    payload: JSON.stringify({
      title: String(it.title || "منصة الريان لخزانات المياه").slice(0, 80),
      body: String(it.body || "").slice(0, 400),
      url: (typeof it.url === "string" && it.url.charAt(0) === "/") ? it.url.slice(0, 200) : "/",
      tag: String(it.tag || "").slice(0, 60)
    })
  };
}

async function handler(event, deps) {
  deps = deps || {};
  if (event.httpMethod !== "POST") return json(405, { ok: false, error: "method_not_allowed" });
  const auth = event.headers.authorization || event.headers.Authorization || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  const user = await (deps.verify || verifyIdToken)(token);
  if (!user || String(user.email || "").toLowerCase() !== OWNER_EMAIL) return json(401, { ok: false, error: "unauthorized" });

  const wp = deps.webpush || webpush;
  const pub = process.env.VAPID_PUBLIC_KEY, priv = process.env.VAPID_PRIVATE_KEY;
  if (!wp) return json(500, { ok: false, error: "web_push_missing" });
  if (!pub || !priv) return json(500, { ok: false, error: "vapid_missing" });
  try { wp.setVapidDetails("mailto:" + OWNER_EMAIL, pub, priv); } catch (e) { return json(500, { ok: false, error: "vapid_invalid" }); }

  let items = [];
  try { items = (JSON.parse(event.body || "{}").items || []); } catch (e) { items = []; }
  if (!Array.isArray(items) || !items.length) return json(400, { ok: false, error: "no_items" });
  if (items.length > MAX_ITEMS) return json(413, { ok: false, error: "too_many" });
  items = items.map(cleanItem).filter(Boolean);

  let sent = 0, failed = 0; const expired = []; let lastErr = "";
  const queue = items.slice();
  async function worker() {
    while (queue.length) {
      const it = queue.shift();
      try { await wp.sendNotification(it.sub, it.payload, { TTL: 3 * 86400, timeout: 6000 }); sent++; }
      catch (e) {
        failed++;
        if (e && (e.statusCode === 404 || e.statusCode === 410)) expired.push(it.sub.endpoint);
        else lastErr = String((e && (e.statusCode || e.message)) || "error").slice(0, 80) + (e && e.body ? " " + String(e.body).slice(0, 120) : "");
        console.log("push fail", (e && e.statusCode) || "", String((e && (e.body || e.message)) || "").slice(0, 200), it.sub.endpoint.slice(0, 60));
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(20, items.length) }, worker));
  console.log("push result", "sent=" + sent, "failed=" + failed, "expired=" + expired.length);
  return json(200, { ok: true, sent, failed, expired, error: lastErr || undefined });
}

exports.handler = (event) => handler(event);
exports._test = { handler, verifyIdToken };
