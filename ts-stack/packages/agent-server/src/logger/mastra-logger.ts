import {
  ConsoleLogger,
  createLogger,
  LoggerTransport,
  LogLevel,
  MultiLogger,
  type BaseLogMessage,
  type IMastraLogger,
  type LoggerAdapterOptions,
} from "@mastra/core/logger";
import { PinoLogger } from "@mastra/loggers";
import type { CoreConfig } from "@matrix-agent/core-infra";

export {
  ConsoleLogger,
  LoggerTransport,
  LogLevel,
  MultiLogger,
  PinoLogger,
  createLogger,
  type BaseLogMessage,
  type IMastraLogger,
  type LoggerAdapterOptions,
};

const LEVEL_MAP: Record<CoreConfig["MASTRA_LOG_LEVEL"], LogLevel> = {
  debug: LogLevel.DEBUG,
  info: LogLevel.INFO,
  warn: LogLevel.WARN,
  error: LogLevel.ERROR,
  none: LogLevel.NONE,
};

/**
 * In-memory ring-buffer `LoggerTransport` extending `@mastra/core/logger`'s
 * `LoggerTransport` (`stream.Transform`) so both Mastra Studio (`/logs`) and
 * Matrix's logs endpoints can query recent structured logs by
 * level or `runId`.
 */
export class MatrixRingBufferLogTransport extends LoggerTransport {
  private readonly maxEntries: number;
  private readonly buffer: BaseLogMessage[] = [];

  constructor(options?: { maxEntries?: number }) {
    super({ objectMode: true });
    this.maxEntries = Math.max(50, options?.maxEntries ?? 500);
  }

  override _transform(
    chunk: unknown,
    _encoding: BufferEncoding,
    callback: (error?: Error | null, data?: unknown) => void,
  ): void {
    try {
      const entry = this.normalizeChunk(chunk);
      if (entry) {
        this.buffer.push(entry);
        while (this.buffer.length > this.maxEntries) {
          this.buffer.shift();
        }
      }
    } catch {
      // Never break logger pipeline on malformed chunk
    }
    callback(null, chunk);
  }

  private normalizeLevel(raw: unknown): LogLevel {
    if (raw === LogLevel.DEBUG || raw === 20 || raw === "debug") return LogLevel.DEBUG;
    if (raw === LogLevel.WARN || raw === 40 || raw === "warn") return LogLevel.WARN;
    if (raw === LogLevel.ERROR || raw === 50 || raw === "error") return LogLevel.ERROR;
    if (raw === LogLevel.NONE || raw === "none") return LogLevel.NONE;
    return LogLevel.INFO;
  }

  private normalizeTime(raw: unknown): Date {
    if (raw instanceof Date) return raw;
    if (typeof raw === "number" || typeof raw === "string") {
      const parsed = new Date(raw);
      if (!Number.isNaN(parsed.getTime())) return parsed;
    }
    return new Date();
  }

  private normalizeChunk(chunk: unknown): BaseLogMessage | null {
    if (!chunk) return null;
    if (typeof chunk === "string") {
      try {
        const parsed = JSON.parse(chunk) as Record<string, unknown>;
        return {
          ...parsed,
          msg: typeof parsed.msg === "string" ? parsed.msg : chunk,
          level: this.normalizeLevel(parsed.level),
          time: this.normalizeTime(parsed.time),
          pid: typeof parsed.pid === "number" ? parsed.pid : process.pid,
          hostname: typeof parsed.hostname === "string" ? parsed.hostname : "localhost",
          name: typeof parsed.name === "string" ? parsed.name : "matrix-agent",
          runId: typeof parsed.runId === "string" ? parsed.runId : undefined,
        };
      } catch {
        return {
          msg: chunk,
          level: LogLevel.INFO,
          time: new Date(),
          pid: process.pid,
          hostname: "localhost",
          name: "matrix-agent",
        };
      }
    }
    if (typeof chunk === "object") {
      const record = chunk as Record<string, unknown>;
      return {
        ...record,
        msg: typeof record.msg === "string" ? record.msg : String(record.message ?? ""),
        level: this.normalizeLevel(record.level),
        time: this.normalizeTime(record.time),
        pid: typeof record.pid === "number" ? record.pid : process.pid,
        hostname: typeof record.hostname === "string" ? record.hostname : "localhost",
        name: typeof record.name === "string" ? record.name : "matrix-agent",
        runId: typeof record.runId === "string" ? record.runId : undefined,
      };
    }
    return null;
  }

  override async listLogs(args?: {
    fromDate?: Date;
    toDate?: Date;
    logLevel?: LogLevel;
    filters?: Record<string, unknown>;
    page?: number;
    perPage?: number;
  }) {
    const page = Math.max(1, args?.page ?? 1);
    const perPage = Math.max(1, Math.min(200, args?.perPage ?? 50));
    const filtered = this.filterEntries(args);
    const total = filtered.length;
    const start = (page - 1) * perPage;
    const logs = filtered.slice(start, start + perPage);
    return {
      logs,
      total,
      page,
      perPage,
      hasMore: start + perPage < total,
    };
  }

  override async listLogsByRunId(args: {
    runId: string;
    fromDate?: Date;
    toDate?: Date;
    logLevel?: LogLevel;
    filters?: Record<string, unknown>;
    page?: number;
    perPage?: number;
  }) {
    const page = Math.max(1, args.page ?? 1);
    const perPage = Math.max(1, Math.min(200, args.perPage ?? 50));
    const filtered = this.filterEntries(args).filter((entry) => entry.runId === args.runId);
    const total = filtered.length;
    const start = (page - 1) * perPage;
    const logs = filtered.slice(start, start + perPage);
    return {
      logs,
      total,
      page,
      perPage,
      hasMore: start + perPage < total,
    };
  }

  private filterEntries(args?: {
    fromDate?: Date;
    toDate?: Date;
    logLevel?: LogLevel;
    filters?: Record<string, unknown>;
  }): BaseLogMessage[] {
    let entries = [...this.buffer];
    if (args?.fromDate) {
      const fromMs = args.fromDate.getTime();
      entries = entries.filter((e) => new Date(e.time).getTime() >= fromMs);
    }
    if (args?.toDate) {
      const toMs = args.toDate.getTime();
      entries = entries.filter((e) => new Date(e.time).getTime() <= toMs);
    }
    if (args?.logLevel && args.logLevel !== LogLevel.NONE) {
      entries = entries.filter((e) => e.level === args.logLevel);
    }
    return entries.reverse();
  }

  /** Directly pushes a structured log entry into the ring buffer. */
  record(level: LogLevel, message: string, args: unknown[] = []): void {
    const firstObj =
      args.length > 0 && args[0] && typeof args[0] === "object"
        ? (args[0] as Record<string, unknown>)
        : {};
    const entry: BaseLogMessage = {
      ...firstObj,
      msg: message,
      level,
      time: new Date(),
      pid: process.pid,
      hostname: "localhost",
      name: "matrix-agent",
      runId: typeof firstObj.runId === "string" ? firstObj.runId : undefined,
    };
    this.buffer.push(entry);
    while (this.buffer.length > this.maxEntries) {
      this.buffer.shift();
    }
  }

  getSize(): number {
    return this.buffer.length;
  }

  clear(): void {
    this.buffer.length = 0;
  }
}

export interface MatrixMastraLoggerBundle {
  logger: IMastraLogger;
  transport: MatrixRingBufferLogTransport;
  loggerOptions: Partial<LoggerAdapterOptions>;
  level: LogLevel;
  getStatus: () => {
    engine: "@mastra/loggers:PinoLogger" | "@mastra/core/logger";
    name: string;
    level: LogLevel;
    bufferedEntries: number;
    correlation: boolean;
    exportToObservability: boolean;
  };
}

/**
 * `@mastra/loggers` `PinoLogger` subclass that mirrors every structured log
 * call into `MatrixRingBufferLogTransport` so Matrix log APIs & Mastra Studio
 * can query recent structured logs by level or `runId`.
 */
export class MatrixPinoLogger extends PinoLogger {
  private readonly ringTransport: MatrixRingBufferLogTransport;

  constructor(options: {
    name?: string;
    level?: LogLevel;
    ringTransport: MatrixRingBufferLogTransport;
  }) {
    super({
      name: options.name ?? "matrix-agent",
      level: options.level ?? LogLevel.INFO,
    });
    this.ringTransport = options.ringTransport;
    this.transports.set("memory", options.ringTransport);
  }

  override debug(message: string, args?: Record<string, unknown>): void {
    this.ringTransport.record(LogLevel.DEBUG, message, args ? [args] : []);
    super.debug(message, args);
  }

  override info(message: string, args?: Record<string, unknown>): void {
    this.ringTransport.record(LogLevel.INFO, message, args ? [args] : []);
    super.info(message, args);
  }

  override warn(message: string, args?: Record<string, unknown>): void {
    this.ringTransport.record(LogLevel.WARN, message, args ? [args] : []);
    super.warn(message, args);
  }

  override error(message: string, args?: Record<string, unknown>): void {
    this.ringTransport.record(LogLevel.ERROR, message, args ? [args] : []);
    super.error(message, args);
  }
}

/**
 * `ConsoleLogger` subclass that mirrors every structured log call into
 * `MatrixRingBufferLogTransport` so the Matrix logs routes and Mastra Studio
 * can query recent logs by level or `runId` with zero extra dependencies.
 */
export class MatrixConsoleLogger extends ConsoleLogger {
  private readonly ringTransport: MatrixRingBufferLogTransport;

  constructor(options: {
    name?: string;
    level?: LogLevel;
    ringTransport: MatrixRingBufferLogTransport;
  }) {
    super({
      name: options.name ?? "matrix-agent",
      level: options.level ?? LogLevel.INFO,
    });
    this.ringTransport = options.ringTransport;
    this.transports.set("memory", options.ringTransport);
  }

  override debug(message: string, args?: Record<string, unknown>): void {
    this.ringTransport.record(LogLevel.DEBUG, message, args ? [args] : []);
    super.debug(message, args);
  }

  override info(message: string, args?: Record<string, unknown>): void {
    this.ringTransport.record(LogLevel.INFO, message, args ? [args] : []);
    super.info(message, args);
  }

  override warn(message: string, args?: Record<string, unknown>): void {
    this.ringTransport.record(LogLevel.WARN, message, args ? [args] : []);
    super.warn(message, args);
  }

  override error(message: string, args?: Record<string, unknown>): void {
    this.ringTransport.record(LogLevel.ERROR, message, args ? [args] : []);
    super.error(message, args);
  }
}

/**
 * Creates the unified `@mastra/loggers` `MatrixPinoLogger` (extending
 * `PinoLogger`) with a built-in `MatrixRingBufferLogTransport` and
 * Observability trace-correlation options for `new Mastra({ logger, loggerOptions })`.
 */
export function createMatrixMastraLogger(config: CoreConfig): MatrixMastraLoggerBundle {
  const level = LEVEL_MAP[config.MASTRA_LOG_LEVEL] ?? LogLevel.INFO;
  const transport = new MatrixRingBufferLogTransport({
    maxEntries: config.MASTRA_LOG_BUFFER_SIZE,
  });

  const logger = new MatrixPinoLogger({
    name: "matrix-agent",
    level,
    ringTransport: transport,
  });

  const loggerOptions: Partial<LoggerAdapterOptions> = {
    correlation: config.MASTRA_LOG_TRACE_CORRELATION,
    export: config.MASTRA_LOG_EXPORT_OBSERVABILITY,
  };

  return {
    logger,
    transport,
    loggerOptions,
    level,
    getStatus: () => ({
      engine: "@mastra/loggers:PinoLogger",
      name: "matrix-agent",
      level,
      bufferedEntries: transport.getSize(),
      correlation: Boolean(loggerOptions.correlation),
      exportToObservability: Boolean(loggerOptions.export),
    }),
  };
}
