#!/usr/bin/env node
/**
 * Onboard a pilot merchant against a running server (Phase E).
 *
 * Creates, in order: the merchant, its manager user, and its drivers,
 * using a platform-admin login. Config is a JSON file (see
 * docs/pilot/onboard.example.json):
 *
 * {
 *   "baseUrl": "https://pilot.example.com",
 *   "admin":   { "email": "admin@example.com", "password": "..." },
 *              // or { "accessKey": "ak_..." }
 *   "merchant": { "name": "متجر التجربة" },
 *   "manager":  { "name": "...", "email": "...", "password": "..." },
 *   "drivers":  [ { "name": "...", "email": "...", "phone": "05...",
 *                   "vehicle": "...", "password": "..." } ]
 * }
 *
 * Usage:
 *   node scripts/onboard-merchant.mjs --config onboard.json [--dry-run]
 *
 * --dry-run validates the config and prints the plan without any
 * network call. Passwords are never printed. If a password is omitted
 * for the manager/a driver, the server-issued access key is printed
 * once at the end — hand it over securely and have them set a
 * password immediately. The config file contains secrets: keep it
 * out of git and delete it after onboarding.
 *
 * Failure handling: steps run sequentially and stop at the first
 * error, printing what was already created (merchant/manager ids) so
 * the operator can resume manually instead of duplicating a merchant.
 */
import { readFileSync } from "node:fs";

function fail(message) {
  console.error(`خطأ: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { config: null, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--config") args.config = argv[++i];
    else if (argv[i] === "--dry-run") args.dryRun = true;
    else fail(`وسيط غير معروف: ${argv[i]}`);
  }
  if (!args.config) {
    fail("الاستخدام: node scripts/onboard-merchant.mjs --config <file> [--dry-run]");
  }
  return args;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^[+0-9][0-9\s-]{5,18}$/;

function validate(config) {
  const problems = [];
  const text = (value, field) => {
    if (typeof value !== "string" || value.trim() === "") {
      problems.push(`${field} مطلوب`);
      return "";
    }
    return value.trim();
  };
  const email = (value, field) => {
    const v = text(value, field).toLowerCase();
    if (v && !EMAIL.test(v)) problems.push(`${field} ليس بريدًا صالحًا`);
    return v;
  };
  const password = (value, field) => {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string" || value.length < 10) {
      problems.push(`${field} يجب أن تكون ١٠ أحرف على الأقل`);
      return undefined;
    }
    return value;
  };

  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    return ["ملف الإعدادات يجب أن يكون كائن JSON"];
  }
  const baseUrl = text(config.baseUrl, "baseUrl").replace(/\/+$/, "");
  if (baseUrl && !/^https?:\/\/[^/]+/.test(baseUrl)) {
    problems.push("baseUrl يجب أن يبدأ بـ http:// أو https://");
  }
  const admin = config.admin ?? {};
  const hasAdminPassword = typeof admin.password === "string" && admin.password !== "";
  const hasAdminKey = typeof admin.accessKey === "string" && admin.accessKey !== "";
  if (!hasAdminPassword && !hasAdminKey) {
    problems.push("admin يحتاج password مع email أو accessKey");
  }
  const plan = {
    baseUrl,
    admin: {
      email: hasAdminPassword ? email(admin.email, "admin.email") : undefined,
      password: hasAdminPassword ? admin.password : undefined,
      accessKey: hasAdminKey ? admin.accessKey : undefined,
    },
    merchant: { name: text(config.merchant?.name, "merchant.name") },
    manager: {
      name: text(config.manager?.name, "manager.name"),
      email: email(config.manager?.email, "manager.email"),
      password: password(config.manager?.password, "manager.password"),
    },
    drivers: [],
  };
  if (!Array.isArray(config.drivers) || config.drivers.length === 0) {
    problems.push("drivers يجب أن تكون قائمة فيها مندوب واحد على الأقل");
  } else {
    config.drivers.forEach((driver, index) => {
      const at = `drivers[${index}]`;
      const phone = text(driver?.phone, `${at}.phone`);
      if (phone && !PHONE.test(phone)) problems.push(`${at}.phone ليس رقمًا صالحًا`);
      plan.drivers.push({
        name: text(driver?.name, `${at}.name`),
        email: email(driver?.email, `${at}.email`),
        phone,
        vehicle:
          typeof driver?.vehicle === "string" && driver.vehicle.trim() !== ""
            ? driver.vehicle.trim()
            : undefined,
        password: password(driver?.password, `${at}.password`),
      });
    });
  }
  const emails = [plan.manager.email, ...plan.drivers.map((d) => d.email)].filter(Boolean);
  if (new Set(emails).size !== emails.length) {
    problems.push("البريد مكرر بين المدير والمناديب؛ البريد فريد على مستوى المنصة");
  }
  return problems.length > 0 ? problems : plan;
}

async function call(baseUrl, method, path, { token, body } = {}) {
  let res;
  try {
    res = await fetch(baseUrl + path, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    throw new Error(`تعذر الاتصال بـ ${baseUrl}: ${error.message}`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = data?.error?.message ?? `HTTP ${res.status}`;
    throw new Error(`${method} ${path} فشل (${res.status}): ${message}`);
  }
  return data;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let raw;
  try {
    raw = readFileSync(args.config, "utf8");
  } catch {
    fail(`تعذر قراءة ملف الإعدادات: ${args.config}`);
  }
  let config;
  try {
    config = JSON.parse(raw);
  } catch {
    fail("ملف الإعدادات ليس JSON صالحًا");
  }
  const planOrProblems = validate(config);
  if (Array.isArray(planOrProblems)) {
    console.error("إعدادات غير صالحة:");
    for (const problem of planOrProblems) console.error(`- ${problem}`);
    process.exit(1);
  }
  const plan = planOrProblems;

  console.log(`الخادم: ${plan.baseUrl}`);
  console.log(`المتجر: ${plan.merchant.name}`);
  console.log(`المدير: ${plan.manager.name} <${plan.manager.email}>`);
  for (const driver of plan.drivers) {
    console.log(`مندوب: ${driver.name} <${driver.email}> ${driver.phone}`);
  }
  if (args.dryRun) {
    console.log("تجربة جافة: الإعدادات صالحة، ولم يُتصل بالخادم ولم يُنشأ شيء.");
    return;
  }

  const created = {};
  try {
    const login = await call(plan.baseUrl, "POST", "/login", {
      body: plan.admin.accessKey
        ? { accessKey: plan.admin.accessKey }
        : { email: plan.admin.email, password: plan.admin.password },
    });
    const token = login.token;
    if (login.user?.role !== "platform_admin") {
      throw new Error("حساب الدخول ليس مشرف منصة؛ إنشاء متجر يحتاج مشرفًا");
    }
    const merchantRes = await call(plan.baseUrl, "POST", "/merchants", {
      token,
      body: { name: plan.merchant.name },
    });
    created.merchantId = merchantRes.merchant.id;
    console.log(`أُنشئ المتجر: ${created.merchantId}`);

    const managerRes = await call(
      plan.baseUrl,
      "POST",
      `/merchants/${created.merchantId}/users`,
      {
        token,
        body: {
          name: plan.manager.name,
          email: plan.manager.email,
          role: "merchant_manager",
          ...(plan.manager.password ? { password: plan.manager.password } : {}),
        },
      },
    );
    created.managerId = managerRes.user.id;
    console.log(`أُنشئ المدير: ${created.managerId}`);
    if (!plan.manager.password) created.managerAccessKey = managerRes.accessKey;

    created.drivers = [];
    for (const driver of plan.drivers) {
      const driverRes = await call(
        plan.baseUrl,
        "POST",
        `/merchants/${created.merchantId}/drivers`,
        {
          token,
          body: {
            name: driver.name,
            email: driver.email,
            phone: driver.phone,
            ...(driver.vehicle ? { vehicle: driver.vehicle } : {}),
            ...(driver.password ? { password: driver.password } : {}),
          },
        },
      );
      created.drivers.push({
        id: driverRes.driver.id,
        userId: driverRes.driver.userId,
        email: driver.email,
        ...(driver.password ? {} : { accessKey: driverRes.accessKey }),
      });
      console.log(`أُنشئ المندوب ${driver.name}: ${driverRes.driver.id}`);
    }
  } catch (error) {
    console.error(`توقف التهيئة: ${error.message}`);
    if (Object.keys(created).length > 0) {
      console.error("ما أُنشئ قبل التوقف (لا تعيد التشغيل من الصفر):");
      console.error(JSON.stringify(created, null, 2));
    }
    process.exit(1);
  }

  console.log("\nاكتملت التهيئة:");
  console.log(JSON.stringify(created, null, 2));
  const keys = [
    created.managerAccessKey,
    ...created.drivers.map((d) => d.accessKey),
  ].filter(Boolean);
  if (keys.length > 0) {
    console.log(
      "تنبيه: مفاتيح الوصول أعلاه تظهر مرة واحدة؛ سلّمها بأمان واطلب تعيين كلمة مرور فورًا.",
    );
  }
  console.log("احذف ملف الإعدادات الآن؛ فيه أسرار.");
}

await main();
