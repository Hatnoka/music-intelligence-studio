/**
 * Standardized API error response contract (RFC 9457 Problem Details inspired).
 */
export interface ApiErrorResponse {
  statusCode: number;
  errorCode: string;
  message: string;
  requestId: string;
  timestamp: string;
  details?:
    | ReadonlyArray<{
        field?: string;
        reason: string;
      }>
    | Record<string, unknown>;
}
