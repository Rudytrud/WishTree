import type { BlockedReason, ErrorCode, FieldErrors } from '../shared/api-types.js';
export class ApiError extends Error {
  constructor(public status: number, public code: ErrorCode, message: string, public extra: { fields?: FieldErrors; reasons?: BlockedReason[] } = {}) { super(message); }
}
