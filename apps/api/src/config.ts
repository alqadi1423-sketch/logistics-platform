/**
 * Environment configuration with fail-fast validation (Phase B).
 * Every variable is documented in .env.example. Invalid values
 * abort startup with all problems listed at once, instead of
 * silently falling back to a surprising default.
 */

export interface AppConfig {
  nodeEnv: "development" | "test" | "production";
  port: number;
  databasePath: string;
  /** Optional; postgres:// is recognized but not yet implemented. */
  databaseUrl: string | null;
  trustProxy: boolean;
  enableHsts: boolean;
  sessionTtlMs: number;
  /**
   * Dev-only: include reset/verification tokens in API responses so
   * flows can be exercised before an email provider exists.
   * Refused in production.
   */
  devAuthTokens: boolean;
}

export class ConfigError extends Error {
  problems: string[];
  constructor(problems: string[]) {
    super(`Invalid configuration:\n- ${problems.join("\n- ")}`);
    this.problems = problems;
  }
}

function parseBool(
  env: Record<string, string | undefined>,
  name: string,
  fallback: boolean,
  problems: string[],
): boolean {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (["1", "true", "yes"].includes(raw.toLowerCase())) return true;
  if (["0", "false", "no"].includes(raw.toLowerCase())) return false;
  problems.push(`${name} must be 1/0 or true/false, got "${raw}"`);
  return fallback;
}

function parseIntInRange(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  min: number,
  max: number,
  problems: string[],
): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    problems.push(`${name} must be an integer ${min}-${max}, got "${raw}"`);
    return fallback;
  }
  return value;
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): AppConfig {
  const problems: string[] = [];

  const nodeEnvRaw = env.NODE_ENV ?? "development";
  const nodeEnv = ["development", "test", "production"].includes(nodeEnvRaw)
    ? (nodeEnvRaw as AppConfig["nodeEnv"])
    : "development";
  if (!["development", "test", "production"].includes(nodeEnvRaw)) {
    problems.push(
      `NODE_ENV must be development|test|production, got "${nodeEnvRaw}"`,
    );
  }

  const port = parseIntInRange(env, "PORT", 3000, 1, 65535, problems);

  const databasePath = env.DATABASE_PATH ?? "./data/logistics.db";
  if (databasePath.trim().length === 0) {
    problems.push("DATABASE_PATH must not be empty");
  }

  const databaseUrl = env.DATABASE_URL?.trim() ? env.DATABASE_URL.trim() : null;
  if (databaseUrl !== null) {
    if (/^postgres(ql)?:\/\//.test(databaseUrl)) {
      problems.push(
        "DATABASE_URL postgres:// is not implemented yet (Phase C); " +
          "use DATABASE_PATH with SQLite for now — see docs/DATABASE.md",
      );
    } else if (!databaseUrl.startsWith("sqlite:")) {
      problems.push(
        "DATABASE_URL must start with sqlite: or postgres:// (see docs/DATABASE.md)",
      );
    }
  }

  const trustProxy = parseBool(env, "TRUST_PROXY", false, problems);
  const enableHsts = parseBool(env, "ENABLE_HSTS", false, problems);
  const devAuthTokens = parseBool(env, "AUTH_DEV_TOKENS", false, problems);
  if (devAuthTokens && nodeEnv === "production") {
    problems.push(
      "AUTH_DEV_TOKENS must never be enabled in production " +
        "(it exposes password-reset/verification tokens in responses)",
    );
  }

  // SESSION_TTL is in seconds; 5 minutes to 30 days.
  const sessionTtlSeconds = parseIntInRange(
    env,
    "SESSION_TTL",
    12 * 60 * 60,
    300,
    30 * 24 * 60 * 60,
    problems,
  );

  if (problems.length > 0) {
    throw new ConfigError(problems);
  }

  return {
    nodeEnv,
    port,
    databasePath,
    databaseUrl,
    trustProxy,
    enableHsts,
    sessionTtlMs: sessionTtlSeconds * 1000,
    devAuthTokens,
  };
}
