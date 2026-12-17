import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import 'reflect-metadata';
import { AppModule, type AppModuleOptions } from './app.module.js';
import { loadAuthConfig } from './common/config/auth.config.js';
import { GlobalHttpExceptionFilter } from './common/filters/http-exception.filter.js';
import { createCsrfProtectionMiddleware } from './common/security/csrf.middleware.js';
import { resolveMaxMusicIrDocumentBytes } from './modules/music/score-revision-storage.service.js';

/** Default JSON body ceiling for all non-score routes (matches Express 5 default `100kb`). */
export const DEFAULT_JSON_BODY_LIMIT_BYTES = 100 * 1024;
/** Envelope headroom for `{ expectedParentRevisionId, expectedVersion, source, changeSummary, document }`. */
export const SCORE_PAYLOAD_ENVELOPE_OVERHEAD_BYTES = 64 * 1024;

const SCORE_DOCUMENT_WRITE_ROUTE_RE =
  /^\/api\/v1\/workspaces\/[^/]+\/scores(?:\/[^/]+\/revisions)?\/?$/;

export function resolveScoreJsonBodyLimitBytes(): number {
  return resolveMaxMusicIrDocumentBytes() + SCORE_PAYLOAD_ENVELOPE_OVERHEAD_BYTES;
}

export async function createConfiguredApp(
  overrides?: Partial<AppModuleOptions>,
): Promise<INestApplication> {
  const config = overrides?.config ?? loadAuthConfig();
  const app = await NestFactory.create(
    AppModule.register({
      config,
      mediaConfig: overrides?.mediaConfig,
      queueConfig: overrides?.queueConfig,
      aiConfig: overrides?.aiConfig,
      aiClient: overrides?.aiClient,
      objectStorage: overrides?.objectStorage,
      prisma: overrides?.prisma,
      emailDelivery: overrides?.emailDelivery,
      logger: overrides?.logger,
      rateLimiter: overrides?.rateLimiter,
    }),
    { logger: false, bodyParser: false },
  );

  app.use(helmet());
  app.use(cookieParser());

  // Strict CORS allowlist (never '*' with credentials)
  app.enableCors({
    origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
      if (!origin) {
        callback(null, true);
        return;
      }
      if (config.corsAllowedOrigins.includes(origin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'x-csrf-token', 'x-request-id'],
  });

  // Enforce Origin + signed double-submit CSRF BEFORE buffering large JSON score payloads.
  app.use(createCsrfProtectionMiddleware(config));

  // Route-scoped JSON body parser: keep 100 KiB everywhere except canonical Music IR score writes,
  // which align strictly to `MUSIC_IR_MAX_DOCUMENT_BYTES` (default 10 MiB) + 64 KiB envelope headroom.
  const defaultJsonParser = express.json({ limit: DEFAULT_JSON_BODY_LIMIT_BYTES });
  const scoreJsonParser = express.json({ limit: resolveScoreJsonBodyLimitBytes() });
  const urlencodedParser = express.urlencoded({
    extended: true,
    limit: DEFAULT_JSON_BODY_LIMIT_BYTES,
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    const parser =
      req.method === 'POST' && SCORE_DOCUMENT_WRITE_ROUTE_RE.test(req.path)
        ? scoreJsonParser
        : defaultJsonParser;
    parser(req, res, (err?: unknown) => {
      if (!err) {
        next();
        return;
      }
      const errObj = err as { status?: number; type?: string; message?: string };
      const requestId =
        (typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id']) ||
        'req_body_parser';
      if (errObj.status === 413 || errObj.type === 'entity.too.large') {
        res.status(413).json({
          statusCode: 413,
          errorCode: 'PAYLOAD_TOO_LARGE',
          message: 'Request payload exceeds the maximum permitted size for this endpoint.',
          requestId,
          timestamp: new Date().toISOString(),
        });
        return;
      }
      if (errObj.status === 400 || errObj.type === 'entity.parse.failed') {
        res.status(400).json({
          statusCode: 400,
          errorCode: 'INVALID_JSON',
          message: 'Malformed JSON request body.',
          requestId,
          timestamp: new Date().toISOString(),
        });
        return;
      }
      next(err);
    });
  });
  app.use(urlencodedParser);

  app.useGlobalFilters(new GlobalHttpExceptionFilter());

  return app;
}
