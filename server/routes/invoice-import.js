import { randomUUID } from 'node:crypto';
import { mkdir, readdir, stat, readFile, writeFile, copyFile, unlink } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileTypeFromBuffer } from 'file-type';
import { z } from 'zod';
import { db, transaction, audit, found, HttpError, today } from '../db.js';
import { invoiceImportSchema, clientSchema } from '../../shared/contracts.js';
import { totals } from '../../shared/money.js';
import { parseInvoicePdf, matchClient } from '../invoice-import.js';
import { company } from './records.js';
import { recordPayment } from './commercial.js';

const root = resolve(process.env.STORAGE_PATH || 'storage');
// Fichiers déposés mais pas encore enregistrés : hors de la table Document, purgés après 24 h.
const pending = join(root, 'imports');
const snapshot = (c) => ({ name: c.name, contact: c.contact, email: c.email, phone: c.phone, address: c.address, siret: c.siret });
const duplicate = (reference) => new HttpError(409, `Le numéro ${reference} est déjà utilisé par une autre facture.`);

async function purgePending() {
    for (const name of await readdir(pending).catch(() => [])) {
        const path = join(pending, name), info = await stat(path).catch(() => null);
        if (info && Date.now() - info.mtimeMs > 24 * 3600 * 1000) await unlink(path).catch(() => {});
    }
}

export async function invoiceImport(app) {
    await mkdir(pending, { recursive: true, mode: 0o700 });

    app.post('/api/invoices/import/parse', async (req) => {
        const file = await req.file();
        if (!file) throw new HttpError(400, 'Sélectionnez un fichier.');
        const buffer = await file.toBuffer(), type = await fileTypeFromBuffer(buffer);
        if (file.file.truncated) throw new HttpError(413, 'Fichier trop volumineux (10 Mo maximum).');
        if (type?.mime !== 'application/pdf') throw new HttpError(400, 'Format accepté : PDF uniquement.');
        await purgePending();
        const fileToken = randomUUID();
        // Le jeton porte le contenu ; le nom d'origine est conservé à côté pour le document final.
        await writeFile(join(pending, `${fileToken}.pdf`), buffer, { flag: 'wx', mode: 0o600 });
        await writeFile(join(pending, `${fileToken}.name`), file.filename.replace(/[\x00-\x1f/\\]/g, '_').slice(0, 180), { flag: 'wx', mode: 0o600 });
        const parsed = await parseInvoicePdf(buffer);
        const clients = await db.client.findMany({ where: { status: { not: 'archived' } }, select: { id: true, name: true, email: true } });
        const match = matchClient(parsed.client, clients);
        const existing = parsed.reference ? await db.invoice.findUnique({ where: { reference: parsed.reference }, select: { id: true } }) : null;
        return { ...parsed, fileToken, suggestedClientId: match?.id ?? null, duplicateInvoiceId: existing?.id ?? null };
    });

    app.post('/api/invoices/import', async (req) => {
        const b = invoiceImportSchema.parse(req.body);
        if (b.issuedDate > today()) throw new HttpError(400, 'La date d’émission ne peut pas être dans le futur.');
        if (b.items.some(i => i.frequency !== 'once')) throw new HttpError(400, 'Une facture porte sur une échéance précise : utilisez des lignes uniques.');
        const calc = totals(b.items);
        // Le total imprimé fait foi quand l'écart n'est qu'un arrondi (TVA calculée globalement).
        const total = b.totalCents ?? calc.total;
        if (Math.abs(total - calc.total) > b.items.length) throw new HttpError(400, 'Le total ne correspond pas aux lignes de la facture.');
        if (total <= 0) throw new HttpError(400, 'Le total de la facture doit être supérieur à zéro.');
        if (await db.invoice.findUnique({ where: { reference: b.reference }, select: { id: true } })) throw duplicate(b.reference);

        const source = join(pending, `${b.fileToken}.pdf`);
        const buffer = await readFile(source).catch(() => { throw new HttpError(410, 'Le fichier déposé a expiré ou a déjà été enregistré. Déposez-le à nouveau.'); });
        const name = await readFile(join(pending, `${b.fileToken}.name`), 'utf8').catch(() => `${b.reference}.pdf`);
        const storageKey = `${randomUUID()}.pdf`;
        await copyFile(source, join(root, storageKey));
        let invoice;
        try {
            invoice = await transaction(async (tx) => {
                if (await tx.invoice.findUnique({ where: { reference: b.reference } })) throw duplicate(b.reference);
                let client;
                if (b.newClient) {
                    client = await tx.client.create({ data: clientSchema.parse({ ...b.newClient, status: 'active' }) });
                    await audit(tx, req.user.id, `Client créé · ${client.name}`, 'clients', client.id, { clientId: client.id });
                }
                else {
                    client = found(await tx.client.findUnique({ where: { id: b.clientId } }));
                    if (client.status === 'prospect') await tx.client.update({ where: { id: client.id }, data: { status: 'active' } });
                }
                const created = await tx.invoice.create({ data: {
                    reference: b.reference, clientId: client.id, title: b.title, kind: 'final', status: 'sent', source: 'import',
                    issuedDate: b.issuedDate, dueDate: b.dueDate, totalCents: total,
                    issuerSnapshot: await company(tx), clientSnapshot: snapshot(client),
                    items: { create: b.items.map((i, position) => ({ ...i, position })) },
                } });
                const document = await tx.document.create({ data: { name, mime: 'application/pdf', size: buffer.length, storageKey, clientId: client.id, invoiceId: created.id } });
                await tx.invoice.update({ where: { id: created.id }, data: { importDocumentId: document.id } });
                await audit(tx, req.user.id, `Facture importée · ${b.reference}`, 'invoices', created.id, { clientId: client.id, invoiceId: created.id });
                if (b.paid) {
                    const date = b.paidDate ?? today();
                    await recordPayment(tx, { invoiceId: created.id, clientId: client.id, amountCents: b.paidAmountCents ?? total, date, method: b.method, reference: '', comment: 'Encaissement saisi à l’import de la facture.', requestKey: randomUUID() }, req.user.id);
                }
                return { ...created, importDocumentId: document.id };
            });
        }
        catch (e) {
            await unlink(join(root, storageKey)).catch(() => {});
            throw e;
        }
        await Promise.all([unlink(source), unlink(join(pending, `${b.fileToken}.name`))].map(p => p.catch(e => req.log.error(e))));
        return invoice;
    });
}
