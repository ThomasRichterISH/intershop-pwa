/* eslint-disable no-console */

// Shared ECS logging utility for SSR
export function logECS(level: 'info' | 'error', message: string, extra?: Record<string, unknown>): void {
  const useJsonFormat = /on|1|true|yes/.test(process.env.LOGFORMAT?.toLowerCase());
  if (useJsonFormat) {
    const logEntry = {
      '@timestamp': new Date().toISOString(),
      ecs: { version: '8.11' },
      event: {
        kind: 'event',
        category: ['web'],
        type: [level === 'error' ? 'error' : 'info'],
        outcome: level === 'error' ? 'failure' : 'success',
      },
      service: { name: 'intershophub/intershop-pwa-ssr' },
      log: { level },
      message,
      ...extra,
    };
    console.log(JSON.stringify(logEntry));
  } else {
    console[level](message);
  }
}
