import {
  BadGatewayException,
  BadRequestException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { RuntimeError } from '@morse/runtime';

export function toHttpException(error: unknown): never {
  if (error instanceof RuntimeError) {
    switch (error.code) {
      case 'BAD_REQUEST':
        throw new BadRequestException(error.message);
      case 'NOT_FOUND':
        throw new NotFoundException(error.message);
      case 'UNAUTHORIZED':
        throw new UnauthorizedException(error.message);
      case 'BAD_GATEWAY':
        throw new BadGatewayException(error.message);
    }
  }
  throw error;
}

export function wrapRuntimeSync<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    toHttpException(error);
  }
}

export async function wrapRuntimeAsync<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    toHttpException(error);
  }
}
