export class RunInterrupted extends Error {
  constructor() {
    super("this worker is stopping; another one carries on with the run");
  }
}

export class ServerUnavailable extends Error {
  readonly server: string;

  constructor(server: string, cause: unknown) {
    super(`${server} could not be reached: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause,
    });
    this.server = server;
  }
}
