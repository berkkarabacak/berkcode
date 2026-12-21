export class DriverError extends Error {
  constructor(kind, message, { retryAfterSeconds } = {}) {
    super(message);
    this.name = 'DriverError';
    this.kind = kind;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
