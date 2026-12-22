import 'dotenv/config';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { today, addDays } from '../../server/db.js';

const originalUrl = new URL(process.env.DATABASE_URL);
const testUrl = new URL(process.env.TEST_DATABASE_URL || originalUrl);
if (!process.env.TEST_DATABASE_URL) testUrl.pathname = '/birostweb_test';
if (testUrl.pathname !== '/birostweb_test' || process.env.NODE_ENV === 'production') throw new Error('Tests require a dedicated database named birostweb_test, outside production.');
const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: testUrl.toString(), SEED_DEMO: 'false', STORAGE_PATH: './tmp/test-storage', PORT: '3209', APP_ORIGIN: 'http://127.0.0.1:3209', ADMIN_EMAIL: 'test-admin@birostweb.example', ADMIN_PASSWORD: randomUUID() + randomUUID(), SMTP_HOST: 'json', SMTP_USER: 'studio@birostweb.example', MAIL_FROM: 'Birostweb <studio@birostweb.example>', ABBY_ENABLED: 'false' };
const base = 'http://127.0.0.1:3209/api';
let child, logs = '', cookie = '', csrf = '', client;

async function call(path, { method = 'GET', body } = {}) {
    const response = await fetch(base + path, { method, headers: { origin: env.APP_ORIGIN, cookie, 'x-csrf-token': csrf, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, data: await response.json(), headers: response.headers };
}
async function ok(path, opts) { const r = await call(path, opts); assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.data)}`); return r.data; }
const line = { name: 'Site vitrine', description: 'Test.', category: 'Création de site', section: 'Projet', unitCents: 99900, quantityMilli: 1000, frequency: 'once', vatBps: 0, discountBps: 0, optional: false, selected: true, position: 0 };
const email = { to: ['client@example.com'], subject: 'Document', message: 'Bonjour' };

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
    const settings = await ok('/settings');
    await ok('/settings', { method: 'PUT', body: { ...settings, address: '1 rue de Test', siret: '12345678900012' } });
    client = await ok('/clients', { method: 'POST', body: { name: 'QA Email', email: 'client@example.com', status: 'active' } });
});
after(async () => { if (child) { child.kill('SIGTERM'); await new Promise(resolve => { if (child.exitCode !== null) return resolve(); child.once('exit', resolve); }); } });

test('Invoice email: refused while draft, recorded once issued', async () => {
    assert.equal((await ok('/mail/status')).configured, true);
    const invoice = await ok('/invoices', { method: 'POST', body: { clientId: client.id, title: 'QA facture', kind: 'final', issuedDate: today(), dueDate: addDays(today(), 10), items: [line] } });
    assert.equal((await call(`/invoices/${invoice.id}/send`, { method: 'POST', body: email })).status, 409);
    await ok(`/invoices/${invoice.id}/status`, { method: 'PATCH', body: { status: 'sent' } });
    assert.equal((await call(`/invoices/${invoice.id}/send`, { method: 'POST', body: { ...email, subject: 'a\nb' } })).status, 400);
    await ok(`/invoices/${invoice.id}/send`, { method: 'POST', body: email });
    const row = await ok('/invoices/' + invoice.id);
    assert.ok(row.emailedAt);
    assert.equal(row.emailedTo, 'client@example.com');
});

test('Draft quote email moves the quote to sent', async () => {
    const quote = await ok('/quotes', { method: 'POST', body: { clientId: client.id, title: 'QA devis', issuedDate: today(), validUntil: addDays(today(), 30), items: [line] } });
    await ok(`/quotes/${quote.id}/send`, { method: 'POST', body: email });
    const row = await ok('/quotes/' + quote.id);
    assert.equal(row.status, 'sent');
    assert.ok(row.emailedAt);
    const copy = await ok(`/quotes/${quote.id}/duplicate`, { method: 'POST', body: {} });
    assert.equal(copy.emailedAt, null);
});
