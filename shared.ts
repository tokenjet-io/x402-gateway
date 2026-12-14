export const now = () => Math.floor(Date.now() / 1000);

export class ApiError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

export function fail(message: string, status = 400): never {
  throw new ApiError(message, status);
}
