// Aide de test : génération de codes TOTP en respectant l'anti-rejeu.
import { randomBytes } from 'node:crypto';
import { totpAt, currentCounter } from '../../server/totp.js';
export const testTotpKey = () => randomBytes(32).toString('hex');
const lastCounter = new Map();
export async function nextTotp(secret) {
    const c = Math.max(currentCounter(), (lastCounter.get(secret) ?? -Infinity) + 1);
    while (c > currentCounter() + 1) await new Promise(r => setTimeout(r, 500));
    lastCounter.set(secret, c);
    return totpAt(secret, c);
}
// La double authentification a été retirée du studio : l'enrôlement n'existe plus.
// Conservé comme no-op pour ne pas réécrire chaque test d'intégration.
export async function enrollTotp() { return { secret: null, recoveryCodes: [] }; }
