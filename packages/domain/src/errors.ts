export class DomainError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "DomainError";
    this.code = code;
  }
}

export class ValidationError extends DomainError {
  constructor(message: string) {
    super("VALIDATION", message);
    this.name = "ValidationError";
  }
}

export class NotFoundError extends DomainError {
  constructor(message: string) {
    super("NOT_FOUND", message);
    this.name = "NotFoundError";
  }
}

/**
 * Raised when an operation touches data belonging to another merchant.
 * Callers at the API layer may map this to a plain 404 so that the
 * existence of other tenants' data is not leaked.
 */
export class TenantIsolationError extends DomainError {
  constructor(message: string) {
    super("TENANT_ISOLATION", message);
    this.name = "TenantIsolationError";
  }
}

export class ForbiddenError extends DomainError {
  constructor(message: string) {
    super("FORBIDDEN", message);
    this.name = "ForbiddenError";
  }
}
