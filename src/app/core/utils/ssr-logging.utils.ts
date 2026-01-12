/* eslint-disable no-console */
import { ecsFormat } from '@elastic/ecs-pino-format';
import pino from 'pino';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const pkg = require('../../../../package.json');

// Shared ECS logging utility for SSR
export function logECS(level: 'info' | 'error', message: string, extra?: Record<string, unknown>): void {
  const useJsonFormat = /on|1|true|yes/.test(process.env.LOGFORMAT?.toLowerCase());
  if (useJsonFormat) {
    const SERVICE_NAME = process.env.name || 'intershop-pwa';
    const SERVICE_VERSION = pkg.version || 'unknown';
    const SERVICE_NODE_NAME = process.env.NODE_APP_INSTANCE?.toString() || '0';

    const logger = pino(
      // ECS formatter for app-level logging (server.ts uses convertReqRes for pinoHttp)
      // convertReqRes only works with pinoHttp middleware, not manual logging calls
      ecsFormat({
        serviceName: SERVICE_NAME,
        serviceVersion: SERVICE_VERSION,
        serviceNodeName: SERVICE_NODE_NAME,
        convertErr: true,
      })
    );

    logger[level]({ ...extra }, message);
  } else {
    console[level](message);
  }
}
