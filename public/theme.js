/* يطبّق مظهر الموقع (أبيض/أسود) قبل رسم الصفحة لتفادي الوميض */
(function () {
  try {
    var t = localStorage.getItem("zamel_theme");
    if (t === "dark" || t === "light") document.documentElement.setAttribute("data-theme", t);
  } catch (e) { /* التخزين غير متاح: يبقى المظهر تلقائياً */ }
})();
