type Level = "debug" | "info" | "warn" | "error";
const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const min = order[(process.env.LOG_LEVEL as Level) ?? "info"] ?? 20;

function fmt(level: Level, scope: string, args: unknown[]) {
  const ts = new Date().toISOString();
  return [`${ts} ${level.toUpperCase().padEnd(5)} [${scope}]`, ...args];
}

export function logger(scope: string) {
  return {
    debug: (...a: unknown[]) => order.debug >= min && console.debug(...fmt("debug", scope, a)),
    info: (...a: unknown[]) => order.info >= min && console.log(...fmt("info", scope, a)),
    warn: (...a: unknown[]) => order.warn >= min && console.warn(...fmt("warn", scope, a)),
    error: (...a: unknown[]) => console.error(...fmt("error", scope, a)),
  };
}
