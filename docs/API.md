# دليل التكامل مع المنصة (API وWebhooks)

هذا الدليل لربط متجرك الإلكتروني أو نظامك بالمنصة: إنشاء الطلبات
تلقائيًا، متابعة حالتها، واستقبال إشعارات فورية عند تغيّرها.
المواصفة الكاملة للنقاط في [openapi.yaml](openapi.yaml) (225 عملية).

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

الأحداث (موجة ٦: كتالوج كامل؛ القائمة المرجعية هي تعداد
`WebhookEvent` في [openapi.yaml](openapi.yaml) وثابت
`WEBHOOK_EVENTS` في حزمة SDK). كل حمولة `data` مبنية بقائمة حقول
صريحة: معرّفات وحالات ومبالغ بالهللات وطوابع زمنية فقط — لا رموز
تتبع/تأكيد، لا أسرار، لا أسباب/ملاحظات نصية حرة، لا بيانات عميل
شخصية (اسم/جوال/عنوان)، لا مراجع دفع، لا روابط إعادة توجيه، لا
هويات ضريبية/QR. ويُصفّى أي مفتاح بشكل سرّي مرة أخرى عند الإدراج
في قائمة الإرسال دفاعًا إضافيًا.

**الطلبات والنقد والمرتجعات**

| الحدث | متى | `data` |
|---|---|---|
| `order.created` | إنشاء طلب جديد | `order{id, externalRef, status, previousStatus, driverId, codAmountMinor, createdAt, updatedAt}` |
| `order.status_changed` | أي تغيّر حالة بعد الإنشاء | نفس `order` |
| `order.delivered` | تم التسليم (مع `status_changed` أيضًا) | نفس `order` |
| `order.failed` | تعذر التسليم (مع `status_changed` أيضًا) | نفس `order` |
| `cod.handed_over` | سلّم مندوب نقدًا محصّلًا للمتجر | `handover{id, driverId, amountMinor, at}` |
| `cod.handover_acknowledged` | أكّد المندوب التسليم النقدي | `handover{id, driverId, amountMinor, ackStatus, at, acknowledgedAt, disputedAt, disputeResolvedAt}` |
| `cod.handover_disputed` | اعترض المندوب على التسليم (سبب الاعتراض لا يُرسل) | نفس `handover` |
| `cod.handover_dispute_resolved` | حسم المدير الاعتراض | نفس `handover` |
| `cash_adjustment.recorded` | تعديل نقدي (نقص/زيادة/عكس تسليم/تصحيح) | `cashAdjustment{id, driverId, kind, amountMinor (موقّع), magnitudeMinor, handoverId, collectionId, status, at}` |
| `debt.collected` | تحصيل لاحق لدين عميل (جزئي COD) | `debtCollection{id, orderId, collectionId, collectedBy, driverId, amountMinor, outstandingMinor (المتبقي), at}` |
| `debt.written_off` | شطب (جزء من) دين عميل | `debtWriteOff{id, orderId, collectionId, amountMinor, outstandingMinor, at}` |
| `return.reported` | أُبلغ عن مرتجع (بأي مسار إرجاع) | `return{id, orderId, driverId, status, reasonCode, disposition, createdAt, receivedBackAt}` |
| `return.confirmed` | أكّد المدير استلام المرتجع وتصريفه | نفس `return` مع `disposition` (`restock`/`damaged`/`dispose` أو `null`) |

**المناطق والفروع والتسعير وأجر المندوب والفترات**

| الحدث | متى | `data` |
|---|---|---|
| `zone.created` / `zone.updated` / `zone.deleted` | إنشاء/تعديل/حذف منطقة توصيل | `zone{id, name, description, active, createdAt, updatedAt}` |
| `branch.created` / `branch.updated` / `branch.deleted` | إنشاء/تعديل/حذف فرع (المرتبط بطلبات يُعطَّل بـ `branch.updated` مع `active:false`) | `branch{id, name, code, city, active, createdAt, updatedAt}` (بلا عنوان/جوال/إحداثيات) |
| `pricing_policy.updated` | حفظ سياسة التسعير/أجر المندوب | `pricingPolicy{id, enabled, currency, deliveryFee, driverPay, version, previousVersion, createdAt, updatedAt}` |
| `driver_earning.recorded` | استحقاق أجر مندوب عن نتيجة (تسليم/محاولة فاشلة/مرتجع) | `driverEarning{id, driverId, orderId, kind, amountMinor, baseMinor, commissionMinor, collectedMinor, currency, policyVersion, at}` |
| `financial_period.closed` / `financial_period.reopened` | إغلاق/إعادة فتح فترة مالية | `financialPeriod{id, periodStart, periodEnd, status, closedAt, reopenedAt}` |

**طلبات البيانات والاشتراك والفوترة والدفع**

| الحدث | متى | `data` |
|---|---|---|
| `data_request.created` | إنشاء طلب حقوق بيانات | `dataRequest{id, type, status, previousStatus, requestedAt, decidedAt, completedAt, anonymizedOrders}` (بلا `subjectRef` أبدًا) |
| `data_request.status_changed` | تغيّر حالة طلب البيانات | نفس `dataRequest` |
| `merchant.suspended` / `merchant.reactivated` | إيقاف/إعادة تفعيل المتجر من إدارة المنصة | `merchant{id, status, suspendedAt}` |
| `subscription.trial_extended` | تمديد التجربة | `subscription{...}` + `extendedDays` |
| `subscription.plan_changed` | تغيير الباقة | `subscription{...}` + `previousPlanId, planSlug` |
| `subscription.cancelled` | إلغاء الاشتراك (فوري أو بنهاية الفترة: انظر `cancelAtPeriodEnd`) | `subscription{...}` |
| `subscription.reactivated` | إعادة تفعيل الاشتراك/إلغاء الإلغاء المجدول | `subscription{...}` |
| `subscription.status_changed` | انتقال تلقائي: انتهاء فترة ← `past_due`، إلغاء بنهاية الفترة ← `cancelled`، سداد ← عودة `active` | `subscription{...}` + `previousStatus` |
| `invoice.generated` | إنشاء فاتورة جديدة فعلًا (لا عند إعادة طلب نفس الفترة) | `invoice{...}` |
| `invoice.issued` | إصدار مسودة | `invoice{...}` |
| `invoice.payment_recorded` | تسجيل دفعة (يدوية أو عبر مزوّد دفع) | `invoice{...}` + `payment{amountMinor, method, at}` |
| `invoice.paid` | سُددت الفاتورة بالكامل (مع `payment_recorded` أو إشعار دائن) | `invoice{...}` |
| `invoice.voided` | إلغاء فاتورة | `invoice{...}` + `previousStatus` |
| `invoice.overdue` | أول انتقال إلى متأخرة في مسح التحصيل | `invoice{...}` + `previousStatus` |
| `invoice.credit_note_issued` | إصدار وتطبيق إشعار دائن | `invoice{...}` + `creditNote{id, number, amountMinor, status, createdAt, appliedAt}` |
| `checkout_session.created` / `checkout_session.cancelled` / `checkout_session.completed` / `checkout_session.expired` | دورة جلسة دفع فاتورة | `checkoutSession{id, invoiceId, provider, status, amountMinor, currency, createdAt, expiresAt, completedAt}` (بلا روابط نجاح/إلغاء) |
| `payment.succeeded` / `payment.failed` | حدث دفع موثّق من المزوّد طُبّق فعلًا (المكرر/المرفوض لا يولّد حدثًا) | `payment{checkoutSessionId, invoiceId, provider, amountMinor, currency, at}` |
| `refund.requested` / `refund.cancelled` / `refund.succeeded` / `refund.failed` | دورة استرداد | `refund{id, invoiceId, amountMinor, currency, status, provider, requestedAt, resolvedAt}` (النجاح يضيف `invoice{id, number, status, balanceMinor}`) |

حيث `subscription{...}` =
`{id, planId, status, trialEndsAt, currentPeriodStart,
currentPeriodEnd, cancelAtPeriodEnd, cancelledAt, createdAt,
updatedAt}` و`invoice{...}` = `{id, number, subscriptionId, planId,
status, periodStart, periodEnd, subtotalMinor, vatRateBps, vatMinor,
totalMinor, currency, amountPaidMinor, amountCreditedMinor,
amountRefundedMinor, balanceMinor, issuedAt, dueAt, paidAt,
createdAt, updatedAt}`.

**كيانات موجة ٥**

| الحدث | متى | `data` |
|---|---|---|
| `customer_address.created` / `customer_address.updated` / `customer_address.deleted` | دفتر عناوين العملاء | `customerAddress{id, label, city, zoneId, active, createdAt, updatedAt}` (بلا اسم/جوال/عنوان العميل) |
| `recurring_template.created` / `recurring_template.updated` / `recurring_template.deleted` | قوالب الطلبات المتكررة | `recurringTemplate{id, name, active, cadence, intervalCount, nextRunAt, endsAt, generationCount, createdAt, updatedAt}` (بلا حمولة الطلب) |
| `recurring_orders.generated` | توليد طلبات متكررة مستحقة (كل طلب يولّد `order.created` أيضًا) | `{generated[{templateId, orderId, occurrence}], skippedExisting, templatesDue}` |
| `vehicle.created` / `vehicle.updated` / `vehicle.deleted` | سجل المركبات | `vehicle{id, plate, label, type, capacityKg, capacityOrders, maintenanceDueAt, insuranceDueAt, active, assignedDriverId, createdAt, updatedAt}` |
| `driver_shift.created` / `driver_shift.updated` / `driver_shift.deleted` | ورديات المناديب | `driverShift{id, driverId, vehicleId, startsAt, endsAt, status, createdAt, updatedAt}` |
| `inbox_alert.created` | تنبيه صندوق وارد جديد من المسح | `inboxAlert{id, kind, severity, status, previousStatus, orderId, driverId, snoozedUntil, resolvedAt, createdAt, updatedAt}` (بلا عنوان/نص التنبيه) |
| `inbox_alert.status_changed` | تأكيد/تأجيل/حل يدوي، أو حل تلقائي، أو إعادة فتح بعد التأجيل | نفس `inboxAlert` |
| `config.imported` | استيراد حزمة إعدادات (مناطق/فروع/تسعير) — حدث واحد مجمّع بدل أحداث لكل صف | `configImport{zonesCreated, zonesUpdated, branchesCreated, branchesUpdated, pricingImported}` |

**ليست أحداث Webhook عمدًا:** تغييرات MFA/المصادقة (حالة أمان
مستخدم؛ ومدير المنصة بلا متجر)، إدارة مفاتيح API ونقاط Webhook
نفسها (إعدادات أمان)، الفلاتر المحفوظة (خاصة بصاحبها)، أعلام
الميزات وكتالوج الباقات (على مستوى المنصة)، وموقع المندوب
(عالي التكرار وخصوصية). تقدّم معالج الإعداد (onboarding) أيضًا
حالة واجهة للمدير فقط ولا يولّد حدثًا؛ خطواته تولّد أحداث
الكيانات نفسها (فرع/منطقة/تسعير).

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

الحمولة لا تحتوي رمز تتبع العميل ولا رمز تأكيد التسليم أبدًا،
ولا أي سر أو بيانات عميل شخصية في أي حدث من الكتالوج أعلاه.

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

## حزمة SDK لجافاسكربت

عميل جاهز بلا أي اعتماديات في `sdk/client.mjs`، مولّد من
[openapi.yaml](openapi.yaml) (لا يُحرَّر يدويًا):

```bash
npm run sdk:generate   # إعادة التوليد بعد أي تغيير في OpenAPI
npm run sdk:check      # يفشل إن كان العميل المحفوظ قديمًا
```

```js
import { LogisticsClient, WEBHOOK_EVENTS } from "./sdk/client.mjs";

const client = new LogisticsClient({
  baseUrl: "https://YOUR-DOMAIN",
  apiKey: "lk_...", // أو token: رمز جلسة من POST /login
});
const { order } = await client.postMerchantsByMerchantIdOrders({
  merchantId,
  body: { externalRef: "STORE-1001", /* ... */ },
  headers: { "Idempotency-Key": "store-1001-create" },
});
```

طريقة لكل عملية OpenAPI باسم `<method><PathSegments>` مع
`By<Param>` لمعلمات المسار، وأنواع JSDoc، وخطأ
`LogisticsApiError` بحالة HTTP ورمز الخطأ عند أي رد غير ناجح.
التفاصيل في `sdk/README.md`.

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

## الفروع والملصقات وذكاء العمليات (موجة ٤)

نقاط جلسة مستخدم (ليست لمفتاح API)، وكلها معزولة بمتجرها:

- **الفروع** (مدير فقط): `POST/GET /merchants/{id}/branches`،
  `GET/POST/DELETE /merchants/{id}/branches/{branchId}`. الفرع المرتبط
  بطلبات لا يُحذف بل يُعطَّل (`active:false`). إنشاء/تعديل الطلب يقبل
  `branchId` اختياريًا (يُتحقق أنه لمتجرك ونشط)، وقائمة الطلبات
  والتقرير اليومي يقبلان `?branchId=`؛ تقرير الفرع ينسب النقد المرتبط
  بطلبات الفرع فقط (التسليمات/التعديلات على مستوى المندوب بلا فرع
  فتُستبعد بدل تخمينها).
- **ملصق الطلب**: `GET /merchants/{id}/orders/{orderId}/label`
  (مدير/موظف) يعيد رقم الطلب وباركود Code 128-B بصيغة SVG واسم العميل
  وعنوان التسليم واسم الفرع ومبلغ التحصيل. **المسح**:
  `GET /merchants/{id}/orders/by-order-number/{orderNumber}` يجد الطلب
  برقمه داخل متجرك فقط (المندوب يرى المسند إليه فقط).
- **اقتراح تسلسل مسار** (مدير فقط):
  `POST /merchants/{id}/operations/route-suggestion` بجسم اختياري
  `{driverId, source: "driver"|"unassigned", orderIds, startLocation,
  maxStops}`. أقرب جار ثم تحسين 2-opt على إحداثيات التسليم، واعٍ
  بسعة المندوب ومناطقه؛ الطلبات بلا إحداثيات تُسرد منفصلة. اقتراح
  فقط — لا يُسند ولا يغيّر شيئًا، والمسافات تقدير خط مستقيم.
- **مؤشرات شذوذ النقد** (مدير فقط):
  `GET /merchants/{id}/operations/cash-anomalies?from&to` مع عتبات
  قابلة للضبط (`minCollections`, `partialRateThreshold`,
  `shortageCountThreshold`, `shortageMinorThreshold`,
  `outstandingMinorThreshold`). العتبات الافتراضية مقترح بانتظار
  اعتماد المالك، والعلم دعوة للمراجعة لا عقوبة.
- **التسوية اليومية** (مدير فقط):
  `GET /merchants/{id}/operations/reconciliation?date=YYYY-MM-DD`
  بتوقيت المتجر: تحصيلات وتسليمات وتعديلات وحركات دين ورسوم توصيل
  ومستحقات مناديب، مع معادلة فرق صفر صريحة وفحوص سلامة تكشف السجلات
  غير المتسقة (`balanced:false`).
- **قيد المحاسبة** (مدير فقط):
  `GET /merchants/{id}/operations/accounting-journal.csv?date=` أو
  `?from&to` (و`format=json` للJSON): قيود مدين/دائن متوازنة لكل
  تحصيل/دين/تسليم/تعديل/مستحق/رسوم، بمجاميع متساوية بالهللات.
  دليل الحسابات مقترح لمحاسب المتجر.
- **قفل الفواتير**: إنشاء/إصدار/دفع/إلغاء فاتورة أو إشعار دائن
  تتقاطع فترته مع فترة مالية مغلقة يرد `409 FINANCIAL_PERIOD_CLOSED`
  وتُسجَّل المحاولة في سجل التدقيق؛ إعادة فتح الفترة بسبب هي الطريق.
- **الاحتفاظ**: تطهير الاحتفاظ (تجريبي افتراضيًا) يشمل الآن رموز
  إعادة التعيين/التحقق المنتهية (`authTokensPurged` وتفصيلها
  `authTokensByPurpose`، معزولة بمتجرها) وسجلات تسليم Webhook
  المنتهية بعد مدة الاحتفاظ (`webhookDeliveriesDeleted`)؛ الصفوف
  المعلقة لا تُحذف أبدًا.
- **موجة 7**: ملصقات دفعة `POST /merchants/{id}/orders/labels`
  (حتى 100، فشل لكل طلب)؛ طلب عميل ذاتي
  `POST /track/{token}/requests` (معلق لاعتماد مدير، حد معدل)
  وقائمة/حسم للمتجر؛ استلام مرتجع مجدول
  `POST /merchants/{id}/orders/{orderId}/return-pickup` ثم
  assign/collect/cancel/inspect على المرتجع؛ حقول طرد
  `parcel` وبنود مسعّرة `unitAmountMinor` و`itemOutcomes`
  للتسليم الجزئي وحد نقد مندوب `codCashLimitMinor` (معطل
  افتراضيًا). التفاصيل في openapi.yaml.
- **موجة 8**: مراقبة webhook `GET /merchants/{id}/webhook-deliveries`
  (زمن محاولة/ملخص/فلاتر) وإعادة يدوية
  `POST .../webhook-deliveries/{deliveryId}/replay` (تسليم جديد
  مدقق، 409 لنقطة معطلة)؛ تعارضات مزامنة
  `GET /merchants/{id}/sync-conflicts` وحسمها، وحقول
  `expectedStatus/clientActionId/clientActionAt` على تقدم/تسليم؛
  تحقق دفتر مال `GET /merchants/{id}/money-ledger/verify`
  ومفتاح `sourceKey` اختياري على حركات النقد (ازدواج 409)؛
  أحداث استخدام `GET /merchants/{id}/usage-events` و
  `usage/recompute` و`usage-events/backfill`.
- **موجة 9 (أنماط تعلّم 3 و13 + صندوق وارد)**: كل القيم التالية
  مقترحات بانتظار اعتماد المالك، لا قرارات:
  - **وصول جغرافي (geofence)**: عند إرسال المندوب موقعه
    (`POST /driver/location` والمشاركة مفعّلة) يُقارن بإحداثيات
    تسليم طلباته النشطة المسندة؛ الدخول ضمن نصف قطر المتجر
    `geofenceRadiusMeters` (إعداد مدير عبر
    `POST /merchants/{id}/settings`، الافتراضي المقترح 150م،
    `0` = إيقاف، الحد الأقصى 10000) يسجّل وصولًا واحدًا فقط لكل
    طلب (لا إعادة تسليح عند الخروج والعودة) ويُدقَّق، ويظهر في
    رد الموقع `location.geofenceArrivals` وفي تفاصيل الطلب
    `geofenceArrivals`. لا يغيّر حالة الطلب أبدًا.
  - **تاريخ موقع المندوب — ملاحظة خصوصية**: المشاركة اختيارية
    بيد المندوب وحده. أثناء تفعيلها فقط يُحتفظ بسجل نقاط
    مخفَّض (نقطة محفوظة كل 15 ثانية كحد أقصى، وسقف 10080 نقطة
    للمندوب تُحذف الأقدم بعده)؛ إيقاف المشاركة يحذف آخر نقطة
    فورًا ويوقف النقاط الجديدة، والنقاط المسجلة سابقًا تبقى
    مقروءة للمندوب نفسه ومدير متجره فقط (لا الموظفين) حتى
    يطهّرها تطهير الاحتفاظ (الافتراضي المقترح 7 أيام، بنفس
    مقبض `driverLocationDays` وبنفس قاعدة التجريبي الافتراضي؛
    العدد في `driverLocationHistoryDeleted`). القراءة:
    `GET /merchants/{id}/drivers/{driverId}/location-history?limit=`
    (1–500، الافتراضي 200، الأحدث زمنيًا تصاعديًا). الغرض المعلن:
    إثبات الوصول ومراجعة نزاعات التسليم فقط — لا تتبع خارج
    المشاركة ولا تاريخ طويل بلا غرض.
  - **تحقق الخط الزمني**: `GET /merchants/{id}/orders/{orderId}/timeline/verify`
    (مدير فقط) يعيد بناء حالة الطلب من أحداثه فقط ويقارنها
    بالحالة المخزنة، ويفحص استمرارية السلسلة ومشروعية
    الانتقالات ووجود الفاعل وترتيب الطوابع وأكواد سبب
    النتائج، ويعيد `discrepancies` دون أي تعديل.
  - **صندوق وارد مستهلك عديم التكرار**: أحداث مزود الدفع تمر
    بصندوق وارد عام فريد على (المزود + معرّف الحدث)؛ يُسجَّل
    الحدث `received` قبل المعالجة (إعادة الإرسال أثناءها تستأنف
    المعالجة)، ثم `processed`/`rejected`، وإعادة إرسال حدث منتهٍ
    تُسجَّل `duplicate` ولا تُطبَّق ثانية. يُحفظ تجزئة الحمولة
    فقط — لا الحمولة ولا أسرار ولا بيانات شخصية. القائمة
    للمدير: `GET /merchants/{id}/consumer-inbox?limit=&status=`.
  - **حالة مزود المسافات**: `GET /merchants/{id}/distance-provider`
    (مدير/موظف) يعيد `{provider: "haversine"|"http-matrix",
    configured, style}` فقط — لا رابط ولا بيانات اعتماد ولا
    مفتاح API أبدًا.
- **موجة 10 (تعميق بلا قرارات)**:
  - **صندوق وارد عام**: `POST /merchants/{id}/consumer-inbox/events`
    (مدير فقط) يسجل حدثًا غير دفعي (`provider`/`eventId`/
    `eventType` منقّط صغير) بنفس عدم التكرار؛ الحمولة تُجزّأ
    ولا تُحفظ، وأنواع `payment.*`/`refund.*`/`checkout.*` مرفوضة
    (تبقى للويب هوك الموقّع)، و«معالج» يعني مسجلًا بلا أثر آلي.
    إعادة الإرسال تعيد `duplicate: true` بسطر مكرر مسجل.
    موجة 12: عدم التكرار لكل متجر — نفس `provider/eventId` عند
    متجرين حدثان مستقلان يعالجان، ولا كشف لوجود حدث متجر آخر.
  - **تحليلات**: `GET /merchants/{id}/analytics?from=&to=`
    (مدير فقط، نافذة افتراضية 90 يومًا بحد 366): أفواج/احتفاظ،
    مئويات زمن توصيل، عدّات مناطق، بطاقة أداء مندوب بصيغة
    وأوزان مقترحة معلنة في الرد. موجة 12: حد معدل خاص
    (افتراضي مقترح 30/دقيقة) وكاش نتيجة (TTL مقترح 60ث،
    يُبطل بأحداث طلبات المتجر).
  - **استيراد بتعيين أعمدة**:
    `POST /merchants/{id}/orders/import/preview` (معاينة/تجريب
    جاف لا يكتب) و`.../commit` (كله أو لا شيء) بجسم
    `{csvText, mapping?, defaults?, codAmountUnit?, weightUnit?,
    batchKey?, previewToken?}`؛ أسماء الأعمدة المقترحة عامة
    عربي/إنجليزي بلا ادعاء توافق مع منصة بعينها، وتحويل
    الوحدات دقيق أو خطأ مرقّم السطر. موجة 12: المعاينة تعيد
    `contentHash/previewToken/alreadyImported`، وإعادة تنفيذ نفس
    الملف (حتى بلا externalRef) تعيد `duplicate: true` بلا إنشاء
    مكرر؛ `previewToken` اختياري وإن قُدّم يجب أن يطابق المحتوى.
  - **تصدير متدفق**: صادرات الطلبات/التسويات/القيد المحاسبي
    والمصالحة (`?format=csv`) تُبث بمقاطع محدودة بلا
    Content-Length ومطابقة بايتيًا للمُسلسل الكامل؛ صفوف
    المصدر ما زالت مادية من المستودع (حد صريح).
  - **لغة الأخطاء**: `?lang=ar|en` ثم `Accept-Language` ثم
    العربية؛ الرد يحمل `message`/`messageEn` الإنجليزية
    و`messageAr` العربية و`locale` المحسومة.
  - **PWA المندوب**: `/manifest.webmanifest` و
    `/service-worker.js` (هيكل ثابت فقط؛ API شبكة فقط) وأيقونات
    192/512 — تجهيز تطبيق ويب قابل للتثبيت، لا تطبيق أصلي.
