import { SignJWT, jwtVerify } from 'jose';
import { config } from '../config.js';

export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export interface AuthTokenPayload {
  sub: string;
  role: UserRole;
  name?: string;
  riderId?: string;
  restaurantId?: string;
}

const secretKey = new TextEncoder().encode(config.JWT_SECRET);

export async function signAccessToken(
  payload: AuthTokenPayload,
  expiresIn = config.JWT_EXPIRES_IN,
): Promise<string> {
  return new SignJWT({
    role: payload.role,
    ...(payload.name ? { name: payload.name } : {}),
    ...(payload.riderId ? { riderId: payload.riderId } : {}),
    ...(payload.restaurantId ? { restaurantId: payload.restaurantId } : {}),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(payload.sub)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(secretKey);
}

export async function verifyAccessToken(token: string): Promise<AuthTokenPayload> {
  const { payload } = await jwtVerify(token, secretKey, {
    algorithms: ['HS256'],
  });
  if (typeof payload.sub !== 'string' || typeof payload.role !== 'string') {
    throw new Error('Invalid token claims');
  }
  const role = payload.role as UserRole;
  if (!['customer', 'restaurant', 'rider', 'admin'].includes(role)) {
    throw new Error('Invalid token role');
  }
  return {
    sub: payload.sub,
    role,
    name: typeof payload.name === 'string' ? payload.name : undefined,
    riderId: typeof payload.riderId === 'string' ? payload.riderId : undefined,
    restaurantId: typeof payload.restaurantId === 'string' ? payload.restaurantId : undefined,
  };
}
