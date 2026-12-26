/**
 * Extracts a human-readable message from an unknown API / HttpErrorResponse
 * error value, falling back to `fallback` when no message can be determined.
 */
export function extractApiErrorMessage(
  error: unknown,
  fallback: string,
): string {
  if (error && typeof error === 'object') {
    const errObj = error as { error?: unknown; message?: unknown };
    if (errObj.error && typeof errObj.error === 'object') {
      const innerMsg = (errObj.error as { message?: unknown }).message;
      if (typeof innerMsg === 'string' && innerMsg.trim()) {
        return innerMsg.trim();
      }
      if (Array.isArray(innerMsg) && typeof innerMsg[0] === 'string') {
        return innerMsg.join(', ');
      }
    }
    if (typeof errObj.error === 'string' && errObj.error.trim()) {
      return errObj.error.trim();
    }
    if (typeof errObj.message === 'string' && errObj.message.trim()) {
      return errObj.message.trim();
    }
  }
  return fallback;
}
