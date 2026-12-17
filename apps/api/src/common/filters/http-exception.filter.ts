import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus } from '@nestjs/common';
import type { ApiErrorResponse } from '@mis/shared-types';
import type { Request, Response } from 'express';

@Catch()
export class GlobalHttpExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();

    const requestId =
      (typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id']) ||
      'req_unknown';

    let statusCode = HttpStatus.INTERNAL_SERVER_ERROR;
    let errorCode = 'INTERNAL_SERVER_ERROR';
    let message = 'An unexpected error occurred.';
    let details: ApiErrorResponse['details'];

    if (exception instanceof HttpException) {
      statusCode = exception.getStatus();
      const body = exception.getResponse();
      if (typeof body === 'string') {
        message = body;
      } else if (typeof body === 'object' && body !== null) {
        const obj = body as Record<string, unknown>;
        if (typeof obj.errorCode === 'string') {
          errorCode = obj.errorCode;
        }
        if (typeof obj.message === 'string') {
          message = obj.message;
        } else if (Array.isArray(obj.message)) {
          message = obj.message.join('; ');
        }
        if (Array.isArray(obj.details)) {
          details = obj.details as ApiErrorResponse['details'];
        } else if (typeof obj.details === 'object' && obj.details !== null) {
          details = obj.details as Record<string, unknown>;
        }
      }
      if (errorCode === 'INTERNAL_SERVER_ERROR') {
        errorCode = statusCode === HttpStatus.PAYLOAD_TOO_LARGE ? 'PAYLOAD_TOO_LARGE' : `HTTP_${statusCode}`;
      }
    } else if (typeof exception === 'object' && exception !== null) {
      const errObj = exception as { status?: number; type?: string };
      if (errObj.status === HttpStatus.PAYLOAD_TOO_LARGE || errObj.type === 'entity.too.large') {
        statusCode = HttpStatus.PAYLOAD_TOO_LARGE;
        errorCode = 'PAYLOAD_TOO_LARGE';
        message = 'Request payload exceeds the maximum permitted size for this endpoint.';
      }
    }

    const payload: ApiErrorResponse = {
      statusCode,
      errorCode,
      message,
      requestId,
      timestamp: new Date().toISOString(),
      ...(details ? { details } : {}),
    };

    res.status(statusCode).json(payload);
  }
}
