"use strict";
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const helmet = require("helmet");
const cookieParser = require("cookie-parser");
const rateLimit = require("express-rate-limit");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const multer = require("multer");
const { Pool } = require("pg");

const env = process.env;
const DEV_OTP = env.OTP_DEV_MODE === "true";

if (!env.DATABASE_URL) throw new Error("DATABASE_URL is required");
if (!env.JWT_SECRET || env.JWT_SECRET.length < 32) {
  throw new Error("JWT_SECRET is required (at least 32 characters)");
}
const JWT_SECRET = env.JWT_SECRET;

/* ================= الدول والجوالات ================= */
// bbox = [أدنى خط عرض، أعلى خط عرض، أدنى خط طول، أعلى خط طول] (تقريبي وواسع قليلاً)
const COUNTRIES = [
  { cc: "SA", flag: "🇸🇦", name: "السعودية", cur: "ر.س", dial: "966", re: /^5\d{8}$/, ph: "5XXXXXXXX", bbox: [16.0, 32.5, 34.4, 55.8] },
  { cc: "AE", flag: "🇦🇪", name: "الإمارات", cur: "د.إ", dial: "971", re: /^5\d{8}$/, ph: "5XXXXXXXX", bbox: [22.4, 26.2, 51.4, 56.5] },
  { cc: "KW", flag: "🇰🇼", name: "الكويت", cur: "د.ك", dial: "965", re: /^[569]\d{7}$/, ph: "XXXXXXXX", bbox: [28.4, 30.2, 46.4, 48.6] },
  { cc: "QA", flag: "🇶🇦", name: "قطر", cur: "ر.ق", dial: "974", re: /^[3567]\d{7}$/, ph: "XXXXXXXX", bbox: [24.4, 26.3, 50.6, 51.7] },
  { cc: "BH", flag: "🇧🇭", name: "البحرين", cur: "د.ب", dial: "973", re: /^[36]\d{7}$/, ph: "XXXXXXXX", bbox: [25.5, 26.4, 50.3, 50.9] },
  { cc: "OM", flag: "🇴🇲", name: "عُمان", cur: "ر.ع", dial: "968", re: /^[79]\d{7}$/, ph: "XXXXXXXX", bbox: [16.5, 26.5, 51.8, 60.0] },
  { cc: "JO", flag: "🇯🇴", name: "الأردن", cur: "د.أ", dial: "962", re: /^7\d{8}$/, ph: "7XXXXXXXX", bbox: [29.1, 33.5, 34.8, 39.4] },
  { cc: "IQ", flag: "🇮🇶", name: "العراق", cur: "د.ع", dial: "964", re: /^7\d{9}$/, ph: "7XXXXXXXXX", bbox: [28.9, 37.5, 38.7, 48.9] },
];
const byCc = (cc) => COUNTRIES.find((c) => c.cc === cc);
const countryOfPhone = (phone) => {
  const c = COUNTRIES.find((x) => String(phone || "").startsWith("+" + x.dial));
  return c ? c.cc : COUNTRIES[0].cc;
};
function inCountry(cc, lat, lng) {
  const c = byCc(cc);
  if (!c) return false;
  const [la0, la1, ln0, ln1] = c.bbox;
  return Number.isFinite(lat) && Number.isFinite(lng) && lat >= la0 && lat <= la1 && lng >= ln0 && lng <= ln1;
}
// يحوّل مدخل السعر إلى رقم (يقبل الأرقام العربية والفاصلة العربية) أو null للفراغ أو NaN لو غير صالح
function parseMoney(v) {
  if (v === undefined || v === null || String(v).trim() === "") return null;
  let s = String(v).trim()
    .replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)))
    .replace(/[٬\s]/g, "")
    .replace(/٫/g, ".");
  // فاصلة آلاف مثل 1,500 أو 1,250,000 تُحذف، وغير ذلك تُعتبر فاصلة عشرية (12,5)
  s = /^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s) ? s.replace(/,/g, "") : s.replace(/,/g, ".");
  if (!/^\d{1,9}(\.\d{1,3})?$/.test(s)) return NaN;
  return Number(s);
}

// يرجع E.164 مثل +966512345678 أو null
function parsePhone(input, defaultCc) {
  const raw = String(input || "").trim();
  let d = raw.replace(/[^\d]/g, "");
  if (!d) return null;
  const intl = raw.startsWith("+") || d.startsWith("00");
  if (d.startsWith("00")) d = d.slice(2);
  if (intl) {
    // رقم دولي: نكتشف الدولة من الرمز
    const c = COUNTRIES.find((x) => d.startsWith(x.dial));
    if (!c) return null;
    const nat = d.slice(c.dial.length).replace(/^0+/, "");
    return c.re.test(nat) ? "+" + c.dial + nat : null;
  }
  const c = byCc(defaultCc) || COUNTRIES[0];
  let nat = d.replace(/^0+/, "");
  if (!c.re.test(nat) && nat.startsWith(c.dial)) nat = nat.slice(c.dial.length).replace(/^0+/, "");
  return c.re.test(nat) ? "+" + c.dial + nat : null;
}

/* ================= أسعار ومدد العروض ================= */
// 1-6 أيام: 0.50 لكل يوم بحد أقصى 2.75، أسبوع 2.75، أسبوعين 4.00، شهر 5.30
const PRICES = { 1: 0.5, 2: 1, 3: 1.5, 4: 2, 5: 2.5, 6: 2.75, 7: 2.75, 14: 4, 30: 5.3 };
const DURATIONS = Object.keys(PRICES).map(Number);
function priceFor(days) {
  return Object.prototype.hasOwnProperty.call(PRICES, days) ? PRICES[days] : null;
}

/* ================= أدوات عامة ================= */
const ah = (fn) => (req, res, next) => fn(req, res, next).catch(next);
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;
const normEmail = (e) => String(e || "").trim().toLowerCase();
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const maskEmail = (e) => {
  const [u, d] = String(e).split("@");
  return (u.length <= 2 ? u[0] + "*" : u.slice(0, 2) + "***") + "@" + d;
};

// المشرف يُحدَّد بالإيميل فقط (الإيميل موثّق برمز التحقق، أما الجوال فغير موثّق)
const ADMIN_EMAIL = normEmail(env.ADMIN_EMAIL);
function isAdmin(u) {
  return !DEV_OTP && !!ADMIN_EMAIL && !!u.email && u.email.toLowerCase() === ADMIN_EMAIL;
}
const USER_COLS = "id, name, email, phone, allow_calls, allow_wa";
function publicUser(u) {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    phone: u.phone,
    cc: countryOfPhone(u.phone),
    allow_calls: u.allow_calls !== false,
    allow_wa: u.allow_wa !== false,
    admin: isAdmin(u),
  };
}
if (DEV_OTP) console.warn("تحذير: OTP_DEV_MODE مفعّل (الرمز دائماً 123456). لا تستخدمه في الإنتاج.");
if (!ADMIN_EMAIL) console.warn("تنبيه: ADMIN_EMAIL غير مضبوط، لن يوجد مشرف.");

/* ================= قاعدة البيانات ================= */
const isLocalDb = /localhost|127\.0\.0\.1/.test(env.DATABASE_URL);
const pool = new Pool({
  connectionString: env.DATABASE_URL,
  ssl: isLocalDb ? false : { rejectUnauthorized: false },
});

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      verified BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS allow_calls BOOLEAN NOT NULL DEFAULT true;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS allow_wa BOOLEAN NOT NULL DEFAULT true;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS consent_at TIMESTAMPTZ;
    CREATE UNIQUE INDEX IF NOT EXISTS users_email_uq ON users (lower(email)) WHERE email IS NOT NULL;

    CREATE TABLE IF NOT EXISTS offers (
      id SERIAL PRIMARY KEY,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      cat TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      slots INT NOT NULL DEFAULT 1,
      unlimited BOOLEAN NOT NULL DEFAULT false,
      contact_phone TEXT NOT NULL,
      lat REAL,
      lng REAL,
      payment_status TEXT NOT NULL DEFAULT 'demo',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL
    );
    ALTER TABLE offers ADD COLUMN IF NOT EXISTS place_lat DOUBLE PRECISION;
    ALTER TABLE offers ADD COLUMN IF NOT EXISTS place_lng DOUBLE PRECISION;
    ALTER TABLE offers ADD COLUMN IF NOT EXISTS place_label TEXT;
    ALTER TABLE offers ADD COLUMN IF NOT EXISTS hide_exact BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE offers ADD COLUMN IF NOT EXISTS contact_call BOOLEAN NOT NULL DEFAULT true;
    ALTER TABLE offers ADD COLUMN IF NOT EXISTS contact_wa BOOLEAN NOT NULL DEFAULT true;
    ALTER TABLE offers ADD COLUMN IF NOT EXISTS contact_chat BOOLEAN NOT NULL DEFAULT true;
    ALTER TABLE offers ADD COLUMN IF NOT EXISTS duration_days INT NOT NULL DEFAULT 30;
    ALTER TABLE offers ADD COLUMN IF NOT EXISTS price NUMERIC(6,2) NOT NULL DEFAULT 0;
    ALTER TABLE offers ADD COLUMN IF NOT EXISTS country TEXT NOT NULL DEFAULT 'SA';
    ALTER TABLE offers ADD COLUMN IF NOT EXISTS price_base NUMERIC(14,3);
    ALTER TABLE offers ADD COLUMN IF NOT EXISTS price_split NUMERIC(14,3);

    CREATE TABLE IF NOT EXISTS offer_images (
      id SERIAL PRIMARY KEY,
      offer_id INT NOT NULL REFERENCES offers(id) ON DELETE CASCADE,
      mime TEXT NOT NULL,
      data BYTEA NOT NULL,
      position INT NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS offers_expires_idx ON offers(expires_at);
    CREATE INDEX IF NOT EXISTS images_offer_idx ON offer_images(offer_id);

    CREATE TABLE IF NOT EXISTS otp_codes (
      id SERIAL PRIMARY KEY,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      purpose TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      attempts INT NOT NULL DEFAULT 0,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS otp_user_idx ON otp_codes(user_id, created_at);

    CREATE TABLE IF NOT EXISTS chat_threads (
      id SERIAL PRIMARY KEY,
      offer_id INT NOT NULL REFERENCES offers(id) ON DELETE CASCADE,
      guest_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_message_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (offer_id, guest_id)
    );
    CREATE TABLE IF NOT EXISTS chat_messages (
      id SERIAL PRIMARY KEY,
      thread_id INT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
      sender_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      read_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS chat_msg_thread_idx ON chat_messages(thread_id, id);

    CREATE TABLE IF NOT EXISTS reports (
      id SERIAL PRIMARY KEY,
      offer_id INT NOT NULL REFERENCES offers(id) ON DELETE CASCADE,
      reporter_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reason TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (offer_id, reporter_id)
    );
  `);
}

/* ================= إرسال الإيميل (عبر HTTPS لأن SMTP محجوب في Render المجاني) ================= */
async function sendMail(to, subject, html, text) {
  if (DEV_OTP) {
    console.log(`[DEV MAIL] to=${to} subject=${subject}`);
    return true;
  }
  const provider = String(env.MAIL_PROVIDER || "").toLowerCase();
  const from = env.MAIL_FROM;
  const fromName = env.MAIL_FROM_NAME || "زمل";
  if (!provider || (provider !== "gas" && !from)) {
    console.error("إعدادات الإيميل ناقصة: MAIL_PROVIDER (و MAIL_FROM لغير gas)");
    return false;
  }
  try {
    // جسر Google Apps Script: يرسل من حساب Gmail نفسه (أضمن وصولاً من أي خدمة وسيطة)
    if (provider === "gas") {
      if (!env.GAS_URL || !env.GAS_SECRET) {
        console.error("إعدادات الجسر ناقصة: GAS_URL و GAS_SECRET");
        return false;
      }
      const r = await fetch(env.GAS_URL, {
        method: "POST",
        headers: { "content-type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ secret: env.GAS_SECRET, to, subject, html, text, name: fromName }),
        redirect: "follow",
        signal: AbortSignal.timeout(15000),
      });
      const body = (await r.text().catch(() => "")).trim();
      if (!r.ok || body !== "ok") console.error("GAS mail error:", r.status, body.slice(0, 200));
      return r.ok && body === "ok";
    }
    if (provider === "brevo") {
      const r = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: { "api-key": env.BREVO_API_KEY || "", "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ sender: { name: fromName, email: from }, to: [{ email: to }], subject, htmlContent: html, textContent: text }),
        signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) console.error("Brevo error:", r.status, await r.text().catch(() => ""));
      return r.ok;
    }
    if (provider === "resend") {
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: "Bearer " + (env.RESEND_API_KEY || ""), "content-type": "application/json" },
        body: JSON.stringify({ from: `${fromName} <${from}>`, to: [to], subject, html, text }),
        signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) console.error("Resend error:", r.status, await r.text().catch(() => ""));
      return r.ok;
    }
    if (provider === "smtp") {
      const nodemailer = require("nodemailer"); // يعمل محلياً أو على خطة Render مدفوعة فقط
      const port = parseInt(env.SMTP_PORT || "465", 10);
      const tr = nodemailer.createTransport({
        host: env.SMTP_HOST || "smtp.gmail.com",
        port,
        secure: port === 465,
        auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
        connectionTimeout: 10000,
        socketTimeout: 10000,
      });
      await tr.sendMail({ from: `"${fromName}" <${from}>`, to, subject, html, text });
      return true;
    }
    console.error("MAIL_PROVIDER غير معروف:", provider);
    return false;
  } catch (e) {
    console.error("Mail send failed:", e.message);
    return false;
  }
}

function otpMail(code) {
  const html = `<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;font-size:16px;color:#0f172a">
    <p>مرحباً بك في <b>زمل</b>،</p>
    <p>رمز التحقق الخاص بك:</p>
    <p style="font-size:32px;letter-spacing:8px;font-weight:bold;direction:ltr">${esc(code)}</p>
    <p>صالح لمدة دقيقتين. إذا لم تطلبه فتجاهل هذه الرسالة ولا تشاركه مع أحد.</p></div>`;
  return { subject: "رمز التحقق من زمل", html, text: `رمز التحقق من زمل: ${code} (صالح دقيقتين)` };
}

/* ================= رموز التحقق (OTP) ================= */
const OTP_TTL_SEC = 120;
const OTP_COOLDOWN_SEC = 120; // لا يُطلب رمز جديد إلا بعد انتهاء صلاحية الرمز الحالي (دقيقتان)
const OTP_MAX_ATTEMPTS = 5;
const OTP_MAX_PER_HOUR = 5;
const hashCode = (code) => crypto.createHmac("sha256", JWT_SECRET).update(String(code)).digest("hex");

// حد لكل إيميل (6 رسائل بالساعة) لمنع إغراق صندوق أحد برسائل الرمز
const mailHits = new Map();
function mailThrottled(email) {
  const k = String(email).toLowerCase();
  const now = Date.now();
  const arr = (mailHits.get(k) || []).filter((t) => now - t < 3600 * 1000);
  const blocked = arr.length >= 6;
  if (!blocked) arr.push(now);
  mailHits.set(k, arr);
  if (mailHits.size > 5000) mailHits.clear();
  return blocked;
}

async function issueOtp(user, purpose) {
  if (mailThrottled(user.email)) {
    return { ok: false, status: 429, wait: 600, error: "تجاوزت عدد الرسائل المسموح لهذا الإيميل، حاول بعد ساعة" };
  }
  const { rows: last } = await pool.query(
    "SELECT EXTRACT(EPOCH FROM (now() - created_at))::int AS age FROM otp_codes WHERE user_id=$1 ORDER BY id DESC LIMIT 1",
    [user.id]
  );
  if (last[0] && last[0].age < OTP_COOLDOWN_SEC) {
    return { ok: false, status: 429, wait: OTP_COOLDOWN_SEC - last[0].age, error: "انتظر قبل طلب رمز جديد" };
  }
  const { rows: cnt } = await pool.query(
    "SELECT count(*)::int AS n FROM otp_codes WHERE user_id=$1 AND created_at > now() - interval '1 hour'",
    [user.id]
  );
  if (cnt[0].n >= OTP_MAX_PER_HOUR) {
    return { ok: false, status: 429, wait: 600, error: "تجاوزت عدد الطلبات المسموح، حاول بعد ساعة" };
  }
  const code = DEV_OTP ? "123456" : String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  await pool.query("DELETE FROM otp_codes WHERE user_id=$1", [user.id]);
  const { rows } = await pool.query(
    "INSERT INTO otp_codes (user_id, purpose, code_hash, expires_at) VALUES ($1,$2,$3, now() + ($4 || ' seconds')::interval) RETURNING id",
    [user.id, purpose, hashCode(code), String(OTP_TTL_SEC)]
  );
  const m = otpMail(code);
  const sent = await sendMail(user.email, m.subject, m.html, m.text);
  if (!sent) {
    await pool.query("DELETE FROM otp_codes WHERE id=$1", [rows[0].id]);
    return { ok: false, status: 502, error: "تعذر إرسال رمز التحقق إلى الإيميل، حاول لاحقاً" };
  }
  return { ok: true, email: maskEmail(user.email) };
}

// يرجع true عند النجاح، وإلا {error}
async function checkOtp(userId, purpose, code) {
  const { rows } = await pool.query(
    "SELECT id, code_hash, attempts, purpose, (expires_at > now()) AS alive FROM otp_codes WHERE user_id=$1 ORDER BY id DESC LIMIT 1",
    [userId]
  );
  const r = rows[0];
  if (!r || !r.alive || r.purpose !== purpose) return { error: "انتهت صلاحية الرمز، اطلب رمزاً جديداً" };
  if (r.attempts >= OTP_MAX_ATTEMPTS) return { error: "تجاوزت عدد المحاولات، اطلب رمزاً جديداً" };
  const a = Buffer.from(r.code_hash, "hex");
  const b = Buffer.from(hashCode(code), "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    await pool.query("UPDATE otp_codes SET attempts = attempts + 1 WHERE id=$1", [r.id]);
    return { error: "رمز التحقق غير صحيح" };
  }
  await pool.query("DELETE FROM otp_codes WHERE user_id=$1", [userId]);
  return true;
}

/* ================= التطبيق ================= */
const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");

app.get("/healthz", (_req, res) => res.type("text").send("ok"));

const CDN = "https://cdnjs.cloudflare.com";
app.use(
  helmet({
    // خرائط OpenStreetMap ترفض الطلبات بدون Referer، فلا نستخدم no-referrer
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", CDN],
        styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", CDN],
        fontSrc: ["https://fonts.gstatic.com"],
        imgSrc: ["'self'", "data:", "blob:", "https://tile.openstreetmap.org", "https://*.tile.openstreetmap.org", CDN],
        connectSrc: ["'self'", "https://nominatim.openstreetmap.org"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
      },
    },
  })
);
app.use(cookieParser());
app.use(express.json({ limit: "20kb" }));
app.use(express.static(path.join(__dirname, "public"), { maxAge: "5m", extensions: ["html"] }));

app.use(
  "/api",
  rateLimit({ windowMs: 60 * 1000, limit: 300, standardHeaders: true, legacyHeaders: false, message: { error: "طلبات كثيرة، تمهل قليلاً" } })
);

// تحميل المستخدم من الجلسة
app.use("/api", async (req, _res, next) => {
  try {
    const t = req.cookies.zamel_session;
    if (t) {
      const p = jwt.verify(t, JWT_SECRET);
      if (p.t === "session") {
        const { rows } = await pool.query(
          `SELECT ${USER_COLS} FROM users WHERE id=$1 AND verified=true`,
          [p.uid]
        );
        if (rows[0]) req.user = publicUser(rows[0]);
      }
    }
  } catch (_) { /* زائر */ }
  next();
});

const requireAuth = (req, res, next) => (req.user ? next() : res.status(401).json({ error: "سجّل دخولك أولاً" }));
const requireAdmin = (req, res, next) => (req.user && req.user.admin ? next() : res.status(403).json({ error: "غير مسموح" }));

const mkLimiter = (windowMs, limit, msg) =>
  rateLimit({ windowMs, limit, standardHeaders: true, legacyHeaders: false, message: { error: msg } });
const authLimiter = mkLimiter(15 * 60 * 1000, 30, "محاولات كثيرة، حاول بعد قليل");
const chatLimiter = mkLimiter(60 * 1000, 30, "رسائل كثيرة، تمهل قليلاً");
const offerLimiter = mkLimiter(60 * 60 * 1000, 15, "عدد كبير من العروض، حاول لاحقاً");
const reportLimiter = mkLimiter(60 * 60 * 1000, 20, "بلاغات كثيرة، حاول لاحقاً");

function setSession(req, res, uid) {
  const token = jwt.sign({ t: "session", uid }, JWT_SECRET, { expiresIn: "7d" });
  res.cookie("zamel_session", token, { httpOnly: true, sameSite: "lax", secure: req.secure, maxAge: 7 * 24 * 60 * 60 * 1000 });
}
const makeChallenge = (uid, purpose) => jwt.sign({ t: "challenge", uid, p: purpose }, JWT_SECRET, { expiresIn: "10m" });
function readChallenge(token) {
  try {
    const ch = jwt.verify(String(token || ""), JWT_SECRET);
    return ch.t === "challenge" ? ch : null;
  } catch { return null; }
}
const DUMMY_HASH = bcrypt.hashSync("zamel-dummy-password", 11);

/* ---------- إعدادات عامة للواجهة ---------- */
app.get("/api/config", (_req, res) => {
  res.json({
    countries: COUNTRIES.map(({ cc, flag, name, cur, dial, ph, bbox }) => ({ cc, flag, name, cur, dial, ph, bbox })),
    prices: PRICES,
    durations: DURATIONS,
    otp_ttl: OTP_TTL_SEC,
    otp_cooldown: OTP_COOLDOWN_SEC,
  });
});

/* ================= المصادقة ================= */
app.post("/api/auth/register", authLimiter, ah(async (req, res) => {
  const b = req.body || {};
  const name = String(b.name || "").trim().slice(0, 50);
  const email = normEmail(b.email);
  const phone = parsePhone(b.phone, b.cc);
  const password = String(b.password || "");
  if (name.length < 2) return res.status(400).json({ error: "اكتب اسمك" });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: "الإيميل غير صحيح" });
  if (!phone) return res.status(400).json({ error: "رقم الجوال غير صحيح لهذه الدولة" });
  if (password.length < 8 || password.length > 72) return res.status(400).json({ error: "كلمة المرور من 8 إلى 72 حرفاً" });
  if (b.consent !== true) return res.status(400).json({ error: "يلزم الموافقة على الشروط وسياسة الخصوصية" });

  const hash = await bcrypt.hash(password, 11);
  const client = await pool.connect();
  let uid;
  try {
    await client.query("BEGIN");
    // نحذف الحسابات غير المكتملة (أو القديمة بلا إيميل) التي تتعارض مع الإيميل أو الجوال
    await client.query(
      "DELETE FROM users WHERE (lower(email)=$1 OR phone=$2) AND (verified=false OR email IS NULL)",
      [email, phone]
    );
    const { rows } = await client.query(
      "INSERT INTO users (name, email, phone, password_hash, consent_at) VALUES ($1,$2,$3,$4, now()) RETURNING id",
      [name, email, phone, hash]
    );
    uid = rows[0].id;
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    if (e.code === "23505") return res.status(409).json({ error: "الإيميل أو الجوال مسجل مسبقاً، سجّل دخولك" });
    throw e;
  } finally {
    client.release();
  }
  const r = await issueOtp({ id: uid, email }, "register");
  if (!r.ok) return res.status(r.status).json({ error: r.error, wait: r.wait });
  res.json({ challenge: makeChallenge(uid, "register"), email: r.email, cooldown: OTP_COOLDOWN_SEC });
}));

app.post("/api/auth/login", authLimiter, ah(async (req, res) => {
  const b = req.body || {};
  const idf = String(b.id || "").trim();
  const password = String(b.password || "");
  let where, val;
  if (idf.includes("@")) { where = "lower(email)=$1"; val = normEmail(idf); }
  else {
    val = parsePhone(idf, b.cc);
    where = "phone=$1";
    if (!val) return res.status(400).json({ error: "اكتب إيميلك أو رقم جوال صحيح" });
  }
  const { rows } = await pool.query(
    `SELECT id, email, password_hash FROM users WHERE ${where} AND verified=true AND email IS NOT NULL`,
    [val]
  );
  const u = rows[0];
  const ok = await bcrypt.compare(password, u ? u.password_hash : DUMMY_HASH);
  if (!u || !ok) return res.status(401).json({ error: "بيانات الدخول غير صحيحة" });
  const r = await issueOtp(u, "login");
  if (!r.ok) return res.status(r.status).json({ error: r.error, wait: r.wait });
  res.json({ challenge: makeChallenge(u.id, "login"), email: r.email, cooldown: OTP_COOLDOWN_SEC });
}));

app.post("/api/auth/resend", authLimiter, ah(async (req, res) => {
  const ch = readChallenge(req.body && req.body.challenge);
  if (!ch) return res.status(400).json({ error: "انتهت الجلسة، ابدأ من جديد" });
  const { rows } = await pool.query("SELECT id, email FROM users WHERE id=$1 AND email IS NOT NULL", [ch.uid]);
  if (!rows[0]) return res.status(400).json({ error: "طلب غير صالح" });
  const r = await issueOtp(rows[0], ch.p);
  if (!r.ok) return res.status(r.status).json({ error: r.error, wait: r.wait });
  res.json({ ok: true, email: r.email, cooldown: OTP_COOLDOWN_SEC });
}));

app.post("/api/auth/verify", authLimiter, ah(async (req, res) => {
  const ch = readChallenge(req.body && req.body.challenge);
  if (!ch || !["login", "register"].includes(ch.p)) return res.status(400).json({ error: "انتهت الجلسة، ابدأ من جديد" });
  const code = String(req.body.code || "").replace(/\D/g, "");
  if (code.length !== 6) return res.status(400).json({ error: "اكتب الرمز المكوّن من 6 أرقام" });
  const { rows } = await pool.query(`SELECT ${USER_COLS} FROM users WHERE id=$1`, [ch.uid]);
  const u = rows[0];
  if (!u) return res.status(400).json({ error: "طلب غير صالح" });
  const c = await checkOtp(u.id, ch.p, code);
  if (c !== true) return res.status(401).json({ error: c.error });
  if (ch.p === "register") await pool.query("UPDATE users SET verified=true WHERE id=$1", [u.id]);
  setSession(req, res, u.id);
  res.json({ user: publicUser(u) });
}));

// نسيت كلمة المرور
app.post("/api/auth/forgot", authLimiter, ah(async (req, res) => {
  const email = normEmail(req.body && req.body.email);
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: "الإيميل غير صحيح" });
  const { rows } = await pool.query("SELECT id, email FROM users WHERE lower(email)=$1 AND verified=true", [email]);
  if (rows[0]) {
    const r = await issueOtp(rows[0], "reset");
    if (!r.ok && r.status === 429) return res.status(429).json({ error: r.error, wait: r.wait });
    // عند فشل الإرسال لا نكشف شيئاً للمستخدم
  }
  // ردّ موحّد سواء وُجد الحساب أم لا (لمنع كشف الإيميلات)
  const uid = rows[0] ? rows[0].id : 0;
  res.json({ challenge: makeChallenge(uid, "reset"), email: maskEmail(email), cooldown: OTP_COOLDOWN_SEC });
}));

app.post("/api/auth/reset", authLimiter, ah(async (req, res) => {
  const ch = readChallenge(req.body && req.body.challenge);
  if (!ch || ch.p !== "reset") return res.status(400).json({ error: "انتهت الجلسة، ابدأ من جديد" });
  const code = String(req.body.code || "").replace(/\D/g, "");
  const password = String(req.body.password || "");
  if (code.length !== 6) return res.status(400).json({ error: "اكتب الرمز المكوّن من 6 أرقام" });
  if (password.length < 8 || password.length > 72) return res.status(400).json({ error: "كلمة المرور من 8 إلى 72 حرفاً" });
  const c = ch.uid ? await checkOtp(ch.uid, "reset", code) : { error: "رمز التحقق غير صحيح" };
  if (c !== true) return res.status(401).json({ error: c.error });
  const hash = await bcrypt.hash(password, 11);
  await pool.query("UPDATE users SET password_hash=$1 WHERE id=$2", [hash, ch.uid]);
  const { rows } = await pool.query(`SELECT ${USER_COLS} FROM users WHERE id=$1`, [ch.uid]);
  setSession(req, res, ch.uid);
  res.json({ user: publicUser(rows[0]) });
}));

app.post("/api/auth/resend-reset", authLimiter, ah(async (req, res) => {
  const ch = readChallenge(req.body && req.body.challenge);
  if (!ch || ch.p !== "reset") return res.status(400).json({ error: "انتهت الجلسة، ابدأ من جديد" });
  if (ch.uid) {
    const { rows } = await pool.query("SELECT id, email FROM users WHERE id=$1", [ch.uid]);
    if (rows[0]) {
      const r = await issueOtp(rows[0], "reset");
      if (!r.ok && r.status === 429) return res.status(429).json({ error: r.error, wait: r.wait });
    }
  }
  res.json({ ok: true, cooldown: OTP_COOLDOWN_SEC });
}));

app.post("/api/auth/logout", (_req, res) => {
  res.clearCookie("zamel_session");
  res.json({ ok: true });
});

app.get("/api/me", (req, res) => res.json({ user: req.user || null }));

app.patch("/api/me", requireAuth, ah(async (req, res) => {
  const b = req.body || {};
  if (typeof b.allow_calls === "boolean") {
    await pool.query("UPDATE users SET allow_calls=$1 WHERE id=$2", [b.allow_calls, req.user.id]);
  }
  if (typeof b.allow_wa === "boolean") {
    await pool.query("UPDATE users SET allow_wa=$1 WHERE id=$2", [b.allow_wa, req.user.id]);
  }
  if (typeof b.name === "string") {
    const name = b.name.trim().slice(0, 50);
    if (name.length < 2) return res.status(400).json({ error: "الاسم قصير" });
    await pool.query("UPDATE users SET name=$1 WHERE id=$2", [name, req.user.id]);
  }
  const { rows } = await pool.query(`SELECT ${USER_COLS} FROM users WHERE id=$1`, [req.user.id]);
  res.json({ user: publicUser(rows[0]) });
}));

app.post("/api/me/delete", requireAuth, authLimiter, ah(async (req, res) => {
  const { rows } = await pool.query("SELECT password_hash FROM users WHERE id=$1", [req.user.id]);
  const ok = rows[0] && (await bcrypt.compare(String(req.body.password || ""), rows[0].password_hash));
  if (!ok) return res.status(401).json({ error: "كلمة المرور غير صحيحة" });
  await pool.query("DELETE FROM users WHERE id=$1", [req.user.id]);
  res.clearCookie("zamel_session");
  res.json({ ok: true });
}));

/* ================= العروض ================= */
const CATS = ["تشارك سكن", "رياضة وتحديات", "شراكة مشروع"];
const MAX_ACTIVE_PER_USER = 10;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 1.5 * 1024 * 1024, files: 5 },
  fileFilter: (_req, file, cb) => cb(null, /^image\/(jpeg|png|webp)$/.test(file.mimetype)),
});
function uploadImages(req, res, next) {
  upload.array("images", 5)(req, res, (err) => {
    if (err) {
      const msg = err.code === "LIMIT_FILE_SIZE" ? "حجم الصورة أكبر من 1.5 ميجا" : "تعذر رفع الصور (الحد الأقصى 5 صور)";
      return res.status(400).json({ error: msg });
    }
    next();
  });
}
function looksLikeImage(buf, mime) {
  if (mime === "image/jpeg") return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (mime === "image/png") return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (mime === "image/webp") return buf.slice(0, 4).toString() === "RIFF" && buf.slice(8, 12).toString() === "WEBP";
  return false;
}

// عند ربط بوابة دفع حقيقية: أنشئ جلسة دفع ولا تنشر العرض إلا بعد تأكيد الدفع من السيرفر.
async function processPayment(/* user, amount */) {
  return { ok: true, status: "demo" };
}

const round2 = (n) => Math.round(n * 100) / 100;

const OFFER_SELECT = `
  SELECT o.id, o.cat, o.country, o.price_base, o.price_split, o.title, o.description, o.slots, o.unlimited,
         o.place_lat, o.place_lng, o.place_label, o.hide_exact,
         o.contact_call, o.contact_wa, o.contact_chat,
         o.duration_days, o.price, o.created_at, o.expires_at,
         o.user_id, o.contact_phone, u.name AS author, u.allow_calls, u.allow_wa,
         COALESCE((SELECT json_agg(i.id ORDER BY i.position, i.id)
                   FROM offer_images i WHERE i.offer_id = o.id), '[]'::json) AS images
  FROM offers o JOIN users u ON u.id = o.user_id`;

function shapeOffer(r, user) {
  const mine = !!user && user.id === r.user_id;
  const call = r.contact_call && r.allow_calls;
  const wa = r.contact_wa && r.allow_wa;
  const showPhone = !!user && (call || wa);
  const lat = r.hide_exact && r.place_lat != null ? round2(r.place_lat) : r.place_lat;
  const lng = r.hide_exact && r.place_lng != null ? round2(r.place_lng) : r.place_lng;
  return {
    id: r.id, cat: r.cat, country: r.country, title: r.title, description: r.description,
    slots: r.slots, unlimited: r.unlimited,
    price_base: r.price_base === null ? null : Number(r.price_base),
    price_split: r.price_split === null ? null : Number(r.price_split),
    place_lat: lat, place_lng: lng, place_label: r.place_label, hide_exact: r.hide_exact,
    can_call: call, can_wa: wa, can_chat: r.contact_chat,
    contact_phone: showPhone ? r.contact_phone : null,
    duration_days: r.duration_days, fee: Number(r.price),
    created_at: r.created_at, expires_at: r.expires_at,
    author: r.author, images: r.images, mine,
  };
}

app.get("/api/offers", ah(async (req, res) => {
  const { rows } = await pool.query(
    `${OFFER_SELECT}
     WHERE o.expires_at > now() AND o.place_lat IS NOT NULL
     ORDER BY o.created_at DESC LIMIT 200`
  );
  res.json({ offers: rows.map((r) => shapeOffer(r, req.user)) });
}));

app.get("/api/my/offers", requireAuth, ah(async (req, res) => {
  const { rows } = await pool.query(
    `${OFFER_SELECT} WHERE o.user_id=$1 ORDER BY o.created_at DESC LIMIT 100`,
    [req.user.id]
  );
  res.json({
    offers: rows.map((r) => ({
      ...shapeOffer(r, req.user),
      expired: new Date(r.expires_at) <= new Date(),
      contact_call: r.contact_call, contact_wa: r.contact_wa, contact_chat: r.contact_chat,
    })),
  });
}));

app.get("/api/images/:id", ah(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.sendStatus(404);
  const { rows } = await pool.query("SELECT mime, data FROM offer_images WHERE id=$1", [id]);
  if (!rows[0]) return res.sendStatus(404);
  res.set({ "Content-Type": rows[0].mime, "Cache-Control": "public, max-age=86400, immutable" });
  res.send(rows[0].data);
}));

const bool = (v) => v === true || v === "true";

app.post("/api/offers", requireAuth, offerLimiter, uploadImages, ah(async (req, res) => {
  const b = req.body || {};
  const cat = String(b.cat || "");
  const title = String(b.title || "").trim();
  const description = String(b.description || "").trim();
  const unlimited = bool(b.unlimited);
  let slots = unlimited ? 0 : parseInt(b.slots, 10);
  if (!unlimited) slots = Math.min(50, Math.max(1, Number.isNaN(slots) ? 1 : slots));
  const days = parseInt(b.days, 10);
  const price = priceFor(days);
  const call = bool(b.contact_call), wa = bool(b.contact_wa), chat = bool(b.contact_chat);
  const placeLat = parseFloat(b.place_lat), placeLng = parseFloat(b.place_lng);
  const country = String(b.country || "");
  const priceBase = parseMoney(b.price_base), priceSplit = parseMoney(b.price_split);
  const placeLabel = String(b.place_label || "").trim();
  const hideExact = bool(b.hide_exact);
  const files = req.files || [];

  if (!CATS.includes(cat)) return res.status(400).json({ error: "القسم غير صحيح" });
  if (title.length < 3 || title.length > 100) return res.status(400).json({ error: "العنوان من 3 إلى 100 حرف" });
  if (description.length < 5 || description.length > 600) return res.status(400).json({ error: "التفاصيل من 5 إلى 600 حرف" });
  if (price === null) return res.status(400).json({ error: "مدة العرض غير صحيحة" });
  if (!call && !wa && !chat) return res.status(400).json({ error: "اختر وسيلة تواصل واحدة على الأقل" });
  if (!byCc(country)) return res.status(400).json({ error: "اختر الدولة التي فيها العرض" });
  if (Number.isNaN(priceBase) || Number.isNaN(priceSplit)) return res.status(400).json({ error: "السعر غير صحيح (أرقام فقط)" });
  if (priceBase !== null && priceSplit !== null && priceSplit > priceBase) {
    return res.status(400).json({ error: "السعر بعد التقاسم لا يمكن أن يكون أكبر من السعر الأساسي" });
  }
  if (!Number.isFinite(placeLat) || !Number.isFinite(placeLng)) {
    return res.status(400).json({ error: "حدّد موقع المكان على الخريطة قبل النشر" });
  }
  if (!inCountry(country, placeLat, placeLng)) return res.status(400).json({ error: "الموقع المحدد خارج الدولة المختارة" });
  if (placeLabel.length < 2 || placeLabel.length > 80) return res.status(400).json({ error: "اكتب اسم الحي أو المدينة (2 إلى 80 حرفاً)" });
  if (files.length < 1) return res.status(400).json({ error: "أضف صورة واحدة على الأقل (حتى 5 صور)" });
  if (!files.every((f) => looksLikeImage(f.buffer, f.mimetype))) return res.status(400).json({ error: "إحدى الصور غير صالحة" });

  const { rows: cnt } = await pool.query(
    "SELECT count(*)::int AS n FROM offers WHERE user_id=$1 AND expires_at > now()", [req.user.id]
  );
  if (cnt[0].n >= MAX_ACTIVE_PER_USER) return res.status(429).json({ error: `الحد الأقصى ${MAX_ACTIVE_PER_USER} عروض فعّالة` });

  const { rows: ph } = await pool.query("SELECT phone FROM users WHERE id=$1", [req.user.id]);
  const pay = await processPayment(req.user, price);
  if (!pay.ok) return res.status(402).json({ error: "لم تتم عملية الدفع" });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `INSERT INTO offers (user_id, cat, title, description, slots, unlimited, contact_phone,
         place_lat, place_lng, place_label, hide_exact, contact_call, contact_wa, contact_chat,
         duration_days, price, payment_status, expires_at, country, price_base, price_split)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17, now() + ($18 || ' days')::interval, $19, $20, $21)
       RETURNING id`,
      [req.user.id, cat, title, description, slots, unlimited, ph[0].phone,
        placeLat, placeLng, placeLabel, hideExact, call, wa, chat, days, price, pay.status, String(days),
        country, priceBase, priceSplit]
    );
    for (let i = 0; i < files.length; i++) {
      await client.query("INSERT INTO offer_images (offer_id, mime, data, position) VALUES ($1,$2,$3,$4)",
        [rows[0].id, files[i].mimetype, files[i].buffer, i]);
    }
    await client.query("COMMIT");
    res.status(201).json({ id: rows[0].id, fee: price });
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}));

app.patch("/api/offers/:id", requireAuth, ah(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "طلب غير صالح" });
  const b = req.body || {};
  const title = String(b.title || "").trim();
  const description = String(b.description || "").trim();
  const unlimited = bool(b.unlimited);
  let slots = unlimited ? 0 : parseInt(b.slots, 10);
  if (!unlimited) slots = Math.min(50, Math.max(1, Number.isNaN(slots) ? 1 : slots));
  const call = bool(b.contact_call), wa = bool(b.contact_wa), chat = bool(b.contact_chat);
  const priceBase = parseMoney(b.price_base), priceSplit = parseMoney(b.price_split);
  if (Number.isNaN(priceBase) || Number.isNaN(priceSplit)) return res.status(400).json({ error: "السعر غير صحيح (أرقام فقط)" });
  if (priceBase !== null && priceSplit !== null && priceSplit > priceBase) {
    return res.status(400).json({ error: "السعر بعد التقاسم لا يمكن أن يكون أكبر من السعر الأساسي" });
  }
  if (title.length < 3 || title.length > 100) return res.status(400).json({ error: "العنوان من 3 إلى 100 حرف" });
  if (description.length < 5 || description.length > 600) return res.status(400).json({ error: "التفاصيل من 5 إلى 600 حرف" });
  if (!call && !wa && !chat) return res.status(400).json({ error: "اختر وسيلة تواصل واحدة على الأقل" });
  const { rowCount } = await pool.query(
    `UPDATE offers SET title=$1, description=$2, slots=$3, unlimited=$4, contact_call=$5, contact_wa=$6, contact_chat=$7,
       price_base=$8, price_split=$9
     WHERE id=$10 AND user_id=$11`,
    [title, description, slots, unlimited, call, wa, chat, priceBase, priceSplit, id, req.user.id]
  );
  if (!rowCount) return res.status(404).json({ error: "العرض غير موجود" });
  res.json({ ok: true });
}));

app.post("/api/offers/:id/renew", requireAuth, ah(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const days = parseInt(req.body && req.body.days, 10);
  const price = priceFor(days);
  if (!Number.isInteger(id) || price === null) return res.status(400).json({ error: "طلب غير صالح" });
  const pay = await processPayment(req.user, price);
  if (!pay.ok) return res.status(402).json({ error: "لم تتم عملية الدفع" });
  const { rowCount } = await pool.query(
    `UPDATE offers SET expires_at = GREATEST(expires_at, now()) + ($1 || ' days')::interval,
       duration_days=$2, price=$3, payment_status=$4
     WHERE id=$5 AND user_id=$6`,
    [String(days), days, price, pay.status, id, req.user.id]
  );
  if (!rowCount) return res.status(404).json({ error: "العرض غير موجود" });
  res.json({ ok: true, fee: price });
}));

app.delete("/api/offers/:id", requireAuth, ah(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "طلب غير صالح" });
  const { rowCount } = await pool.query(
    "DELETE FROM offers WHERE id=$1 AND ($2::boolean OR user_id=$3)", [id, req.user.admin, req.user.id]
  );
  if (!rowCount) return res.status(404).json({ error: "العرض غير موجود أو لا تملك صلاحية حذفه" });
  res.json({ ok: true });
}));

app.post("/api/offers/:id/report", requireAuth, reportLimiter, ah(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const reason = String((req.body && req.body.reason) || "").trim();
  if (!Number.isInteger(id)) return res.status(400).json({ error: "طلب غير صالح" });
  if (reason.length < 3 || reason.length > 300) return res.status(400).json({ error: "اكتب سبب البلاغ (3 إلى 300 حرف)" });
  const { rows } = await pool.query("SELECT user_id FROM offers WHERE id=$1", [id]);
  if (!rows[0]) return res.status(404).json({ error: "العرض غير موجود" });
  if (rows[0].user_id === req.user.id) return res.status(400).json({ error: "لا يمكنك الإبلاغ عن عرضك" });
  await pool.query(
    "INSERT INTO reports (offer_id, reporter_id, reason) VALUES ($1,$2,$3) ON CONFLICT (offer_id, reporter_id) DO UPDATE SET reason=EXCLUDED.reason",
    [id, req.user.id, reason]
  );
  res.json({ ok: true });
}));

/* ================= الدردشة ================= */
async function threadFor(threadId, userId) {
  const { rows } = await pool.query(
    `SELECT t.id, t.guest_id, o.user_id AS owner_id, o.title
     FROM chat_threads t JOIN offers o ON o.id=t.offer_id
     WHERE t.id=$1 AND (t.guest_id=$2 OR o.user_id=$2)`,
    [threadId, userId]
  );
  return rows[0] || null;
}

app.post("/api/chat/start", requireAuth, ah(async (req, res) => {
  const offerId = parseInt(req.body && req.body.offer_id, 10);
  if (!Number.isInteger(offerId)) return res.status(400).json({ error: "طلب غير صالح" });
  const { rows } = await pool.query(
    "SELECT user_id, contact_chat FROM offers WHERE id=$1 AND expires_at > now()", [offerId]
  );
  const o = rows[0];
  if (!o) return res.status(404).json({ error: "العرض غير موجود" });
  if (!o.contact_chat) return res.status(400).json({ error: "صاحب العرض لم يفعّل الدردشة" });
  if (o.user_id === req.user.id) return res.status(400).json({ error: "هذا عرضك" });
  const t = await pool.query(
    `INSERT INTO chat_threads (offer_id, guest_id) VALUES ($1,$2)
     ON CONFLICT (offer_id, guest_id) DO UPDATE SET offer_id=EXCLUDED.offer_id RETURNING id`,
    [offerId, req.user.id]
  );
  res.json({ thread_id: t.rows[0].id });
}));

app.get("/api/chat/threads", requireAuth, ah(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT t.id, t.offer_id, o.title,
            CASE WHEN t.guest_id=$1 THEN ou.name ELSE gu.name END AS other_name,
            (SELECT body FROM chat_messages WHERE thread_id=t.id ORDER BY id DESC LIMIT 1) AS last_body,
            t.last_message_at,
            (SELECT count(*)::int FROM chat_messages m WHERE m.thread_id=t.id AND m.sender_id<>$1 AND m.read_at IS NULL) AS unread
     FROM chat_threads t
     JOIN offers o ON o.id=t.offer_id
     JOIN users ou ON ou.id=o.user_id
     JOIN users gu ON gu.id=t.guest_id
     WHERE (t.guest_id=$1 OR o.user_id=$1)
       AND EXISTS (SELECT 1 FROM chat_messages m WHERE m.thread_id=t.id)
     ORDER BY t.last_message_at DESC LIMIT 100`,
    [req.user.id]
  );
  res.json({ threads: rows });
}));

app.get("/api/chat/unread", requireAuth, ah(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS n FROM chat_messages m
     JOIN chat_threads t ON t.id=m.thread_id JOIN offers o ON o.id=t.offer_id
     WHERE m.read_at IS NULL AND m.sender_id<>$1 AND (t.guest_id=$1 OR o.user_id=$1)`,
    [req.user.id]
  );
  res.json({ unread: rows[0].n });
}));

app.get("/api/chat/threads/:id/messages", requireAuth, ah(async (req, res) => {
  const tid = parseInt(req.params.id, 10);
  const after = parseInt(req.query.after, 10) || 0;
  if (!Number.isInteger(tid)) return res.status(400).json({ error: "طلب غير صالح" });
  const t = await threadFor(tid, req.user.id);
  if (!t) return res.status(404).json({ error: "المحادثة غير موجودة" });
  const { rows } = await pool.query(
    "SELECT id, sender_id, body, created_at FROM chat_messages WHERE thread_id=$1 AND id>$2 ORDER BY id LIMIT 200",
    [tid, after]
  );
  await pool.query(
    "UPDATE chat_messages SET read_at=now() WHERE thread_id=$1 AND sender_id<>$2 AND read_at IS NULL",
    [tid, req.user.id]
  );
  res.json({
    title: t.title,
    messages: rows.map((m) => ({ id: m.id, body: m.body, created_at: m.created_at, mine: m.sender_id === req.user.id })),
  });
}));

app.post("/api/chat/threads/:id/messages", requireAuth, chatLimiter, ah(async (req, res) => {
  const tid = parseInt(req.params.id, 10);
  const body = String((req.body && req.body.body) || "").trim();
  if (!Number.isInteger(tid)) return res.status(400).json({ error: "طلب غير صالح" });
  if (body.length < 1 || body.length > 500) return res.status(400).json({ error: "الرسالة من 1 إلى 500 حرف" });
  const t = await threadFor(tid, req.user.id);
  if (!t) return res.status(404).json({ error: "المحادثة غير موجودة" });
  const recipientId = t.guest_id === req.user.id ? t.owner_id : t.guest_id;
  const { rows: pend } = await pool.query(
    "SELECT count(*)::int AS n FROM chat_messages WHERE thread_id=$1 AND sender_id=$2 AND read_at IS NULL",
    [tid, req.user.id]
  );
  const { rows } = await pool.query(
    "INSERT INTO chat_messages (thread_id, sender_id, body) VALUES ($1,$2,$3) RETURNING id, created_at",
    [tid, req.user.id, body]
  );
  await pool.query("UPDATE chat_threads SET last_message_at=now() WHERE id=$1", [tid]);
  // إشعار بالإيميل عند أول رسالة غير مقروءة فقط (بدون نص الرسالة)
  if (pend[0].n === 0) {
    pool.query("SELECT email FROM users WHERE id=$1", [recipientId]).then(({ rows: r }) => {
      if (!r[0] || !r[0].email) return;
      const html = `<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif">وصلتك رسالة جديدة من <b>${esc(req.user.name)}</b> بخصوص «${esc(t.title)}». ادخل إلى زمل لقراءتها والرد.</div>`;
      return sendMail(r[0].email, "رسالة جديدة في زمل", html, `وصلتك رسالة جديدة من ${req.user.name} في زمل.`);
    }).catch(() => {});
  }
  res.status(201).json({ id: rows[0].id, created_at: rows[0].created_at });
}));

/* ================= المشرف ================= */
app.get("/api/admin/users", requireAuth, requireAdmin, ah(async (_req, res) => {
  const { rows } = await pool.query(
    "SELECT id, name, email, phone, verified, created_at FROM users ORDER BY id DESC LIMIT 500"
  );
  res.json({ users: rows });
}));

app.get("/api/admin/reports", requireAuth, requireAdmin, ah(async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT r.id, r.offer_id, r.reason, r.created_at, o.title, u.name AS reporter
     FROM reports r JOIN offers o ON o.id=r.offer_id JOIN users u ON u.id=r.reporter_id
     ORDER BY r.id DESC LIMIT 200`
  );
  res.json({ reports: rows });
}));

app.delete("/api/admin/reports/:id", requireAuth, requireAdmin, ah(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "طلب غير صالح" });
  await pool.query("DELETE FROM reports WHERE id=$1", [id]);
  res.json({ ok: true });
}));

app.delete("/api/admin/users/:id", requireAuth, requireAdmin, ah(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "طلب غير صالح" });
  if (id === req.user.id) return res.status(400).json({ error: "لا يمكنك حذف حسابك من هنا" });
  await pool.query("DELETE FROM users WHERE id=$1", [id]);
  res.json({ ok: true });
}));

/* ================= أخطاء ================= */
app.use("/api", (_req, res) => res.status(404).json({ error: "غير موجود" }));
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: "خطأ في الخادم، حاول لاحقاً" });
});

/* ================= تشغيل ================= */
if (require.main === module) {
  initDb()
    .then(() => {
      const cleanup = () => {
        pool.query("DELETE FROM offers WHERE expires_at < now() - interval '30 days'").catch(console.error);
        pool.query("DELETE FROM otp_codes WHERE expires_at < now() - interval '1 day'").catch(console.error);
        pool.query("DELETE FROM users WHERE verified=false AND created_at < now() - interval '1 day'").catch(console.error);
      };
      cleanup();
      setInterval(cleanup, 60 * 60 * 1000);
      app.listen(env.PORT || 3000, () => console.log("Zamel is running"));
    })
    .catch((e) => {
      console.error("فشل تجهيز قاعدة البيانات:", e);
      process.exit(1);
    });
}
module.exports = { app, parsePhone, priceFor, PRICES, DURATIONS, COUNTRIES, inCountry, parseMoney, countryOfPhone };
