/**
 * Prints a fresh password encryption key (auth/passwordKey.ts) for PASSWORD_ENCRYPTION_KEY or
 * a PASSWORD_KEY_FILE, or for NEW_PASSWORD_ENCRYPTION_KEY when rotating (npm run password-key:rotate).
 * A database that already has passwords only opens with the key it was encrypted with.
 */

import { generatePasswordKeyText } from '../src/auth/passwordKey';

console.log(generatePasswordKeyText());
