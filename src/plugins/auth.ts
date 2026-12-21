import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from '../errors.js';
import { verifyAccessToken, type AuthTokenPayload, type UserRole } from '../lib/jwt.js';

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthTokenPayload;
  }
}

export function extractBearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (header && header.toLowerCase().startsWith('bearer ')) {
    const token = header.slice(7).trim();
    if (token) return token;
  }
  return null;
}

export async function authenticate(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  const token = extractBearerToken(request);
  if (!token) {
    throw new AppError(401, 'UNAUTHORIZED', 'Missing Bearer access token');
  }
  try {
    request.user = await verifyAccessToken(token);
  } catch {
    throw new AppError(401, 'INVALID_TOKEN', 'Access token is invalid or expired');
  }
}

export async function authenticateAllowQueryToken(
  request: FastifyRequest,
  _reply: FastifyReply,
): Promise<void> {
  let token = extractBearerToken(request);
  if (!token) {
    const query = request.query as { token?: string } | undefined;
    if (query?.token && typeof query.token === 'string') {
      token = query.token;
    }
  }
  if (!token) {
    throw new AppError(401, 'UNAUTHORIZED', 'Missing access token');
  }
  try {
    request.user = await verifyAccessToken(token);
  } catch {
    throw new AppError(401, 'INVALID_TOKEN', 'Access token is invalid or expired');
  }
}

export function requireRole(...roles: UserRole[]) {
  return async function roleGuard(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (!request.user) {
      await authenticate(request, reply);
    }
    if (!request.user || !roles.includes(request.user.role)) {
      throw new AppError(
        403,
        'FORBIDDEN',
        `This endpoint requires one of roles: ${roles.join(', ')}`,
      );
    }
  };
}
