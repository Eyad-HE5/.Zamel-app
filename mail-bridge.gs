// جسر إرسال الإيميل لموقع زمل — يرسل من حساب جيميلك مجاناً (حوالي 100 رسالة يومياً).
// الصق هذا الكود كما هو في Google Apps Script، وغيّر السر فقط.
const SECRET = "ضع-هنا-كلمة-سر-طويلة-من-اختيارك";   // لازم تطابق GAS_SECRET في Render

function doPost(e) {
  try {
    const d = JSON.parse(e.postData.contents);
    if (d.secret !== SECRET) return ContentService.createTextOutput("denied");
    if (!d.to || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(d.to)) return ContentService.createTextOutput("bad");
    MailApp.sendEmail({
      to: d.to,
      subject: String(d.subject || "زمل").slice(0, 200),
      body: String(d.text || ""),
      htmlBody: String(d.html || ""),
      name: String(d.name || "زمل"),
    });
    return ContentService.createTextOutput("ok");
  } catch (err) {
    return ContentService.createTextOutput("error");
  }
}
