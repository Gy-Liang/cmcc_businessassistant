export class PublicError extends Error {
  constructor(message, { code = "REQUEST_FAILED", status = 500 } = {}) {
    super(message);
    this.name = "PublicError";
    this.code = code;
    this.status = status;
  }
}

export function isPublicError(error) {
  return error instanceof PublicError;
}
