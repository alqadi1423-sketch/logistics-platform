# دليل التكامل مع المنصة (API وWebhooks)

هذا الدليل لربط متجرك الإلكتروني أو نظامك بالمنصة: إنشاء الطلبات
تلقائيًا، متابعة حالتها، واستقبال إشعارات فورية عند تغيّرها.
المواصفة الكاملة للنقاط في [openapi.yaml](openapi.yaml).

## المفاهيم الأساسية

- **معرّف المتجر** (`merchantId`): يظهر في لوحة التحكم ومسارات الـ API.
- **مفتاح API**: سر يبدأ بـ `lk_` ينشئه مدير المتجر من قسم
  «التكامل مع متجرك» في اللوحة، بصلاحيات محدودة:
  - `orders:write` — إنشاء الطلبات.
  - `orders:read` — قراءة الطلبات والبحث بمرجع المتجر.
  - `reports:read` — التقرير اليومي.
  المفتاح يعمل لمتجره فقط وعلى هذه النقاط فقط؛ لا يفتح اللوحة ولا
  إدارة المستخدمين ولا المناديب. يظهر مرة واحدة عند إنشائه (نحفظ
  تجزئته فقط)، ويمكن إلغاؤه في أي وقت من اللوحة فيتوقف فورًا.
  حد المعدل الافتراضي ٣٠٠ طلب/دقيقة لكل مفتاح (رد `429` مع
  `Retry-After` عند التجاوز).
- **`externalRef`**: رقم الطلب في متجرك. اختياري لكنه موصى به:
  فريد داخل متجرك، فإعادة إرسال نفس الطلب ترد `400` بدل إنشاء
  طلب مكرر، ويمكنك جلب الطلب به مباشرة. يقبل أيضًا في استيراد CSV.
- **المال بالهللات**: `codAmountMinor: 15000` تعني ١٥٠٫٠٠ ر.س.
- **الأخطاء**: `{ "error": { "code": "...", "message": "..." } }`
  مع حالة HTTP مناسبة (400 تحقق، 401 مفتاح غير صالح/ملغي،
  403 صلاحية ناقصة أو متجر مختلف، 404 غير موجود، 429 حد معدل).

## إنشاء طلب من متجرك

```bash
curl -X POST "https://YOUR-DOMAIN/merchants/$MERCHANT_ID/orders" \
  -H "Authorization: Bearer lk_..." \
  -H "Content-Type: application/json" \
  -d '{
    "externalRef": "STORE-1001",
    "customerName": "سارة العتيبي",
    "customerPhone": "0500000000",
    "pickupAddress": "مستودع المتجر — حي الصناعية",
    "dropoffAddress": "حي النرجس، شارع الأمير محمد",
    "items": [{ "description": "صندوق هدايا", "quantity": 1 }],
    "codAmountMinor": 15000
  }'
```

الرد `201` وفيه الطلب كاملًا مع `id` و`trackingToken` (رابط تتبع
العميل `/track/<token>`). لإعادة محاولة آمنة عند انقطاع الشبكة
أرسل ترويسة `Idempotency-Key` فريدة لكل طلب؛ إعادة نفس الطلب
بنفس المفتاح ترد نفس النتيجة دون إنشاء مكرر.

## قراءة الطلبات والتقرير

```bash
# كل الطلبات
curl "https://YOUR-DOMAIN/merchants/$MERCHANT_ID/orders" \
  -H "Authorization: Bearer lk_..."

# طلب واحد بمرجع متجرك
curl "https://YOUR-DOMAIN/merchants/$MERCHANT_ID/orders/by-external-ref/STORE-1001" \
  -H "Authorization: Bearer lk_..."

# التقرير اليومي (صلاحية reports:read)
curl "https://YOUR-DOMAIN/merchants/$MERCHANT_ID/reports/daily?date=2026-12-14" \
  -H "Authorization: Bearer lk_..."
```

حالات الطلب: `new` جديد، `assigned` مُسند لمندوب، `picked_up`
استلمه المندوب، `in_transit` في الطريق، `delivered` تم التسليم،
`failed` تعذر التسليم، `returned` مرتجع، `cancelled` ملغي.

## Webhooks: إشعارات فورية إلى نظامك

سجّل رابط استقبال من اللوحة (قسم التكامل) أو بالـ API بجلسة مدير.
الرابط يجب أن يكون **HTTPS** ويشير إلى مضيف عام (نرفض العناوين
الداخلية والمحلية حمايةً من SSRF، ونتحقق عند التسجيل وعند كل
إرسال). سر التوقيع `whsec_...` يظهر مرة واحدة — احفظه في نظامك.

الأحداث:

| الحدث | متى |
|---|---|
| `order.created` | إنشاء طلب جديد |
| `order.status_changed` | أي تغيّر حالة بعد الإنشاء |
| `order.delivered` | تم التسليم (مع `status_changed` أيضًا) |
| `order.failed` | تعذر التسليم (مع `status_changed` أيضًا) |
| `cod.handed_over` | سلّم مندوب نقدًا محصّلًا للمتجر |

شكل الإرسال: `POST` بجسم JSON:

```json
{
  "id": "delivery-id",
  "event": "order.delivered",
  "createdAt": "2026-12-14T10:00:00.000Z",
  "merchantId": "...",
  "data": {
    "order": {
      "id": "...",
      "externalRef": "STORE-1001",
      "status": "delivered",
      "previousStatus": "in_transit",
      "driverId": "...",
      "codAmountMinor": 15000,
      "createdAt": "...",
      "updatedAt": "..."
    }
  }
}
```

الحمولة لا تحتوي رمز تتبع العميل ولا رمز تأكيد التسليم أبدًا.

### التحقق من التوقيع

كل إرسال يحمل الترويسات:

- `x-webhook-id`: معرّف الإرسال (استخدمه لمنع معالجة المكرر).
- `x-webhook-event`: اسم الحدث.
- `x-webhook-timestamp`: وقت الإرسال بثواني Unix.
- `x-webhook-signature`: `sha256=` + HMAC-SHA256 بسر التوقيع على
  النص `"<timestamp>.<الجسم الخام كما وصل>"`.

تحقق دائمًا قبل المعالجة: احسب التوقيع وقارنه بمقارنة ثابتة
الزمن، وارفض الطوابع الأقدم من ٥ دقائق (نافذة إعادة التشغيل).
مثال Node:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(secret, timestamp, rawBody, signatureHeader) {
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected =
    "sha256=" +
    createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(signatureHeader ?? "");
  return a.length === b.length && timingSafeEqual(a, b);
}
```

مهم: احسب التوقيع على **الجسم الخام** قبل أي تحليل JSON وإعادة
تسلسل، وإلا اختلف التوقيع.

### إعادة المحاولة والتعطيل التلقائي

- رد بـ `2xx` خلال ١٠ ثوانٍ لاعتبار الإرسال ناجحًا. التحويلات
  (3xx) لا تُتبع وتُعد فشلًا.
- عند الفشل نعيد المحاولة بتراجع أسي (٣٠ ثانية، دقيقة، دقيقتان…)
  حتى ٥ محاولات، ثم يُسجل الإرسال فاشلًا في سجل الإرسال باللوحة
  مع آخر خطأ وحالة HTTP.
- بعد ٥ إرسالات فاشلة متتالية يُعطَّل الـ Webhook تلقائيًا
  (يظهر السبب في اللوحة) حتى يعيد المدير تفعيله. أي إرسال ناجح
  يصفّر العداد.
- زر «اختبار» في اللوحة يرسل حدث `webhook.test` فورًا للتحقق من
  الاستقبال والتوقيع قبل الاعتماد عليه.
- قد يصل الحدث نفسه أكثر من مرة (إعادة محاولة بعد مهلة مثلًا)؛
  اجعل المعالجة آمنة عند التكرار باستخدام `x-webhook-id` أو
  `externalRef` + الحالة.

## ملاحظات أمان وتشغيل

- سر توقيع الـ Webhook لا يمكن حفظه مجزأً فقط (نحتاجه لحساب
  التوقيع)، فلا يظهر في أي رد بعد إنشائه. مع
  `WEBHOOK_SECRET_ENCRYPTION_KEY` (٣٢ بايت base64) يُحفظ مشفرًا
  AES-256-GCM في القاعدة (موجة ٢، G-26)؛ الصفوف القديمة النصية
  تبقى عاملة حتى التدوير. تدوير السر
  (`POST /merchants/{id}/webhooks/{webhookId}/rotate-secret`،
  مخطط في OpenAPI) يصدر سرًا جديدًا يظهر مرة واحدة ويوقف القديم
  فورًا — حدّث مستقبِلك قبل التدوير أو مباشرة بعده.
- مفاتيح API مجزأة SHA-256؛ فقدان المفتاح يعني إنشاء مفتاح جديد
  وإلغاء القديم، لا استرجاعه.
- للتجربة المحلية فقط يمكن السماح بروابط HTTP عبر
  `WEBHOOK_ALLOW_HTTP=1` (يرفض الإقلاع إن فُعّل في الإنتاج).
- الإرسال يثبّت الاتصال على عناوين IP المفحوصة نفسها (تجاوز
  `lookup` في طلب HTTPS) مع بقاء اسم المضيف لشهادة TLS، فلا
  نافذة إعادة ربط DNS بين الفحص والاتصال (G-26).


## حدود المعدل والمقاييس

- حدود متعددة الأبعاد (G-25): IP للمسارات غير المصادقة، ولكل
  متجر (`RATE_LIMIT_PER_MERCHANT_PER_MINUTE`، افتراضي ٦٠٠/دقيقة)
  ولكل مستخدم (`RATE_LIMIT_PER_USER_PER_MINUTE`، ٣٠٠/دقيقة)
  إضافة لحد مفتاح API. التجاوز `429` مع `Retry-After`.
- `GET /metrics` (مخطط، G-18): نص Prometheus؛ Bearer
  `METRICS_TOKEN` عند تعيينه. ليس للمستهلكين — للمشغل فقط.
