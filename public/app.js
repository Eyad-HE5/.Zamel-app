(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const MAX_IMAGES = 5;
  const MAX_BYTES = 1.5 * 1024 * 1024;
  const IMG_TYPES = ["image/jpeg", "image/png", "image/webp"];

  let me = null;
  let offers = [];
  let activeFilter = "الكل";
  let coords = null;
  let challenge = null;
  let selectedFiles = [];
  let thumbUrls = [];
  let resendTimer = null;

  /* ---------- أدوات ---------- */
  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  const toLocal = (p) => (p && p.startsWith("+966") ? "0" + p.slice(4) : p || "");

  async function api(path, opts = {}) {
    const res = await fetch(path, { credentials: "same-origin", ...opts });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || "حدث خطأ، حاول مرة أخرى");
      err.status = res.status;
      throw err;
    }
    return data;
  }
  const postJson = (path, body) =>
    api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  const openModal = (id) => $(id).classList.add("open");
  const closeModal = (id) => $(id).classList.remove("open");

  function showError(el, msg) {
    el.textContent = msg;
    el.hidden = !msg;
  }

  /* ---------- الموقع ---------- */
  function locPref() { try { return localStorage.getItem("zamel_loc"); } catch { return null; } }
  function setLocPref(v) { try { localStorage.setItem("zamel_loc", v); } catch { /* تجاهل */ } }

  function requestCoords() {
    if (!navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        coords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        updateLocationBadge();
        renderOffers();
      },
      () => updateLocationBadge()
    );
  }
  function updateLocationBadge() {
    const el = $("locationStatusBadge");
    const pref = locPref();
    if (pref === "accepted") {
      el.textContent = coords ? "الموقع: مفعّل — العروض مرتبة من الأقرب" : "الموقع: جارٍ التحديد...";
    } else if (pref === "denied") {
      el.textContent = "الموقع: مرفوض";
    } else {
      el.textContent = "الموقع: غير محدد";
    }
  }
  function distanceKm(a, b) {
    const R = 6371, rad = (x) => (x * Math.PI) / 180;
    const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  /* ---------- الحساب ---------- */
  function showView(name) {
    document.querySelectorAll("#authModal .view").forEach((f) => { f.hidden = f.dataset.view !== name; });
    $("authTitle").textContent = name === "login" ? "تسجيل الدخول" : name === "register" ? "إنشاء حساب" : "رمز التحقق";
    showError($("authError"), "");
  }
  function startResendCooldown() {
    const btn = $("resendBtn");
    let left = 30;
    clearInterval(resendTimer);
    btn.disabled = true;
    btn.textContent = `إعادة الإرسال بعد ${left} ثانية`;
    resendTimer = setInterval(() => {
      left -= 1;
      if (left <= 0) {
        clearInterval(resendTimer);
        btn.disabled = false;
        btn.textContent = "إعادة إرسال الرمز";
      } else {
        btn.textContent = `إعادة الإرسال بعد ${left} ثانية`;
      }
    }, 1000);
  }
  function goToOtp(phone, ch) {
    challenge = ch;
    $("otpPhoneShown").textContent = phone;
    $("otpCode").value = "";
    showView("otp");
    startResendCooldown();
    $("otpCode").focus();
  }

  document.querySelectorAll("[data-switch]").forEach((a) =>
    a.addEventListener("click", (e) => { e.preventDefault(); showView(a.dataset.switch); })
  );

  $("loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    showError($("authError"), "");
    try {
      const phone = $("loginPhone").value.trim();
      const data = await postJson("/api/auth/login", { phone, password: $("loginPassword").value });
      goToOtp(phone, data.challenge);
    } catch (err) { showError($("authError"), err.message); }
  });

  $("registerForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    showError($("authError"), "");
    try {
      const phone = $("regPhone").value.trim();
      const data = await postJson("/api/auth/register", {
        name: $("regName").value.trim(),
        phone,
        password: $("regPassword").value,
      });
      goToOtp(phone, data.challenge);
    } catch (err) { showError($("authError"), err.message); }
  });

  $("otpForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    showError($("authError"), "");
    try {
      const data = await postJson("/api/auth/verify", { challenge, code: $("otpCode").value });
      me = data.user;
      challenge = null;
      ["loginPassword", "regPassword", "otpCode"].forEach((id) => { $(id).value = ""; });
      closeModal("authModal");
      renderAuth();
      await loadOffers();
    } catch (err) { showError($("authError"), err.message); }
  });

  $("resendBtn").addEventListener("click", async () => {
    try {
      await postJson("/api/auth/resend", { challenge });
      showError($("authError"), "");
      startResendCooldown();
    } catch (err) { showError($("authError"), err.message); }
  });

  async function logout() {
    try { await postJson("/api/auth/logout", {}); } catch { /* تجاهل */ }
    me = null;
    renderAuth();
    await loadOffers();
  }

  function renderAuth() {
    const btn = $("authBtn");
    if (me) {
      $("userInfoBar").innerHTML =
        `المستخدم: <strong>${esc(me.name)}</strong> (<span dir="ltr">${esc(toLocal(me.phone))}</span>)` +
        (me.admin ? ' — <strong style="color:#b45309;">مشرف</strong>' : "");
      btn.textContent = "خروج";
      btn.onclick = logout;
    } else {
      $("userInfoBar").innerHTML = "أهلاً بك في <strong>زمل</strong> — سجّل دخولك لنشر عروضك وعرض أرقام التواصل.";
      btn.textContent = "تسجيل الدخول";
      btn.onclick = () => { showView("login"); openModal("authModal"); };
    }
    $("adminPanel").classList.toggle("active", !!(me && me.admin));
    if (me && me.admin) loadAdminUsers();
  }

  async function loadAdminUsers() {
    try {
      const { users } = await api("/api/admin/users");
      $("adminUsersBody").innerHTML = users
        .map((u) => `<tr><td>${esc(u.name)}</td><td dir="ltr" style="text-align:right;">${esc(toLocal(u.phone))}</td><td>${u.verified ? "نعم" : "لا"}</td><td>${esc(new Date(u.created_at).toLocaleDateString("ar-SA"))}</td></tr>`)
        .join("");
    } catch { /* تجاهل */ }
  }

  /* ---------- العروض ---------- */
  async function loadOffers() {
    try {
      const data = await api("/api/offers");
      offers = data.offers;
    } catch { offers = []; }
    renderOffers();
  }

  function renderOffers() {
    const grid = $("listingsGrid");
    const t = Date.now();
    let list = offers.filter((o) => activeFilter === "الكل" || o.cat === activeFilter)
      .map((o) => ({
        o,
        km: coords && o.lat != null ? distanceKm(coords, { lat: o.lat, lng: o.lng }) : null,
      }));
    if (coords) list.sort((a, b) => (a.km ?? Infinity) - (b.km ?? Infinity));

    if (!list.length) {
      grid.innerHTML = '<div class="empty">لا توجد عروض في هذا القسم حالياً.</div>';
      return;
    }

    grid.innerHTML = list.map(({ o, km }) => {
      const imgs = (o.images || []).map((id) => `<img src="/api/images/${Number(id)}" alt="${esc(o.title)}" loading="lazy" />`).join("");
      const count = (o.images || []).length > 1 ? `<span class="img-count">📷 ${(o.images || []).length}</span>` : "";
      const slotText = o.unlimited ? "عدد غير محدد" : `المطلوب: ${Number(o.slots)}`;
      const daysLeft = Math.max(1, Math.ceil((new Date(o.expires_at).getTime() - t) / 86400000));
      const dist = km != null ? ` • يبعد ${km < 1 ? "أقل من 1" : Math.round(km)} كم` : "";
      const contact = o.contact_phone
        ? `<div class="card-actions">
             <a class="btn btn-call" href="tel:${esc(o.contact_phone)}">📞 اتصال</a>
             <a class="btn btn-chat" href="https://wa.me/${esc(o.contact_phone.replace("+", ""))}" target="_blank" rel="noopener noreferrer">💬 واتساب</a>
           </div>`
        : `<button class="btn btn-primary full" data-login>سجّل دخولك لعرض رقم التواصل</button>`;
      const del = o.mine || (me && me.admin)
        ? `<button class="btn btn-danger full del-btn" data-del="${Number(o.id)}">🗑️ حذف العرض</button>`
        : "";
      return `
        <div class="listing-card">
          <div class="gallery-wrap"><div class="gallery">${imgs}</div>${count}</div>
          <div class="listing-body">
            <div class="badges">
              <span class="badge-cat">${esc(o.cat)}</span>
              <span class="badge-slot">${slotText}</span>
            </div>
            <div class="listing-title">${esc(o.title)}</div>
            <div class="listing-desc">${esc(o.description)}</div>
            <div class="listing-meta">المعلن: <strong>${esc(o.author)}</strong> • متبقي ${daysLeft} يوم${dist}</div>
            ${contact}
            ${del}
          </div>
        </div>`;
    }).join("");
  }

  $("listingsGrid").addEventListener("click", async (e) => {
    if (e.target.closest("[data-login]")) { showView("login"); openModal("authModal"); return; }
    const delBtn = e.target.closest("[data-del]");
    if (delBtn && confirm("حذف هذا العرض نهائياً؟")) {
      try {
        await api(`/api/offers/${Number(delBtn.dataset.del)}`, { method: "DELETE" });
        await loadOffers();
      } catch (err) { alert(err.message); }
    }
  });

  document.querySelectorAll(".filter-btn").forEach((btn) =>
    btn.addEventListener("click", () => {
      activeFilter = btn.dataset.cat;
      document.querySelectorAll(".filter-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      renderOffers();
    })
  );

  /* ---------- نشر عرض + عدة صور ---------- */
  function openOffer() {
    if (!me) {
      showView("login");
      openModal("authModal");
      return;
    }
    $("offerPhone").value = toLocal(me.phone);
    showError($("offerError"), "");
    openModal("offerModal");
  }

  function renderThumbs() {
    thumbUrls.forEach((u) => URL.revokeObjectURL(u));
    thumbUrls = selectedFiles.map((f) => URL.createObjectURL(f));
    $("thumbs").innerHTML = thumbUrls
      .map((u, i) => `<div class="thumb"><img src="${u}" alt="" /><button type="button" data-rm="${i}" aria-label="حذف الصورة">×</button></div>`)
      .join("");
  }

  $("offerImgFile").addEventListener("change", (e) => {
    const err = $("offerError");
    showError(err, "");
    for (const f of Array.from(e.target.files)) {
      if (selectedFiles.length >= MAX_IMAGES) { showError(err, `الحد الأقصى ${MAX_IMAGES} صور`); break; }
      if (!IMG_TYPES.includes(f.type)) { showError(err, "الأنواع المسموحة: JPG وPNG وWEBP"); continue; }
      if (f.size > MAX_BYTES) { showError(err, "إحدى الصور أكبر من 1.5 ميجا"); continue; }
      selectedFiles.push(f);
    }
    e.target.value = "";
    renderThumbs();
  });

  $("thumbs").addEventListener("click", (e) => {
    const rm = e.target.closest("[data-rm]");
    if (!rm) return;
    selectedFiles.splice(Number(rm.dataset.rm), 1);
    renderThumbs();
  });

  $("offerUnlimited").addEventListener("change", (e) => {
    $("offerSlots").disabled = e.target.checked;
    $("offerSlots").required = !e.target.checked;
  });

  $("offerForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = $("offerError");
    showError(err, "");
    if (!selectedFiles.length) { showError(err, "أضف صورة واحدة على الأقل"); return; }

    const fd = new FormData();
    fd.append("cat", $("offerCat").value);
    fd.append("title", $("offerTitle").value.trim());
    fd.append("description", $("offerDesc").value.trim());
    fd.append("unlimited", $("offerUnlimited").checked ? "true" : "false");
    fd.append("slots", $("offerSlots").value);
    fd.append("contact_phone", $("offerPhone").value.trim());
    if (coords) {
      fd.append("lat", coords.lat.toFixed(2));
      fd.append("lng", coords.lng.toFixed(2));
    }
    selectedFiles.forEach((f) => fd.append("images", f));

    const btn = $("offerSubmit");
    btn.disabled = true;
    try {
      await api("/api/offers", { method: "POST", body: fd });
      e.target.reset();
      $("offerSlots").disabled = false;
      selectedFiles = [];
      renderThumbs();
      closeModal("offerModal");
      await loadOffers();
    } catch (ex) {
      if (ex.status === 401) { me = null; renderAuth(); closeModal("offerModal"); showView("login"); openModal("authModal"); }
      showError(err, ex.message);
    } finally {
      btn.disabled = false;
    }
  });

  /* ---------- عام ---------- */
  document.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", () => closeModal(b.dataset.close)));
  $("publishBtn").addEventListener("click", openOffer);
  $("heroPublish").addEventListener("click", openOffer);
  $("locAccept").addEventListener("click", () => { setLocPref("accepted"); closeModal("locationModal"); requestCoords(); updateLocationBadge(); });
  $("locDeny").addEventListener("click", () => { setLocPref("denied"); closeModal("locationModal"); updateLocationBadge(); });

  async function init() {
    try {
      const data = await api("/api/me");
      me = data.user;
    } catch { me = null; }
    renderAuth();
    updateLocationBadge();
    if (!locPref()) openModal("locationModal");
    if (locPref() === "accepted") requestCoords();
    await loadOffers();
  }
  init();
})();
