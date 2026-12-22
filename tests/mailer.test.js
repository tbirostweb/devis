import test from 'node:test';
import assert from 'node:assert/strict';
import { sendMail, sendSchema, lastMessage, mailConfigured, mailFromAddress } from '../server/mailer.js';
import { sendRefusal } from '../server/routes/mail.js';
import { redact } from '../server/redact.js';

Object.assign(process.env, { SMTP_HOST: 'json', SMTP_USER: 'studio@example.com', MAIL_FROM: 'Birostweb <studio@example.com>' });

test('mailer (mode json) : pièce jointe, copie cachée et réponse', async () => {
    assert.equal(mailConfigured(), true);
    assert.equal(mailFromAddress(), 'studio@example.com');
    await sendMail({ to: ['client@example.com'], bcc: mailFromAddress(), replyTo: 'contact@example.com', subject: 'Facture F-1', text: 'Bonjour', attachments: [{ filename: 'F-1.pdf', content: Buffer.from('%PDF-1.3'), contentType: 'application/pdf' }] });
    const message = lastMessage();
    assert.equal(message.attachments[0].filename, 'F-1.pdf');
    assert.equal(Buffer.from(message.attachments[0].content, 'base64').toString(), '%PDF-1.3');
    assert.deepEqual(message.envelope.to.sort(), ['client@example.com', 'studio@example.com']);
});

test('mailer : refus explicite (503) sans configuration', async () => {
    const host = process.env.SMTP_HOST;
    delete process.env.SMTP_HOST;
    try { await assert.rejects(sendMail({ to: ['a@example.com'], subject: 's', text: 't' }), e => e.statusCode === 503 && e.expose && /non configuré/.test(e.message)); }
    finally { process.env.SMTP_HOST = host; }
});

test('sendSchema : objet sur une seule ligne, 1 à 5 destinataires valides', () => {
    const body = { to: ['client@example.com'], subject: 'Objet', message: 'Bonjour\n\nCordialement' };
    const parsed = sendSchema.parse(body);
    assert.deepEqual(parsed.cc, []);
    assert.equal(parsed.copyToMe, true);
    for (const bad of [{ subject: 'a\r\nBcc: x@evil.example' }, { subject: 'a\n' }, { subject: '  ' }, { message: '' }, { to: [] }, { to: ['pas-un-email'] }, { to: Array(6).fill('a@example.com') }])
        assert.equal(sendSchema.safeParse({ ...body, ...bad }).success, false, JSON.stringify(bad));
});

test('sendRefusal : seules les factures émises et les devis en cours partent', () => {
    for (const status of ['sent', 'partial']) assert.equal(sendRefusal('invoices', { status }), null);
    for (const status of ['draft', 'cancelled']) assert.equal(sendRefusal('invoices', { status }).status, 409);
    assert.equal(sendRefusal('invoices', { status: 'draft', abbyInvoiceId: 'a', abbyStatus: 'finalized' }), null);
    assert.equal(sendRefusal('invoices', { status: 'draft', abbyInvoiceId: 'a', abbyStatus: 'draft' }).status, 409);
    const validUntil = '2999-01-01';
    for (const status of ['draft', 'sent', 'viewed']) assert.equal(sendRefusal('quotes', { status, validUntil }), null);
    for (const status of ['accepted', 'declined', 'expired']) assert.equal(sendRefusal('quotes', { status, validUntil }).status, 409);
    assert.equal(sendRefusal('quotes', { status: 'draft', validUntil: '2000-01-01' }).status, 400);
    assert.equal(sendRefusal('quotes', { status: 'sent', validUntil: '2000-01-01' }).status, 409);
});

test('redact masque le mot de passe SMTP', () => {
    for (const text of ['SMTP_PASS=hunter2', 'smtpPass: hunter2', '{"pass":"hunter2"}'])
        assert.doesNotMatch(redact(text), /hunter2/);
});
