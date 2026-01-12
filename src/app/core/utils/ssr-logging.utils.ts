/* eslint-disable no-console */
import { ecsFormat } from '@elastic/ecs-pino-format';
import pino from 'pino';

// Shared ECS logging utility for SSR
export function logECS(level: 'info' | 'error', message: string, extra?: Record<string, unknown>): void {
  const useJsonFormat = /on|1|true|yes/.test(process.env.LOGFORMAT?.toLowerCase());
  if (useJsonFormat) {
    const SERVICE_NAME = process.env.PM2_APP_NAME || process.env.name || 'intershop-pwa';
    // Get version from environment or fallback
    const SERVICE_VERSION = process.env.npm_package_version || 'unknown';
    const SERVICE_NODE_NAME = process.env.PM2_INSTANCE_ID || '0';

    const logger = pino(
      ecsFormat({
        serviceName: SERVICE_NAME,
        serviceVersion: SERVICE_VERSION,
        serviceNodeName: SERVICE_NODE_NAME,
        convertErr: true,
      })
    );

    logger[level](extra || {}, message);
  } else {
    console[level](message);
  }
}
