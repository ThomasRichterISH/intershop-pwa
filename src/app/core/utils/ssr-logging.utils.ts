/* eslint-disable no-console */

// Shared ECS logging utility for SSR
export function logECS(level: 'info' | 'error', message: string, extra?: Record<string, unknown>): void {
  const useJsonFormat = /on|1|true|yes/.test(process.env.LOGFORMAT?.toLowerCase());
  if (useJsonFormat) {
    const SERVICE_NAME = process.env.PM2_APP_NAME || process.env.name || 'intershop-pwa';
    // Get version from environment or fallback
    const SERVICE_VERSION = process.env.npm_package_version || 'unknown';
    const SERVICE_NODE_NAME = process.env.PM2_INSTANCE_ID || '0';

    const logEntry = {
      '@timestamp': new Date().toISOString(),
      ecs: { version: '8.11' },
      service: {
        name: SERVICE_NAME,
        version: SERVICE_VERSION,
        node: { name: SERVICE_NODE_NAME },
      },
      process: { pid: process.pid },
      event: {
        kind: 'event',
        category: ['web'],
        type: [level === 'error' ? 'error' : 'info'],
        outcome: level === 'error' ? 'failure' : 'success',
      },
      log: { level },
      message,
      ...extra,
    };
    console.log(JSON.stringify(logEntry));
  } else {
    console[level](message);
  }
}
