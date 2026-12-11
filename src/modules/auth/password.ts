import argon2 from 'argon2';

/** OWASP-recommended argon2id baseline (19 MiB, 2 iterations, 1 lane). */
const OPTIONS = { type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

export interface PasswordHasher {
  hash(plain: string): Promise<string>;
  verify(hash: string, plain: string): Promise<boolean>;
  /** Burns comparable CPU when the user doesn't exist, so login timing doesn't reveal registered emails. */
  verifyDummy(plain: string): Promise<void>;
}

export function createArgon2Hasher(): PasswordHasher {
  let dummyHash: Promise<string> | undefined;
  return {
    hash: (plain) => argon2.hash(plain, OPTIONS),
    async verify(hash, plain) {
      try {
        return await argon2.verify(hash, plain);
      } catch {
        return false; // malformed hash ⇒ treat as mismatch
      }
    },
    async verifyDummy(plain) {
      dummyHash ??= argon2.hash('dummy-password-for-timing-equalization', OPTIONS);
      await argon2.verify(await dummyHash, plain).catch(() => false);
    },
  };
}
