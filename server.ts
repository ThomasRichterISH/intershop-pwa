/* eslint-disable no-console, no-restricted-imports, complexity, @typescript-eslint/no-var-requires, @typescript-eslint/no-explicit-any, ish-custom-rules/no-var-before-return, unicorn/no-null */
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

// =============================================================================
// ECS LOGGING CONFIGURATION
// =============================================================================

// ECS (Elastic Common Schema) version
const ECS_VERSION = '8.11';

// Service identification - consistent across all logs
const SERVICE_NAME = process.env.PM2_APP_NAME || process.env.name || 'intershop-pwa';

const SERVICE_VERSION = pkg.version || 'unknown';

const SERVICE_NODE_NAME = process.env.PM2_INSTANCE_ID || '0';

// Check for explicit JSON format request
const useJsonFormat = /on|1|true|yes/.test(process.env.LOGFORMAT?.toLowerCase());

// Check LOGGING environment variable at module load time
const loggingEnabled = /on|1|true|yes/.test(process.env.LOGGING?.toLowerCase());

// =============================================================================
// LOGGER OPTIONS - Single source of truth for ECS fields
// =============================================================================

const loggerOptions: pino.LoggerOptions = useJsonFormat
  ? {
      // ECS-compliant base fields - nested objects for proper structure
      base: {
        ecs: { version: ECS_VERSION },
        service: {
          name: SERVICE_NAME,
          version: SERVICE_VERSION,
          node: { name: SERVICE_NODE_NAME },
        },
        process: { pid: process.pid },
      },
      // Custom timestamp in ECS format
      timestamp: () => `,"@timestamp":"${new Date().toISOString()}"`,
      // Message key for ECS
      messageKey: 'message',
      // Format log level as ECS expects
      formatters: {
        level(label: string) {
          return { log: { level: label } };
        },
        log(object: Record<string, unknown>) {
          const ecsObject: Record<string, unknown> = {};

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

          // Add ECS web fields for HTTP requests
          if (object.req && typeof object.req === 'object' && (object.req as any).method) {
            // ECS fields are already added by pinoHttp customProps for HTTP logs
            // Do not add them again here to avoid duplication
          }

          return ecsObject;
        },
      },
    }
  : {
      // Plain text mode - minimal formatting
      base: { name: 'intershop-pwa' },
      timestamp: pino.stdTimeFunctions.isoTime,
      messageKey: 'message',
      formatters: {
        level: (label: string) => ({ level: label }),
      },
    };

// =============================================================================
// LOGGER INITIALIZATION
// =============================================================================

type AppLogger = Logger | ConsoleLogger | NoOpLogger;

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

// Wrapper to convert structured logging to plain text when using console
const createConsoleWrapper = (consoleLogger: typeof console): ConsoleLogger => {
  const wrapper = {} as ConsoleLogger;

  const createMethod =
    (method: 'info' | 'warn' | 'error' | 'debug' | 'trace') =>
    (first: unknown, ...rest: unknown[]) => {
      if (typeof first === 'object' && first !== null && rest.length > 0) {
        consoleLogger[method](...rest);
      } else {
        consoleLogger[method](first, ...rest);
      }
    };

  wrapper.info = createMethod('info');
  wrapper.warn = createMethod('warn');
  wrapper.error = createMethod('error');
  wrapper.debug = createMethod('debug');
  wrapper.trace = createMethod('trace');
  wrapper.fatal = createMethod('error'); // Console doesn't have fatal
  wrapper.child = () => wrapper;

  return wrapper;
};

let logger: AppLogger;

if (loggingEnabled) {
  if (useJsonFormat) {
    try {
      logger = pino(loggerOptions);
    } catch (err) {
      console.error('Failed to initialize pino logger, falling back to console:', err);
      logger = createConsoleWrapper(console);
    }
  } else {
    logger = createConsoleWrapper(console);
  }
} else {
  // No-op logger when LOGGING=false
  const noop = (): void => undefined;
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

// =============================================================================
// PM2 CONSOLE OVERRIDE (only for plain text mode)
// =============================================================================

const PM2 = process.env.pm_id && process.env.name ? `${process.env.pm_id} ${process.env.name}` : undefined;

// Only add PM2 prefix in plain text mode - JSON mode has structured fields
if (PM2 && !useJsonFormat) {
  const methods = ['log', 'info', 'debug', 'warn', 'error', 'trace'] as const;
  methods.forEach(method => {
    const original = console[method];
    console[method] = (...args: unknown[]) => {
      original(PM2, ...args);
    };
  });
}

// =============================================================================
// HEAP SNAPSHOT HANDLER
// =============================================================================

process.on('SIGUSR2', () => {
  const pm2Name = process.env.name || 'no-pm2';
  const filename = `/tmp/Heap.${pm2Name}.${process.pid}.${new Date().toISOString().replaceAll(':', '-')}.heapsnapshot`;
  writeHeapSnapshot(filename);
  logger.info(
    {
      file: { path: filename },
      event: { category: ['process'], action: 'heap-snapshot', outcome: 'success' },
    },
    `Heap snapshot written to ${filename}`
  );
});

// =============================================================================
// HTTP/2 SETUP
// =============================================================================

if (/on|1|true|yes/.test(process.env.ALLOW_H2?.toLowerCase())) {
  install();
  const { decompress, dns, retry } = interceptors;
  const h2Agent = new Agent({ allowH2: true }).compose(decompress(), dns(), retry());
  setGlobalDispatcher(h2Agent);
  logger.info(
    { event: { category: ['configuration'], action: 'http2-enabled', outcome: 'success' } },
    'installed undici globally, enabled HTTP/2 support for backend requests'
  );
}

// =============================================================================
// PROMETHEUS METRICS SETUP
// =============================================================================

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

// =============================================================================
// CONSTANTS
// =============================================================================

const PORT = process.env.PORT || 4200;

const DEPLOY_URL = getDeployURLFromEnv();

const DIST_FOLDER = join(process.cwd(), 'dist');

const BROWSER_FOLDER = process.env.BROWSER_FOLDER || join(process.cwd(), 'dist', 'browser');

// =============================================================================
// Extended Request type for timing
// =============================================================================

type TimedRequest = express.Request & { startTime?: number };

// =============================================================================
// EXPRESS APP FACTORY
// =============================================================================

export function app() {
  const logging = loggingEnabled;
  const logAll = /on|1|true|yes/.test(process.env.LOG_ALL?.toLowerCase());

  const ICM_BASE_URL = process.env.ICM_BASE_URL || environment.icmBaseURL;
  const SSR_HYBRID_BACKEND = process.env.SSR_HYBRID_BACKEND || ICM_BASE_URL;

  if (!ICM_BASE_URL) {
    logger.error(
      { event: { category: ['configuration'], action: 'missing-icm-url', outcome: 'failure' } },
      'ICM_BASE_URL not set'
    );
    process.exit(1);
  }

  // TLS Certificate handling
  if (process.env.TRUST_ICM) {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    logger.warn(
      {
        event: { category: ['configuration'], action: 'tls-verification-disabled', outcome: 'failure' },
      },
      "ignoring all TLS verification as 'TRUST_ICM' variable is set - never use this in production!"
    );
  } else {
    const [icmProtocol, icmBase] = ICM_BASE_URL.split('://');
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
            event: {
              category: ['web'],
              action: 'certificate-check',
              outcome: res.socket.authorized ? 'success' : 'failure',
            },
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
            `${e.code}: The given ICM_BASE_URL ${ICM_BASE_URL} has a certificate problem.`
          );
        } else {
          logger.error({ error: { message: e.code }, event: { category: ['web'], outcome: 'failure' } }, e.code);
        }
      });

      req.end();
    }
  }

  const server = express();
  const prometheusRest: { endpoint: string; duration: number }[] = [];

  const commonEngine = new CommonEngine({
    bootstrap: AppServerModule,
    providers: [
      { provide: 'SSR_HYBRID', useValue: !!process.env.SSR_HYBRID },
      { provide: 'PROMETHEUS_REST', useValue: prometheusRest },
      { provide: METRICS_DETAIL_LEVEL, useValue: metricsDetailLevel },
    ],
  });

  // ===========================================================================
  // HTTP LOGGING MIDDLEWARE - ECS compliant
  // ===========================================================================

  if (logging) {
    // Track request start time (stored on request object, not response header)
    server.use((req: TimedRequest, _res, next) => {
      req.startTime = Date.now();
      next();
    });

    const isPinoLogger = (value: unknown): value is Logger =>
      !!value &&
      typeof (value as Logger).info === 'function' &&
      typeof (value as Logger).child === 'function' &&
      !!(value as Logger).levels;

    const httpLogger = (() => {
      try {
        if (!isPinoLogger(logger)) {
          // Fallback to morgan for plain text mode
          const morgan = require('morgan');
          return morgan('tiny', {
            skip: (req: express.Request, res: express.Response) =>
              req.originalUrl.startsWith('/INTERSHOP/static') || (res.statusCode < 400 && !logAll),
          });
        }

        // ECS-compliant pino-http configuration
        return pinoHttp({
          logger,
          autoLogging: {
            ignore: (req: express.Request) => req.originalUrl.startsWith('/INTERSHOP/static'),
          },
          // Don't log req/res objects - we build ECS fields in customProps
          serializers: {
            req: () => undefined,
            res: () => undefined,
            responseTime: () => undefined,
          },
          customAttributeKeys: {
            req: 'httpReq',
            res: 'httpRes',
          },
          customLogLevel: (_req: express.Request, res: express.Response, err?: Error) => {
            if (res.statusCode >= 500 || err) {
              return 'error';
            }
            if (res.statusCode >= 400) {
              return 'warn';
            }
            if (logAll) {
              return 'info';
            }
            return 'silent';
          },
          customSuccessMessage: (req: express.Request) => `${req.method} ${req.originalUrl}`,
          customErrorMessage: (_req: express.Request, _res: express.Response, err: Error) =>
            err?.message || 'Request failed',
          // ECS-compliant custom properties for HTTP logs
          customProps: (req: TimedRequest, res: express.Response) => {
            const statusCode = res.statusCode;
            const duration = req.startTime ? (Date.now() - req.startTime) * 1_000_000 : undefined; // nanoseconds

            let eventOutcome: 'success' | 'failure' | 'unknown' = 'unknown';
            if (statusCode >= 200 && statusCode < 400) {
              eventOutcome = 'success';
            } else if (statusCode >= 400 && statusCode < 600) {
              eventOutcome = 'failure';
            }

            return {
              event: {
                kind: 'event',
                category: ['web'],
                type: ['access'],
                outcome: eventOutcome,
                duration,
              },
              http: {
                request: {
                  method: req.method,
                  referrer: req.headers.referer,
                },
                response: {
                  status_code: statusCode,
                },
              },
              url: {
                original: req.originalUrl,
                path: req.path,
              },
              user_agent: {
                original: req.headers['user-agent'],
              },
              source: {
                ip: req.ip,
              },
            };
          },
        });
      } catch (err) {
        console.error('Failed to initialize pino-http middleware:', err);
        return (_req: express.Request, _res: express.Response, next: express.NextFunction) => next();
      }
    })();

    server.use(httpLogger);
  }

  // ===========================================================================
  // ROBOTS.TXT
  // ===========================================================================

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

  // ===========================================================================
  // HYBRID REDIRECT
  // ===========================================================================

  const buildICMWebURL = (config: { [is: string]: string } = {}): string =>
    ICM_WEB_URL.replace(/\$<(\w+)>/g, (match, group) => config[group] || match);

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
          .replace(new RegExp(ICM_CONFIG_MATCH), buildICMWebURL(config))
          .replace(icmUrlRegex, `/${entry.pwaBuild}`);
        break;
      } else if (pwaUrlRegex.exec(url) && entry.handledBy === 'icm') {
        const config: { [is: string]: string } = {};
        if (/;lang=[\w_]+/.test(url)) {
          config.lang = /;lang=([\w_]+)/.exec(url)[1];
        }
        if (!config.lang) {
          config.lang = environment.defaultLocale;
        }
        if (/;currency=[\w_]+/.test(url)) {
          config.currency = /;currency=([\w_]+)/.exec(url)[1];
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
            event: { category: ['web'], action: 'redirect', outcome: 'success' },
            http: {
              request: { method: req.method },
              response: { status_code: 301 },
            },
            url: { original: req.originalUrl, full: newUrl },
          },
          `RED ${newUrl}`
        );
      }
      res.redirect(301, newUrl);
    } else {
      next();
    }
  };

  if (process.env.SSR_HYBRID) {
    server.use('*', hybridRedirect);
  }

  // ===========================================================================
  // ICM PROXY
  // ===========================================================================

  const icmProxy = proxy(SSR_HYBRID_BACKEND, {
    proxyReqPathResolver: req => req.originalUrl,
    proxyReqOptDecorator: (options: any) => {
      if (process.env.TRUST_ICM) {
        options.rejectUnauthorized = false;
      }
      if (process.env.SSR_HYBRID) {
        options.headers['X-Forwarded-Proto'] = 'https';
      }
      return options;
    },
    preserveHostHdr: true,
  });

  if (process.env.PROXY_ICM || process.env.SSR_HYBRID) {
    logger.info(
      {
        event: { category: ['web'], action: 'proxy-setup', outcome: 'success' },
        url: { path: '/INTERSHOP' },
      },
      "making ICM available for all requests to '/INTERSHOP'"
    );
    server.use('/INTERSHOP', icmProxy);
  }

  // ===========================================================================
  // STATIC FILE SERVING
  // ===========================================================================

  function defaultCacheControl(path: string): string {
    if (/\.[0-9a-f]{16,}\./.test(path)) {
      return 'public, max-age=31557600'; // 1 year for hashed files
    }
    return 'public, max-age=300'; // 5 minutes for others
  }

  const SOURCE_MAPS_ACTIVE = /on|1|true|yes/.test(process.env.SOURCE_MAPS?.toLowerCase());
  if (SOURCE_MAPS_ACTIVE) {
    logger.warn(
      {
        event: { category: ['configuration'], action: 'source-maps-enabled', outcome: 'failure' },
      },
      'SOURCE_MAPS are active - never use this in production!'
    );
  }

  // Source maps
  server.get(/\/.*\.js\.map$/, (req, res, next) => {
    if (SOURCE_MAPS_ACTIVE) {
      return express.static(BROWSER_FOLDER, {
        setHeaders: (res, path) => res.set('Cache-Control', defaultCacheControl(path)),
      })(req, res, next);
    }
    return res.sendStatus(404);
  });

  // JS/CSS files with deploy URL handling
  server.get(/\/.*\.(js|css)$/, (req, res) => {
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

  // Cache purge endpoint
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

  // Assets and other files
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
        if (
          DEPLOY_URL.startsWith('http') &&
          ['manifest.webmanifest', 'woff2', 'woff', 'json'].some(m => path.endsWith(m))
        ) {
          res.set('access-control-allow-origin', '*');
        }
      },
    })
  );

  // ===========================================================================
  // ANGULAR SSR ENGINE
  // ===========================================================================

  const angularCommonEngine = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.originalUrl.startsWith('/assets/')) {
      if (logging) {
        logger.info(
          {
            event: { category: ['web'], action: 'static-asset-request', outcome: 'failure' },
            http: {
              request: { method: req.method },
              response: { status_code: 404 },
            },
            url: { original: req.originalUrl, path: req.path },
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
              event: { category: ['web'], action: 'accept-header-mismatch', outcome: 'failure' },
              http: {
                request: { method: req.method },
                response: { status_code: 404 },
              },
              url: { original: req.originalUrl },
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

          res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
          res.send(newHtml);
        } else {
          res.status(500).send('SSR rendering failed');
        }

        if (logging && !useJsonFormat && (logAll || res.statusCode >= 400)) {
          console.log(`RES ${res.statusCode} ${req.originalUrl}`);
        }
      })
      .catch(err => {
        if (logging) {
          logger.error(
            {
              event: { category: ['web'], action: 'ssr-render', outcome: 'failure' },
              error: {
                message: err.message,
                stack_trace: err.stack,
                type: err.name,
              },
              http: {
                request: { method: req.method },
                response: { status_code: 500 },
              },
              url: { original: req.originalUrl },
            },
            err.message
          );
        }
        next(err);
      });
  };

  // ===========================================================================
  // PROMETHEUS MIDDLEWARE
  // ===========================================================================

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
      event: { category: ['configuration'], action: 'icm-base-url', outcome: 'success' },
      url: { full: ICM_BASE_URL },
    },
    `ICM_BASE_URL is ${ICM_BASE_URL}`
  );

  server.set('trust proxy', true);

  return server;
}

// =============================================================================
// PROMETHEUS MESSAGE HANDLER
// =============================================================================

if (/^(on|1|true|yes)$/i.test(process.env.PROMETHEUS)) {
  type MetricsMessage = { topic: string };
  process.on('message', (msg: MetricsMessage) => {
    if (msg.topic === 'getMetrics') {
      client.register.getMetricsAsJSON().then((data: client.MetricObject[]) => {
        process.send({
          type: 'process:msg',
          data: { body: data, topic: 'returnMetrics' },
        });
      });
    }
  });
}

// =============================================================================
// SERVER STARTUP
// =============================================================================

function run() {
  const http = require('http');
  http.createServer(app()).listen(PORT);
  collectDefaultMetrics({ prefix: 'pwa_' });

  logger.info(
    {
      event: { category: ['web'], action: 'server-start', outcome: 'success' },
      server: { port: PORT },
      host: { hostname: os.hostname() },
      url: { full: `http://${os.hostname()}:${PORT}` },
    },
    `Node Express server listening on http://${os.hostname()}:${PORT}`
  );

  logger.info(
    {
      event: { category: ['file'], action: 'static-files-path', outcome: 'success' },
      file: { path: BROWSER_FOLDER },
    },
    `serving static files from ${BROWSER_FOLDER}`
  );
}

// eslint-disable-next-line @typescript-eslint/naming-convention
declare const __non_webpack_require__: NodeJS.Require;

const mainModule = __non_webpack_require__.main;

const moduleFilename = mainModule?.filename || '';

if (moduleFilename === __filename || moduleFilename.includes('iisnode')) {
  run();
}

export * from './src/main.server';
