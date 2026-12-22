import 'dotenv/config';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { today, addDays } from '../../server/db.js';
import { makePdf } from '../../server/pdf.js';

const originalUrl = new URL(process.env.DATABASE_URL);
const testUrl = new URL(process.env.TEST_DATABASE_URL || originalUrl);
if (!process.env.TEST_DATABASE_URL) testUrl.pathname = '/birostweb_test';
if (testUrl.pathname !== '/birostweb_test' || process.env.NODE_ENV === 'production') throw new Error('Tests require a dedicated database named birostweb_test, outside production.');
const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: testUrl.toString(), SEED_DEMO: 'false', STORAGE_PATH: './tmp/test-storage', PORT: '3211', APP_ORIGIN: 'http://127.0.0.1:3211', ADMIN_EMAIL: 'test-admin@birostweb.example', ADMIN_PASSWORD: randomUUID() + randomUUID(), ABBY_ENABLED: 'false' };
const base = 'http://127.0.0.1:3211/api';
let child, logs = '', cookie = '', csrf = '';

async function call(path, { method = 'GET', body } = {}) {
    const form = body instanceof FormData;
    const response = await fetch(base + path, { method, headers: { origin: env.APP_ORIGIN, cookie, 'x-csrf-token': csrf, ...(body && !form ? { 'content-type': 'application/json' } : {}) }, body: body ? (form ? body : JSON.stringify(body)) : undefined });
    const json = response.headers.get('content-type')?.includes('json');
    return { status: response.status, data: json ? await response.json() : Buffer.from(await response.arrayBuffer()), headers: response.headers };
}
async function ok(path, opts) { const r = await call(path, opts); assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.data)}`); return r.data; }
function upload(bytes) { const body = new FormData(); body.append('file', new Blob([bytes], { type: 'application/pdf' }), 'facture-externe.pdf'); return { method: 'POST', body }; }

before(async () => {
    for (const args of [['node_modules/prisma/build/index.js', 'migrate', 'reset', '--force', '--skip-seed', '--skip-generate'], ['prisma/seed.js']]) execFileSync(process.execPath, args, { env, stdio: 'pipe' });
    child = spawn(process.execPath, ['server/index.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', d => logs += d); child.stderr.on('data', d => logs += d);
    let ready = false;
    for (let i = 0; i < 60; i++) { try { if ((await fetch(base + '/health')).ok) { ready = true; break; } } catch {} await new Promise(r => setTimeout(r, 150)); }
    if (!ready) throw new Error(logs.slice(-3000));
    const login = await call('/auth/login', { method: 'POST', body: { email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD } });
    assert.equal(login.status, 200, JSON.stringify(login.data));
    cookie = login.headers.get('set-cookie').split(';')[0]; csrf = login.data.csrf;
});
after(async () => { if (child) { child.kill('SIGTERM'); await new Promise(resolve => { if (child.exitCode !== null) return resolve(); child.once('exit', resolve); }); } });

test('Import: parse, save, count the payment, refuse a duplicate number', async () => {
    const issuedDate = today(), dueDate = addDays(today(), 30), reference = 'F-2031-0001';
    const bytes = await makePdf({ reference, title: 'Externe', issuedDate, dueDate, status: 'sent', discountBps: 0, issuerSnapshot: { name: 'Studio' }, clientSnapshot: { name: 'Client Fictif' }, items: [{ name: 'Prestation', quantityMilli: 1000, unitCents: 44220 }] }, 'Facture');
    const parsed = await ok('/invoices/import/parse', upload(bytes));
    assert.equal(parsed.reference, reference);
    assert.equal(parsed.totalTtcCents, 44220);
    const body = { fileToken: parsed.fileToken, newClient: { name: 'Client Fictif', email: 'fictif@example.com' }, reference, issuedDate, dueDate, title: 'Externe', items: parsed.items, paid: true, method: 'transfer' };
    const before = (await ok('/dashboard')).stats;
    const created = await ok('/invoices/import', { method: 'POST', body });

    const invoice = await ok('/invoices/' + created.id);
    assert.equal(invoice.source, 'import');
    assert.equal(invoice.status, 'paid');
    assert.equal(invoice.payments[0].amountCents, 44220);
    assert.equal((await ok('/invoices?q=' + reference)).count, 1);
    const stats = (await ok('/dashboard')).stats;
    assert.equal(stats.annualRevenue - before.annualRevenue, 44220);
    assert.equal(stats.collected - before.collected, 44220);
    assert.ok((await ok(`/invoices/${created.id}/pdf`)).equals(bytes));
    assert.equal((await call('/documents/' + invoice.importDocumentId, { method: 'DELETE' })).status, 409);

    const again = await ok('/invoices/import/parse', upload(bytes));
    assert.equal(again.duplicateInvoiceId, created.id);
    assert.equal(again.suggestedClientId, invoice.clientId);
    const { newClient, ...rest } = body;
    assert.equal((await call('/invoices/import', { method: 'POST', body: { ...rest, clientId: invoice.clientId, fileToken: again.fileToken } })).status, 409);
});
