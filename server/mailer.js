// Envoi d'emails par SMTP. La configuration est lue dans l'environnement à chaque appel ; SMTP_PASS n'est jamais journalisé.
import nodemailer from 'nodemailer';
import { z } from 'zod';
import { HttpError } from './db.js';
import { redact } from './redact.js';

export const NOT_CONFIGURED = 'Envoi d’emails non configuré : renseignez SMTP_HOST, SMTP_USER, SMTP_PASS et MAIL_FROM.';

const address = z.email().max(254);
export const sendSchema = z.object({
    to: z.array(address).min(1, 'Indiquez au moins un destinataire.').max(5, '5 destinataires maximum.'),
    cc: z.array(address).max(5, '5 adresses en copie maximum.').default([]),
    copyToMe: z.boolean().default(true),
    // Aucun retour à la ligne dans l'objet : protection contre l'injection d'en-têtes.
    subject: z.string().max(200).refine(s => !/[\r\n]/.test(s), 'L’objet doit tenir sur une seule ligne.').refine(s => s.trim().length > 0, 'Objet obligatoire.'),
    message: z.string().max(10000).refine(s => s.trim().length > 0, 'Message obligatoire.'),
});

const from = () => (process.env.MAIL_FROM || process.env.SMTP_USER || '').trim();
export function mailFromAddress() {
    const value = from(), match = value.match(/<([^<>]+)>\s*$/);
    return (match ? match[1] : value).trim();
}
export function mailConfigured() { return !!(process.env.SMTP_HOST && from()); }

// Réponse 5xx dont le message peut être affiché à l'administrateur (voir le gestionnaire d'erreurs de index.js).
export function exposedError(status, message) { return Object.assign(new HttpError(status, message), { expose: true }); }

let lastJson = null;
// Mode de test (SMTP_HOST=json) : rien n'est envoyé, le dernier message composé reste consultable.
export function lastMessage() { return lastJson; }

function transport() {
    const { SMTP_HOST: host, SMTP_PORT, SMTP_SECURE, SMTP_USER: user, SMTP_PASS: pass } = process.env;
    if (host === 'json')
        return nodemailer.createTransport({ jsonTransport: true });
    const secure = SMTP_SECURE === 'true';
    return nodemailer.createTransport({ host, port: Number(SMTP_PORT || 587), secure, requireTLS: !secure, auth: user ? { user, pass } : undefined, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 30000 });
}

export async function sendMail({ to, cc, bcc, replyTo, subject, text, attachments }) {
    if (!mailConfigured())
        throw exposedError(503, NOT_CONFIGURED);
    let info;
    try {
        info = await transport().sendMail({ from: from(), to, cc, bcc, replyTo, subject, text, attachments, disableFileAccess: true, disableUrlAccess: true });
    }
    catch (e) {
        let detail = String(e?.response || e?.message || 'erreur inconnue').replace(/\s+/g, ' ');
        if (process.env.SMTP_PASS)
            detail = detail.replaceAll(process.env.SMTP_PASS, '[masqué]');
        throw exposedError(502, `L’email n’a pas pu être envoyé : ${redact(detail, 200)}`);
    }
    if (process.env.SMTP_HOST === 'json')
        lastJson = { ...JSON.parse(info.message), envelope: info.envelope };
    return info;
}
