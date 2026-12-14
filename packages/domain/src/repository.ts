import { AsyncLocalStorage } from "node:async_hooks";
import type {
  ApiKey,
  AuditEntry,
  CashAdjustment,
  CodCollection,
  CodHandover,
  CreditNote,
  CheckoutSession,
  DataRequest,
  DriverEarning,
  FeatureFlag,
  FinancialPeriodClose,
  MerchantPricingPolicy,
  PaymentEventRecord,
  PaymentRefund,
  DebtCollection,
  DebtWriteOff,
  Driver,
  DriverLocation,
  Invoice,
  Merchant,
  MerchantBranch,
  Plan,
  Subscription,
  Notification,
  WebhookDelivery,
  WebhookEndpoint,
  NotificationStatus,
  Order,
  OrderChange,
  OrderReturn,
  OrderStatusEvent,
  ProofOfDelivery,
  Role,
  User,
  Zone,
  CustomerAddress,
  RecurringOrderTemplate,
  DriverShift,
  Vehicle,
  InboxAlert,
  SavedFilter,
  SyncConflict,
  UsageEvent,
  ConsumerInboxEntry,
  OrderImportBatch,
  DriverLocationPing,
  GeofenceArrival,
} from "./entities.ts";
import {
  effectiveMoneySourceKey,
  type MoneyMovementType,
} from "./entities.ts";
import { DomainError } from "./errors.ts";

/**
 * Persistence boundary for the domain core. All methods are async so a
 * PostgreSQL implementation can replace the in-memory one without
 * changing service code. Tenant scoping is enforced by the service
 * layer; list methods are merchant-scoped by construction.
 */
export interface Repository {
  /**
   * Runs fn atomically (Wave 1, G-02): every write fn makes through
   * this repository commits together, or none of them does when fn
   * throws. A nested transaction call inside fn JOINS the outer
   * transaction (no savepoints: an inner failure that the outer
   * catches does not roll back inner writes — let it propagate).
   * Top-level transactions are serialized per repository instance.
   * Writes made outside any transaction while one is open are not
   * isolated from it (single-process store); the service layer
   * serializes mutations, which is what makes this safe in practice.
   */
  transaction<T>(fn: (repo: Repository) => Promise<T>): Promise<T>;

  insertMerchant(merchant: Merchant): Promise<void>;
  updateMerchant(merchant: Merchant): Promise<void>;
  getMerchant(id: string): Promise<Merchant | null>;
  listMerchants(): Promise<Merchant[]>;

  // Commercial (Phase F): plans, subscriptions, invoices.
  insertPlan(plan: Plan): Promise<void>;
  updatePlan(plan: Plan): Promise<void>;
  getPlan(id: string): Promise<Plan | null>;
  listPlans(): Promise<Plan[]>;

  insertSubscription(subscription: Subscription): Promise<void>;
  updateSubscription(subscription: Subscription): Promise<void>;
  getSubscriptionByMerchant(
    merchantId: string,
  ): Promise<Subscription | null>;
  listSubscriptions(): Promise<Subscription[]>;

  insertInvoice(invoice: Invoice): Promise<void>;
  updateInvoice(invoice: Invoice): Promise<void>;
  getInvoice(id: string): Promise<Invoice | null>;
  listInvoicesByMerchant(merchantId: string): Promise<Invoice[]>;
  listInvoices(): Promise<Invoice[]>;

  insertUser(user: User): Promise<void>;
  getUser(id: string): Promise<User | null>;
  /** Login lookup; emails are unique across the platform. */
  getUserByEmail(email: string): Promise<User | null>;
  updateUser(user: User): Promise<void>;
  listUsersByMerchant(merchantId: string): Promise<User[]>;
  countUsersByRole(role: Role): Promise<number>;

  insertDriver(driver: Driver): Promise<void>;
  updateDriver(driver: Driver): Promise<void>;
  getDriver(id: string): Promise<Driver | null>;
  getDriverByUserId(userId: string): Promise<Driver | null>;
  listDriversByMerchant(merchantId: string): Promise<Driver[]>;

  insertOrder(order: Order): Promise<void>;
  getOrder(id: string): Promise<Order | null>;
  updateOrder(order: Order): Promise<void>;
  listOrdersByMerchant(merchantId: string): Promise<Order[]>;

  insertOrderEvent(event: OrderStatusEvent): Promise<void>;
  listOrderEvents(merchantId: string, orderId: string): Promise<OrderStatusEvent[]>;

  /** Public tracking lookup; the token itself is the credential. */
  getOrderByTrackingToken(token: string): Promise<Order | null>;

  insertProofOfDelivery(proof: ProofOfDelivery): Promise<void>;
  listProofsByOrder(merchantId: string, orderId: string): Promise<ProofOfDelivery[]>;

  insertCodCollection(collection: CodCollection): Promise<void>;
  listCodCollectionsByMerchant(merchantId: string): Promise<CodCollection[]>;
  listCodCollectionsByDriver(merchantId: string, driverId: string): Promise<CodCollection[]>;

  insertNotification(notification: Notification): Promise<void>;
  updateNotification(notification: Notification): Promise<void>;
  listNotificationsByMerchant(
    merchantId: string,
    status?: NotificationStatus,
  ): Promise<Notification[]>;
  /** Oldest pending notifications across merchants, for the dispatcher. */
  listPendingNotifications(limit: number, dueBeforeIso?: string): Promise<Notification[]>;

  insertCodHandover(handover: CodHandover): Promise<void>;
  /** Ack/dispute fields only (G-04); amount/driver/at never change. */
  updateCodHandover(handover: CodHandover): Promise<void>;
  getCodHandover(id: string): Promise<CodHandover | null>;
  listCodHandoversByMerchant(merchantId: string): Promise<CodHandover[]>;
  listCodHandoversByDriver(
    merchantId: string,
    driverId: string,
  ): Promise<CodHandover[]>;

  // Wave 1 money ledger (G-01/G-03): append-only, insert + list only.
  insertCashAdjustment(adjustment: CashAdjustment): Promise<void>;
  listCashAdjustmentsByMerchant(
    merchantId: string,
  ): Promise<CashAdjustment[]>;
  listCashAdjustmentsByDriver(
    merchantId: string,
    driverId: string,
  ): Promise<CashAdjustment[]>;

  insertDebtCollection(collection: DebtCollection): Promise<void>;
  listDebtCollectionsByMerchant(
    merchantId: string,
  ): Promise<DebtCollection[]>;

  insertDebtWriteOff(writeOff: DebtWriteOff): Promise<void>;
  listDebtWriteOffsByMerchant(merchantId: string): Promise<DebtWriteOff[]>;

  // Wave 1 order edit log (G-10): append-only.
  insertOrderChange(change: OrderChange): Promise<void>;
  listOrderChanges(
    merchantId: string,
    orderId: string,
  ): Promise<OrderChange[]>;

  insertOrderReturn(orderReturn: OrderReturn): Promise<void>;
  updateOrderReturn(orderReturn: OrderReturn): Promise<void>;
  getOrderReturn(id: string): Promise<OrderReturn | null>;
  listOrderReturnsByMerchant(merchantId: string): Promise<OrderReturn[]>;

  insertAuditEntry(entry: AuditEntry): Promise<void>;
  listAuditEntriesByMerchant(merchantId: string): Promise<AuditEntry[]>;
  /** All audit entries, for the platform-admin console. */
  listAuditEntries(): Promise<AuditEntry[]>;

  /** All status events of a merchant, for reporting. */
  listOrderEventsByMerchant(merchantId: string): Promise<OrderStatusEvent[]>;
  /** Latest status event of a merchant (Wave 12 hash-chain head). */
  getLastOrderEventByMerchant(
    merchantId: string,
  ): Promise<OrderStatusEvent | null>;

  upsertDriverLocation(location: DriverLocation): Promise<void>;
  getDriverLocation(driverId: string): Promise<DriverLocation | null>;
  /** Deletes the stored last location (G-13: sharing turned off). */
  deleteDriverLocation(driverId: string): Promise<void>;

  /** Store-integration lookup; externalRef is unique per merchant. */
  getOrderByExternalRef(
    merchantId: string,
    externalRef: string,
  ): Promise<Order | null>;

  // Integrations: merchant API keys and webhooks.
  insertApiKey(apiKey: ApiKey): Promise<void>;
  updateApiKey(apiKey: ApiKey): Promise<void>;
  getApiKey(id: string): Promise<ApiKey | null>;
  /** Auth lookup by SHA-256 hash of the presented secret. */
  getApiKeyByHash(keyHash: string): Promise<ApiKey | null>;
  listApiKeysByMerchant(merchantId: string): Promise<ApiKey[]>;

  insertWebhookEndpoint(endpoint: WebhookEndpoint): Promise<void>;
  updateWebhookEndpoint(endpoint: WebhookEndpoint): Promise<void>;
  deleteWebhookEndpoint(id: string): Promise<void>;
  getWebhookEndpoint(id: string): Promise<WebhookEndpoint | null>;
  listWebhookEndpointsByMerchant(
    merchantId: string,
  ): Promise<WebhookEndpoint[]>;

  insertWebhookDelivery(delivery: WebhookDelivery): Promise<void>;
  updateWebhookDelivery(delivery: WebhookDelivery): Promise<void>;
  listWebhookDeliveriesByMerchant(
    merchantId: string,
    limit: number,
  ): Promise<WebhookDelivery[]>;
  /** Oldest pending deliveries across merchants, for the worker. */
  listPendingWebhookDeliveries(limit: number, dueBeforeIso?: string): Promise<WebhookDelivery[]>;
  /** Drops still-pending deliveries of a deleted endpoint. */
  deletePendingWebhookDeliveries(endpointId: string): Promise<void>;

  // Wave 2 (G-28): delivery zones.
  insertZone(zone: Zone): Promise<void>;
  updateZone(zone: Zone): Promise<void>;
  deleteZone(id: string): Promise<void>;
  getZone(id: string): Promise<Zone | null>;
  listZonesByMerchant(merchantId: string): Promise<Zone[]>;

  // Wave 2 (G-29): credit notes (append-only).
  insertCreditNote(note: CreditNote): Promise<void>;
  getCreditNote(id: string): Promise<CreditNote | null>;
  listCreditNotesByMerchant(merchantId: string): Promise<CreditNote[]>;
  listCreditNotes(): Promise<CreditNote[]>;

  // Wave 2 (G-30): data-subject requests.
  insertDataRequest(request: DataRequest): Promise<void>;
  updateDataRequest(request: DataRequest): Promise<void>;
  getDataRequest(id: string): Promise<DataRequest | null>;
  listDataRequestsByMerchant(merchantId: string): Promise<DataRequest[]>;

  // Wave 2 (G-30) retention purge support. Deleting money, audit,
  // or order records is deliberately NOT representable here.
  deleteNotification(id: string): Promise<void>;
  listNotifications(): Promise<Notification[]>;
  deleteWebhookDelivery(id: string): Promise<void>;
  listWebhookDeliveries(): Promise<WebhookDelivery[]>;
  listDriverLocations(merchantId?: string): Promise<DriverLocation[]>;

  // Wave 3 (G-33): pricing policy + append-only driver earnings.
  upsertPricingPolicy(policy: MerchantPricingPolicy): Promise<void>;
  getPricingPolicyByMerchant(
    merchantId: string,
  ): Promise<MerchantPricingPolicy | null>;
  insertDriverEarning(earning: DriverEarning): Promise<void>;
  listDriverEarningsByMerchant(
    merchantId: string,
  ): Promise<DriverEarning[]>;

  // Wave 3 (G-31): checkout sessions, payment events, refunds.
  insertCheckoutSession(session: CheckoutSession): Promise<void>;
  updateCheckoutSession(session: CheckoutSession): Promise<void>;
  getCheckoutSession(id: string): Promise<CheckoutSession | null>;
  getCheckoutSessionByIdempotencyKey(
    merchantId: string,
    idempotencyKey: string,
  ): Promise<CheckoutSession | null>;
  listCheckoutSessionsByMerchant(
    merchantId: string,
  ): Promise<CheckoutSession[]>;
  insertPaymentEvent(event: PaymentEventRecord): Promise<void>;
  updatePaymentEvent(event: PaymentEventRecord): Promise<void>;
  getPaymentEventByProviderId(
    provider: string,
    providerEventId: string,
    merchantId?: string | null,
  ): Promise<PaymentEventRecord | null>;
  listPaymentEvents(): Promise<PaymentEventRecord[]>;
  insertPaymentRefund(refund: PaymentRefund): Promise<void>;
  updatePaymentRefund(refund: PaymentRefund): Promise<void>;
  getPaymentRefund(id: string): Promise<PaymentRefund | null>;
  listPaymentRefundsByMerchant(
    merchantId: string,
  ): Promise<PaymentRefund[]>;
  listPaymentRefunds(): Promise<PaymentRefund[]>;

  // Wave 3: feature flags (platform) + financial period closes.
  upsertFeatureFlag(flag: FeatureFlag): Promise<void>;
  getFeatureFlagByKey(key: string): Promise<FeatureFlag | null>;
  listFeatureFlags(): Promise<FeatureFlag[]>;
  insertFinancialPeriodClose(
    close: FinancialPeriodClose,
  ): Promise<void>;
  updateFinancialPeriodClose(
    close: FinancialPeriodClose,
  ): Promise<void>;
  getFinancialPeriodClose(
    id: string,
  ): Promise<FinancialPeriodClose | null>;
  listFinancialPeriodClosesByMerchant(
    merchantId: string,
  ): Promise<FinancialPeriodClose[]>;

  // Wave 4: merchant branches.
  insertBranch(branch: MerchantBranch): Promise<void>;
  updateBranch(branch: MerchantBranch): Promise<void>;
  deleteBranch(id: string): Promise<void>;
  getBranch(id: string): Promise<MerchantBranch | null>;
  listBranchesByMerchant(merchantId: string): Promise<MerchantBranch[]>;

  // Wave 5 collections.
  insertRecurringTemplate(entity: RecurringOrderTemplate): Promise<void>;
  updateRecurringTemplate(entity: RecurringOrderTemplate): Promise<void>;
  deleteRecurringTemplate(id: string): Promise<void>;
  getRecurringTemplate(id: string): Promise<RecurringOrderTemplate | null>;
  listRecurringTemplatesByMerchant(merchantId: string): Promise<RecurringOrderTemplate[]>;
  insertDriverShift(entity: DriverShift): Promise<void>;
  updateDriverShift(entity: DriverShift): Promise<void>;
  deleteDriverShift(id: string): Promise<void>;
  getDriverShift(id: string): Promise<DriverShift | null>;
  listDriverShiftsByMerchant(merchantId: string): Promise<DriverShift[]>;
  insertVehicle(entity: Vehicle): Promise<void>;
  updateVehicle(entity: Vehicle): Promise<void>;
  deleteVehicle(id: string): Promise<void>;
  getVehicle(id: string): Promise<Vehicle | null>;
  listVehiclesByMerchant(merchantId: string): Promise<Vehicle[]>;
  insertInboxAlert(entity: InboxAlert): Promise<void>;
  updateInboxAlert(entity: InboxAlert): Promise<void>;
  deleteInboxAlert(id: string): Promise<void>;
  getInboxAlert(id: string): Promise<InboxAlert | null>;
  listInboxAlertsByMerchant(merchantId: string): Promise<InboxAlert[]>;
  insertSavedFilter(entity: SavedFilter): Promise<void>;
  updateSavedFilter(entity: SavedFilter): Promise<void>;
  deleteSavedFilter(id: string): Promise<void>;
  getSavedFilter(id: string): Promise<SavedFilter | null>;
  listSavedFiltersByMerchant(merchantId: string): Promise<SavedFilter[]>;

  // Wave 8 (pattern 5): append-only usage events. Insert rejects a
  // duplicate (merchantId, sourceKey) — that uniqueness is what
  // makes backfill idempotent. No update/delete: corrections are
  // new signed events.
  insertUsageEvent(event: UsageEvent): Promise<void>;
  listUsageEventsByMerchant(merchantId: string): Promise<UsageEvent[]>;

  // Wave 8 (pattern 12): offline sync conflicts, merchant-visible
  // until a human resolves them. Update writes resolution fields.
  insertSyncConflict(conflict: SyncConflict): Promise<void>;
  updateSyncConflict(conflict: SyncConflict): Promise<void>;
  getSyncConflict(id: string): Promise<SyncConflict | null>;
  listSyncConflictsByMerchant(
    merchantId: string,
  ): Promise<SyncConflict[]>;

  // Wave 9 (pattern 13): geofence arrivals, at most one per order
  // per merchant — insert rejects a second arrival for the order.
  insertGeofenceArrival(arrival: GeofenceArrival): Promise<void>;
  listGeofenceArrivals(
    merchantId: string,
    orderId: string,
  ): Promise<GeofenceArrival[]>;

  // Wave 9 (pattern 13): retained location pings. List returns the
  // most recent `limit` pings in chronological order when a limit
  // is given. Trim keeps the newest `max` pings of one driver.
  insertDriverLocationPing(ping: DriverLocationPing): Promise<void>;
  listDriverLocationPings(
    merchantId: string,
    driverId: string,
    limit?: number,
  ): Promise<DriverLocationPing[]>;
  listDriverLocationPingsByMerchant(
    merchantId?: string,
  ): Promise<DriverLocationPing[]>;
  deleteDriverLocationPing(id: string): Promise<void>;
  trimDriverLocationHistory(driverId: string, max: number): Promise<number>;

  // Wave 9/12 (idempotent consumer inbox): the canonical entry is
  // unique per merchant on (merchantId, provider, eventId);
  // `duplicate` rows are exempt so every redelivery is recorded
  // without being re-applied.
  insertConsumerInboxEntry(entry: ConsumerInboxEntry): Promise<void>;
  updateConsumerInboxEntry(entry: ConsumerInboxEntry): Promise<void>;
  /** Canonical (non-duplicate) entry in one merchant scope, if any. */
  getConsumerInboxEntryByProviderEvent(
    provider: string,
    eventId: string,
    merchantId?: string | null,
  ): Promise<ConsumerInboxEntry | null>;
  listConsumerInboxEntriesByMerchant(
    merchantId: string,
  ): Promise<ConsumerInboxEntry[]>;

  // Wave 12: mapped-import batch dedupe (unique per merchant on
  // batchKey and contentHash).
  insertOrderImportBatch(batch: OrderImportBatch): Promise<void>;
  getOrderImportBatchByKey(
    merchantId: string,
    batchKey: string,
  ): Promise<OrderImportBatch | null>;
  getOrderImportBatchByContentHash(
    merchantId: string,
    contentHash: string,
  ): Promise<OrderImportBatch | null>;

  /**
   * Wave 7 report window (closes the Wave 6 documented limit):
   * everything daily/weekly reports need for [startIso, endIso)
   * WITHOUT loading the merchant's whole history. SQLite serves
   * it from the Wave 6 generated-column indexes (range scans +
   * SQL SUM aggregates); the in-memory repository computes the
   * identical shape by filtering. Equivalence is tested.
   * Branch scope: order-linked records attribute through the
   * order; driver-level handovers/adjustments are excluded
   * (zero) for a branch report, never allocated by guesswork.
   */
  getReportWindowData(
    merchantId: string,
    startIso: string,
    endIso: string,
    branchId?: string,
  ): Promise<ReportWindowData>;
}

/** Aggregated money for one report window; see getReportWindowData. */
export interface ReportWindowData {
  /** Orders created in window OR with an outcome event in window. */
  orders: Order[];
  /** Outcome events in window + assigned events (before window
   *  end) for orders delivered in window (duration legs). */
  events: OrderStatusEvent[];
  collectionsInMinor: number;
  collectionsThroughMinor: number;
  collectionsOutstandingThroughMinor: number;
  debtByDriverInMinor: number;
  debtByDriverThroughMinor: number;
  debtInMinor: number;
  debtThroughMinor: number;
  debtDirectInMinor: number;
  writeOffInMinor: number;
  writeOffThroughMinor: number;
  handoversInMinor: number;
  handoversThroughMinor: number;
  adjustmentsInMinor: number;
  adjustmentsThroughMinor: number;
  disputedCount: number;
  disputedMinor: number;
  pendingReturns: number;
  perDriver: {
    driverId: string;
    collectedInMinor: number;
    handedOverInMinor: number;
    adjustmentsInMinor: number;
    disputedCount: number;
    outstandingThroughMinor: number;
  }[];
}

const REPORT_OUTCOME_STATUSES = [
  "delivered",
  "failed",
  "returned",
  "cancelled",
] as const;

/**
 * Reference computation of ReportWindowData from full row sets.
 * The in-memory repository uses it directly; tests use it as the
 * old-logic oracle against the SQLite indexed implementation.
 */
export function buildReportWindowData(
  rows: {
    orders: Order[];
    events: OrderStatusEvent[];
    collections: CodCollection[];
    handovers: CodHandover[];
    adjustments: CashAdjustment[];
    debtCollections: DebtCollection[];
    writeOffs: DebtWriteOff[];
    returns: OrderReturn[];
  },
  merchantId: string,
  startIso: string,
  endIso: string,
  branchId?: string,
): ReportWindowData {
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  const inWindow = (iso: string) => {
    const ms = Date.parse(iso);
    return ms >= startMs && ms < endMs;
  };
  const through = (iso: string) => Date.parse(iso) < endMs;
  const sum = <T,>(list: T[], pick: (row: T) => number) =>
    list.reduce((total, row) => total + pick(row), 0);

  const merchantOrders = rows.orders.filter(
    (order) => order.merchantId === merchantId,
  );
  const branchOrderIds =
    branchId === undefined
      ? null
      : new Set(
          merchantOrders
            .filter((order) => (order.branchId ?? null) === branchId)
            .map((order) => order.id),
        );
  const inScope = (orderId: string) =>
    branchOrderIds === null || branchOrderIds.has(orderId);

  const merchantEvents = rows.events.filter(
    (event) => event.merchantId === merchantId && inScope(event.orderId),
  );
  const outcomeEvents = merchantEvents.filter(
    (event) =>
      (REPORT_OUTCOME_STATUSES as readonly string[]).includes(
        event.toStatus,
      ) && inWindow(event.at),
  );
  const deliveredIds = new Set(
    outcomeEvents
      .filter((event) => event.toStatus === "delivered")
      .map((event) => event.orderId),
  );
  const events = merchantEvents.filter(
    (event) =>
      outcomeEvents.includes(event) ||
      (event.toStatus === "assigned" &&
        deliveredIds.has(event.orderId) &&
        through(event.at)),
  );
  const outcomeOrderIds = new Set(outcomeEvents.map((e) => e.orderId));
  const orders = merchantOrders.filter(
    (order) =>
      inScope(order.id) &&
      (inWindow(order.createdAt) || outcomeOrderIds.has(order.id)),
  );

  const collections = rows.collections.filter(
    (c) => c.merchantId === merchantId && inScope(c.orderId),
  );
  const handovers =
    branchId === undefined
      ? rows.handovers.filter((h) => h.merchantId === merchantId)
      : [];
  const adjustments =
    branchId === undefined
      ? rows.adjustments.filter((a) => a.merchantId === merchantId)
      : [];
  const debtCollections = rows.debtCollections.filter(
    (c) => c.merchantId === merchantId && inScope(c.orderId),
  );
  const writeOffs = rows.writeOffs.filter(
    (w) => w.merchantId === merchantId && inScope(w.orderId),
  );
  const returns = rows.returns.filter(
    (r) => r.merchantId === merchantId && inScope(r.orderId),
  );
  const debtByDriver = debtCollections.filter(
    (c) => c.collectedBy === "driver",
  );
  const disputed = handovers.filter(
    (h) =>
      through(h.at) &&
      (h.ackStatus === "disputed"),
  );
  const driverIds = new Set<string>([
    ...collections.filter((c) => through(c.at)).map((c) => c.driverId),
    ...handovers.filter((h) => through(h.at)).map((h) => h.driverId),
    ...adjustments.filter((a) => through(a.at)).map((a) => a.driverId),
    ...debtByDriver
      .filter((c) => through(c.at))
      .map((c) => c.driverId)
      .filter((id): id is string => id !== null),
  ]);
  return {
    orders,
    events,
    collectionsInMinor: sum(
      collections.filter((c) => inWindow(c.at)),
      (c) => c.collectedMinor,
    ),
    collectionsThroughMinor: sum(
      collections.filter((c) => through(c.at)),
      (c) => c.collectedMinor,
    ),
    collectionsOutstandingThroughMinor: sum(
      collections.filter((c) => through(c.at)),
      (c) => c.outstandingMinor,
    ),
    debtByDriverInMinor: sum(
      debtByDriver.filter((c) => inWindow(c.at)),
      (c) => c.amountMinor,
    ),
    debtByDriverThroughMinor: sum(
      debtByDriver.filter((c) => through(c.at)),
      (c) => c.amountMinor,
    ),
    debtInMinor: sum(
      debtCollections.filter((c) => inWindow(c.at)),
      (c) => c.amountMinor,
    ),
    debtThroughMinor: sum(
      debtCollections.filter((c) => through(c.at)),
      (c) => c.amountMinor,
    ),
    debtDirectInMinor: sum(
      debtCollections.filter(
        (c) => c.collectedBy === "manager" && inWindow(c.at),
      ),
      (c) => c.amountMinor,
    ),
    writeOffInMinor: sum(
      writeOffs.filter((w) => inWindow(w.at)),
      (w) => w.amountMinor,
    ),
    writeOffThroughMinor: sum(
      writeOffs.filter((w) => through(w.at)),
      (w) => w.amountMinor,
    ),
    handoversInMinor: sum(
      handovers.filter((h) => inWindow(h.at)),
      (h) => h.amountMinor,
    ),
    handoversThroughMinor: sum(
      handovers.filter((h) => through(h.at)),
      (h) => h.amountMinor,
    ),
    adjustmentsInMinor: sum(
      adjustments.filter((a) => inWindow(a.at)),
      (a) => a.amountMinor,
    ),
    adjustmentsThroughMinor: sum(
      adjustments.filter((a) => through(a.at)),
      (a) => a.amountMinor,
    ),
    disputedCount: disputed.length,
    disputedMinor: sum(disputed, (h) => h.amountMinor),
    pendingReturns: returns.filter((r) => {
      if (!through(r.createdAt)) return false;
      if (r.receivedBackAt) return Date.parse(r.receivedBackAt) >= endMs;
      return r.status === "pending";
    }).length,
    perDriver: [...driverIds].sort().map((driverId) => ({
      driverId,
      collectedInMinor:
        sum(
          collections.filter(
            (c) => c.driverId === driverId && inWindow(c.at),
          ),
          (c) => c.collectedMinor,
        ) +
        sum(
          debtByDriver.filter(
            (c) => c.driverId === driverId && inWindow(c.at),
          ),
          (c) => c.amountMinor,
        ),
      handedOverInMinor: sum(
        handovers.filter((h) => h.driverId === driverId && inWindow(h.at)),
        (h) => h.amountMinor,
      ),
      adjustmentsInMinor: sum(
        adjustments.filter(
          (a) => a.driverId === driverId && inWindow(a.at),
        ),
        (a) => a.amountMinor,
      ),
      disputedCount: disputed.filter((h) => h.driverId === driverId)
        .length,
      outstandingThroughMinor:
        sum(
          collections.filter(
            (c) => c.driverId === driverId && through(c.at),
          ),
          (c) => c.collectedMinor,
        ) +
        sum(
          debtByDriver.filter(
            (c) => c.driverId === driverId && through(c.at),
          ),
          (c) => c.amountMinor,
        ) -
        sum(
          handovers.filter(
            (h) => h.driverId === driverId && through(h.at),
          ),
          (h) => h.amountMinor,
        ) +
        sum(
          adjustments.filter(
            (a) => a.driverId === driverId && through(a.at),
          ),
          (a) => a.amountMinor,
        ),
    })),
  };
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

/**
 * Wave 8 (patterns 11/9): money movements carry a source key that
 * is unique per merchant across ALL movement types, so the same
 * cash event arriving through two paths cannot be recorded twice.
 * Repository inserts enforce it; the error is a DomainError with
 * code DUPLICATE_SOURCE_KEY. Legacy rows without a stored key
 * participate through their derived `<type>:<id>` key.
 */
export function duplicateSourceKeyError(
  merchantId: string,
  sourceKey: string,
): DomainError {
  return new DomainError(
    "DUPLICATE_SOURCE_KEY",
    `Money movement sourceKey already exists for this merchant: ${sourceKey}`,
    { details: { merchantId, sourceKey } },
  );
}

export function assertMoneySourceKeyAvailable(
  existing: Iterable<{
    type: MoneyMovementType;
    merchantId: string;
    id: string;
    sourceKey?: string | null;
  }>,
  merchantId: string,
  sourceKey: string,
): void {
  for (const movement of existing) {
    if (
      movement.merchantId === merchantId &&
      effectiveMoneySourceKey(movement.type, movement) === sourceKey
    ) {
      throw duplicateSourceKeyError(merchantId, sourceKey);
    }
  }
}

/**
 * Shared transaction plumbing for repository implementations:
 * nested calls join the outer transaction (detected through
 * AsyncLocalStorage, so concurrent top-level transactions are not
 * mistaken for nesting), and top-level transactions run one at a
 * time per repository instance.
 */
export class RepositoryTransactionRunner {
  private context = new AsyncLocalStorage<true>();
  private queue: Promise<unknown> = Promise.resolve();

  async run<T, Token>(
    hooks: {
      begin: () => Token | Promise<Token>;
      commit: (token: Token) => void | Promise<void>;
      rollback: (token: Token) => void | Promise<void>;
    },
    fn: () => Promise<T>,
  ): Promise<T> {
    if (this.context.getStore()) {
      return fn(); // Nested: join the outer transaction.
    }
    const execute = () =>
      this.context.run(true, async () => {
        const token = await hooks.begin();
        try {
          const result = await fn();
          await hooks.commit(token);
          return result;
        } catch (error) {
          try {
            await hooks.rollback(token);
          } catch {
            // Rollback failure must not mask the original error.
          }
          throw error;
        }
      });
    const run = this.queue.then(execute, execute);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

export class InMemoryRepository implements Repository {
  merchants: Map<string, Merchant>;
  users: Map<string, User>;
  drivers: Map<string, Driver>;
  orders: Map<string, Order>;
  orderEvents: OrderStatusEvent[];
  proofs: ProofOfDelivery[];
  codCollections: CodCollection[];
  codHandovers: CodHandover[];
  orderReturns: Map<string, OrderReturn>;
  auditEntries: AuditEntry[];
  notifications: Map<string, Notification>;
  driverLocations: Map<string, DriverLocation>;
  plans: Map<string, Plan>;
  subscriptions: Map<string, Subscription>;
  invoices: Map<string, Invoice>;
  apiKeys: Map<string, ApiKey>;
  webhookEndpoints: Map<string, WebhookEndpoint>;
  webhookDeliveries: Map<string, WebhookDelivery>;
  cashAdjustments: CashAdjustment[];
  debtCollections: DebtCollection[];
  debtWriteOffs: DebtWriteOff[];
  orderChanges: OrderChange[];
  zones: Map<string, Zone>;
  creditNotes: Map<string, CreditNote>;
  dataRequests: Map<string, DataRequest>;
  pricingPolicies: Map<string, MerchantPricingPolicy>;
  driverEarnings: DriverEarning[];
  checkoutSessions: Map<string, CheckoutSession>;
  paymentEvents: Map<string, PaymentEventRecord>;
  paymentRefunds: Map<string, PaymentRefund>;
  featureFlags: Map<string, FeatureFlag>;
  financialPeriodCloses: Map<string, FinancialPeriodClose>;
  branches: Map<string, MerchantBranch>;
  customerAddresses: Map<string, CustomerAddress>;
  recurringTemplates: Map<string, RecurringOrderTemplate>;
  driverShifts: Map<string, DriverShift>;
  vehicles: Map<string, Vehicle>;
  inboxAlerts: Map<string, InboxAlert>;
  savedFilters: Map<string, SavedFilter>;
  usageEvents: UsageEvent[];
  syncConflicts: Map<string, SyncConflict>;
  geofenceArrivals: GeofenceArrival[];
  driverLocationPings: DriverLocationPing[];
  consumerInboxEntries: Map<string, ConsumerInboxEntry>;
  orderImportBatches: Map<string, OrderImportBatch>;

  private transactions = new RepositoryTransactionRunner();

  constructor() {
    this.merchants = new Map();
    this.users = new Map();
    this.drivers = new Map();
    this.orders = new Map();
    this.orderEvents = [];
    this.proofs = [];
    this.codCollections = [];
    this.codHandovers = [];
    this.orderReturns = new Map();
    this.auditEntries = [];
    this.notifications = new Map();
    this.driverLocations = new Map();
    this.plans = new Map();
    this.subscriptions = new Map();
    this.invoices = new Map();
    this.apiKeys = new Map();
    this.webhookEndpoints = new Map();
    this.webhookDeliveries = new Map();
    this.cashAdjustments = [];
    this.debtCollections = [];
    this.debtWriteOffs = [];
    this.orderChanges = [];
    this.zones = new Map();
    this.creditNotes = new Map();
    this.dataRequests = new Map();
    this.pricingPolicies = new Map();
    this.driverEarnings = [];
    this.checkoutSessions = new Map();
    this.paymentEvents = new Map();
    this.paymentRefunds = new Map();
    this.featureFlags = new Map();
    this.financialPeriodCloses = new Map();
    this.branches = new Map();
    this.customerAddresses = new Map();
    this.recurringTemplates = new Map();
    this.driverShifts = new Map();
    this.vehicles = new Map();
    this.inboxAlerts = new Map();
    this.savedFilters = new Map();
    this.usageEvents = [];
    this.syncConflicts = new Map();
    this.geofenceArrivals = [];
    this.driverLocationPings = [];
    this.consumerInboxEntries = new Map();
    this.orderImportBatches = new Map();

  }

  /**
   * Snapshot-rollback transaction: the whole store is deep-cloned
   * on entry and restored if fn throws. Correct for this
   * single-process store; the SQLite implementation uses real
   * BEGIN IMMEDIATE / COMMIT / ROLLBACK instead.
   */
  async transaction<T>(fn: (repo: Repository) => Promise<T>): Promise<T> {
    const fields = [
      "merchants",
      "users",
      "drivers",
      "orders",
      "orderEvents",
      "proofs",
      "codCollections",
      "codHandovers",
      "orderReturns",
      "auditEntries",
      "notifications",
      "driverLocations",
      "plans",
      "subscriptions",
      "invoices",
      "apiKeys",
      "webhookEndpoints",
      "webhookDeliveries",
      "cashAdjustments",
      "debtCollections",
      "debtWriteOffs",
      "orderChanges",
      "zones",
      "creditNotes",
      "dataRequests",
      "pricingPolicies",
      "driverEarnings",
      "checkoutSessions",
      "paymentEvents",
      "paymentRefunds",
      "featureFlags",
      "financialPeriodCloses",
      "branches",
      "customerAddresses",
      "recurringTemplates",
      "driverShifts",
      "vehicles",
      "inboxAlerts",
      "savedFilters",
      "usageEvents",
      "syncConflicts",
      "geofenceArrivals",
      "driverLocationPings",
      "consumerInboxEntries",
      "orderImportBatches",
    ] as const;
    return this.transactions.run(
      {
        begin: () =>
          Object.fromEntries(
            fields.map((field) => [field, clone(this[field])]),
          ) as Record<(typeof fields)[number], unknown>,
        commit: () => undefined,
        rollback: (snapshot) => {
          for (const field of fields) {
            (this as any)[field] = snapshot[field];
          }
        },
      },
      () => fn(this),
    );
  }

  async insertMerchant(merchant: Merchant): Promise<void> {
    this.merchants.set(merchant.id, clone(merchant));
  }

  async updateMerchant(merchant: Merchant): Promise<void> {
    this.merchants.set(merchant.id, clone(merchant));
  }

  async getMerchant(id: string): Promise<Merchant | null> {
    const merchant = this.merchants.get(id);
    return merchant ? clone(merchant) : null;
  }

  async listMerchants(): Promise<Merchant[]> {
    return [...this.merchants.values()].map(clone);
  }

  async insertPlan(plan: Plan): Promise<void> {
    this.plans.set(plan.id, clone(plan));
  }

  async updatePlan(plan: Plan): Promise<void> {
    this.plans.set(plan.id, clone(plan));
  }

  async getPlan(id: string): Promise<Plan | null> {
    const plan = this.plans.get(id);
    return plan ? clone(plan) : null;
  }

  async listPlans(): Promise<Plan[]> {
    return [...this.plans.values()].map(clone);
  }

  async insertSubscription(subscription: Subscription): Promise<void> {
    this.subscriptions.set(subscription.id, clone(subscription));
  }

  async updateSubscription(subscription: Subscription): Promise<void> {
    this.subscriptions.set(subscription.id, clone(subscription));
  }

  async getSubscriptionByMerchant(
    merchantId: string,
  ): Promise<Subscription | null> {
    const subscription = [...this.subscriptions.values()].find(
      (candidate) => candidate.merchantId === merchantId,
    );
    return subscription ? clone(subscription) : null;
  }

  async listSubscriptions(): Promise<Subscription[]> {
    return [...this.subscriptions.values()].map(clone);
  }

  async insertInvoice(invoice: Invoice): Promise<void> {
    this.invoices.set(invoice.id, clone(invoice));
  }

  async updateInvoice(invoice: Invoice): Promise<void> {
    this.invoices.set(invoice.id, clone(invoice));
  }

  async getInvoice(id: string): Promise<Invoice | null> {
    const invoice = this.invoices.get(id);
    return invoice ? clone(invoice) : null;
  }

  async listInvoicesByMerchant(merchantId: string): Promise<Invoice[]> {
    return [...this.invoices.values()]
      .filter((invoice) => invoice.merchantId === merchantId)
      .map(clone);
  }

  async listInvoices(): Promise<Invoice[]> {
    return [...this.invoices.values()].map(clone);
  }

  async insertUser(user: User): Promise<void> {
    this.users.set(user.id, clone(user));
  }

  async getUser(id: string): Promise<User | null> {
    const user = this.users.get(id);
    return user ? clone(user) : null;
  }

  async getUserByEmail(email: string): Promise<User | null> {
    const user = [...this.users.values()].find(
      (candidate) => candidate.email === email.toLowerCase(),
    );
    return user ? clone(user) : null;
  }

  async updateUser(user: User): Promise<void> {
    this.users.set(user.id, clone(user));
  }

  async listUsersByMerchant(merchantId: string): Promise<User[]> {
    return [...this.users.values()]
      .filter((user) => user.merchantId === merchantId)
      .map(clone);
  }

  async countUsersByRole(role: Role): Promise<number> {
    return [...this.users.values()].filter((user) => user.role === role)
      .length;
  }

  async insertDriver(driver: Driver): Promise<void> {
    this.drivers.set(driver.id, clone(driver));
  }

  async updateDriver(driver: Driver): Promise<void> {
    this.drivers.set(driver.id, clone(driver));
  }

  async getDriver(id: string): Promise<Driver | null> {
    const driver = this.drivers.get(id);
    return driver ? clone(driver) : null;
  }

  async getDriverByUserId(userId: string): Promise<Driver | null> {
    const driver = [...this.drivers.values()].find(
      (candidate) => candidate.userId === userId,
    );
    return driver ? clone(driver) : null;
  }

  async listDriversByMerchant(merchantId: string): Promise<Driver[]> {
    return [...this.drivers.values()]
      .filter((driver) => driver.merchantId === merchantId)
      .map(clone);
  }

  async insertOrder(order: Order): Promise<void> {
    this.orders.set(order.id, clone(order));
  }

  async getOrder(id: string): Promise<Order | null> {
    const order = this.orders.get(id);
    return order ? clone(order) : null;
  }

  async updateOrder(order: Order): Promise<void> {
    this.orders.set(order.id, clone(order));
  }

  async listOrdersByMerchant(merchantId: string): Promise<Order[]> {
    return [...this.orders.values()]
      .filter((order) => order.merchantId === merchantId)
      .map(clone);
  }

  async insertOrderEvent(event: OrderStatusEvent): Promise<void> {
    this.orderEvents.push(clone(event));
  }

  async listOrderEvents(
    merchantId: string,
    orderId: string,
  ): Promise<OrderStatusEvent[]> {
    return this.orderEvents
      .filter(
        (event) => event.merchantId === merchantId && event.orderId === orderId,
      )
      .map(clone);
  }

  async getOrderByTrackingToken(token: string): Promise<Order | null> {
    const order = [...this.orders.values()].find(
      (candidate) => candidate.trackingToken === token,
    );
    return order ? clone(order) : null;
  }

  async insertProofOfDelivery(proof: ProofOfDelivery): Promise<void> {
    this.proofs.push(clone(proof));
  }

  async listProofsByOrder(
    merchantId: string,
    orderId: string,
  ): Promise<ProofOfDelivery[]> {
    return this.proofs
      .filter((proof) => proof.merchantId === merchantId && proof.orderId === orderId)
      .map(clone);
  }

  async insertCodCollection(collection: CodCollection): Promise<void> {
    this.assertSourceKeyFree("cod_collection", collection);
    this.codCollections.push(clone(collection));
  }

  async listCodCollectionsByMerchant(
    merchantId: string,
  ): Promise<CodCollection[]> {
    return this.codCollections
      .filter((collection) => collection.merchantId === merchantId)
      .map(clone);
  }

  async listCodCollectionsByDriver(
    merchantId: string,
    driverId: string,
  ): Promise<CodCollection[]> {
    return this.codCollections
      .filter(
        (collection) =>
          collection.merchantId === merchantId && collection.driverId === driverId,
      )
      .map(clone);
  }

  async insertNotification(notification: Notification): Promise<void> {
    this.notifications.set(notification.id, clone(notification));
  }

  async updateNotification(notification: Notification): Promise<void> {
    this.notifications.set(notification.id, clone(notification));
  }

  async listNotificationsByMerchant(
    merchantId: string,
    status?: NotificationStatus,
  ): Promise<Notification[]> {
    return [...this.notifications.values()]
      .filter(
        (notification) =>
          notification.merchantId === merchantId &&
          (status === undefined || notification.status === status),
      )
      .map(clone);
  }

  async listPendingNotifications(
    limit: number,
    dueBeforeIso?: string,
  ): Promise<Notification[]> {
    return [...this.notifications.values()]
      .filter(
        (notification) =>
          notification.status === "pending" &&
          (dueBeforeIso === undefined ||
            !notification.nextAttemptAt ||
            notification.nextAttemptAt <= dueBeforeIso),
      )
      .slice(0, limit)
      .map(clone);
  }

  async insertCodHandover(handover: CodHandover): Promise<void> {
    this.assertSourceKeyFree("cod_handover", handover);
    this.codHandovers.push(clone(handover));
  }

  async listCodHandoversByMerchant(
    merchantId: string,
  ): Promise<CodHandover[]> {
    return this.codHandovers
      .filter((handover) => handover.merchantId === merchantId)
      .map(clone);
  }

  async listCodHandoversByDriver(
    merchantId: string,
    driverId: string,
  ): Promise<CodHandover[]> {
    return this.codHandovers
      .filter(
        (handover) =>
          handover.merchantId === merchantId && handover.driverId === driverId,
      )
      .map(clone);
  }

  async updateCodHandover(handover: CodHandover): Promise<void> {
    const index = this.codHandovers.findIndex(
      (candidate) => candidate.id === handover.id,
    );
    if (index === -1) {
      this.codHandovers.push(clone(handover));
    } else {
      this.codHandovers[index] = clone(handover);
    }
  }

  async getCodHandover(id: string): Promise<CodHandover | null> {
    const handover = this.codHandovers.find(
      (candidate) => candidate.id === id,
    );
    return handover ? clone(handover) : null;
  }

  async insertCashAdjustment(adjustment: CashAdjustment): Promise<void> {
    this.assertSourceKeyFree("cash_adjustment", adjustment);
    this.cashAdjustments.push(clone(adjustment));
  }

  async listCashAdjustmentsByMerchant(
    merchantId: string,
  ): Promise<CashAdjustment[]> {
    return this.cashAdjustments
      .filter((adjustment) => adjustment.merchantId === merchantId)
      .map(clone);
  }

  async listCashAdjustmentsByDriver(
    merchantId: string,
    driverId: string,
  ): Promise<CashAdjustment[]> {
    return this.cashAdjustments
      .filter(
        (adjustment) =>
          adjustment.merchantId === merchantId &&
          adjustment.driverId === driverId,
      )
      .map(clone);
  }

  async insertDebtCollection(collection: DebtCollection): Promise<void> {
    this.assertSourceKeyFree("debt_collection", collection);
    this.debtCollections.push(clone(collection));
  }

  async listDebtCollectionsByMerchant(
    merchantId: string,
  ): Promise<DebtCollection[]> {
    return this.debtCollections
      .filter((collection) => collection.merchantId === merchantId)
      .map(clone);
  }

  async insertDebtWriteOff(writeOff: DebtWriteOff): Promise<void> {
    this.assertSourceKeyFree("debt_write_off", writeOff);
    this.debtWriteOffs.push(clone(writeOff));
  }

  async listDebtWriteOffsByMerchant(
    merchantId: string,
  ): Promise<DebtWriteOff[]> {
    return this.debtWriteOffs
      .filter((writeOff) => writeOff.merchantId === merchantId)
      .map(clone);
  }

  async insertOrderChange(change: OrderChange): Promise<void> {
    this.orderChanges.push(clone(change));
  }

  async listOrderChanges(
    merchantId: string,
    orderId: string,
  ): Promise<OrderChange[]> {
    return this.orderChanges
      .filter(
        (change) =>
          change.merchantId === merchantId && change.orderId === orderId,
      )
      .map(clone);
  }

  async insertOrderReturn(orderReturn: OrderReturn): Promise<void> {
    this.orderReturns.set(orderReturn.id, clone(orderReturn));
  }

  async updateOrderReturn(orderReturn: OrderReturn): Promise<void> {
    this.orderReturns.set(orderReturn.id, clone(orderReturn));
  }

  async getOrderReturn(id: string): Promise<OrderReturn | null> {
    const orderReturn = this.orderReturns.get(id);
    return orderReturn ? clone(orderReturn) : null;
  }

  async listOrderReturnsByMerchant(
    merchantId: string,
  ): Promise<OrderReturn[]> {
    return [...this.orderReturns.values()]
      .filter((orderReturn) => orderReturn.merchantId === merchantId)
      .map(clone);
  }

  async insertAuditEntry(entry: AuditEntry): Promise<void> {
    this.auditEntries.push(clone(entry));
  }

  async listAuditEntriesByMerchant(
    merchantId: string,
  ): Promise<AuditEntry[]> {
    return this.auditEntries
      .filter((entry) => entry.merchantId === merchantId)
      .map(clone);
  }

  async listAuditEntries(): Promise<AuditEntry[]> {
    return this.auditEntries.map(clone);
  }

  async listOrderEventsByMerchant(
    merchantId: string,
  ): Promise<OrderStatusEvent[]> {
    return this.orderEvents
      .filter((event) => event.merchantId === merchantId)
      .map(clone);
  }

  async getLastOrderEventByMerchant(
    merchantId: string,
  ): Promise<OrderStatusEvent | null> {
    for (let i = this.orderEvents.length - 1; i >= 0; i--) {
      if (this.orderEvents[i].merchantId === merchantId) {
        return clone(this.orderEvents[i]);
      }
    }
    return null;
  }

  async upsertDriverLocation(location: DriverLocation): Promise<void> {
    this.driverLocations.set(location.driverId, clone(location));
  }

  async getDriverLocation(driverId: string): Promise<DriverLocation | null> {
    const location = this.driverLocations.get(driverId);
    return location ? clone(location) : null;
  }

  async deleteDriverLocation(driverId: string): Promise<void> {
    this.driverLocations.delete(driverId);
  }

  async getOrderByExternalRef(
    merchantId: string,
    externalRef: string,
  ): Promise<Order | null> {
    const order = [...this.orders.values()].find(
      (candidate) =>
        candidate.merchantId === merchantId &&
        candidate.externalRef === externalRef,
    );
    return order ? clone(order) : null;
  }

  async insertApiKey(apiKey: ApiKey): Promise<void> {
    this.apiKeys.set(apiKey.id, clone(apiKey));
  }

  async updateApiKey(apiKey: ApiKey): Promise<void> {
    this.apiKeys.set(apiKey.id, clone(apiKey));
  }

  async getApiKey(id: string): Promise<ApiKey | null> {
    const apiKey = this.apiKeys.get(id);
    return apiKey ? clone(apiKey) : null;
  }

  async getApiKeyByHash(keyHash: string): Promise<ApiKey | null> {
    const apiKey = [...this.apiKeys.values()].find(
      (candidate) => candidate.keyHash === keyHash,
    );
    return apiKey ? clone(apiKey) : null;
  }

  async listApiKeysByMerchant(merchantId: string): Promise<ApiKey[]> {
    return [...this.apiKeys.values()]
      .filter((apiKey) => apiKey.merchantId === merchantId)
      .map(clone);
  }

  async insertWebhookEndpoint(endpoint: WebhookEndpoint): Promise<void> {
    this.webhookEndpoints.set(endpoint.id, clone(endpoint));
  }

  async updateWebhookEndpoint(endpoint: WebhookEndpoint): Promise<void> {
    this.webhookEndpoints.set(endpoint.id, clone(endpoint));
  }

  async deleteWebhookEndpoint(id: string): Promise<void> {
    this.webhookEndpoints.delete(id);
  }

  async getWebhookEndpoint(id: string): Promise<WebhookEndpoint | null> {
    const endpoint = this.webhookEndpoints.get(id);
    return endpoint ? clone(endpoint) : null;
  }

  async listWebhookEndpointsByMerchant(
    merchantId: string,
  ): Promise<WebhookEndpoint[]> {
    return [...this.webhookEndpoints.values()]
      .filter((endpoint) => endpoint.merchantId === merchantId)
      .map(clone);
  }

  async insertWebhookDelivery(delivery: WebhookDelivery): Promise<void> {
    this.webhookDeliveries.set(delivery.id, clone(delivery));
  }

  async updateWebhookDelivery(delivery: WebhookDelivery): Promise<void> {
    this.webhookDeliveries.set(delivery.id, clone(delivery));
  }

  async listWebhookDeliveriesByMerchant(
    merchantId: string,
    limit: number,
  ): Promise<WebhookDelivery[]> {
    return [...this.webhookDeliveries.values()]
      .filter((delivery) => delivery.merchantId === merchantId)
      .slice(-limit)
      .reverse()
      .map(clone);
  }

  async listPendingWebhookDeliveries(
    limit: number,
    dueBeforeIso?: string,
  ): Promise<WebhookDelivery[]> {
    return [...this.webhookDeliveries.values()]
      .filter(
        (delivery) =>
          delivery.status === "pending" &&
          (dueBeforeIso === undefined ||
            !delivery.nextAttemptAt ||
            delivery.nextAttemptAt <= dueBeforeIso),
      )
      .slice(0, limit)
      .map(clone);
  }

  async deletePendingWebhookDeliveries(endpointId: string): Promise<void> {
    for (const [id, delivery] of this.webhookDeliveries) {
      if (delivery.endpointId === endpointId && delivery.status === "pending") {
        this.webhookDeliveries.delete(id);
      }
    }
  }

  // ---- Wave 2 -------------------------------------------------------
  async insertZone(zone: Zone): Promise<void> {
    this.zones.set(zone.id, clone(zone));
  }
  async updateZone(zone: Zone): Promise<void> {
    this.zones.set(zone.id, clone(zone));
  }
  async deleteZone(id: string): Promise<void> {
    this.zones.delete(id);
  }
  async getZone(id: string): Promise<Zone | null> {
    const zone = this.zones.get(id);
    return zone ? clone(zone) : null;
  }
  async listZonesByMerchant(merchantId: string): Promise<Zone[]> {
    return [...this.zones.values()]
      .filter((zone) => zone.merchantId === merchantId)
      .map(clone);
  }
  async insertCreditNote(note: CreditNote): Promise<void> {
    this.creditNotes.set(note.id, clone(note));
  }
  async getCreditNote(id: string): Promise<CreditNote | null> {
    const note = this.creditNotes.get(id);
    return note ? clone(note) : null;
  }
  async listCreditNotesByMerchant(merchantId: string): Promise<CreditNote[]> {
    return [...this.creditNotes.values()]
      .filter((note) => note.merchantId === merchantId)
      .map(clone);
  }
  async listCreditNotes(): Promise<CreditNote[]> {
    return [...this.creditNotes.values()].map(clone);
  }
  async insertDataRequest(request: DataRequest): Promise<void> {
    this.dataRequests.set(request.id, clone(request));
  }
  async updateDataRequest(request: DataRequest): Promise<void> {
    this.dataRequests.set(request.id, clone(request));
  }
  async getDataRequest(id: string): Promise<DataRequest | null> {
    const request = this.dataRequests.get(id);
    return request ? clone(request) : null;
  }
  async listDataRequestsByMerchant(
    merchantId: string,
  ): Promise<DataRequest[]> {
    return [...this.dataRequests.values()]
      .filter((request) => request.merchantId === merchantId)
      .map(clone);
  }
  async deleteNotification(id: string): Promise<void> {
    this.notifications.delete(id);
  }
  async listNotifications(): Promise<Notification[]> {
    return [...this.notifications.values()].map(clone);
  }
  async deleteWebhookDelivery(id: string): Promise<void> {
    this.webhookDeliveries.delete(id);
  }
  async listWebhookDeliveries(): Promise<WebhookDelivery[]> {
    return [...this.webhookDeliveries.values()].map(clone);
  }
  async listDriverLocations(merchantId?: string): Promise<DriverLocation[]> {
    return [...this.driverLocations.values()]
      .filter(
        (location) =>
          merchantId === undefined || location.merchantId === merchantId,
      )
      .map(clone);
  }

  // ---- Wave 3 -------------------------------------------------------
  async upsertPricingPolicy(policy: MerchantPricingPolicy): Promise<void> {
    this.pricingPolicies.set(policy.merchantId, clone(policy));
  }
  async getPricingPolicyByMerchant(
    merchantId: string,
  ): Promise<MerchantPricingPolicy | null> {
    const policy = this.pricingPolicies.get(merchantId);
    return policy ? clone(policy) : null;
  }
  async insertDriverEarning(earning: DriverEarning): Promise<void> {
    this.assertSourceKeyFree("driver_earning", earning);
    this.driverEarnings.push(clone(earning));
  }
  async listDriverEarningsByMerchant(
    merchantId: string,
  ): Promise<DriverEarning[]> {
    return this.driverEarnings
      .filter((earning) => earning.merchantId === merchantId)
      .map(clone);
  }
  async insertCheckoutSession(session: CheckoutSession): Promise<void> {
    this.checkoutSessions.set(session.id, clone(session));
  }
  async updateCheckoutSession(session: CheckoutSession): Promise<void> {
    this.checkoutSessions.set(session.id, clone(session));
  }
  async getCheckoutSession(id: string): Promise<CheckoutSession | null> {
    const session = this.checkoutSessions.get(id);
    return session ? clone(session) : null;
  }
  async getCheckoutSessionByIdempotencyKey(
    merchantId: string,
    idempotencyKey: string,
  ): Promise<CheckoutSession | null> {
    const session = [...this.checkoutSessions.values()].find(
      (candidate) =>
        candidate.merchantId === merchantId &&
        candidate.idempotencyKey === idempotencyKey,
    );
    return session ? clone(session) : null;
  }
  async listCheckoutSessionsByMerchant(
    merchantId: string,
  ): Promise<CheckoutSession[]> {
    return [...this.checkoutSessions.values()]
      .filter((session) => session.merchantId === merchantId)
      .map(clone);
  }
  async insertPaymentEvent(event: PaymentEventRecord): Promise<void> {
    this.paymentEvents.set(event.id, clone(event));
  }
  async updatePaymentEvent(event: PaymentEventRecord): Promise<void> {
    this.paymentEvents.set(event.id, clone(event));
  }
  async getPaymentEventByProviderId(
    provider: string,
    providerEventId: string,
    merchantId?: string | null,
  ): Promise<PaymentEventRecord | null> {
    const event = [...this.paymentEvents.values()].find(
      (candidate) =>
        candidate.provider === provider &&
        candidate.providerEventId === providerEventId &&
        (merchantId === undefined ||
          (candidate.merchantId ?? null) === merchantId),
    );
    return event ? clone(event) : null;
  }
  async listPaymentEvents(): Promise<PaymentEventRecord[]> {
    return [...this.paymentEvents.values()].map(clone);
  }
  async insertPaymentRefund(refund: PaymentRefund): Promise<void> {
    this.paymentRefunds.set(refund.id, clone(refund));
  }
  async updatePaymentRefund(refund: PaymentRefund): Promise<void> {
    this.paymentRefunds.set(refund.id, clone(refund));
  }
  async getPaymentRefund(id: string): Promise<PaymentRefund | null> {
    const refund = this.paymentRefunds.get(id);
    return refund ? clone(refund) : null;
  }
  async listPaymentRefundsByMerchant(
    merchantId: string,
  ): Promise<PaymentRefund[]> {
    return [...this.paymentRefunds.values()]
      .filter((refund) => refund.merchantId === merchantId)
      .map(clone);
  }
  async listPaymentRefunds(): Promise<PaymentRefund[]> {
    return [...this.paymentRefunds.values()].map(clone);
  }
  async upsertFeatureFlag(flag: FeatureFlag): Promise<void> {
    this.featureFlags.set(flag.key, clone(flag));
  }
  async getFeatureFlagByKey(key: string): Promise<FeatureFlag | null> {
    const flag = this.featureFlags.get(key);
    return flag ? clone(flag) : null;
  }
  async listFeatureFlags(): Promise<FeatureFlag[]> {
    return [...this.featureFlags.values()].map(clone);
  }
  async insertFinancialPeriodClose(
    close: FinancialPeriodClose,
  ): Promise<void> {
    this.financialPeriodCloses.set(close.id, clone(close));
  }
  async updateFinancialPeriodClose(
    close: FinancialPeriodClose,
  ): Promise<void> {
    this.financialPeriodCloses.set(close.id, clone(close));
  }
  async getFinancialPeriodClose(
    id: string,
  ): Promise<FinancialPeriodClose | null> {
    const close = this.financialPeriodCloses.get(id);
    return close ? clone(close) : null;
  }
  async listFinancialPeriodClosesByMerchant(
    merchantId: string,
  ): Promise<FinancialPeriodClose[]> {
    return [...this.financialPeriodCloses.values()]
      .filter((close) => close.merchantId === merchantId)
      .map(clone);
  }

  // ---- Wave 4: merchant branches ------------------------------------
  async insertBranch(branch: MerchantBranch): Promise<void> {
    this.branches.set(branch.id, clone(branch));
  }
  async updateBranch(branch: MerchantBranch): Promise<void> {
    this.branches.set(branch.id, clone(branch));
  }
  async deleteBranch(id: string): Promise<void> {
    this.branches.delete(id);
  }
  async getBranch(id: string): Promise<MerchantBranch | null> {
    const branch = this.branches.get(id);
    return branch ? clone(branch) : null;
  }
  async listBranchesByMerchant(
    merchantId: string,
  ): Promise<MerchantBranch[]> {
    return [...this.branches.values()]
      .filter((branch) => branch.merchantId === merchantId)
      .map(clone);
  }

  // ---- Wave 5 collections -------------------------------------------
  async insertCustomerAddress(entity: CustomerAddress): Promise<void> { this.customerAddresses.set(entity.id, clone(entity)); }
  async updateCustomerAddress(entity: CustomerAddress): Promise<void> { this.customerAddresses.set(entity.id, clone(entity)); }
  async deleteCustomerAddress(id: string): Promise<void> { this.customerAddresses.delete(id); }
  async getCustomerAddress(id: string): Promise<CustomerAddress | null> { const v = this.customerAddresses.get(id); return v ? clone(v) : null; }
  async listCustomerAddressesByMerchant(merchantId: string): Promise<CustomerAddress[]> {
    return [...this.customerAddresses.values()].filter((v) => v.merchantId === merchantId).map(clone);
  }
  async insertRecurringTemplate(entity: RecurringOrderTemplate): Promise<void> { this.recurringTemplates.set(entity.id, clone(entity)); }
  async updateRecurringTemplate(entity: RecurringOrderTemplate): Promise<void> { this.recurringTemplates.set(entity.id, clone(entity)); }
  async deleteRecurringTemplate(id: string): Promise<void> { this.recurringTemplates.delete(id); }
  async getRecurringTemplate(id: string): Promise<RecurringOrderTemplate | null> { const v = this.recurringTemplates.get(id); return v ? clone(v) : null; }
  async listRecurringTemplatesByMerchant(merchantId: string): Promise<RecurringOrderTemplate[]> {
    return [...this.recurringTemplates.values()].filter((v) => v.merchantId === merchantId).map(clone);
  }
  async insertDriverShift(entity: DriverShift): Promise<void> { this.driverShifts.set(entity.id, clone(entity)); }
  async updateDriverShift(entity: DriverShift): Promise<void> { this.driverShifts.set(entity.id, clone(entity)); }
  async deleteDriverShift(id: string): Promise<void> { this.driverShifts.delete(id); }
  async getDriverShift(id: string): Promise<DriverShift | null> { const v = this.driverShifts.get(id); return v ? clone(v) : null; }
  async listDriverShiftsByMerchant(merchantId: string): Promise<DriverShift[]> {
    return [...this.driverShifts.values()].filter((v) => v.merchantId === merchantId).map(clone);
  }
  async insertVehicle(entity: Vehicle): Promise<void> { this.vehicles.set(entity.id, clone(entity)); }
  async updateVehicle(entity: Vehicle): Promise<void> { this.vehicles.set(entity.id, clone(entity)); }
  async deleteVehicle(id: string): Promise<void> { this.vehicles.delete(id); }
  async getVehicle(id: string): Promise<Vehicle | null> { const v = this.vehicles.get(id); return v ? clone(v) : null; }
  async listVehiclesByMerchant(merchantId: string): Promise<Vehicle[]> {
    return [...this.vehicles.values()].filter((v) => v.merchantId === merchantId).map(clone);
  }
  async insertInboxAlert(entity: InboxAlert): Promise<void> { this.inboxAlerts.set(entity.id, clone(entity)); }
  async updateInboxAlert(entity: InboxAlert): Promise<void> { this.inboxAlerts.set(entity.id, clone(entity)); }
  async deleteInboxAlert(id: string): Promise<void> { this.inboxAlerts.delete(id); }
  async getInboxAlert(id: string): Promise<InboxAlert | null> { const v = this.inboxAlerts.get(id); return v ? clone(v) : null; }
  async listInboxAlertsByMerchant(merchantId: string): Promise<InboxAlert[]> {
    return [...this.inboxAlerts.values()].filter((v) => v.merchantId === merchantId).map(clone);
  }
  async insertSavedFilter(entity: SavedFilter): Promise<void> { this.savedFilters.set(entity.id, clone(entity)); }
  async updateSavedFilter(entity: SavedFilter): Promise<void> { this.savedFilters.set(entity.id, clone(entity)); }
  async deleteSavedFilter(id: string): Promise<void> { this.savedFilters.delete(id); }
  async getSavedFilter(id: string): Promise<SavedFilter | null> { const v = this.savedFilters.get(id); return v ? clone(v) : null; }
  async listSavedFiltersByMerchant(merchantId: string): Promise<SavedFilter[]> {
    return [...this.savedFilters.values()].filter((v) => v.merchantId === merchantId).map(clone);
  }
  /** Wave 8: cross-type source-key uniqueness for money inserts. */
  private assertSourceKeyFree(
    type: MoneyMovementType,
    movement: { id: string; merchantId: string; sourceKey?: string | null },
  ): void {
    const sourceKey = effectiveMoneySourceKey(type, movement);
    const tag = <T extends { id: string; merchantId: string; sourceKey?: string | null }>(
      rows: T[],
      rowType: MoneyMovementType,
    ) => rows.map((row) => ({ ...row, type: rowType }));
    assertMoneySourceKeyAvailable(
      [
        ...tag(this.codCollections, "cod_collection"),
        ...tag(this.codHandovers, "cod_handover"),
        ...tag(this.cashAdjustments, "cash_adjustment"),
        ...tag(this.debtCollections, "debt_collection"),
        ...tag(this.debtWriteOffs, "debt_write_off"),
        ...tag(this.driverEarnings, "driver_earning"),
      ],
      movement.merchantId,
      sourceKey,
    );
  }

  async insertUsageEvent(event: UsageEvent): Promise<void> {
    if (
      this.usageEvents.some(
        (candidate) =>
          candidate.merchantId === event.merchantId &&
          candidate.sourceKey === event.sourceKey,
      )
    ) {
      throw duplicateSourceKeyError(event.merchantId, event.sourceKey);
    }
    this.usageEvents.push(clone(event));
  }
  async listUsageEventsByMerchant(
    merchantId: string,
  ): Promise<UsageEvent[]> {
    return this.usageEvents
      .filter((event) => event.merchantId === merchantId)
      .map(clone);
  }
  async insertSyncConflict(conflict: SyncConflict): Promise<void> {
    this.syncConflicts.set(conflict.id, clone(conflict));
  }
  async updateSyncConflict(conflict: SyncConflict): Promise<void> {
    this.syncConflicts.set(conflict.id, clone(conflict));
  }
  async getSyncConflict(id: string): Promise<SyncConflict | null> {
    const conflict = this.syncConflicts.get(id);
    return conflict ? clone(conflict) : null;
  }
  async listSyncConflictsByMerchant(
    merchantId: string,
  ): Promise<SyncConflict[]> {
    return [...this.syncConflicts.values()]
      .filter((conflict) => conflict.merchantId === merchantId)
      .map(clone);
  }
  async insertGeofenceArrival(arrival: GeofenceArrival): Promise<void> {
    if (
      this.geofenceArrivals.some(
        (candidate) =>
          candidate.merchantId === arrival.merchantId &&
          candidate.orderId === arrival.orderId,
      )
    ) {
      throw new DomainError(
        "DUPLICATE_GEOFENCE_ARRIVAL",
        `Geofence arrival already recorded for order ${arrival.orderId}`,
      );
    }
    this.geofenceArrivals.push(clone(arrival));
  }
  async listGeofenceArrivals(
    merchantId: string,
    orderId: string,
  ): Promise<GeofenceArrival[]> {
    return this.geofenceArrivals
      .filter(
        (arrival) =>
          arrival.merchantId === merchantId && arrival.orderId === orderId,
      )
      .map(clone);
  }
  async insertDriverLocationPing(ping: DriverLocationPing): Promise<void> {
    this.driverLocationPings.push(clone(ping));
  }
  async listDriverLocationPings(
    merchantId: string,
    driverId: string,
    limit?: number,
  ): Promise<DriverLocationPing[]> {
    const rows = this.driverLocationPings.filter(
      (ping) => ping.merchantId === merchantId && ping.driverId === driverId,
    );
    return (limit === undefined ? rows : rows.slice(-limit)).map(clone);
  }
  async listDriverLocationPingsByMerchant(
    merchantId?: string,
  ): Promise<DriverLocationPing[]> {
    return this.driverLocationPings
      .filter(
        (ping) => merchantId === undefined || ping.merchantId === merchantId,
      )
      .map(clone);
  }
  async deleteDriverLocationPing(id: string): Promise<void> {
    this.driverLocationPings = this.driverLocationPings.filter(
      (ping) => ping.id !== id,
    );
  }
  async trimDriverLocationHistory(
    driverId: string,
    max: number,
  ): Promise<number> {
    const mine = this.driverLocationPings.filter(
      (ping) => ping.driverId === driverId,
    );
    if (mine.length <= max) return 0;
    const drop = new Set(mine.slice(0, mine.length - max).map((p) => p.id));
    this.driverLocationPings = this.driverLocationPings.filter(
      (ping) => !drop.has(ping.id),
    );
    return drop.size;
  }
  async insertConsumerInboxEntry(entry: ConsumerInboxEntry): Promise<void> {
    if (
      entry.status !== "duplicate" &&
      [...this.consumerInboxEntries.values()].some(
        (candidate) =>
          candidate.status !== "duplicate" &&
          (candidate.merchantId ?? null) === (entry.merchantId ?? null) &&
          candidate.provider === entry.provider &&
          candidate.eventId === entry.eventId,
      )
    ) {
      throw new DomainError(
        "DUPLICATE_INBOX_EVENT",
        `Consumer inbox already has ${entry.provider}/${entry.eventId}`,
      );
    }
    this.consumerInboxEntries.set(entry.id, clone(entry));
  }
  async updateConsumerInboxEntry(entry: ConsumerInboxEntry): Promise<void> {
    this.consumerInboxEntries.set(entry.id, clone(entry));
  }
  async getConsumerInboxEntryByProviderEvent(
    provider: string,
    eventId: string,
    merchantId?: string | null,
  ): Promise<ConsumerInboxEntry | null> {
    const entry = [...this.consumerInboxEntries.values()].find(
      (candidate) =>
        candidate.status !== "duplicate" &&
        candidate.provider === provider &&
        candidate.eventId === eventId &&
        (merchantId === undefined ||
          (candidate.merchantId ?? null) === merchantId),
    );
    return entry ? clone(entry) : null;
  }
  async listConsumerInboxEntriesByMerchant(
    merchantId: string,
  ): Promise<ConsumerInboxEntry[]> {
    return [...this.consumerInboxEntries.values()]
      .filter((entry) => entry.merchantId === merchantId)
      .map(clone);
  }
  async insertOrderImportBatch(batch: OrderImportBatch): Promise<void> {
    const clash = [...this.orderImportBatches.values()].some(
      (b) =>
        b.merchantId === batch.merchantId &&
        (b.batchKey === batch.batchKey ||
          b.contentHash === batch.contentHash),
    );
    if (clash) {
      throw new DomainError(
        "DUPLICATE_IMPORT_BATCH",
        "This import batch was already committed for this merchant",
      );
    }
    this.orderImportBatches.set(batch.id, clone(batch));
  }
  async getOrderImportBatchByKey(
    merchantId: string,
    batchKey: string,
  ): Promise<OrderImportBatch | null> {
    const batch = [...this.orderImportBatches.values()].find(
      (b) => b.merchantId === merchantId && b.batchKey === batchKey,
    );
    return batch ? clone(batch) : null;
  }
  async getOrderImportBatchByContentHash(
    merchantId: string,
    contentHash: string,
  ): Promise<OrderImportBatch | null> {
    const batch = [...this.orderImportBatches.values()].find(
      (b) => b.merchantId === merchantId && b.contentHash === contentHash,
    );
    return batch ? clone(batch) : null;
  }
  async getReportWindowData(
    merchantId: string,
    startIso: string,
    endIso: string,
    branchId?: string,
  ): Promise<ReportWindowData> {
    return clone(
      buildReportWindowData(
        {
          orders: [...this.orders.values()],
          events: this.orderEvents,
          collections: this.codCollections,
          handovers: this.codHandovers,
          adjustments: this.cashAdjustments,
          debtCollections: this.debtCollections,
          writeOffs: this.debtWriteOffs,
          returns: [...this.orderReturns.values()],
        },
        merchantId,
        startIso,
        endIso,
        branchId,
      ),
    );
  }
}
