import { ecsFormat } from '@elastic/ecs-pino-format';
import pino, { Logger } from 'pino';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const pkg = require('../../../../package.json');

let cachedLogger: Logger | null = undefined;

const loggingEnabled = /on|1|true|yes/.test(process.env.LOGGING?.toLowerCase() || '');

const useJsonFormat = /on|1|true|yes/.test(process.env.LOGFORMAT?.toLowerCase() || '');

const SERVICE_NAME = process.env.name || 'intershop-pwa';

const SERVICE_VERSION = pkg.version || 'unknown';

const SERVICE_NODE_NAME = process.env.NODE_APP_INSTANCE?.toString() || '0';

function getLogger(): Logger {
  if (!cachedLogger) {
    cachedLogger = pino(
      ecsFormat({
        serviceName: SERVICE_NAME,
        serviceVersion: SERVICE_VERSION,
        serviceNodeName: SERVICE_NODE_NAME,
        convertErr: true,
      })
    );
  }
  return cachedLogger;
}

/**
 * ECS-compliant logging utility
 *
 * @param level - Log level ('info' | 'error')
 * @param message - Log message
 * @param source - Source (identify the module/component)
 * @param extra - Additional ECS-compliant fields to include in the log
 */
export function logECS(
  level: 'info' | 'error',
  message: string,
  source: string,
  extra?: Record<string, unknown>
): void {
  if (!loggingEnabled) {
    return;
  }

  if (useJsonFormat) {
    const logger = getLogger();
    logger[level]({ log: { logger: source }, ...extra }, message);
  } else {
    // eslint-disable-next-line no-console
    console[level](`[${source}] ${message}`);
  }
}
