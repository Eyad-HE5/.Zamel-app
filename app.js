/* زمل — واجهة الموقع. كل الصلاحيات والأسعار تُحسم في السيرفر؛ هنا عرض وتجميع بيانات فقط. */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const qsa = (s, r = document) => Array.from(r.querySelectorAll(s));
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
  };

  const S = {
    cfg: null, user: null, offers: [], mineMode: false,
    cat: "الكل", country: "", q: "", near: null, // near = {lat,lng}
    unread: 0,
  };

  /* ---------- أدوات عامة ---------- */
  async function api(path, opts = {}) {
    const o = { credentials: "same-origin", method: opts.method || "GET", headers: {} };
    if (opts.json !== undefined) { o.headers["Content-Type"] = "application/json"; o.body = JSON.stringify(opts.json); }
    if (opts.form) o.body = opts.form;
    let res;
    try { res = await fetch(path, o); } catch { const e = new Error("تعذر الاتصال بالسيرفر. تأكد من الإنترنت وحاول مجدداً."); e.status = 0; throw e; }
    let data = null;
    try { data = await res.json(); } catch { /* not json */ }
    if (!res.ok) {
      const e = new Error((data && data.error) || (res.status === 429 ? "محاولات كثيرة، انتظر قليلاً." : "حدث خطأ، حاول مرة أخرى."));
      e.status = res.status; e.data = data; throw e;
    }
    return data || {};
  }

  function toast(msg, kind) {
    const t = document.createElement("div");
    t.className = "toast " + (kind || "");
    t.textContent = msg;
    $("toasts").appendChild(t);
    setTimeout(() => t.remove(), 4200);
  }
  function showErr(id, msg) { const el = $(id); if (!el) return; el.textContent = msg || ""; el.hidden = !msg; }

  let lastFocus = null;
  function openModal(id) {
    lastFocus = document.activeElement;
    $(id).classList.add("open");
    document.body.style.overflow = "hidden";
    const f = $(id).querySelector("input:not([type=hidden]):not([hidden]),select,textarea,button.btn");
    if (f && !f.closest("[hidden]")) setTimeout(() => f.focus({ preventScroll: true }), 30);
  }
  function closeModal(id) {
    $(id).classList.remove("open");
    if (!qsa(".modal-backdrop.open").length) document.body.style.overflow = "";
    if (id === "chatModal") stopChatPoll();
    if (id === "authModal") stopTimers();
    if (lastFocus && lastFocus.focus) try { lastFocus.focus(); } catch { /* ignore */ }
  }
  qsa("[data-close]").forEach((b) => b.addEventListener("click", () => closeModal(b.dataset.close)));
  qsa(".modal-backdrop").forEach((m) => m.addEventListener("mousedown", (e) => { if (e.target === m) closeModal(m.id); }));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { const o = qsa(".modal-backdrop.open").pop(); if (o) closeModal(o.id); }
  });

  const country = (cc) => (S.cfg && S.cfg.countries.find((c) => c.cc === cc)) || null;
  const fmtMoney = (n, cc) => {
    const c = country(cc);
    const v = Number(n);
    const s = Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/\.?0+$/, "");
    return s.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + " " + (c ? c.cur : "");
  };
  const fmtFee = (n) => (Number(n) === 0 ? "مجاني" : Number(n).toFixed(2).replace(/\.?0+$/, "") + " ر.س");
  const fmtDate = (d) => new Date(d).toLocaleDateString("ar-u-nu-latn", { day: "numeric", month: "short" });
  const fmtTime = (d) => new Date(d).toLocaleTimeString("ar-u-nu-latn", { hour: "2-digit", minute: "2-digit" });
  function durLabel(d) {
    if (d === 7) return "أسبوع (7 أيام)";
    if (d === 14) return "أسبوعان";
    if (d === 30) return "شهر";
    if (d === 1) return "يوم واحد";
    if (d === 2) return "يومان";
    return d + " أيام";
  }
  function fillDurations(sel) {
    sel.innerHTML = "";
    S.cfg.durations.forEach((d) => {
      const o = document.createElement("option");
      o.value = d; o.textContent = durLabel(d) + " — " + fmtFee(S.cfg.prices[d]);
      sel.appendChild(o);
    });
  }
  const cleanDigits = (s) => String(s || "").replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d)).replace(/[۰-۹]/g, (d) => "۰۱۲۳۴۵۶۷۸۹".indexOf(d));
  const haversine = (a, b, c, d) => {
    const R = 6371, r = Math.PI / 180, dLa = (c - a) * r, dLo = (d - b) * r;
    const x = Math.sin(dLa / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(dLo / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(x));
  };

  /* ---------- الإعدادات الأولية ---------- */
  function fillCountrySelects() {
    const opts = S.cfg.countries.map((c) => `<option value="${esc(c.cc)}">${c.flag} ${esc(c.name)}</option>`).join("");
    const phoneOpts = S.cfg.countries.map((c) => `<option value="${esc(c.cc)}">${c.flag} +${esc(c.dial)}</option>`).join("");
    $("loginCc").innerHTML = phoneOpts; $("regCc").innerHTML = phoneOpts;
    $("offCountry").innerHTML = opts;
    $("countryFilter").innerHTML = `<option value="">🌍 كل الدول</option>` + opts;
    const saved = store.get("zamel_cc");
    const def = saved && country(saved) ? saved : "SA";
    $("loginCc").value = def; $("regCc").value = def; $("offCountry").value = def;
  }

  async function boot() {
    try {
      S.cfg = await api("/api/config");
    } catch (e) {
      $("listingsGrid").innerHTML = `<div class="empty">${esc(e.message)}</div>`;
      return;
    }
    fillCountrySelects();
    fillDurations($("offDays")); fillDurations($("renewDays"));
    $("offDays").value = "7";
    try { const me = await api("/api/me"); S.user = me.user; } catch { /* guest */ }
    renderUser();
    await loadOffers();
    if (S.user) pollUnread();
  }

  /* ---------- المستخدم والواجهة العلوية ---------- */
  function renderUser() {
    const u = S.user;
    $("authBtn").textContent = u ? "👤 " + u.name : "تسجيل الدخول";
    $("chatBtn").hidden = !u;
    $("mineBtn").hidden = !u;
    $("userInfoBar").innerHTML = u ? `أهلاً <strong>${esc(u.name)}</strong> 👋` : `أهلاً بك في <strong>زمل</strong>`;
    $("adminPanel").hidden = !(u && u.admin);
    if (u && u.admin) loadAdmin();
    if (!u) { S.mineMode = false; $("mineBtn").classList.remove("active"); S.unread = 0; renderBadge(); }
    renderSettings();
  }
  function renderBadge() { const b = $("chatBadge"); b.hidden = !S.unread; b.textContent = S.unread; }

  /* ---------- نظام المظهر ---------- */
  function applyTheme(t) {
    if (t === "dark" || t === "light") document.documentElement.setAttribute("data-theme", t);
    else document.documentElement.removeAttribute("data-theme");
    store.set("zamel_theme", t);
  }
  qsa('input[name="theme"]').forEach((r) => r.addEventListener("change", () => applyTheme(r.value)));

  /* ---------- العروض ---------- */
  async function loadOffers() {
    try {
      const d = await api(S.mineMode ? "/api/my/offers" : "/api/offers");
      S.offers = d.offers || [];
    } catch (e) {
      if (e.status === 401) { S.mineMode = false; S.user = null; renderUser(); return loadOffers(); }
      $("listingsGrid").innerHTML = `<div class="empty">${esc(e.message)}</div>`; return;
    }
    renderOffers();
  }

  function filtered() {
    const q = S.q.trim().toLowerCase();
    let list = S.offers.filter((o) =>
      (S.mineMode || S.cat === "الكل" || o.cat === S.cat) &&
      (S.mineMode || !S.country || o.country === S.country) &&
      (!q || (o.title + " " + o.description + " " + (o.place_label || "")).toLowerCase().includes(q)));
    if (S.near) {
      list = list.map((o) => ({ o, d: o.place_lat == null ? Infinity : haversine(S.near.lat, S.near.lng, o.place_lat, o.place_lng) }))
        .sort((a, b) => a.d - b.d).map((x) => { x.o._d = x.d; return x.o; });
    } else list.forEach((o) => { delete o._d; });
    return list;
  }

  function cardHtml(o) {
    const c = country(o.country);
    const imgs = (o.images || []).map((id, i) => `<img src="/api/images/${Number(id)}" alt="${i === 0 ? esc(o.title) : ""}" loading="lazy" />`).join("");
    const slots = o.unlimited ? "مفتوح للجميع" : `مطلوب ${o.slots} ${o.slots === 1 ? "شخص" : "أشخاص"}`;
    const prices = (o.price_base != null || o.price_split != null)
      ? `<div class="prices">${o.price_base != null ? `<div class="price">السعر الأساسي <b>${esc(fmtMoney(o.price_base, o.country))}</b></div>` : ""}${o.price_split != null ? `<div class="price split">بعد التقاسم <b>${esc(fmtMoney(o.price_split, o.country))}</b></div>` : ""}</div>` : "";
    const dist = o._d != null && isFinite(o._d) ? ` · يبعد ${o._d < 10 ? o._d.toFixed(1) : Math.round(o._d)} كم` : "";
    let contact = "";
    const btns = [];
    if (!o.mine) {
      const phone = o.contact_phone ? String(o.contact_phone).replace(/[^\d+]/g, "") : "";
      if (o.can_call) btns.push(S.user && phone ? `<a class="btn btn-call" href="tel:${esc(phone)}">📞 اتصال</a>` : `<button class="btn btn-call" data-act="login">📞 اتصال</button>`);
      if (o.can_wa) btns.push(S.user && phone ? `<a class="btn btn-wa" target="_blank" rel="noopener noreferrer" href="https://wa.me/${esc(phone.replace(/\D/g, ""))}">💬 واتساب</a>` : `<button class="btn btn-wa" data-act="login">💬 واتساب</button>`);
      if (o.can_chat) btns.push(`<button class="btn btn-chat" data-act="chat">✉️ دردشة</button>`);
      contact = btns.length ? `<div class="contact-row">${btns.join("")}</div>` : `<div class="mine-note">صاحب العرض أغلق وسائل التواصل مؤقتاً.</div>`;
    } else {
      contact = `<div class="mine-note">هذا عرضك${o.expired ? " — <b>منتهي</b>" : ` — ينتهي ${esc(fmtDate(o.expires_at))}`}</div>`;
    }
    const tools = [`<button class="btn sm" data-act="map">🗺️ الموقع</button>`];
    if (o.mine) {
      tools.push(`<button class="btn sm" data-act="edit">✏️ تعديل</button>`, `<button class="btn sm" data-act="renew">🔁 تجديد</button>`, `<button class="btn sm btn-danger" data-act="del">🗑️ حذف</button>`);
    } else {
      if (S.user) tools.push(`<button class="btn sm" data-act="report">🚩 إبلاغ</button>`);
      if (S.user && S.user.admin) tools.push(`<button class="btn sm btn-danger" data-act="del">🗑️ حذف (مشرف)</button>`);
    }
    return `<article class="card" data-id="${Number(o.id)}">
      <div class="gallery-wrap"><div class="gallery">${imgs}</div>${(o.images || []).length > 1 ? `<span class="img-count">${o.images.length} صور</span>` : ""}</div>
      <div class="card-body">
        <div class="badges"><span class="badge">${esc(o.cat)}</span><span class="badge cc">${c ? c.flag + " " + esc(c.name) : ""}</span><span class="badge slot">${esc(slots)}</span>${o.expired ? `<span class="badge exp">منتهي</span>` : ""}</div>
        <div class="card-title">${esc(o.title)}</div>
        ${prices}
        <div class="card-desc">${esc(o.description)}</div>
        <div class="card-meta">📍 ${esc(o.place_label || "")}${o.hide_exact ? " (موقع تقريبي)" : ""}${dist}<br>👤 ${esc(o.author)} · ⏳ ينتهي ${esc(fmtDate(o.expires_at))}</div>
        ${contact}
        <div class="tools-row">${tools.join("")}</div>
      </div></article>`;
  }

  function renderOffers() {
    const list = filtered();
    $("resultCount").textContent = list.length ? `${list.length} عرض` : "";
    $("listingsGrid").innerHTML = list.length ? list.map(cardHtml).join("")
      : `<div class="empty">${S.mineMode ? "ما نشرت أي عرض بعد." : "لا توجد عروض مطابقة حالياً. كن أول من ينشر!"}</div>`;
  }

  $("listingsGrid").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-act]");
    if (!b) return;
    const card = b.closest(".card");
    const o = S.offers.find((x) => x.id === Number(card.dataset.id));
    if (!o) return;
    const act = b.dataset.act;
    if (act === "login") { toast("سجّل دخولك لعرض وسائل التواصل", ""); openAuth("login"); }
    else if (act === "chat") startChat(o);
    else if (act === "map") viewMap(o);
    else if (act === "edit") openEdit(o);
    else if (act === "renew") openRenew(o);
    else if (act === "report") openReport(o);
    else if (act === "del") {
      if (!confirm("حذف هذا العرض نهائياً؟")) return;
      try { await api("/api/offers/" + o.id, { method: "DELETE" }); toast("تم الحذف", "ok"); loadOffers(); if (S.user && S.user.admin) loadAdmin(); }
      catch (er) { toast(er.message, "bad"); }
    }
  });

  /* فلاتر */
  $("catFilters").addEventListener("click", (e) => {
    const c = e.target.closest(".chip"); if (!c) return;
    qsa("#catFilters .chip").forEach((x) => x.classList.toggle("active", x === c));
    S.cat = c.dataset.cat; renderOffers();
  });
  $("countryFilter").addEventListener("change", (e) => { S.country = e.target.value; renderOffers(); });
  let st; $("searchBox").addEventListener("input", (e) => { clearTimeout(st); st = setTimeout(() => { S.q = e.target.value; renderOffers(); }, 150); });
  $("nearBtn").addEventListener("click", () => {
    if (S.near) { S.near = null; $("nearBtn").classList.remove("active"); $("locBadge").textContent = ""; return renderOffers(); }
    if (!navigator.geolocation) return toast("المتصفح لا يدعم تحديد الموقع", "bad");
    navigator.geolocation.getCurrentPosition(
      (p) => { S.near = { lat: p.coords.latitude, lng: p.coords.longitude }; $("nearBtn").classList.add("active"); $("locBadge").textContent = "مرتّبة من الأقرب لك (موقعك لا يُرسل للسيرفر)"; renderOffers(); },
      () => toast("لم نتمكن من تحديد موقعك. فعّل الصلاحية من المتصفح.", "bad"), { timeout: 10000, maximumAge: 300000 });
  });
  $("mineBtn").addEventListener("click", () => {
    S.mineMode = !S.mineMode; $("mineBtn").classList.toggle("active", S.mineMode); loadOffers();
  });

  /* ---------- الدخول والتسجيل ---------- */
  const views = ["login", "register", "otp", "forgot", "reset"];
  const titles = { login: "تسجيل الدخول", register: "إنشاء حساب", otp: "رمز التحقق", forgot: "استعادة كلمة المرور", reset: "كلمة مرور جديدة" };
  const A = { challenge: null, kind: null, expAt: 0, resendAt: 0, tick: null };

  function authView(v) {
    views.forEach((x) => { const f = qsa(`[data-view="${x}"]`)[0]; if (f) f.hidden = x !== v; });
    $("authTitle").textContent = titles[v];
    showErr("authError", "");
    const f = qsa(`[data-view="${v}"]`)[0];
    const first = f && f.querySelector("input,select");
    if (first) setTimeout(() => first.focus({ preventScroll: true }), 30);
  }
  function openAuth(v) { authView(v || "login"); openModal("authModal"); }
  qsa("[data-switch]").forEach((b) => b.addEventListener("click", () => { stopTimers(); authView(b.dataset.switch); }));
  $("authBtn").addEventListener("click", () => (S.user ? openSettings() : openAuth("login")));

  function stopTimers() { if (A.tick) { clearInterval(A.tick); A.tick = null; } }
  function startTimers(ttl, cooldown) {
    stopTimers();
    A.expAt = Date.now() + ttl * 1000; A.resendAt = Date.now() + cooldown * 1000;
    const draw = () => {
      const left = Math.max(0, Math.ceil((A.expAt - Date.now()) / 1000));
      const wait = Math.max(0, Math.ceil((A.resendAt - Date.now()) / 1000));
      const mm = (n) => Math.floor(n / 60) + ":" + String(n % 60).padStart(2, "0");
      qsa(".t-exp").forEach((el) => { el.textContent = left ? `ينتهي الرمز خلال ${mm(left)}` : "انتهت صلاحية الرمز"; el.style.color = left ? "" : "var(--danger)"; });
      qsa(".t-resend").forEach((el) => { el.disabled = wait > 0; el.textContent = wait > 0 ? `إعادة الإرسال بعد ${mm(wait)}` : "إعادة إرسال الرمز"; });
      if (!left && !wait) stopTimers();
    };
    draw(); A.tick = setInterval(draw, 500);
  }
  function enterOtp(view, d) {
    A.challenge = d.challenge || A.challenge;
    (view === "otp" ? $("otpMask") : $("resetMask")).textContent = d.email || "";
    authView(view);
    startTimers(S.cfg.otp_ttl, d.cooldown || S.cfg.otp_cooldown);
    const code = view === "otp" ? $("otpCode") : $("resetCode"); code.value = "";
  }
  const busy = (btn, on) => { if (!btn) return; btn.disabled = on; btn.dataset.t = btn.dataset.t || btn.textContent; btn.textContent = on ? "..." : btn.dataset.t; };
  const submitBtn = (f) => f.querySelector('button[type="submit"]');

  $("loginForm").addEventListener("submit", async (e) => {
    e.preventDefault(); showErr("authError", "");
    const id = cleanDigits($("loginId").value).trim(), pw = $("loginPassword").value;
    if (!id || !pw) return showErr("authError", "اكتب رقم الجوال أو الإيميل وكلمة المرور");
    const btn = submitBtn(e.target); busy(btn, true);
    try {
      const cc = $("loginCc").value; store.set("zamel_cc", cc);
      const d = await api("/api/auth/login", { method: "POST", json: { id, cc, password: pw } });
      A.kind = "login"; enterOtp("otp", d);
    } catch (er) { showErr("authError", er.message); } finally { busy(btn, false); }
  });

  $("registerForm").addEventListener("submit", async (e) => {
    e.preventDefault(); showErr("authError", "");
    const body = {
      name: $("regName").value.trim(), email: $("regEmail").value.trim(), cc: $("regCc").value,
      phone: cleanDigits($("regPhone").value).trim(), password: $("regPassword").value, consent: $("regConsent").checked,
    };
    if (!body.name || !body.email || !body.phone || !body.password) return showErr("authError", "عبّي كل الحقول (الاسم والإيميل والجوال وكلمة المرور)");
    if (!body.consent) return showErr("authError", "يلزم الموافقة على الشروط وسياسة الخصوصية");
    const btn = submitBtn(e.target); busy(btn, true);
    try {
      store.set("zamel_cc", body.cc);
      const d = await api("/api/auth/register", { method: "POST", json: body });
      A.kind = "register"; enterOtp("otp", d);
    } catch (er) { showErr("authError", er.message); } finally { busy(btn, false); }
  });

  $("otpForm").addEventListener("submit", async (e) => {
    e.preventDefault(); showErr("authError", "");
    const code = cleanDigits($("otpCode").value).replace(/\D/g, "");
    if (code.length !== 6) return showErr("authError", "اكتب الرمز المكوّن من 6 أرقام");
    const btn = submitBtn(e.target); busy(btn, true);
    try {
      const d = await api("/api/auth/verify", { method: "POST", json: { challenge: A.challenge, code } });
      await loggedIn(d.user, A.kind === "register" ? "تم إنشاء حسابك، أهلاً بك!" : "تم تسجيل الدخول");
    } catch (er) { showErr("authError", er.message); } finally { busy(btn, false); }
  });

  $("forgotForm").addEventListener("submit", async (e) => {
    e.preventDefault(); showErr("authError", "");
    const btn = submitBtn(e.target); busy(btn, true);
    try {
      const d = await api("/api/auth/forgot", { method: "POST", json: { email: $("forgotEmail").value.trim() } });
      enterOtp("reset", d);
    } catch (er) { showErr("authError", er.message); } finally { busy(btn, false); }
  });

  $("resetForm").addEventListener("submit", async (e) => {
    e.preventDefault(); showErr("authError", "");
    const code = cleanDigits($("resetCode").value).replace(/\D/g, "");
    if (code.length !== 6) return showErr("authError", "اكتب الرمز المكوّن من 6 أرقام");
    const btn = submitBtn(e.target); busy(btn, true);
    try {
      const d = await api("/api/auth/reset", { method: "POST", json: { challenge: A.challenge, code, password: $("resetPassword").value } });
      await loggedIn(d.user, "تم تغيير كلمة المرور");
    } catch (er) { showErr("authError", er.message); } finally { busy(btn, false); }
  });

  qsa(".t-resend").forEach((b) => b.addEventListener("click", async () => {
    showErr("authError", "");
    const isReset = !!b.closest("#resetForm");
    try {
      const d = await api(isReset ? "/api/auth/resend-reset" : "/api/auth/resend", { method: "POST", json: { challenge: A.challenge } });
      startTimers(S.cfg.otp_ttl, d.cooldown || S.cfg.otp_cooldown); toast("أُرسل رمز جديد إلى إيميلك", "ok");
    } catch (er) {
      showErr("authError", er.message);
      if (er.data && er.data.wait) A.resendAt = Date.now() + er.data.wait * 1000;
    }
  }));

  async function loggedIn(user, msg) {
    S.user = user; stopTimers();
    ["loginPassword", "regPassword", "resetPassword", "otpCode", "resetCode"].forEach((i) => { $(i).value = ""; });
    closeModal("authModal"); renderUser(); toast(msg, "ok");
    await loadOffers(); pollUnread();
  }

  /* ---------- الإعدادات ---------- */
  function renderSettings() {
    const u = S.user;
    $("acctBox").hidden = !u; $("setLoggedOut").hidden = !!u;
    if (u) {
      $("setCalls").checked = u.allow_calls; $("setWa").checked = u.allow_wa;
      $("setName").value = u.name; $("acctInfo").textContent = `${u.email} · ${u.phone}`;
    }
    const t = store.get("zamel_theme") || "auto";
    qsa('input[name="theme"]').forEach((r) => { r.checked = r.value === t; });
  }
  function openSettings() { renderSettings(); showErr("setError", ""); $("delBox").hidden = true; openModal("settingsModal"); }
  $("settingsBtn").addEventListener("click", openSettings);
  async function patchMe(p) {
    try { const d = await api("/api/me", { method: "PATCH", json: p }); S.user = d.user; renderUser(); toast("تم الحفظ", "ok"); loadOffers(); }
    catch (er) { showErr("setError", er.message); renderSettings(); }
  }
  $("setCalls").addEventListener("change", (e) => patchMe({ allow_calls: e.target.checked }));
  $("setWa").addEventListener("change", (e) => patchMe({ allow_wa: e.target.checked }));
  $("saveName").addEventListener("click", () => patchMe({ name: $("setName").value.trim() }));
  $("logoutBtn").addEventListener("click", async () => {
    try { await api("/api/auth/logout", { method: "POST", json: {} }); } catch { /* ignore */ }
    S.user = null; closeModal("settingsModal"); renderUser(); loadOffers(); toast("تم تسجيل الخروج", "ok");
  });
  $("delToggle").addEventListener("click", () => { $("delBox").hidden = !$("delBox").hidden; });
  $("delGo").addEventListener("click", async () => {
    if (!confirm("متأكد؟ سيتم حذف حسابك وعروضك نهائياً.")) return;
    try {
      await api("/api/me/delete", { method: "POST", json: { password: $("delPassword").value } });
      S.user = null; $("delPassword").value = ""; closeModal("settingsModal"); renderUser(); loadOffers(); toast("تم حذف حسابك", "ok");
    } catch (er) { showErr("setError", er.message); }
  });

  /* ---------- نشر عرض ---------- */
  const P = { files: [], map: null, marker: null, lat: null, lng: null, leaflet: null };
  const MAX_IMG = 5;

  function guardLogin() { if (!S.user) { toast("سجّل دخولك أولاً لنشر عرض", ""); openAuth("login"); return false; } return true; }
  function openPublish() {
    if (!guardLogin()) return;
    showErr("offError", "");
    $("offCountry").value = (S.user && S.user.cc && country(S.user.cc)) ? S.user.cc : $("offCountry").value;
    onCountryChange(); updateFee();
    openModal("offerModal");
    setTimeout(initMap, 80);
  }
  $("publishBtn").addEventListener("click", openPublish);
  $("heroPublish").addEventListener("click", openPublish);

  function curLabels(cc) { const c = country(cc); qsa(".cur-label").forEach((el) => { el.textContent = c ? c.cur : ""; }); }
  function updateFee() { $("offFee").textContent = `رسوم النشر: ${fmtFee(S.cfg.prices[$("offDays").value])} — النشر مجاني حالياً، والدفع الإلكتروني قريباً.`; }
  $("offDays").addEventListener("change", updateFee);
  $("offUnlimited").addEventListener("change", (e) => { $("offSlots").disabled = e.target.checked; });

  /* الصور: ضغط في المتصفح */
  function compress(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        const max = 1280; let { width: w, height: h } = img;
        const k = Math.min(1, max / Math.max(w, h)); w = Math.round(w * k); h = Math.round(h * k);
        const cv = document.createElement("canvas"); cv.width = w; cv.height = h;
        const ctx = cv.getContext("2d"); ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, w, h); ctx.drawImage(img, 0, 0, w, h);
        let q = 0.82;
        const attempt = () => cv.toBlob((b) => {
          if (!b) return reject(new Error("تعذر معالجة الصورة"));
          if (b.size > 1.4 * 1024 * 1024 && q > 0.4) { q -= 0.12; return attempt(); }
          if (b.size > 1.45 * 1024 * 1024) return reject(new Error("الصورة كبيرة جداً"));
          resolve(b);
        }, "image/jpeg", q);
        attempt();
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("ملف غير صالح كصورة")); };
      img.src = url;
    });
  }
  function renderThumbs() {
    const box = $("offThumbs"); box.innerHTML = "";
    P.files.forEach((f, i) => {
      const d = document.createElement("div"); d.className = "thumb" + (i === 0 ? " first" : "");
      const im = document.createElement("img"); im.src = f.url; im.alt = "صورة " + (i + 1);
      const x = document.createElement("button"); x.type = "button"; x.textContent = "×"; x.setAttribute("aria-label", "حذف الصورة");
      x.addEventListener("click", () => { URL.revokeObjectURL(f.url); P.files.splice(i, 1); renderThumbs(); });
      d.append(im, x); box.appendChild(d);
    });
  }
  $("offFiles").addEventListener("change", async (e) => {
    const sel = Array.from(e.target.files || []); e.target.value = "";
    showErr("offError", "");
    for (const f of sel) {
      if (P.files.length >= MAX_IMG) { showErr("offError", `الحد الأقصى ${MAX_IMG} صور`); break; }
      if (!/^image\//.test(f.type)) { showErr("offError", "اختر ملفات صور فقط"); continue; }
      try { const b = await compress(f); P.files.push({ blob: b, url: URL.createObjectURL(b) }); }
      catch (er) { showErr("offError", er.message); }
    }
    renderThumbs();
  });

  /* الخريطة */
  function loadLeaflet() {
    if (P.leaflet) return P.leaflet;
    P.leaflet = new Promise((resolve, reject) => {
      if (window.L && window.L.map) return resolve(window.L);
      const base = "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/";
      const css = document.createElement("link"); css.rel = "stylesheet"; css.href = base + "leaflet.min.css"; document.head.appendChild(css);
      const js = document.createElement("script"); js.src = base + "leaflet.min.js";
      js.onload = () => (window.L && window.L.map ? resolve(window.L) : reject(new Error("leaflet")));
      js.onerror = () => { P.leaflet = null; reject(new Error("leaflet")); };
      document.head.appendChild(js);
    });
    return P.leaflet;
  }
  const pinIcon = (L) => L.divIcon({ className: "", html: '<div class="pin">📍</div>', iconSize: [30, 30], iconAnchor: [15, 28] });
  const curCountry = () => country($("offCountry").value);
  const inBox = (c, lat, lng) => !!c && lat >= c.bbox[0] && lat <= c.bbox[2] && lng >= c.bbox[1] && lng <= c.bbox[3];
  const centerOf = (c) => [(c.bbox[0] + c.bbox[2]) / 2, (c.bbox[1] + c.bbox[3]) / 2];

  function setStatus(msg, kind) { const s = $("placeStatus"); s.textContent = msg; s.className = "place-status" + (kind ? " " + kind : ""); }
  function setPlace(lat, lng, fly) {
    lat = Math.round(lat * 1e6) / 1e6; lng = Math.round(lng * 1e6) / 1e6;
    P.lat = lat; P.lng = lng;
    const c = curCountry();
    if (!inBox(c, lat, lng)) setStatus(`الموقع المحدد خارج ${c ? c.name : "الدولة"}. غيّر الدولة أو اختر مكاناً آخر.`, "bad");
    else setStatus(`✓ تم تحديد الموقع (${lat.toFixed(4)}, ${lng.toFixed(4)})`, "ok");
    if (P.map && window.L) {
      if (!P.marker) {
        P.marker = window.L.marker([lat, lng], { draggable: true, icon: pinIcon(window.L) }).addTo(P.map);
        P.marker.on("dragend", () => { const p = P.marker.getLatLng(); setPlace(p.lat, p.lng, false); });
      } else P.marker.setLatLng([lat, lng]);
      if (fly) P.map.setView([lat, lng], Math.max(P.map.getZoom(), 15));
    }
  }
  async function initMap() {
    const box = $("mapBox");
    if (P.map) { P.map.invalidateSize(); return; }
    box.innerHTML = `<div class="map-fallback">جارٍ تحميل الخريطة...</div>`;
    try {
      const L = await loadLeaflet();
      box.innerHTML = "";
      const c = curCountry(); const ctr = c ? centerOf(c) : [24.7, 46.7];
      P.map = L.map(box, { zoomControl: true }).setView(ctr, 6);
      L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap" }).addTo(P.map);
      P.map.on("click", (e) => setPlace(e.latlng.lat, e.latlng.lng, false));
      if (P.lat != null) setPlace(P.lat, P.lng, true);
      setTimeout(() => P.map && P.map.invalidateSize(), 100);
    } catch {
      box.innerHTML = `<div class="map-fallback">تعذر تحميل الخريطة التفاعلية. يمكنك تحديد الموقع بزر «موقعي الحالي» أو بالبحث أو بلصق رابط من خرائط قوقل.</div>`;
    }
  }
  function onCountryChange() {
    const c = curCountry(); curLabels(c && c.cc);
    if (c && P.map) {
      if (P.lat == null || !inBox(c, P.lat, P.lng)) P.map.setView(centerOf(c), 6);
    }
    if (P.lat != null) setPlace(P.lat, P.lng, false);
  }
  $("offCountry").addEventListener("change", onCountryChange);

  $("mapMyLoc").addEventListener("click", () => {
    if (!navigator.geolocation) return toast("المتصفح لا يدعم تحديد الموقع", "bad");
    navigator.geolocation.getCurrentPosition((p) => setPlace(p.coords.latitude, p.coords.longitude, true),
      () => toast("تعذر تحديد موقعك. فعّل الصلاحية أو اختر من الخريطة.", "bad"), { enableHighAccuracy: true, timeout: 12000 });
  });
  async function mapSearch() {
    const q = $("mapSearch").value.trim(); if (q.length < 2) return;
    const c = curCountry(); const box = $("mapResults"); box.textContent = "جارٍ البحث...";
    try {
      const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&accept-language=ar&q=${encodeURIComponent(q)}` + (c ? `&countrycodes=${c.cc.toLowerCase()}` : "");
      const r = await fetch(url, { headers: { Accept: "application/json" } });
      const arr = await r.json();
      box.innerHTML = "";
      if (!arr.length) { box.textContent = "لا نتائج. جرّب اسماً آخر أو حدّد من الخريطة."; return; }
      arr.forEach((it) => {
        const b = document.createElement("button"); b.type = "button"; b.textContent = it.display_name;
        b.addEventListener("click", () => { setPlace(parseFloat(it.lat), parseFloat(it.lon), true); box.innerHTML = ""; if (!$("offPlaceLabel").value) $("offPlaceLabel").value = String(it.name || it.display_name).slice(0, 80); });
        box.appendChild(b);
      });
    } catch { box.textContent = "تعذر البحث الآن. حدّد الموقع من الخريطة."; }
  }
  $("mapSearchBtn").addEventListener("click", mapSearch);
  $("mapSearch").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); mapSearch(); } });
  $("mapLinkBtn").addEventListener("click", () => {
    const t = decodeURIComponent($("mapLink").value);
    const m = t.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/) || t.match(/[?&](?:q|query|ll)=(-?\d+\.\d+)[, ](-?\d+\.\d+)/) || t.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/);
    if (!m) return toast("ما قدرنا نقرأ الإحداثيات. الصق الرابط الكامل (ليس المختصر).", "bad");
    setPlace(parseFloat(m[1]), parseFloat(m[2]), true);
  });

  $("offerForm").addEventListener("submit", async (e) => {
    e.preventDefault(); showErr("offError", "");
    const title = $("offTitle").value.trim(), desc = $("offDesc").value.trim(), label = $("offPlaceLabel").value.trim();
    const call = $("offCall").checked, wa = $("offWa").checked, chat = $("offChat").checked;
    const pb = cleanDigits($("offPriceBase").value).trim(), ps = cleanDigits($("offPriceSplit").value).trim();
    if (title.length < 3) return showErr("offError", "اكتب عنوان العرض (3 أحرف على الأقل)");
    if (desc.length < 5) return showErr("offError", "اكتب تفاصيل العرض");
    if (!P.files.length) return showErr("offError", "أضف صورة واحدة على الأقل");
    if (P.lat == null) return showErr("offError", "حدّد موقع المكان على الخريطة قبل النشر");
    if (!inBox(curCountry(), P.lat, P.lng)) return showErr("offError", "الموقع المحدد خارج الدولة المختارة");
    if (label.length < 2) return showErr("offError", "اكتب اسم الحي أو المدينة");
    if (!call && !wa && !chat) return showErr("offError", "اختر وسيلة تواصل واحدة على الأقل");
    const fd = new FormData();
    fd.append("cat", $("offCat").value); fd.append("country", $("offCountry").value);
    fd.append("title", title); fd.append("description", desc);
    fd.append("unlimited", $("offUnlimited").checked); fd.append("slots", $("offSlots").value || "1");
    fd.append("days", $("offDays").value);
    fd.append("contact_call", call); fd.append("contact_wa", wa); fd.append("contact_chat", chat);
    fd.append("place_lat", P.lat); fd.append("place_lng", P.lng); fd.append("place_label", label);
    fd.append("hide_exact", $("offHide").checked);
    fd.append("price_base", pb); fd.append("price_split", ps);
    P.files.forEach((f, i) => fd.append("images", f.blob, `img${i}.jpg`));
    const btn = $("offSubmit"); busy(btn, true);
    try {
      await api("/api/offers", { method: "POST", form: fd });
      closeModal("offerModal"); resetPublish(); toast("تم نشر عرضك 🎉", "ok");
      S.mineMode = false; $("mineBtn").classList.remove("active"); await loadOffers();
    } catch (er) { showErr("offError", er.message); } finally { busy(btn, false); }
  });
  function resetPublish() {
    ["offTitle", "offDesc", "offPlaceLabel", "offPriceBase", "offPriceSplit", "mapSearch", "mapLink"].forEach((i) => { $(i).value = ""; });
    P.files.forEach((f) => URL.revokeObjectURL(f.url)); P.files = []; renderThumbs();
    P.lat = P.lng = null; if (P.marker && P.map) { P.map.removeLayer(P.marker); P.marker = null; }
    setStatus("لم يتم تحديد الموقع بعد", ""); $("mapResults").innerHTML = "";
  }

  /* ---------- تعديل / تجديد / إبلاغ ---------- */
  let cur = null;
  function openEdit(o) {
    cur = o; showErr("editError", "");
    $("edTitle").value = o.title; $("edDesc").value = o.description;
    $("edPriceBase").value = o.price_base == null ? "" : o.price_base; $("edPriceSplit").value = o.price_split == null ? "" : o.price_split;
    $("edSlots").value = o.unlimited ? 1 : o.slots; $("edUnlimited").checked = o.unlimited; $("edSlots").disabled = o.unlimited;
    $("edCall").checked = o.contact_call; $("edWa").checked = o.contact_wa; $("edChat").checked = o.contact_chat;
    const c = country(o.country); qsa("#editModal .cur-label").forEach((el) => { el.textContent = c ? c.cur : ""; });
    openModal("editModal");
  }
  $("edUnlimited").addEventListener("change", (e) => { $("edSlots").disabled = e.target.checked; });
  $("editForm").addEventListener("submit", async (e) => {
    e.preventDefault(); showErr("editError", "");
    const body = {
      title: $("edTitle").value.trim(), description: $("edDesc").value.trim(),
      price_base: cleanDigits($("edPriceBase").value).trim(), price_split: cleanDigits($("edPriceSplit").value).trim(),
      unlimited: $("edUnlimited").checked, slots: parseInt($("edSlots").value, 10) || 1,
      contact_call: $("edCall").checked, contact_wa: $("edWa").checked, contact_chat: $("edChat").checked,
    };
    try { await api("/api/offers/" + cur.id, { method: "PATCH", json: body }); closeModal("editModal"); toast("تم حفظ التعديلات", "ok"); loadOffers(); }
    catch (er) { showErr("editError", er.message); }
  });
  function openRenew(o) { cur = o; showErr("renewError", ""); $("renewDays").value = "7"; updRenew(); openModal("renewModal"); }
  function updRenew() { $("renewFee").textContent = `رسوم التجديد: ${fmtFee(S.cfg.prices[$("renewDays").value])} — مجاني حالياً.`; }
  $("renewDays").addEventListener("change", updRenew);
  $("renewGo").addEventListener("click", async () => {
    try { await api(`/api/offers/${cur.id}/renew`, { method: "POST", json: { days: Number($("renewDays").value) } }); closeModal("renewModal"); toast("تم تجديد العرض", "ok"); loadOffers(); }
    catch (er) { showErr("renewError", er.message); }
  });
  function openReport(o) { cur = o; showErr("repError", ""); $("repText").value = ""; openModal("reportModal"); }
  $("repGo").addEventListener("click", async () => {
    const extra = $("repText").value.trim(); const reason = $("repReason").value + (extra ? " — " + extra : "");
    try { await api(`/api/offers/${cur.id}/report`, { method: "POST", json: { reason } }); closeModal("reportModal"); toast("وصلنا بلاغك، شكراً لك", "ok"); }
    catch (er) { showErr("repError", er.message); }
  });

  /* ---------- عرض الموقع ---------- */
  const V = { map: null, marker: null };
  async function viewMap(o) {
    openModal("mapModal");
    $("viewMapNote").textContent = o.hide_exact ? "صاحب العرض أخفى الموقع الدقيق، المعروض موقع تقريبي للمنطقة." : "📍 " + (o.place_label || "");
    $("viewMapLink").href = `https://www.google.com/maps?q=${encodeURIComponent(o.place_lat + "," + o.place_lng)}`;
    const box = $("viewMap");
    try {
      const L = await loadLeaflet();
      if (!V.map) { box.innerHTML = ""; V.map = L.map(box); L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap" }).addTo(V.map); }
      V.map.setView([o.place_lat, o.place_lng], o.hide_exact ? 13 : 16);
      if (V.marker) V.map.removeLayer(V.marker);
      V.marker = o.hide_exact ? L.circle([o.place_lat, o.place_lng], { radius: 800 }).addTo(V.map) : L.marker([o.place_lat, o.place_lng], { icon: pinIcon(L) }).addTo(V.map);
      setTimeout(() => V.map.invalidateSize(), 120);
    } catch { box.innerHTML = `<div class="map-fallback">تعذر تحميل الخريطة. استخدم زر «فتح في خرائط قوقل» أدناه.</div>`; }
  }

  /* ---------- الدردشة ---------- */
  const C = { tid: null, last: 0, timer: null };
  function stopChatPoll() { if (C.timer) { clearInterval(C.timer); C.timer = null; } C.tid = null; }
  async function startChat(o) {
    if (!S.user) { toast("سجّل دخولك لبدء الدردشة", ""); return openAuth("login"); }
    try { const d = await api("/api/chat/start", { method: "POST", json: { offer_id: o.id } }); openChatModal(); openThread(d.thread_id, o.title); }
    catch (er) { toast(er.message, "bad"); }
  }
  function openChatModal() { openModal("chatModal"); }
  $("chatBtn").addEventListener("click", async () => { openChatModal(); showList(); });
  async function showList() {
    stopChatPoll(); $("chatConv").hidden = true; $("chatListWrap").hidden = false;
    const el = $("chatList"); el.innerHTML = `<div class="muted">جارٍ التحميل...</div>`;
    try {
      const d = await api("/api/chat/threads");
      el.innerHTML = d.threads.length ? "" : `<div class="muted">لا توجد محادثات بعد. اضغط «دردشة» على أي عرض لبدء محادثة.</div>`;
      d.threads.forEach((t) => {
        const b = document.createElement("button"); b.type = "button"; b.className = "chat-item";
        b.innerHTML = `<span><b>${esc(t.title)}</b><small>${esc(t.other_name)}: ${esc(t.last_body || "")}</small></span>${t.unread ? `<span class="badge-dot">${t.unread}</span>` : ""}`;
        b.addEventListener("click", () => openThread(t.id, t.title));
        el.appendChild(b);
      });
    } catch (er) { el.innerHTML = `<div class="error">${esc(er.message)}</div>`; }
  }
  $("chatBack").addEventListener("click", () => { showList(); pollUnread(); });
  async function openThread(id, title) {
    stopChatPoll(); C.tid = id; C.last = 0;
    $("chatListWrap").hidden = true; $("chatConv").hidden = false; $("chatTitle").textContent = title || "";
    $("chatMsgs").innerHTML = ""; await pullMsgs();
    C.timer = setInterval(pullMsgs, 4000);
    $("chatInput").focus();
  }
  async function pullMsgs() {
    const id = C.tid; if (!id) return;
    try {
      const d = await api(`/api/chat/threads/${id}/messages?after=${C.last}`);
      if (id !== C.tid) return;
      const box = $("chatMsgs"); const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
      if (d.title) $("chatTitle").textContent = d.title;
      d.messages.forEach((m) => {
        C.last = Math.max(C.last, m.id);
        const div = document.createElement("div"); div.className = "msg " + (m.mine ? "me" : "them");
        div.textContent = m.body; const s = document.createElement("small"); s.textContent = fmtTime(m.created_at); div.appendChild(s);
        box.appendChild(div);
      });
      if (d.messages.length && (atEnd || C.last === d.messages[d.messages.length - 1].id)) box.scrollTop = box.scrollHeight;
    } catch (er) { if (er.status === 401) { stopChatPoll(); closeModal("chatModal"); } }
  }
  $("chatForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const body = $("chatInput").value.trim(); if (!body || !C.tid) return;
    $("chatInput").value = "";
    try { await api(`/api/chat/threads/${C.tid}/messages`, { method: "POST", json: { body } }); await pullMsgs(); }
    catch (er) { toast(er.message, "bad"); $("chatInput").value = body; }
  });
  let unreadTimer = null;
  async function pollUnread() {
    if (unreadTimer) clearInterval(unreadTimer);
    const run = async () => {
      if (!S.user) { clearInterval(unreadTimer); unreadTimer = null; return; }
      try { const d = await api("/api/chat/unread"); S.unread = d.unread; renderBadge(); } catch { /* ignore */ }
    };
    await run(); unreadTimer = setInterval(run, 30000);
  }

  /* ---------- المشرف ---------- */
  async function loadAdmin() {
    try {
      const [u, r] = await Promise.all([api("/api/admin/users"), api("/api/admin/reports")]);
      $("adminUsers").innerHTML = u.users.map((x) => `<tr><td>${esc(x.name)}</td><td dir="ltr">${esc(x.email)}</td><td dir="ltr">${esc(x.phone)}</td><td>${x.verified ? "✓" : "—"}</td><td>${esc(fmtDate(x.created_at))}</td><td><button class="btn sm btn-danger" data-deluser="${Number(x.id)}">حذف</button></td></tr>`).join("") || `<tr><td colspan="6">لا مستخدمين</td></tr>`;
      $("adminReports").innerHTML = r.reports.map((x) => `<tr><td>${esc(x.title)} <small>#${Number(x.offer_id)}</small></td><td>${esc(x.reporter)}</td><td>${esc(x.reason)}</td><td><button class="btn sm" data-delrep="${Number(x.id)}">إغلاق</button> <button class="btn sm btn-danger" data-deloffer="${Number(x.offer_id)}">حذف العرض</button></td></tr>`).join("") || `<tr><td colspan="4">لا بلاغات</td></tr>`;
    } catch { /* not admin */ }
  }
  $("adminPanel").addEventListener("click", async (e) => {
    const b = e.target.closest("button"); if (!b) return;
    try {
      if (b.dataset.deluser) { if (!confirm("حذف هذا المستخدم وكل عروضه؟")) return; await api("/api/admin/users/" + b.dataset.deluser, { method: "DELETE" }); }
      else if (b.dataset.delrep) await api("/api/admin/reports/" + b.dataset.delrep, { method: "DELETE" });
      else if (b.dataset.deloffer) { if (!confirm("حذف العرض المبلّغ عنه؟")) return; await api("/api/offers/" + b.dataset.deloffer, { method: "DELETE" }); }
      else return;
      toast("تم", "ok"); loadAdmin(); loadOffers();
    } catch (er) { toast(er.message, "bad"); }
  });

  boot();
})();
