import { z } from 'zod';
import { db, transaction, audit, found, HttpError, today } from '../db.js';
import { sendSchema, sendMail, mailConfigured, mailFromAddress, exposedError, NOT_CONFIGURED } from '../mailer.js';
import { perUserLimit } from '../auth.js';
import { quoteStatus } from './commercial.js';
import { buildPdf } from './files.js';
import { getAbbyService, abbyEnabled } from '../services/abby/index.js';

const params = z.object({ id: z.string().min(1) });
const limit = { rateLimit: { ...perUserLimit.rateLimit, max: 10 } };

// Renvoie le motif de refus d'envoi ({status, message}) ou null si le document peut partir.
export function sendRefusal(kind, record, now = today()) {
    if (kind === 'invoices') {
        if (record.status === 'cancelled')
            return { status: 409, message: 'Cette facture est annulée : elle ne peut pas être envoyée.' };
        // Facture Abby : seul l'état Abby fait foi (le brouillon Abby n'a pas de numéro officiel).
        const issued = record.abbyInvoiceId ? ['finalized', 'signed', 'paid'].includes(record.abbyStatus) : record.status !== 'draft';
        return issued ? null : { status: 409, message: 'Émettez la facture avant de l’envoyer.' };
    }
    const status = quoteStatus(record);
    if (status === 'accepted' || status === 'declined')
        return { status: 409, message: `Ce devis est déjà ${status === 'accepted' ? 'accepté' : 'refusé'} : il ne peut plus être envoyé.` };
    if (status === 'expired')
        return { status: 409, message: 'Ce devis est expiré. Dupliquez-le ou mettez à jour sa validité avant de l’envoyer.' };
    // Même règle que le passage manuel à « envoyé ».
    if (record.validUntil < now)
        return { status: 400, message: 'Mettez à jour la validité du devis avant son envoi.' };
    return null;
}

// Pour une facture Abby, le document officiel est le PDF d'Abby et non le PDF interne.
async function attachmentFor(kind, record) {
    if (kind === 'invoices' && record.abbyInvoiceId) {
        if (!abbyEnabled())
            throw exposedError(503, 'Intégration Abby désactivée : le PDF officiel de cette facture est indisponible.');
        let bytes;
        try { bytes = await getAbbyService().downloadInvoicePdf(record.abbyInvoiceId); }
        catch { throw exposedError(502, 'Le PDF officiel Abby n’a pas pu être récupéré. Aucun email n’a été envoyé.'); }
        return { content: Buffer.from(bytes), filename: `${String(record.abbyNumber || record.reference).replace(/[^\w.-]/g, '_').slice(0, 80)}.pdf` };
    }
    // Un devis brouillon devient « envoyé » avec cet email : son PDF ne doit pas porter la mention BROUILLON.
    const { bytes, filename } = await buildPdf(kind, record.id, record.status === 'draft' ? { status: 'sent' } : {});
    return { content: bytes, filename };
}

export async function mail(app) {
    app.get('/api/mail/status', async () => ({ configured: mailConfigured(), from: mailConfigured() ? mailFromAddress() : '' }));
    for (const [kind, model, label, sent] of [['quotes', 'quote', 'Devis', 'envoyé'], ['invoices', 'invoice', 'Facture', 'envoyée']])
        app.post(`/api/${kind}/:id/send`, { config: limit }, async (req) => {
            const { id } = params.parse(req.params), b = sendSchema.parse(req.body);
            if (!mailConfigured())
                throw exposedError(503, NOT_CONFIGURED);
            const record = found(await db[model].findUnique({ where: { id } }));
            const refusal = sendRefusal(kind, record);
            if (refusal)
                throw new HttpError(refusal.status, refusal.message);
            const { content, filename } = await attachmentFor(kind, record);
            const settings = await db.settings.findUnique({ where: { id: 'company' } });
            // Envoi SMTP hors transaction ; rien n'est modifié s'il échoue.
            const info = await sendMail({ to: b.to, cc: b.cc.length ? b.cc : undefined, bcc: b.copyToMe ? mailFromAddress() : undefined, replyTo: settings?.data?.email || undefined, subject: b.subject, text: b.message, attachments: [{ filename, content, contentType: 'application/pdf' }] });
            const rejected = (info.rejected ?? []).map(String);
            const recipients = [...new Set([...b.to, ...b.cc])].filter(a => !rejected.includes(a)).join(', ');
            const emailedAt = new Date();
            await transaction(async (tx) => {
                await tx[model].update({ where: { id }, data: { emailedAt, emailedTo: recipients } });
                if (kind === 'quotes')
                    await tx.quote.updateMany({ where: { id, status: 'draft' }, data: { status: 'sent' } });
                const links = kind === 'quotes' ? { clientId: record.clientId, quoteId: id } : { clientId: record.clientId, projectId: record.projectId ?? undefined, invoiceId: id };
                await audit(tx, req.user.id, `${label} ${sent} par email · ${record.abbyNumber || record.reference} → ${recipients}`.slice(0, 190), kind, id, links);
            });
            return { ok: true, emailedAt, emailedTo: recipients, rejected };
        });
}
