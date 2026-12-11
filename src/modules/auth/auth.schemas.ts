import { z } from 'zod';

const email = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .pipe(z.email({ message: 'Invalid email address' }));

export const RegisterSchema = z.object({
  email,
  // Length is the meaningful control (NIST 800-63B); max bounds argon2 work per request.
  password: z.string().min(12, 'Password must be at least 12 characters').max(128),
  displayName: z.string().trim().min(1).max(100).optional(),
});

export const LoginSchema = z.object({
  email,
  password: z.string().min(1).max(128),
});

export type RegisterInput = z.infer<typeof RegisterSchema>;
export type LoginInput = z.infer<typeof LoginSchema>;
