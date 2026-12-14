import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
  LogisticsService,
  SqliteRepository,
} from "../../../packages/domain/src/index.ts";
import { AuthStore } from "./auth.ts";

/**
 * Demo seed: one merchant with a manager, a staff member, two drivers,
 * and eight orders spread across the lifecycle, so the dashboard and
 * API can be tried immediately.
 *
 * Safety: refuses to run when a platform admin already exists, so it
 * can never inject demo data into a database that is already in use.
 * To re-seed, point DATABASE_PATH at a fresh file (or delete the old
 * demo database first). Everything created here is DEMO data with
 * printed access keys — never use it for real operations.
 *
 * Usage:
 *   DATABASE_PATH=./data/demo.db npm run seed:demo
 *   DATABASE_PATH=./data/demo.db npm start
 */

export interface DemoSeedUser {
  id: string;
  name: string;
  email: string;
  accessKey: string;
}

export interface DemoSeedDriver extends DemoSeedUser {
  driverId: string;
}

export interface DemoSeedOrder {
  id: string;
  status: string;
  codAmountMinor: number;
  trackingToken: string;
}

export interface DemoSeedResult {
  databasePath: string;
  merchantId: string;
  merchantName: string;
  admin: DemoSeedUser;
  manager: DemoSeedUser;
  staff: DemoSeedUser;
  drivers: DemoSeedDriver[];
  orders: DemoSeedOrder[];
  /** Tracking token of the in-transit demo order, for GET /track/:token. */
  trackingToken: string;
}

const PICKUP = "مستودع المتجر التجريبي، حي الملز، الرياض";

export async function seedDemo(
  databasePath: string,
): Promise<DemoSeedResult> {
  if (databasePath !== ":memory:") {
    mkdirSync(dirname(databasePath), { recursive: true });
  }
  const db = new DatabaseSync(databasePath);
  try {
    if (databasePath !== ":memory:") {
      db.exec("PRAGMA journal_mode = WAL;");
    }
    const repo = new SqliteRepository(db);
    const service = new LogisticsService(repo);
    const auth = new AuthStore(db);

    if ((await repo.countUsersByRole("platform_admin")) > 0) {
      throw new Error(
        "Refusing to seed demo data: a platform admin already exists in " +
          `${databasePath}. Use a fresh DATABASE_PATH for the demo.`,
      );
    }

    const admin = await service.bootstrapPlatformAdmin({
      name: "مشرف المنصة (تجريبي)",
      email: "admin@demo.example",
    });
    const merchant = await service.createMerchant(admin.id, {
      name: "متجر تجريبي",
    });
    const merchantId = merchant.id;

    const manager = await service.createUser(admin.id, merchantId, {
      name: "مديرة المتجر (تجريبي)",
      email: "manager@demo.example",
      role: "merchant_manager",
    });
    const staff = await service.createUser(manager.id, merchantId, {
      name: "موظف الطلبات (تجريبي)",
      email: "staff@demo.example",
      role: "merchant_staff",
    });
    const driver1 = await service.createDriver(manager.id, merchantId, {
      name: "مندوب ١ (تجريبي)",
      email: "driver1@demo.example",
      phone: "0500000001",
      vehicle: "دراجة نارية",
    });
    const driver2 = await service.createDriver(manager.id, merchantId, {
      name: "مندوب ٢ (تجريبي)",
      email: "driver2@demo.example",
      phone: "0500000002",
      vehicle: "سيارة صغيرة",
    });

    async function makeOrder(
      customerName: string,
      dropoffAddress: string,
      description: string,
      codAmountMinor: number,
      dropoffLocation?: { lat: number; lng: number },
    ): Promise<any> {
      return service.createOrder(staff.id, merchantId, {
        customerName,
        customerPhone: "0555000000",
        pickupAddress: PICKUP,
        dropoffAddress,
        // Demo coordinates (Riyadh) so the driver view shows
        // navigation links and distance estimates.
        dropoffLocation: dropoffLocation ?? null,
        items: [{ description, quantity: 1 }],
        weightGrams: 800,
        codAmountMinor,
      });
    }

    async function driveTo(
      order: any,
      driver: any,
      steps: string[],
    ): Promise<any> {
      let current = await service.assignOrder(
        manager.id,
        merchantId,
        order.id,
        driver.id,
      );
      for (const step of steps) {
        current = await service.advanceOrderStatus(
          driver.userId,
          merchantId,
          order.id,
          step as any,
        );
      }
      return current;
    }

    const orders: DemoSeedOrder[] = [];
    const record = (order: any): any => {
      orders.push({
        id: order.id,
        status: order.status,
        codAmountMinor: order.codAmountMinor,
        trackingToken: order.trackingToken,
      });
      return order;
    };

    // 1. New, unassigned.
    record(
      await makeOrder("عميلة تجريبية ١", "حي النرجس، الرياض", "علبة تمر", 12000),
    );
    // 2. Assigned to driver 1, not yet picked up.
    record(
      await driveTo(
        await makeOrder("عميل تجريبي ٢", "حي الياسمين، الرياض", "قهوة مختصة", 8500, { lat: 24.8136, lng: 46.6385 }),
        driver1,
        [],
      ),
    );
    // 3. Picked up by driver 1.
    record(
      await driveTo(
        await makeOrder("عميلة تجريبية ٣", "حي الروضة، الرياض", "هدية مغلفة", 0),
        driver1,
        ["picked_up"],
      ),
    );
    // 4. In transit with driver 2 — its tracking token is printed.
    const inTransit = record(
      await driveTo(
        await makeOrder("عميل تجريبي ٤", "حي العليا، الرياض", "جهاز إلكتروني", 45000, { lat: 24.6941, lng: 46.6856 }),
        driver2,
        ["picked_up", "in_transit"],
      ),
    );
    // 5. Delivered by driver 1, COD collected in full.
    const deliveredCod = await driveTo(
      await makeOrder("عميلة تجريبية ٥", "حي الشفا، الرياض", "طلب بقالة", 23000),
      driver1,
      ["picked_up", "in_transit"],
    );
    record(
      (
        await service.deliverOrder(driver1.userId, merchantId, deliveredCod.id, {
          proof: { type: "photo", photoRef: "proofs/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.jpg" },
          collectedMinor: 23000,
        })
      ).order,
    );
    // 6. Delivered by driver 2, prepaid (no COD).
    const deliveredPrepaid = await driveTo(
      await makeOrder("عميل تجريبي ٦", "حي لبن، الرياض", "كتاب", 0),
      driver2,
      ["picked_up", "in_transit"],
    );
    record(
      (
        await service.deliverOrder(
          driver2.userId,
          merchantId,
          deliveredPrepaid.id,
          {
            proof: { type: "photo", photoRef: "proofs/cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc.jpg" },
            collectedMinor: 0,
          },
        )
      ).order,
    );
    // 7. Delivery failed (customer unavailable).
    record(
      await driveTo(
        await makeOrder("عميلة تجريبية ٧", "حي حطين، الرياض", "ملابس", 31000),
        driver2,
        ["picked_up", "in_transit", "failed"],
      ),
    );
    // 8. Returned, receipt not yet confirmed by the manager (pending).
    const toReturn = await driveTo(
      await makeOrder("عميل تجريبي ٨", "حي الملقا، الرياض", "حذاء مقاس خاطئ", 19900),
      driver1,
      ["picked_up", "in_transit"],
    );
    await service.markOrderReturned(driver1.userId, merchantId, toReturn.id, {
      reason: "العميل رفض الاستلام (تجريبي)",
      conditionNote: "العلبة سليمة، لم تُفتح",
    });
    record(
      await service.getOrder(manager.id, merchantId, toReturn.id),
    );

    const user = (u: any): DemoSeedUser => ({
      id: u.id,
      name: u.name,
      email: u.email,
      accessKey: auth.issueAccessKey(u.id),
    });

    return {
      databasePath,
      merchantId,
      merchantName: merchant.name,
      admin: user(admin),
      manager: user(manager),
      staff: user(staff),
      drivers: [
        { driver: driver1, email: "driver1@demo.example" },
        { driver: driver2, email: "driver2@demo.example" },
      ].map(({ driver, email }) => ({
        id: driver.userId,
        driverId: driver.id,
        name: driver.name,
        email,
        accessKey: auth.issueAccessKey(driver.userId),
      })),
      orders,
      trackingToken: inTransit.trackingToken,
    };
  } finally {
    db.close();
  }
}

function printDemoSeed(result: DemoSeedResult): void {
  const line = "=".repeat(64);
  console.log(line);
  console.log("DEMO SEED — بيانات تجريبية فقط، لا تستخدمها لتشغيل حقيقي");
  console.log(line);
  console.log(`Database:      ${result.databasePath}`);
  console.log(`Merchant:      ${result.merchantName} (${result.merchantId})`);
  console.log("");
  console.log("DEMO access keys (POST /login with { accessKey }):");
  console.log(`  platform admin  ${result.admin.accessKey}`);
  console.log(`  manager         ${result.manager.accessKey}`);
  console.log(`  staff           ${result.staff.accessKey}`);
  result.drivers.forEach((driver, index) => {
    console.log(`  driver ${index + 1}        ${driver.accessKey}`);
  });
  console.log("");
  console.log("DEMO orders:");
  for (const order of result.orders) {
    console.log(
      `  ${order.status.padEnd(10)} cod=${order.codAmountMinor}  ${order.id}`,
    );
  }
  console.log("");
  console.log("DEMO public tracking (in-transit order):");
  console.log(`  GET /track/${result.trackingToken}`);
  console.log("");
  console.log("Start the server against this database:");
  console.log(`  DATABASE_PATH=${result.databasePath} npm start`);
  console.log(line);
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const databasePath = process.env.DATABASE_PATH ?? "./data/logistics.db";
  seedDemo(databasePath)
    .then(printDemoSeed)
    .catch((error) => {
      console.error(`DEMO seed failed: ${error.message}`);
      process.exitCode = 1;
    });
}
