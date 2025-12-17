/* eslint-disable no-console, no-restricted-imports, complexity, @typescript-eslint/no-var-requires, ish-custom-rules/no-var-before-return, unicorn/no-null */
import { CommonEngine } from '@angular/ssr';
import * as express from 'express';
import * as proxy from 'express-http-proxy';
import * as robots from 'express-robots-txt';
import * as fs from 'fs';
import * as os from 'os';
import { join } from 'path';
import pino, { Logger } from 'pino';
import pinoHttp from 'pino-http';
import * as client from 'prom-client';
import { Agent, install, interceptors, setGlobalDispatcher } from 'undici';
import { writeHeapSnapshot } from 'v8';
import 'zone.js/node';

import { METRICS_DETAIL_LEVEL } from 'ish-core/configurations/injection-keys';
import { MetricsDetailLevel } from 'ish-core/models/metrics/metrics-detail-level';
import { REQUEST, RESPONSE } from 'ish-core/utils/ssr/ssr.tokens';

import * as pkg from './package.json';
import { icmCallsCache } from './src/app/core/interceptors/ssr-cache.interceptor';
import {
  APP_BASE_HREF,
  AppServerModule,
  HYBRID_MAPPING_TABLE,
  ICM_CONFIG_MATCH,
  ICM_WEB_URL,
  environment,
} from './src/main.server';
import { getDeployURLFromEnv, setDeployUrlInFile } from './src/ssr/deploy-url';

// ECS (Elastic Common Schema) version
const ECS_VERSION = '8.11';

// Check for explicit JSON format request
const useJsonFormat = /on|1|true|yes/.test(process.env.LOGFORMAT?.toLowerCase());

// Configure formatters based on desired output format
const loggerOptions: pino.LoggerOptions = {
  formatters: useJsonFormat
    ? {
        // ECS formatters (JSON)
        level(label: string) {
          return {
            level: label,
            'log.level': label,
          };
        },
        log(object: Record<string, unknown>) {
          const ecsObject: Record<string, unknown> = {
            '@timestamp': new Date().toISOString(),
            'ecs.version': ECS_VERSION,
            'service.name': 'intershop-pwa',
            'service.version': pkg.version || 'unknown',
            'process.pid': process.pid,
            'process.title': process.env.name || 'pwa', // process.env.name is set by PM2 in production
          };

          // Early return for empty objects
          if (!object || Object.keys(object).length === 0) {
            return ecsObject;
          }

          // Copy all own enumerable fields except 'args' to maintain ECS compliance
          Object.keys(object).forEach(key => {
            if (key !== 'args') {
              ecsObject[key] = object[key];
            }
          });

          return ecsObject;
        },
      }
    : {
        // Simple plain text formatters
        level: (label: string) => ({ level: label }),
        log: (object: Record<string, unknown>) => object,
      },
  timestamp: false, // Disable Pino's default timestamp since we add it in the formatter
  messageKey: 'message',
  base: useJsonFormat ? {} : { name: 'intershop-pwa' },
};

// Initialize logger with error handling
// Check LOGGING environment variable at module load time
const loggingEnabled = /on|1|true|yes/.test(process.env.LOGGING?.toLowerCase());

// Define logger types for type safety
type ConsoleLogger = {
  info(first: unknown, ...rest: unknown[]): void;
  warn(first: unknown, ...rest: unknown[]): void;
  error(first: unknown, ...rest: unknown[]): void;
  debug(first: unknown, ...rest: unknown[]): void;
  trace(first: unknown, ...rest: unknown[]): void;
  fatal(first: unknown, ...rest: unknown[]): void;
  child(bindings?: unknown): AppLogger;
};

type NoOpLogger = {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  debug(...args: unknown[]): void;
  trace(...args: unknown[]): void;
  fatal(...args: unknown[]): void;
  child(bindings?: unknown): AppLogger;
};

type AppLogger = Logger | ConsoleLogger | NoOpLogger;

let logger: AppLogger;

// Wrapper to convert structured logging to plain text when using console
const createConsoleWrapper = (consoleLogger: typeof console): ConsoleLogger => {
  // eslint-disable-next-line ish-custom-rules/no-object-literal-type-assertion
  const wrapper = {} as ConsoleLogger;
  wrapper.info = (first: unknown, ...rest: unknown[]) => {
    if (typeof first === 'object' && first !== null && rest.length > 0) {
      // Structured logging: skip the object and log only the message
      consoleLogger.info(...rest);
    } else {
      consoleLogger.info(first, ...rest);
    }
  };
  wrapper.warn = (first: unknown, ...rest: unknown[]) => {
    if (typeof first === 'object' && first !== null && rest.length > 0) {
      consoleLogger.warn(...rest);
    } else {
      consoleLogger.warn(first, ...rest);
    }
  };
  wrapper.error = (first: unknown, ...rest: unknown[]) => {
    if (typeof first === 'object' && first !== null && rest.length > 0) {
      consoleLogger.error(...rest);
    } else {
      consoleLogger.error(first, ...rest);
    }
  };
  wrapper.debug = (first: unknown, ...rest: unknown[]) => {
    if (typeof first === 'object' && first !== null && rest.length > 0) {
      consoleLogger.debug(...rest);
    } else {
      consoleLogger.debug(first, ...rest);
    }
  };
  wrapper.trace = (first: unknown, ...rest: unknown[]) => {
    if (typeof first === 'object' && first !== null && rest.length > 0) {
      consoleLogger.trace(...rest);
    } else {
      consoleLogger.trace(first, ...rest);
    }
  };
  wrapper.fatal = (first: unknown, ...rest: unknown[]) => {
    if (typeof first === 'object' && first !== null && rest.length > 0) {
      // Forward fatal to error since console doesn't have fatal
      consoleLogger.error(...rest);
    } else {
      consoleLogger.error(first, ...rest);
    }
  };
  // Provide a no-op child logger to match Pino's logger interface in plain text mode
  wrapper.child = (_bindings?: unknown) => wrapper;

  return wrapper;
};

const PM2 = process.env.pm_id && process.env.name ? `${process.env.pm_id} ${process.env.name}` : undefined;

if (PM2) {
  const logOriginal = console.log;

  console.log = (...args: unknown[]) => {
    logOriginal(PM2, ...args);
  };

  const infoOriginal = console.info;

  console.info = (...args: unknown[]) => {
    infoOriginal(PM2, ...args);
  };

  const debugOriginal = console.debug;

  console.debug = (...args: unknown[]) => {
    debugOriginal(PM2, ...args);
  };

  const warnOriginal = console.warn;

  console.warn = (...args: unknown[]) => {
    warnOriginal(PM2, ...args);
  };

  const errorOriginal = console.error;

  console.error = (...args: unknown[]) => {
    errorOriginal(PM2, ...args);
  };

  const traceOriginal = console.trace;

  console.trace = (...args: unknown[]) => {
    traceOriginal(PM2, ...args);
  };
}

if (loggingEnabled) {
  if (useJsonFormat) {
    try {
      logger = pino(loggerOptions);
    } catch (err) {
      console.error('Failed to initialize pino logger, falling back to console:', err);
      // Fallback to console if pino fails
      logger = createConsoleWrapper(console);
    }
  } else {
    // Use console for plain text logging (strip structured data)
    logger = createConsoleWrapper(console);
  }
} else {
  // No-op logger when LOGGING=false
  const noop = () => {
    // noop
  };
  const noopLogger: NoOpLogger = {
    info: noop,
    warn: noop,
    error: noop,
    debug: noop,
    trace: noop,
    fatal: noop,
    child: () => noopLogger,
  };
  logger = noopLogger;
}

process.on('SIGUSR2', () => {
  const pm2Name = process.env.name || 'no-pm2';
  const filename = `/tmp/Heap.${pm2Name}.${process.pid}.${new Date().toISOString().replaceAll(':', '-')}.heapsnapshot`;
  writeHeapSnapshot(filename);
  logger.info(
    { filename, event: { category: ['process'], action: 'heap-snapshot' } },
    `Heap snapshot written to ${filename}`
  );
});

// allowing HTTP/2 uses HTTPClient withFetch() and undici agent allowH2 option
if (/on|1|true|yes/.test(process.env.ALLOW_H2?.toLowerCase())) {
  install();

  const { decompress, dns, retry } = interceptors;

  const h2Agent = new Agent({ allowH2: true }).compose(decompress(), dns(), retry());
  setGlobalDispatcher(h2Agent);
  logger.info(
    { event: { category: ['configuration'], action: 'http2-enabled' } },
    'installed undici globally, enabled HTTP/2 support for backend requests'
  );
}

const collectDefaultMetrics = client.collectDefaultMetrics;

const metricsDetailLevel =
  MetricsDetailLevel[process.env.METRICS_DETAIL_LEVEL as keyof typeof MetricsDetailLevel] ?? MetricsDetailLevel.DEFAULT;

const collectDetailedMetrics = metricsDetailLevel === MetricsDetailLevel.DETAILED;

const defaultLabels =
  process.env.pm_id && process.env.name && collectDetailedMetrics
    ? { theme: process.env.name, pm2_id: process.env.pm_id }
    : undefined;

if (defaultLabels) {
  client.register.setDefaultLabels(defaultLabels);
}

const requestCounts = collectDetailedMetrics
  ? new client.Gauge({
      name: 'pwa_http_request_counts',
      help: 'counter for requests labeled with: method, status_code, theme, base_href, path',
      labelNames: ['method', 'status_code', 'base_href', 'path'],
    })
  : undefined;

const basicRequestCounts = collectDetailedMetrics
  ? undefined
  : new client.Counter({
      name: 'pwa_http_request_counts',
      help: 'counter for requests labeled with: method, status_code',
      labelNames: ['method', 'status_code'],
    });

const requestDuration = collectDetailedMetrics
  ? new client.Histogram({
      name: 'pwa_http_request_duration_seconds',
      help: 'duration histogram of http responses labeled with: status_code, theme',
      buckets: [0.1, 0.3, 0.5, 0.7, 0.9, 1.1, 1.3, 1.5, 2, 3, 4, 5, 6, 7, 8, 9, 10, 20, 30],
      labelNames: ['status_code', 'base_href', 'path'],
    })
  : undefined;

const basicRequestDuration = collectDetailedMetrics
  ? undefined
  : new client.Histogram({
      name: 'pwa_http_request_duration_seconds',
      help: 'duration histogram of http responses labeled with: status_code',
      buckets: [0.1, 0.3, 0.5, 0.7, 0.9, 1.1, 1.3, 1.5, 2, 3, 4, 5, 6, 7, 8, 9, 10, 20, 30],
      labelNames: ['status_code'],
    });

const restRequestDuration = collectDetailedMetrics
  ? new client.Summary({
      name: 'pwa_rest_request_duration_seconds',
      help: 'duration histogram of ICM rest responses',
      percentiles: [0.5, 0.9, 0.95, 0.99],
      labelNames: ['endpoint'],
    })
  : undefined;

const PORT = process.env.PORT || 4200;

const DEPLOY_URL = getDeployURLFromEnv();

const DIST_FOLDER = join(process.cwd(), 'dist');

const BROWSER_FOLDER = process.env.BROWSER_FOLDER || join(process.cwd(), 'dist', 'browser');

// The Express app is exported so that it can be used by serverless Functions.
export function app() {
  const logging = /on|1|true|yes/.test(process.env.LOGGING?.toLowerCase());
  const logAll = /on|1|true|yes/.test(process.env.LOG_ALL?.toLowerCase());

  const ICM_BASE_URL = process.env.ICM_BASE_URL || environment.icmBaseURL;

  const SSR_HYBRID_BACKEND = process.env.SSR_HYBRID_BACKEND || ICM_BASE_URL;

  if (!ICM_BASE_URL) {
    logger.error({ event: { category: ['configuration'], action: 'missing-icm-url' } }, 'ICM_BASE_URL not set');
    process.exit(1);
  }

  if (process.env.TRUST_ICM) {
    // trust https certificate if self-signed
    // see also https://medium.com/nodejs-tips/ssl-certificate-explained-fc86f8aa43d4
    // and https://github.com/angular/universal/issues/856#issuecomment-436364729
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    logger.warn(
      {
        event: { category: ['configuration'], action: 'tls-verification-disabled' },
        'tls.established': false,
      },
      "ignoring all TLS verification as 'TRUST_ICM' variable is set - never use this in production!"
    );
  } else {
    const [icmProtocol, icmBase] = ICM_BASE_URL.split('://');
    // check for ssl certificate should be done, if https is used
    if (icmProtocol === 'https') {
      const https = require('https');

      const [, icmHost, icmPort] = /^(.*?):?([0-9]+)?[\/]*$/.exec(icmBase);

      const options = {
        host: icmHost,
        port: icmPort || '443',
        method: 'get',
        path: '/',
      };

      const req = https.request(options, (res: { socket: { authorized: boolean } }) => {
        logger.info(
          {
            url: { full: ICM_BASE_URL },
            'tls.established': res.socket.authorized,
            event: { category: ['web'], action: 'certificate-check' },
          },
          `Certificate for ${ICM_BASE_URL} authorized: ${res.socket.authorized}`
        );
      });

      const certErrorCodes = [
        'CERT_SIGNATURE_FAILURE',
        'CERT_NOT_YET_VALID',
        'CERT_HAS_EXPIRED',
        'ERROR_IN_CERT_NOT_BEFORE_FIELD',
        'ERROR_IN_CERT_NOT_AFTER_FIELD',
        'DEPTH_ZERO_SELF_SIGNED_CERT',
        'SELF_SIGNED_CERT_IN_CHAIN',
        'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
        'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
        'CERT_CHAIN_TOO_LONG',
        'CERT_REVOKED',
        'INVALID_CA',
        'INVALID_PURPOSE',
        'CERT_UNTRUSTED',
        'CERT_REJECTED',
        'HOSTNAME_MISMATCH',
      ];

      req.on('error', (e: { code: string }) => {
        if (certErrorCodes.includes(e.code)) {
          logger.warn(
            {
              error: { type: 'certificate', code: e.code },
              url: { full: ICM_BASE_URL },
              event: { category: ['web'], action: 'certificate-error', outcome: 'failure' },
            },
            `${e.code}: The given ICM_BASE_URL ${ICM_BASE_URL} has a certificate problem. Please set 'TRUST_ICM' variable to avoid further errors for all requests to the ICM_BASE_URL - never use this in production!`
          );
        } else {
          logger.error({ error: { message: e.code }, event: { category: ['web'], outcome: 'failure' } }, e.code);
        }
      });

      req.end();
    }
  }

  // Express server
  const server = express();

  const prometheusRest: { endpoint: string; duration: number }[] = [];

  // setup new angular common engine SSR
  const commonEngine = new CommonEngine({
    bootstrap: AppServerModule,
    providers: [
      { provide: 'SSR_HYBRID', useValue: !!process.env.SSR_HYBRID },
      { provide: 'PROMETHEUS_REST', useValue: prometheusRest },
      { provide: METRICS_DETAIL_LEVEL, useValue: metricsDetailLevel },
    ],
  });

  if (logging) {
    // Use pino-http for ECS-compliant HTTP logging
    const isPinoLogger = (value: unknown): value is Logger =>
      !!value &&
      typeof (value as Logger).info === 'function' &&
      typeof (value as Logger).error === 'function' &&
      typeof (value as Logger).child === 'function' &&
      !!(value as Logger).levels; // Check for levels property to distinguish from console wrapper

    const httpLogger = (() => {
      try {
        if (!isPinoLogger(logger)) {
          // Fallback: logger is not a pino logger (e.g., console), use morgan for plain text HTTP logging
          const morgan = require('morgan');
          const logFormat = morgan.tiny;
          return morgan(logFormat, {
            skip: (req: express.Request, res: express.Response) =>
              req.originalUrl.startsWith('/INTERSHOP/static') || (res.statusCode < 400 && !logAll),
          });
        }

        return pinoHttp({
          logger,
          autoLogging: {
            ignore: (req: express.Request) => req.originalUrl.startsWith('/INTERSHOP/static'),
          },
          customLogLevel: (_req: express.Request, res: express.Response, err?: Error) => {
            if (res.statusCode >= 500 || err) {
              return 'error';
            } else if (res.statusCode >= 400) {
              return 'warn';
            } else if (logAll) {
              return 'info';
            }
            return 'silent';
          },
          customSuccessMessage: (req: express.Request, _res: express.Response) => `${req.method} ${req.originalUrl}`,
          customErrorMessage: (_req: express.Request, _res: express.Response, err: Error) =>
            err?.message || 'Request failed',
          customAttributeKeys: {
            req: 'http.request',
            res: 'http.response',
            err: 'error',
            // NOTE: pino-http `responseTime` is in milliseconds. ECS `event.duration` expects nanoseconds,
            // so we expose a unit-specific field name instead of misusing `event.duration`.
            responseTime: 'event.duration_ms',
          },
          customProps: (request: express.Request, res: express.Response) => {
            // Only add ECS fields when response is finished to avoid duplication
            if (!res.headersSent) {
              return {};
            }

            const statusCode = res.statusCode;
            let eventOutcome: 'success' | 'failure' | 'unknown';

            if (statusCode >= 200 && statusCode < 400) {
              eventOutcome = 'success';
            } else if (statusCode >= 400 && statusCode < 600) {
              eventOutcome = 'failure';
            } else {
              eventOutcome = 'unknown';
            }

            const props: Record<string, unknown> = {
              url: {
                original: request.originalUrl,
                path: request.path,
              },
              event: {
                kind: 'event',
                category: ['web'],
                type: ['access'],
                outcome: eventOutcome,
              },
            };

            if (request.headers['user-agent']) {
              props.user_agent = {
                original: request.headers['user-agent'],
              };
            }

            return props;
          },
        });
      } catch (err) {
        console.error('Failed to initialize pino-http middleware:', err);
        return (_req: express.Request, _res: express.Response, next: express.NextFunction) => next();
      }
    })();

    server.use(httpLogger);
  }

  // seo robots.txt
  const pathToRobotsTxt = join(DIST_FOLDER, 'robots.txt');
  if (fs.existsSync(pathToRobotsTxt)) {
    server.use(robots(pathToRobotsTxt));
  } else {
    server.use(
      robots({
        UserAgent: '*',
        Disallow: [
          '/error',
          '/maintenance',
          '/account',
          '/compare',
          '/recently',
          '/basket',
          '/checkout',
          '/register',
          '/login',
          '/logout',
          '/forgotPassword',
          '/gdpr-requests',
          '/contact',
        ],
      })
    );
  }

  const hybridRedirect = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const url = req.originalUrl;
    let newUrl: string;
    for (const entry of HYBRID_MAPPING_TABLE) {
      const icmUrlRegex = new RegExp(entry.icm);
      const pwaUrlRegex = new RegExp(entry.pwa);
      const icmMatchArray = icmUrlRegex.exec(url);
      if (icmMatchArray && entry.handledBy === 'pwa') {
        const config: { [is: string]: string } = {
          ...icmMatchArray.groups,
          application: environment.icmApplication || '-',
        };
        newUrl = url
          // Rewrite configuration part of incoming ICM url
          .replace(new RegExp(ICM_CONFIG_MATCH), buildICMWebURL(config))
          // Build pwa URL based on equally named-groups of ICM url
          .replace(icmUrlRegex, `/${entry.pwaBuild}`);
        break;
      } else if (pwaUrlRegex.exec(url) && entry.handledBy === 'icm') {
        const config: { [is: string]: string } = {};
        if (/;lang=[\w_]+/.test(url)) {
          const [, lang] = /;lang=([\w_]+)/.exec(url);
          config.lang = lang;
        }
        if (!config.lang) {
          config.lang = environment.defaultLocale;
        }

        if (/;currency=[\w_]+/.test(url)) {
          const [, currency] = /;currency=([\w_]+)/.exec(url);
          config.currency = currency;
        }

        if (/;channel=[^;]*/.test(url)) {
          config.channel = /;channel=([^;]*)/.exec(url)[1];
        } else {
          config.channel = environment.icmChannel;
        }

        config.application = environment.hybridApplication || environment.icmApplication;

        const build = [buildICMWebURL(config), entry.icmBuild].join('/');
        newUrl = url.replace(pwaUrlRegex, build).replace(/;.*/g, '');
        break;
      }
    }
    if (newUrl) {
      if (logging) {
        logger.info(
          {
            http: { request: { method: req.method }, response: { status_code: 301 } },
            url: { original: req.originalUrl, full: newUrl },
            event: { category: ['web'], action: 'redirect', outcome: 'success' },
          },
          // redirect from ${req.originalUrl} to ${newUrl}
          `RED ${newUrl}`
        );
      }
      res.redirect(301, newUrl);
    } else {
      next();
    }
  };

  const buildICMWebURL = (config: { [is: string]: string } = {}): string =>
    ICM_WEB_URL.replace(/\$<(\w+)>/g, (match, group) => config[group] || match);

  if (process.env.SSR_HYBRID) {
    server.use('*', hybridRedirect);
  }

  const icmProxy = proxy(SSR_HYBRID_BACKEND, {
    // preserve original path
    proxyReqPathResolver: req => req.originalUrl,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    proxyReqOptDecorator: (options: any) => {
      if (process.env.TRUST_ICM) {
        // https://github.com/villadora/express-http-proxy#q-how-to-ignore-self-signed-certificates-
        options.rejectUnauthorized = false;
      }
      if (process.env.SSR_HYBRID) {
        // Force context proto to be https otherwise ICM WA is redirecting us to https
        options.headers['X-Forwarded-Proto'] = 'https';
      }
      return options;
    },
    // fool ICM so it thinks it's running here
    // https://www.npmjs.com/package/express-http-proxy#preservehosthdr
    preserveHostHdr: true,
  });

  if (process.env.PROXY_ICM || process.env.SSR_HYBRID) {
    logger.info(
      {
        service: { type: 'proxy', target: SSR_HYBRID_BACKEND },
        url: { path: '/INTERSHOP' },
        event: { category: ['web'], action: 'proxy-setup' },
      },
      "making ICM available for all requests to '/INTERSHOP'"
    );
    server.use('/INTERSHOP', icmProxy);
  }

  function defaultCacheControl(path: string): string {
    if (/\.[0-9a-f]{16,}\./.test(path)) {
      // file was output-hashed -> 1y
      return 'public, max-age=31557600';
    } else {
      // file should be re-checked more frequently -> 5m
      return 'public, max-age=300';
    }
  }

  const SOURCE_MAPS_ACTIVE = /on|1|true|yes/.test(process.env.SOURCE_MAPS?.toLowerCase());
  if (SOURCE_MAPS_ACTIVE) {
    logger.warn(
      {
        service: { environment: 'development' },
        event: { category: ['configuration'], action: 'source-maps-enabled', outcome: 'failure' },
      },
      'SOURCE_MAPS are active - never use this in production!'
    );
  }

  // Serve static files from browser folder
  server.get(/\/.*\.js\.map$/, (req, res, next) => {
    if (SOURCE_MAPS_ACTIVE) {
      return express.static(BROWSER_FOLDER, {
        setHeaders: (res, path) => {
          res.set('Cache-Control', defaultCacheControl(path));
        },
      })(req, res, next);
    } else {
      return res.sendStatus(404);
    }
  });
  server.get(/\/.*\.(js|css)$/, (req, res) => {
    // remove all parameters
    const path = req.originalUrl.slice(!DEPLOY_URL.startsWith('http') ? DEPLOY_URL.length : 0).replace(/[;?&].*$/, '');
    const filename = join(BROWSER_FOLDER, path);
    if (filename.startsWith(BROWSER_FOLDER)) {
      fs.readFile(filename, { encoding: 'utf-8' }, (err, data) => {
        if (err) {
          res.sendStatus(404);
        } else {
          res.set('Content-Type', `${path.endsWith('css') ? 'text/css' : 'application/javascript'}; charset=UTF-8`);
          res.set('Cache-Control', defaultCacheControl(path));
          res.send(setDeployUrlInFile(DEPLOY_URL, path, data));
        }
      });
    } else {
      res.sendStatus(404);
    }
  });

  server.purge(/\/PURGE_CACHE_ICM_CALLS$/, (_req, res) => {
    icmCallsCache.clear();
    res.sendStatus(200);
  });

  server.get(/\/ngsw\.json/, (_, res) => {
    fs.readFile(join(BROWSER_FOLDER, 'ngsw.json'), { encoding: 'utf-8' }, (err, data) => {
      if (err) {
        res.sendStatus(404);
      } else {
        res.set('Content-Type', 'application/json; charset=UTF-8');
        res.send(data);
      }
    });
  });

  // route handler for all files that need the DEPLOY_URL replacement
  server.get(/\/assets\/.*|.*\.(woff2?|json)$|.*\/manifest\.webmanifest$/, (req, _, next) => {
    req.url = req.originalUrl.slice(!DEPLOY_URL.startsWith('http') ? DEPLOY_URL.length : 0).replace(/[;?&].*$/, '');
    next();
  });

  server.get(/^(?!\/assets\/).*\/favicon.ico.*/, (req, _, next) => {
    req.url = req.originalUrl.replace(/[;?&].*$/, '').replace(/^.*\//g, '/');
    next();
  });
  server.get(
    '*.*',
    express.static(BROWSER_FOLDER, {
      setHeaders: (res, path) => {
        res.set('Cache-Control', defaultCacheControl(path));
        // add cors headers for required resources
        if (
          DEPLOY_URL.startsWith('http') &&
          ['manifest.webmanifest', 'woff2', 'woff', 'json'].some(match => path.endsWith(match))
        ) {
          res.set('access-control-allow-origin', '*');
        }
      },
    })
  );

  // complete setup and usage of new angular common engine for Angular 17+ SSR
  const angularCommonEngine = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.originalUrl.startsWith('/assets/')) {
      if (logging) {
        logger.info(
          {
            http: { request: { method: req.method }, response: { status_code: 404 } },
            url: { original: req.originalUrl, path: req.path },
            event: { category: ['web'], action: 'static-asset-request', outcome: 'failure' },
          },
          `RES 404 ${req.originalUrl} - cannot serve static assets with Angular SSR`
        );
      }
      return res.sendStatus(404);
    }

    if (req.headers.accept) {
      const accept = req.headers.accept.toLowerCase();
      if (!accept.includes('html') && ['css', 'image', 'json', 'javascript'].some(inc => accept.includes(inc))) {
        if (logging) {
          logger.info(
            {
              http: { request: { method: req.method, headers: { accept } }, response: { status_code: 404 } },
              url: { original: req.originalUrl },
              event: { category: ['web'], action: 'accept-header-mismatch', outcome: 'failure' },
            },
            `RES 404 ${req.originalUrl} - accept header mismatch '${accept}'`
          );
        }
        return res.sendStatus(404);
      }
    }

    const regex = /baseHref=([^;\?\#]*)/g;
    let baseHref = '/';
    for (let match: RegExpExecArray; (match = regex.exec(req.originalUrl)); ) {
      baseHref = match[1].replace(/%25/g, '%').replace(/%2F/g, '/');
    }

    const url = `${req.protocol}://${req.get('host')}${req.originalUrl}`;

    // Log SSR start in plain text mode (pino-http already logs in JSON mode)
    if (logging && !useJsonFormat && logAll) {
      console.log(`SSR ${req.originalUrl}`);
    }

    commonEngine
      .render({
        url,
        documentFilePath: join(BROWSER_FOLDER, 'index.html'),
        publicPath: BROWSER_FOLDER,
        inlineCriticalCss: false,
        providers: [
          { provide: APP_BASE_HREF, useValue: baseHref },
          { provide: REQUEST, useValue: req },
          { provide: RESPONSE, useValue: res },
        ],
      })
      .then(html => {
        if (html) {
          let newHtml = html;

          if (process.env.PROXY_ICM && req.get('host')) {
            newHtml = newHtml.replace(
              new RegExp(ICM_BASE_URL, 'g'),
              process.env.PROXY_ICM.startsWith('http') ? process.env.PROXY_ICM : `${req.protocol}://${req.get('host')}`
            );
          }

          newHtml = newHtml.replace(/<base href="[^>]*>/, `<base href="${baseHref}" />`);
          newHtml = setDeployUrlInFile(DEPLOY_URL, req.originalUrl, newHtml);

          // Set no-cache headers for all SSR responses
          res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
          res.send(newHtml);
        } else {
          res.status(500).send('SSR rendering failed');
        }
        // Log SSR completion in plain text mode (pino-http already logs in JSON mode)
        if (logging && !useJsonFormat && (logAll || res.statusCode >= 400)) {
          console.log(`RES ${res.statusCode} ${req.originalUrl}`);
        }
      })
      // ToDo: middleware error handling is missing
      .catch(err => {
        if (logging) {
          logger.error(
            {
              error: { message: err.message, stack_trace: err.stack, type: err.name },
              http: { request: { method: req.method }, response: { status_code: 500 } },
              url: { original: req.originalUrl },
              event: { category: ['web'], action: 'ssr-render', outcome: 'failure' },
            },
            `${err.message}`
          );
        }
        // errors will only be logged server-side, client gets a generic error page
        next(err);
      });
  };

  if (/^(on|1|true|yes)$/i.test(process.env.PROMETHEUS)) {
    const onFinished = require('on-finished');

    server.use((req, res, next) => {
      const start = Date.now();
      onFinished(res, () => {
        const duration = Date.now() - start;
        const matched = /;baseHref=([^;?]*)/.exec(req.originalUrl);
        let base_href = matched?.[1] ? `${decodeURIComponent(decodeURIComponent(matched[1]))}` : '/';
        if (!base_href.endsWith('/')) {
          base_href += '/';
        }
        const cleanUrl = req.originalUrl.replace(/[;?].*/g, '');
        const path = cleanUrl.replace(base_href, '');

        if (collectDetailedMetrics) {
          requestCounts.inc({ method: req.method, status_code: res.statusCode, base_href, path });
          requestDuration.labels({ status_code: res.statusCode, base_href, path }).observe(duration / 1000);
          prometheusRest.forEach(({ endpoint, duration }) => {
            restRequestDuration.labels({ endpoint }).observe(duration / 1000);
          });
          prometheusRest.length = 0;
        } else {
          basicRequestCounts.inc({ method: req.method, status_code: res.statusCode });
          basicRequestDuration.labels({ status_code: res.statusCode }).observe(duration / 1000);
        }
      });
      next();
    });
  }

  server.use('*', angularCommonEngine);

  logger.info(
    {
      service: { name: 'pwa-ssr' },
      url: { full: ICM_BASE_URL },
      event: { category: ['configuration'], action: 'icm-base-url' },
    },
    `ICM_BASE_URL is ${ICM_BASE_URL}`
  );

  // running behind nginx - make sure to use all x-forwarded headers correctly
  // see https://expressjs.com/en/guide/behind-proxies.html
  server.set('trust proxy', true);

  return server;
}

if (/^(on|1|true|yes)$/i.test(process.env.PROMETHEUS)) {
  type MetricsMessage = { topic: string };
  process.on('message', (msg: MetricsMessage) => {
    if (msg.topic === 'getMetrics') {
      client.register.getMetricsAsJSON().then((data: client.MetricObject[]) => {
        process.send({
          type: 'process:msg',
          data: {
            body: data,
            topic: 'returnMetrics',
          },
        });
      });
    }
  });
}

function run() {
  const http = require('http');
  http.createServer(app()).listen(PORT);
  collectDefaultMetrics({ prefix: 'pwa_' });

  logger.info(
    {
      service: { name: 'pwa-ssr', version: pkg.version },
      host: { hostname: os.hostname() },
      server: { port: PORT },
      url: { full: `http://${os.hostname()}:${PORT}` },
      event: { category: ['web'], action: 'server-start', outcome: 'success' },
    },
    `Node Express server listening on http://${os.hostname()}:${PORT}`
  );

  logger.info(
    {
      service: { name: 'pwa-ssr' },
      file: { path: BROWSER_FOLDER },
      event: { category: ['file'], action: 'static-files-path' },
    },
    `serving static files from ${BROWSER_FOLDER}`
  );
}

// Webpack will replace 'require' with '__webpack_require__'
// '__non_webpack_require__' is a proxy to Node 'require'
// The below code is to ensure that the server is run only when not requiring the bundle.
// eslint-disable-next-line @typescript-eslint/naming-convention
declare const __non_webpack_require__: NodeJS.Require;

const mainModule = __non_webpack_require__.main;

const moduleFilename = mainModule?.filename || '';

if (moduleFilename === __filename || moduleFilename.includes('iisnode')) {
  run();
}

export * from './src/main.server';
