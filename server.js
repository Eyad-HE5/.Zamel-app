"use strict";
const path = require("path");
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

/* ---------- أدوات ---------- */
// يقبل جوال سعودي بصيغ: 05XXXXXXXX / 5XXXXXXXX / +9665XXXXXXXX
function normalizePhone(input) {
  let d = String(input || "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("966")) d = d.slice(3);
  if (d.startsWith("0")) d = d.slice(1);
  return /^5\d{8}$/.test(d) ? "+966" + d : null;
}

const ADMIN_NORM = normalizePhone(env.ADMIN_PHONE);
if (env.ADMIN_PHONE && !ADMIN_NORM) {
  console.warn("تنبيه: ADMIN_PHONE ليس جوالاً سعودياً صحيحاً (05XXXXXXXX)، لن يوجد مشرف.");
}
if (DEV_OTP) {
  console.warn("تحذير: OTP_DEV_MODE مفعّل (الرمز دائماً 123456). لا تستخدمه في الإنتاج.");
}

// في وضع التجربة لا يُمنح أي أحد صلاحية المشرف
function isAdminPhone(phone) {
  return !DEV_OTP && !!ADMIN_NORM && phone === ADMIN_NORM;
}
function publicUser(u) {
  return { id: u.id, name: u.name, phone: u.phone, admin: isAdminPhone(u.phone) };
}

const ah = (fn) => (req, res, next) => fn(req, res, next).catch(next);

/* ---------- قاعدة البيانات ---------- */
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
    CREATE TABLE IF NOT EXISTS offer_images (
      id SERIAL PRIMARY KEY,
      offer_id INT NOT NULL REFERENCES offers(id) ON DELETE CASCADE,
      mime TEXT NOT NULL,
      data BYTEA NOT NULL,
      position INT NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS offers_expires_idx ON offers(expires_at);
    CREATE INDEX IF NOT EXISTS images_offer_idx ON offer_images(offer_id);
  `);
}

/* ---------- رسائل التحقق (Twilio Verify) ---------- */
async function twilio(endpoint, params) {
  const { TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_VERIFY_SID } = env;
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_VERIFY_SID) {
    console.error("إعدادات Twilio ناقصة");
    return { ok: false, data: {} };
  }
  const res = await fetch(`https://verify.twilio.com/v2/Services/${TWILIO_VERIFY_SID}/${endpoint}`, {
    method: "POST",
    headers: {
      Authorization: "Basic " + Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(params),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) console.error("Twilio error:", res.status, data.message || data);
  return { ok: res.ok, data };
}
async function sendOtp(phone) {
  if (DEV_OTP) return true;
  const r = await twilio("Verifications", { To: phone, Channel: "sms", Locale: "ar" });
  return r.ok;
}
async function checkOtp(phone, code) {
  if (DEV_OTP) return code === "123456";
  const r = await twilio("VerificationCheck", { To: phone, Code: code });
  return r.ok && r.data.status === "approved";
}

/* ---------- التطبيق ---------- */
const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(
  helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
        fontSrc: ["https://fonts.gstatic.com"],
        imgSrc: ["'self'", "data:", "blob:"],
        connectSrc: ["'self'"],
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
app.use(express.static(path.join(__dirname, "public"), { maxAge: "1h" }));

// تحميل المستخدم من الجلسة (لمسارات /api فقط)
app.use("/api", async (req, _res, next) => {
  try {
    const t = req.cookies.zamel_session;
    if (t) {
      const p = jwt.verify(t, JWT_SECRET);
      if (p.t === "session") {
        const { rows } = await pool.query(
          "SELECT id, name, phone FROM users WHERE id = $1 AND verified = true",
          [p.uid]
        );
        if (rows[0]) req.user = publicUser(rows[0]);
      }
    }
  } catch (_) {
    /* جلسة غير صالحة: نكمل كزائر */
  }
  next();
});

const requireAuth = (req, res, next) =>
  req.user ? next() : res.status(401).json({ error: "سجّل دخولك أولاً" });
const requireAdmin = (req, res, next) =>
  req.user && req.user.admin ? next() : res.status(403).json({ error: "غير مسموح" });

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "محاولات كثيرة، حاول بعد قليل" },
});

function setSession(req, res, uid) {
  const token = jwt.sign({ t: "session", uid }, JWT_SECRET, { expiresIn: "7d" });
  res.cookie("zamel_session", token, {
    httpOnly: true,
    sameSite: "lax",
    secure: req.secure,
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });
}
const makeChallenge = (uid, purpose) =>
  jwt.sign({ t: "challenge", uid, p: purpose }, JWT_SECRET, { expiresIn: "10m" });

const DUMMY_HASH = bcrypt.hashSync("zamel-dummy-password", 11);

/* ---------- المصادقة (كلمة مرور + رمز تحقق) ---------- */
app.post("/api/auth/register", authLimiter, ah(async (req, res) => {
  const name = String(req.body.name || "").trim().slice(0, 50);
  const phone = normalizePhone(req.body.phone);
  const password = String(req.body.password || "");
  if (name.length < 2) return res.status(400).json({ error: "اكتب اسمك" });
  if (!phone) return res.status(400).json({ error: "رقم الجوال غير صحيح (جوال سعودي 05XXXXXXXX)" });
  if (password.length < 8 || password.length > 72) {
    return res.status(400).json({ error: "كلمة المرور من 8 إلى 72 حرفاً" });
  }
  const hash = await bcrypt.hash(password, 11);
  const { rows } = await pool.query(
    `INSERT INTO users (name, phone, password_hash) VALUES ($1, $2, $3)
     ON CONFLICT (phone) DO UPDATE
       SET name = EXCLUDED.name, password_hash = EXCLUDED.password_hash
       WHERE users.verified = false
     RETURNING id`,
    [name, phone, hash]
  );
  if (!rows.length) return res.status(409).json({ error: "الرقم مسجل مسبقاً، سجّل دخولك" });
  if (!(await sendOtp(phone))) return res.status(502).json({ error: "تعذر إرسال رمز التحقق، حاول لاحقاً" });
  res.json({ challenge: makeChallenge(rows[0].id, "register") });
}));

app.post("/api/auth/login", authLimiter, ah(async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  const password = String(req.body.password || "");
  if (!phone) return res.status(400).json({ error: "رقم الجوال غير صحيح" });
  const { rows } = await pool.query(
    "SELECT id, password_hash FROM users WHERE phone = $1 AND verified = true",
    [phone]
  );
  const u = rows[0];
  const ok = await bcrypt.compare(password, u ? u.password_hash : DUMMY_HASH);
  if (!u || !ok) return res.status(401).json({ error: "رقم الجوال أو كلمة المرور غير صحيحة" });
  if (!(await sendOtp(phone))) return res.status(502).json({ error: "تعذر إرسال رمز التحقق، حاول لاحقاً" });
  res.json({ challenge: makeChallenge(u.id, "login") });
}));

app.post("/api/auth/resend", authLimiter, ah(async (req, res) => {
  let ch;
  try { ch = jwt.verify(String(req.body.challenge || ""), JWT_SECRET); }
  catch { return res.status(400).json({ error: "انتهت الجلسة، ابدأ من جديد" }); }
  if (ch.t !== "challenge") return res.status(400).json({ error: "طلب غير صالح" });
  const { rows } = await pool.query("SELECT phone FROM users WHERE id = $1", [ch.uid]);
  if (!rows[0]) return res.status(400).json({ error: "طلب غير صالح" });
  if (!(await sendOtp(rows[0].phone))) return res.status(502).json({ error: "تعذر إرسال الرمز" });
  res.json({ ok: true });
}));

app.post("/api/auth/verify", authLimiter, ah(async (req, res) => {
  let ch;
  try { ch = jwt.verify(String(req.body.challenge || ""), JWT_SECRET); }
  catch { return res.status(400).json({ error: "انتهت الجلسة، ابدأ من جديد" }); }
  if (ch.t !== "challenge") return res.status(400).json({ error: "طلب غير صالح" });
  const code = String(req.body.code || "").replace(/\D/g, "");
  if (code.length < 4 || code.length > 8) return res.status(400).json({ error: "اكتب رمز التحقق" });
  const { rows } = await pool.query("SELECT id, name, phone FROM users WHERE id = $1", [ch.uid]);
  const u = rows[0];
  if (!u) return res.status(400).json({ error: "طلب غير صالح" });
  if (!(await checkOtp(u.phone, code))) {
    return res.status(401).json({ error: "رمز التحقق غير صحيح أو منتهي" });
  }
  if (ch.p === "register") await pool.query("UPDATE users SET verified = true WHERE id = $1", [u.id]);
  setSession(req, res, u.id);
  res.json({ user: publicUser(u) });
}));

app.post("/api/auth/logout", (req, res) => {
  res.clearCookie("zamel_session");
  res.json({ ok: true });
});

app.get("/api/me", (req, res) => res.json({ user: req.user || null }));

/* ---------- العروض ---------- */
const CATS = ["تشارك سكن", "رياضة وتحديات", "شراكة مشروع"];
const OFFER_DAYS = 30;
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

// عند ربط بوابة دفع: أنشئ جلسة دفع وحوّل المستخدم، ولا تنشر العرض إلا بعد تأكيد الدفع من السيرفر.
async function processPayment() {
  return { ok: true, status: "demo" };
}

app.get("/api/offers", ah(async (req, res) => {
  const { rows } = await pool.query(`
    SELECT o.id, o.cat, o.title, o.description, o.slots, o.unlimited, o.lat, o.lng,
           o.created_at, o.expires_at, o.user_id, o.contact_phone, u.name AS author,
           COALESCE((SELECT json_agg(i.id ORDER BY i.position, i.id)
                     FROM offer_images i WHERE i.offer_id = o.id), '[]'::json) AS images
    FROM offers o JOIN users u ON u.id = o.user_id
    WHERE o.expires_at > now()
    ORDER BY o.created_at DESC
    LIMIT 200`);
  const offers = rows.map(({ user_id, contact_phone, ...r }) => ({
    ...r,
    // رقم التواصل لا يظهر إلا للمسجّلين (لمنع سحب الأرقام)
    contact_phone: req.user ? contact_phone : null,
    mine: !!req.user && req.user.id === user_id,
  }));
  res.json({ offers });
}));

app.get("/api/images/:id", ah(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.sendStatus(404);
  const { rows } = await pool.query("SELECT mime, data FROM offer_images WHERE id = $1", [id]);
  if (!rows[0]) return res.sendStatus(404);
  res.set({ "Content-Type": rows[0].mime, "Cache-Control": "public, max-age=86400, immutable" });
  res.send(rows[0].data);
}));

app.post("/api/offers", requireAuth, uploadImages, ah(async (req, res) => {
  const b = req.body;
  const cat = String(b.cat || "");
  const title = String(b.title || "").trim();
  const description = String(b.description || "").trim();
  const contact = normalizePhone(b.contact_phone);
  const unlimited = b.unlimited === "true";
  let slots = unlimited ? 0 : parseInt(b.slots, 10);
  if (!unlimited) slots = Math.min(50, Math.max(1, Number.isNaN(slots) ? 1 : slots));
  const files = req.files || [];

  if (!CATS.includes(cat)) return res.status(400).json({ error: "القسم غير صحيح" });
  if (title.length < 3 || title.length > 100) return res.status(400).json({ error: "العنوان من 3 إلى 100 حرف" });
  if (description.length < 5 || description.length > 600) return res.status(400).json({ error: "التفاصيل من 5 إلى 600 حرف" });
  if (!contact) return res.status(400).json({ error: "رقم التواصل غير صحيح (جوال سعودي)" });
  if (files.length < 1) return res.status(400).json({ error: "أضف صورة واحدة على الأقل (حتى 5 صور)" });
  if (!files.every((f) => looksLikeImage(f.buffer, f.mimetype))) {
    return res.status(400).json({ error: "إحدى الصور غير صالحة" });
  }

  const lat = parseFloat(b.lat), lng = parseFloat(b.lng);
  const hasGeo = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

  const { rows: cnt } = await pool.query(
    "SELECT count(*)::int AS n FROM offers WHERE user_id = $1 AND expires_at > now()",
    [req.user.id]
  );
  if (cnt[0].n >= MAX_ACTIVE_PER_USER) {
    return res.status(429).json({ error: `الحد الأقصى ${MAX_ACTIVE_PER_USER} عروض فعّالة` });
  }

  const pay = await processPayment();
  if (!pay.ok) return res.status(402).json({ error: "لم تتم عملية الدفع" });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `INSERT INTO offers (user_id, cat, title, description, slots, unlimited, contact_phone, lat, lng, payment_status, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now() + ($11 || ' days')::interval)
       RETURNING id`,
      [req.user.id, cat, title, description, slots, unlimited, contact,
        hasGeo ? Math.round(lat * 100) / 100 : null, hasGeo ? Math.round(lng * 100) / 100 : null,
        pay.status, String(OFFER_DAYS)]
    );
    for (let i = 0; i < files.length; i++) {
      await client.query(
        "INSERT INTO offer_images (offer_id, mime, data, position) VALUES ($1,$2,$3,$4)",
        [rows[0].id, files[i].mimetype, files[i].buffer, i]
      );
    }
    await client.query("COMMIT");
    res.status(201).json({ id: rows[0].id });
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}));

app.delete("/api/offers/:id", requireAuth, ah(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "طلب غير صالح" });
  const { rowCount } = await pool.query(
    "DELETE FROM offers WHERE id = $1 AND ($2::boolean OR user_id = $3)",
    [id, req.user.admin, req.user.id]
  );
  if (!rowCount) return res.status(404).json({ error: "العرض غير موجود أو لا تملك صلاحية حذفه" });
  res.json({ ok: true });
}));

/* ---------- المشرف ---------- */
app.get("/api/admin/users", requireAuth, requireAdmin, ah(async (_req, res) => {
  const { rows } = await pool.query(
    "SELECT id, name, phone, verified, created_at FROM users ORDER BY id DESC LIMIT 500"
  );
  res.json({ users: rows });
}));

/* ---------- أخطاء ---------- */
app.use("/api", (_req, res) => res.status(404).json({ error: "غير موجود" }));
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: "خطأ في الخادم، حاول لاحقاً" });
});

/* ---------- تشغيل ---------- */
initDb()
  .then(() => {
    // حذف العروض المنتهية (والصور تُحذف معها تلقائياً)
    const cleanup = () => pool.query("DELETE FROM offers WHERE expires_at < now()").catch(console.error);
    cleanup();
    setInterval(cleanup, 60 * 60 * 1000);
    app.listen(env.PORT || 3000, () => console.log("Zamel is running"));
  })
  .catch((e) => {
    console.error("فشل تجهيز قاعدة البيانات:", e);
    process.exit(1);
  });
