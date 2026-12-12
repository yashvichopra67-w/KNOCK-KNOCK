import type { RoutingDiagnostics } from './types';

export type EngineErrorCode =
  | 'INVALID_INPUT'
  | 'PRODUCT_NOT_FOUND'
  | 'PRODUCT_INACTIVE'
  | 'CONSUMER_FROZEN'
  | 'NO_ELIGIBLE_RETAILER'
  | 'ACTIVE_ORDER_EXISTS'
  | 'ORDER_NOT_FOUND'
  | 'ORDER_NOT_ACTIVE'
  | 'ORDER_EXPIRED'
  | 'FORBIDDEN'
  | 'KEYPAD_LOCKED'
  | 'TOO_EARLY'
  | 'INSUFFICIENT_STREAK'
  | 'REWARD_CLAIM_NOT_FOUND'
  | 'REWARD_ALREADY_FULFILLED'
  | 'RETAILER_NOT_FOUND'
  | 'PIN_SETUP_REQUIRED'
  | 'INVALID_CREDENTIALS'
  | 'UNAUTHORIZED'
  | 'RATE_LIMITED'
  | 'NOT_CONFIGURED';

export class EngineError extends Error {
  readonly code: EngineErrorCode;
  readonly diagnostics?: RoutingDiagnostics;
  readonly retryAfterSeconds?: number;

  constructor(
    code: EngineErrorCode,
    message: string,
    options?: {
      diagnostics?: RoutingDiagnostics;
      retryAfterSeconds?: number;
    }
  ) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
    this.diagnostics = options?.diagnostics;
    this.retryAfterSeconds = options?.retryAfterSeconds;
  }
}
