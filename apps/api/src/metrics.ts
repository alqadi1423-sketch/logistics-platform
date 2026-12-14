/**
 * Prometheus metrics registry (G-18, SPEC §9.4) — zero dependencies,
 * text exposition format rendered by render().
 *
 * The integrator wires this into server.ts: observeHttp() per
 * request, setOutboxGauges() from the workers, and GET /metrics
 * (bearer METRICS_TOKEN when configured; see docs/DEPLOYMENT.md).
 * Alert rules live in deploy/alerts.yml.
 *
 * Cardinality rule: labels must come from small closed sets
 * (method, route TEMPLATE, status class/code, queue name). Never
 * label by merchant/user/order id or raw path — normalizeRoute()
 * collapses id-like segments for callers that only have a path.
 */

export type MetricLabels = Record<string, string>;

const DURATION_BUCKETS_SECONDS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
];

function labelKey(labels: MetricLabels): string {
  return Object.keys(labels)
    .sort()
    .map((k) => `${k}=${labels[k]}`)
    .join(",");
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function renderLabels(labels: MetricLabels): string {
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return "";
  return `{${keys.map((k) => `${k}="${escapeLabelValue(labels[k])}"`).join(",")}}`;
}

/**
 * Collapses id-like path segments (uuid, long hex/base64 tokens,
 * numeric ids, tracking tokens) to ":id" so a raw path can be used
 * as a route label without unbounded cardinality or leaking tokens.
 */
export function normalizeRoute(path: string): string {
  const clean = path.split("?")[0];
  return clean
    .split("/")
    .map((segment) => {
      if (segment === "") return segment;
      if (/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(segment)) return ":id";
      if (/^\d+$/.test(segment)) return ":id";
      if (/^[A-Za-z0-9_-]{16,}$/.test(segment)) return ":id";
      // Short generated ids (letters+digits); plain words stay.
      if (/^(?=.*\d)(?=.*[A-Za-z])[A-Za-z0-9_-]{6,}$/.test(segment)) return ":id";
      return segment;
    })
    .join("/");
}

interface HistogramState {
  labels: MetricLabels;
  buckets: number[]; // cumulative counts per finite bucket
  sum: number;
  count: number;
}

export class MetricsRegistry {
  private counters = new Map<string, { labels: MetricLabels; value: number }>();
  private gauges = new Map<string, { labels: MetricLabels; value: number }>();
  private histograms = new Map<string, HistogramState>();
  private startedAt = Date.now();

  incCounter(name: string, labels: MetricLabels = {}, by = 1): void {
    const key = `${name}|${labelKey(labels)}`;
    const entry = this.counters.get(key) ?? { labels, value: 0 };
    entry.value += by;
    this.counters.set(key, entry);
  }

  setGauge(name: string, value: number, labels: MetricLabels = {}): void {
    this.gauges.set(`${name}|${labelKey(labels)}`, { labels, value });
  }

  observeHistogram(
    name: string,
    valueSeconds: number,
    labels: MetricLabels = {},
  ): void {
    const key = `${name}|${labelKey(labels)}`;
    let state = this.histograms.get(key);
    if (!state) {
      state = {
        labels,
        buckets: DURATION_BUCKETS_SECONDS.map(() => 0),
        sum: 0,
        count: 0,
      };
      this.histograms.set(key, state);
    }
    state.sum += valueSeconds;
    state.count += 1;
    DURATION_BUCKETS_SECONDS.forEach((bound, i) => {
      if (valueSeconds <= bound) state!.buckets[i] += 1;
    });
  }

  /** One HTTP request: counter + duration histogram + 5xx error count. */
  observeHttp(input: {
    method: string;
    /** Route template preferred; raw paths are normalized. */
    route: string;
    status: number;
    durationMs: number;
  }): void {
    const route = normalizeRoute(input.route);
    const method = input.method.toUpperCase();
    this.incCounter("http_requests_total", {
      method,
      route,
      status: String(input.status),
    });
    this.observeHistogram(
      "http_request_duration_seconds",
      Math.max(0, input.durationMs) / 1000,
      { method, route },
    );
    if (input.status >= 500) {
      this.incCounter("http_errors_total", { method, route, kind: "5xx" });
    }
  }

  /** Non-HTTP error (worker failure, uncaught, backup, ...). */
  incError(kind: string): void {
    this.incCounter("app_errors_total", { kind });
  }

  /** Outbox depth + oldest pending age, per queue (notifications/webhooks). */
  setOutboxGauges(
    queue: string,
    pending: number,
    oldestAgeSeconds: number | null,
  ): void {
    this.setGauge("outbox_pending", pending, { queue });
    this.setGauge("outbox_oldest_age_seconds", oldestAgeSeconds ?? 0, {
      queue,
    });
  }

  setBackupLastSuccess(unixSeconds: number): void {
    this.setGauge("backup_last_success_timestamp_seconds", unixSeconds);
  }

  render(now: number = Date.now()): string {
    const lines: string[] = [];
    const help: Record<string, [string, string]> = {
      http_requests_total: ["counter", "HTTP requests by method, route, status"],
      http_request_duration_seconds: ["histogram", "HTTP request duration"],
      http_errors_total: ["counter", "HTTP 5xx responses"],
      app_errors_total: ["counter", "Application/worker errors by kind"],
      outbox_pending: ["gauge", "Pending outbox rows by queue"],
      outbox_oldest_age_seconds: ["gauge", "Age of oldest pending outbox row"],
      backup_last_success_timestamp_seconds: [
        "gauge",
        "Unix time of last successful backup bundle",
      ],
      process_uptime_seconds: ["gauge", "Process uptime"],
    };
    const emittedHelp = new Set<string>();
    const emitHelp = (name: string) => {
      if (emittedHelp.has(name)) return;
      emittedHelp.add(name);
      const meta = help[name];
      if (meta) {
        lines.push(`# HELP ${name} ${meta[1]}`);
        lines.push(`# TYPE ${name} ${meta[0]}`);
      }
    };

    for (const [key, entry] of [...this.counters].sort()) {
      const name = key.split("|")[0];
      emitHelp(name);
      lines.push(`${name}${renderLabels(entry.labels)} ${entry.value}`);
    }
    // Gauges: always expose outbox/backup series shape once set; uptime always.
    this.setGauge(
      "process_uptime_seconds",
      Math.max(0, (now - this.startedAt) / 1000),
    );
    for (const [key, entry] of [...this.gauges].sort()) {
      const name = key.split("|")[0];
      emitHelp(name);
      lines.push(`${name}${renderLabels(entry.labels)} ${entry.value}`);
    }
    for (const [key, state] of [...this.histograms].sort()) {
      const name = key.split("|")[0];
      emitHelp(name);
      DURATION_BUCKETS_SECONDS.forEach((bound, i) => {
        lines.push(
          `${name}_bucket${renderLabels({ ...state.labels, le: String(bound) })} ${state.buckets[i]}`,
        );
      });
      lines.push(
        `${name}_bucket${renderLabels({ ...state.labels, le: "+Inf" })} ${state.count}`,
      );
      lines.push(`${name}_sum${renderLabels(state.labels)} ${state.sum}`);
      lines.push(`${name}_count${renderLabels(state.labels)} ${state.count}`);
    }
    return lines.join("\n") + "\n";
  }
}

export function createMetricsRegistry(): MetricsRegistry {
  return new MetricsRegistry();
}

/** Process-wide registry the integrator shares between server/workers. */
export const metrics = new MetricsRegistry();
