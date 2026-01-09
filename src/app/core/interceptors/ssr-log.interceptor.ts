import {
  HttpErrorResponse,
  HttpEvent,
  HttpHandler,
  HttpInterceptor,
  HttpRequest,
  HttpResponse,
} from '@angular/common/http';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';

import { logECS } from 'ish-core/utils/ssr-logging.utils';

export class SSRLogInterceptor implements HttpInterceptor {
  private logging = /on|1|true|yes/.test(process.env.LOGGING?.toLowerCase());
  private logAll = /on|1|true|yes/.test(process.env.LOG_ALL?.toLowerCase());

  intercept(req: HttpRequest<unknown>, next: HttpHandler): Observable<HttpEvent<unknown>> {
    if (!this.logging) {
      return next.handle(req);
    }

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { performance } = require('perf_hooks');

    const start = performance.now();

    return next
      .handle(req)
      .pipe(tap({ next: res => this.logHttpEvent(res, req, start), error: res => this.logHttpEvent(res, req, start) }));
  }

  private logHttpEvent(res: HttpEvent<unknown>, req: HttpRequest<unknown>, start: number): void {
    if (!this.shouldLog(res)) {
      return;
    }

    // eslint-disable-next-line @typescript-eslint/ban-types
    const httpRes = res as HttpResponse<unknown> | HttpErrorResponse;
    const duration = (performance.now() - start).toFixed(2);
    const size = httpRes instanceof HttpResponse ? ` ${JSON.stringify(httpRes.body)?.length}` : '';
    const statusCode = httpRes.status;

    const message = `${req.method} ${req.urlWithParams} ${httpRes.status}${size} - ${duration} ms`;
    const extra = this.buildLogExtra(req, statusCode, duration, size);

    logECS('info', message, extra);
  }

  private shouldLog(res: HttpEvent<unknown>): boolean {
    return (
      (res instanceof HttpResponse || res instanceof HttpErrorResponse) &&
      (this.logAll || res.status >= 400 || res.status < 200)
    );
  }

  private getEventOutcome(statusCode: number): 'success' | 'failure' | 'unknown' {
    if (statusCode >= 200 && statusCode < 400) {
      return 'success';
    }
    if (statusCode >= 400 && statusCode < 600) {
      return 'failure';
    }
    return 'unknown';
  }

  private buildLogExtra(
    req: HttpRequest<unknown>,
    statusCode: number,
    duration: string,
    size: string
  ): Record<string, unknown> {
    return {
      event: {
        kind: 'event',
        category: ['web'],
        type: ['access'],
        outcome: this.getEventOutcome(statusCode),
        duration: parseFloat(duration) * 1_000_000, // Convert ms to nanoseconds
      },
      http: {
        request: {
          method: req.method,
          body: {
            bytes: req.body ? JSON.stringify(req.body).length : 0,
          },
        },
        response: {
          status_code: statusCode,
          body: {
            bytes: size.trim() ? parseInt(size.trim()) : 0,
          },
        },
      },
      url: {
        original: req.urlWithParams,
      },
    };
  }
}
