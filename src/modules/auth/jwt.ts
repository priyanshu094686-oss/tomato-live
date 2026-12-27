import jwt, { SignOptions } from 'jsonwebtoken';
import { z } from 'zod';

export const actorRoleSchema = z.enum(['customer', 'restaurant', 'rider', 'admin']);
export type ActorRole = z.infer<typeof actorRoleSchema>;

export interface ActorClaims {
  id: string;
  role: ActorRole;
  name: string;
}

export function signActorToken(
  claims: ActorClaims,
  secret: string,
  expiresIn: string = '24h',
): string {
  const options: SignOptions = {
    subject: claims.id,
    expiresIn: expiresIn as SignOptions['expiresIn'],
  };
  return jwt.sign({ role: claims.role, name: claims.name }, secret, options);
}

export function verifyActorToken(token: string, secret: string): ActorClaims {
  const decoded = jwt.verify(token, secret);
  if (typeof decoded === 'string' || !decoded.sub) {
    throw new Error('Invalid token payload');
  }
  const role = actorRoleSchema.parse(decoded.role);
  const name = typeof decoded.name === 'string' ? decoded.name : '';
  return {
    id: decoded.sub,
    role,
    name,
  };
}
