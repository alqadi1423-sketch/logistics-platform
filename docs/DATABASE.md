# قاعدة البيانات: الحاضر وطريق PostgreSQL

## الحاضر (المرحلة ب)

- التخزين الفعلي: SQLite واحد عبر `node:sqlite` المدمج، بلا اعتماديات.
  المسار من `DATABASE_PATH` (الافتراضي `./data/logistics.db`)، ووضع WAL
  مفعّل للملفات.
- حدّ الاستبدال هو واجهة `Repository` في
  `packages/domain/src/repository.ts` (كلها async) + جداول المصادقة في
  `apps/api/src/auth.ts`. منطق المجال لا يعرف نوع القاعدة.
- كل كيان صف واحد: أعمدة مفهرسة للمفاتيح (`id`، `merchant_id`،
  `status`، `tracking_token`، `email` للمستخدمين) + الكيان كاملًا JSON
  في `payload`، و`seq` لترتيب الإدخال والسجلات append-only.
- الترحيلات داخل الكود وidempotent (`CREATE ... IF NOT EXISTS` +
  فحص أعمدة بـ PRAGMA): فتح قاعدة قديمة يرحّلها، ومن ذلك عمود
  `users.email` مع تعبئة من الـ payload، وعمود `csrf_hash` للجلسات.
- `DATABASE_URL=postgres://...` معترف به في الإعدادات لكنه **غير
  منفذ بعد** ويفشل عند الإقلاع برسالة واضحة بدل صمت مضلل.

## النسخ الاحتياطي والاستعادة (SQLite، مجرّب)

```bash
npm run backup                 # ./data/backup-<timestamp>.db
npm run backup -- /path/to/backup.db
```

- يستخدم `VACUUM INTO`: نسخة متسقة كاملة أثناء عمل الخادم، تشمل WAL،
  ويرفض الكتابة فوق ملف موجود.
- الاستعادة: أوقف الخادم، استبدل ملف `DATABASE_PATH` بالنسخة، شغّل.
  البيانات ومفاتيح الوصول وكلمات المرور والجلسات كلها داخل الملف.
- مختبر آليًا: نسخة احتياطية تُفتح كمستودع وتُقلع كخادم وتسجيل
  الدخول بالبريد وكلمة المرور يعمل بعد الاستعادة
  (`apps/api/test/auth-phase-b.test.ts`).
- جدولة النسخ (cron/خدمة) ونقلها خارج الخادم خطوة نشر في المرحلة ج.

## خريطة المخطط إلى PostgreSQL

| SQLite اليوم | PostgreSQL لاحقًا |
|---|---|
| `merchants(id, payload)` | `merchants(id uuid PK, name text, created_at timestamptz)` |
| `users(id, merchant_id, role, email, payload)` | `users(id uuid PK, merchant_id uuid FK, role text CHECK, email citext UNIQUE, name text, email_verified bool, created_at)` |
| `drivers(id, merchant_id, user_id UNIQUE, payload)` | أعمدة كاملة + FK للمتجر والمستخدم |
| `orders(..., status, tracking_token UNIQUE, external_ref, payload)` + فهرس فريد جزئي `(merchant_id, external_ref)` | أعمدة كاملة؛ `items` جدول `order_items` أو `jsonb`؛ مبالغ `bigint` هللات |
| `order_events`, `proofs_of_delivery`, `cod_collections`, `cod_handovers`, `audit_entries` | جداول append-only بأعمدة كاملة وفهارس `(merchant_id, order_id/driver_id)` |
| `notifications(merchant_id, status, payload)` | + فهرس جزئي `WHERE status='pending'` للموزع |
| `order_returns`, `driver_locations` | أعمدة كاملة؛ الموقع `lat/lng double` أو PostGIS عند الحاجة |
| `auth_credentials`, `auth_passwords`, `auth_sessions`, `auth_tokens`, `auth_email_outbox` | نفس الأسماء؛ `password_hash text` (scrypt كما هو)، انتهاءات `timestamptz` |
| `api_keys(merchant_id, key_hash UNIQUE, payload)`, `webhook_endpoints(merchant_id, payload)`, `webhook_deliveries(merchant_id, endpoint_id, status, payload)` (التكامل) | أعمدة كاملة؛ `key_hash` تجزئة فقط، وسر توقيع الـ Webhook عمود محمي (يلزم لحساب HMAC) مع فهرس جزئي `WHERE status='pending'` لعامل الإرسال |
| `plans(slug UNIQUE, payload)`, `subscriptions(merchant_id UNIQUE, status, payload)`, `invoices(merchant_id, status, number UNIQUE, payload)` (المرحلة و) | أعمدة كاملة؛ حدود الباقة أعمدة `int` قابلة لـ NULL (غير محدود)، مبالغ الفواتير `bigint` هللات، `audit_entries.merchant_id` قابل لـ NULL لإجراءات المنصة |

مبادئ الترحيل: عزل المتاجر يبقى في طبقة الخدمة أولًا، وتُضاف سياسات
RLS على `merchant_id` كطبقة ثانية؛ المال يبقى أعدادًا صحيحة بالهللات؛
لا حذف فعلي لسجلات المال والتدقيق.

## خطوة التنفيذ الدقيقة (المرحلة ج، عند توفر خادم PG)

1. إضافة اعتماد عميل واحد: `npm install pg` (أول اعتماد خارجي؛
   يُراجع ويُثبّت إصداره، ويضاف lockfile وخطوة install في CI).
2. تنفيذ `PostgresRepository implements Repository` ونسخة PG من
   جداول `AuthStore` خلف نفس الواجهات، باختبارات المستودع نفسها
   ضد قاعدة اختبار.
3. أداة ترحيل بيانات SQLite → PG تقرأ الـ payloads وتكتب الأعمدة،
   مع تحقق عددي (صفوف ومجاميع تحصيل) قبل التبديل.
4. `DATABASE_URL=postgres://...` يختار المحول في `createApp`؛
   SQLite يبقى افتراضي التطوير والتجربة.
5. نسخ احتياطي مجدول (`pg_dump`/لقطات المزود) + اختبار استعادة
   على بيئة نظيفة — معيار خروج المرحلة ب/ج.


## موجة ٢ (G-16/G-24): مخطط PostgreSQL وRLS — SQL جاهز، لا تشغيل حي

- `db/postgres/001_schema.sql`: كل الجداول الحية (٢٢ مجال + ٥ مصادقة
  + `idempotency_keys`) بشكل مرآة SQLite: أعمدة مفاتيح/مستأجر حقيقية
  + `payload jsonb` + `seq`، مع FK وCHECK (حالات) وقيود فريدة
  (منها جزئية `(merchant_id, external_ref)` وفهارس Outbox معلقة).
- RLS مفعّلة ومفروضة (FORCE) على الجداول الـ٢٨ كلها: سياسة مستأجر
  بـ `current_setting('app.merchant_id', true)`، وسياقات
  `app.platform_admin`/`app.system`/`app.user_id` للحالات الخاصة
  (مشرف، مصادقة، دخول). بلا سياق = صفر صفوف (فشل مغلق).
- سجل ترحيلات مرقم أمامي فقط في `db/postgres/README.md` مع قواعد
  002+ وقائمة تحقق أول تشغيل على قاعدة خدش (عزل بين متجرين، رفض
  كتابة عبر مستأجر، قيود فريدة). ترحيلات SQLite تبقى داخل الكود
  كما هي أعلاه وتتجمد عند إحياء PG.
- **بصراحة:** لا سائق PostgreSQL ولا تنفيذ Repository بعد (قاعدة
  صفر اعتماديات؛ أول اعتماد قرار مالك)، ولم يُنفذ الـ SQL على
  PostgreSQL حي في هذه البيئة. `DATABASE_URL=postgres://` يُرفض
  عند الإقلاع برسالة تشرح ذلك بدل صمت مضلل. تجربة اختيارية:
  `docker compose --profile postgres up -d postgres` (لا يتصل به
  التطبيق؛ لتشغيل قائمة التحقق فقط).
- النسخ الاحتياطي صار حزمة (G-19): قاعدة + صور إثبات + بيان
  SHA-256، تشفير اختياري وخارج خادم — انظر DEPLOYMENT.md.

## موجة ٩أ: ترحيل PostgreSQL — بروفة كاملة، لا تشغيل حي بعد

- انحرف مخطط PG عن SQLite: كان `001` يغطي ٢٨ جدولًا، وصارت
  الجداول الحية ٥٣ بعد موجات ٣–٩. أضاف
  `db/postgres/002_wave9_tables.sql` الجداول الـ٢٥ الناقصة كلها
  (مناطق، إشعارات دائنة، طلبات بيانات، سياسات تسعير، أرباح
  سائقين، جلسات دفع وأحداثه ومبالغه المستردة، أعلام ميزات،
  إقفال فترات مالية، فروع، عناوين عملاء، قوالب متكررة، ورديات،
  مركبات، تنبيهات، فلاتر محفوظة، أحداث استخدام، تعارضات
  مزامنة، وصول جغرافي، نبضات موقع، صندوق أحداث واردة، وجداول
  المصادقة `auth_login_lockout`/`auth_mfa`/`auth_mfa_recovery`)
  بنفس شكل 001: أعمدة مفاتيح/مستأجر حقيقية + `payload jsonb` +
  `seq` + FK وCHECK وفهارس، وRLS مفعّلة ومفروضة بسياسات
  مستأجر/`system_only`/عامّة (`feature_flags` إعداد منصة عام:
  قراءة بأي سياق قائم وكتابة للمنصة فقط؛ `payment_events`
  و`consumer_inbox`: المستأجر يقرأ صفوفه والمنصة/النظام يكتب).
  وشمل أيضًا عمودي `orders.order_number`/`branch_id` وأعمدة
  الموجات ٦–٨ المولّدة من الـ payload (في PG ‏`GENERATED
  ... STORED`) وفهارسها، وسجّل الإصدار ٢ في `schema_migrations`.
- حارس انحراف آلي: `apps/api/test/wave9-postgres.test.ts` يحلّل
  DDL الـSQLite (إنشاء + إضافة أعمدة + أعمدة مولّدة) وملفات
  `db/postgres/*.sql` ويفشل عند غياب أي جدول/عمود أو سياسة RLS؛
  إضافة جدول SQLite دون ترحيل PG مرقّم تكسر الاختبارات الآن.
- المصدّر `scripts/export-postgres.mjs`
  (`npm run export:postgres -- --db <ملف> --out <dump>`): يقرأ
  SQLite للقراءة فقط بلقطة واحدة ويولّد dump لـPostgreSQL
  بترتيب آمن للـFK داخل معاملة واحدة بسياق
  `SET LOCAL app.platform_admin = 'on'` (والبديل لكل متجر موثّق
  في الترويسة)، مع حفظ قيم `seq`، وتحويل الـpayload إلى
  `jsonb` وأزمنة المصادقة epoch-ms إلى `timestamptz` و
  `auth_mfa.enabled` إلى boolean، وهروب `E'...'` كامل،
  واستعلامات تحقق أخيرة (عدد صفوف كل جدول فعلي مقابل متوقع +
  مجاميع مال COD/الفواتير). الافتراضي `ON CONFLICT DO NOTHING`
  لبروفة قابلة لإعادة التحميل، و`--strict` يجعل أي تعارض يوقف
  التحميل (للقطع الفعلي على مخطط جديد). **الـdump سر**: يحمل
  تجزئات كلمات المرور/المفاتيح/الجلسات ومواد MFA وأسرار
  الـwebhook كما هي مخزنة؛ يُكتب بصلاحية 0600 ولا يُرفع ولا
  يُلصق ويُحذف بعد الاستعمال.
- دليل القطع الكامل (تجميد كتابة، نسخ احتياطي، تصدير، تطبيق
  001+002، تحميل، تحقق عددي ومالي وسلسلة تدقيق، قائمة RLS،
  تراجع) في `db/postgres/README.md`.
- **بصراحة:** لا PostgreSQL حي شغّل 002 ولا حُمّل dump عليه في
  هذه البيئة، ولا سائق/مستودع PG بعد؛ SQLite هو المخزن الحي
  و`DATABASE_URL=postgres://` ما زال يُرفض عند الإقلاع. أول
  تشغيل على قاعدة خدش بقائمة التحقق في README شرط قبل أي
  ادعاء جاهزية.
