/** A fixed password encryption key (auth/passwordKey.ts) for every test database. */

import { passwordKeyFromBytes } from '../../src/auth/passwordKey';

export const TEST_PASSWORD_KEY = passwordKeyFromBytes(Buffer.alloc(32, 7));
