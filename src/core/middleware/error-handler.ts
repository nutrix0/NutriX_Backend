import type { ErrorRequestHandler, RequestHandler } from 'express';
import { AppError, ErrorCode } from '../http/errors.js';
import { PROBLEM_CONTENT_TYPE, toProblem } from '../http/problem.js';
import type { Logger } from '../logger.js';

/** Reports unexpected errors to an external tracker. Logging is always done here as well. */
export type ErrorReporter = (err: unknown, context: { requestId?: string; path: string }) => void;

export function notFoundHandler(): RequestHandler {
  return (req) => {
    throw new AppError(404, ErrorCode.ROUTE_NOT_FOUND, {
      detail: `No route for ${req.method} ${req.path}`,
    });
  };
}

export function errorHandler(logger: Logger, report?: ErrorReporter): ErrorRequestHandler {
  return (err: unknown, req, res, next) => {
    if (res.headersSent) {
      // Streaming responses (SSE) that fail mid-way can only be terminated.
      next(err);
      return;
    }

    const requestId = typeof req.id === 'string' ? req.id : undefined;
    const { problem, headers, unexpected } = toProblem(err, {
      instance: req.originalUrl.split('?')[0] ?? req.path,
      ...(requestId ? { requestId } : {}),
    });

    if (unexpected) {
      logger.error({ err, requestId, path: req.path }, 'unhandled error');
      report?.(err, { ...(requestId ? { requestId } : {}), path: req.path });
    } else {
      logger.debug({ code: problem.code, requestId, path: req.path }, 'request rejected');
    }

    res
      .status(problem.status)
      .set(headers)
      .type(PROBLEM_CONTENT_TYPE)
      .send(JSON.stringify(problem));
  };
}
