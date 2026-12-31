export class MintDenied extends Error {
  readonly reason: string;
  readonly stopped: boolean;

  constructor(reason: string, stopped: boolean) {
    super(reason);
    this.reason = reason;
    this.stopped = stopped;
  }
}

export class BrokerUnavailable extends Error {}

export class CoreHttpError extends Error {
  readonly status: number;
  readonly detail: unknown;

  constructor(status: number, detail: unknown, message?: string) {
    super(message ?? `core request failed (${status}): ${JSON.stringify(detail)}`);
    this.status = status;
    this.detail = detail;
  }
}
