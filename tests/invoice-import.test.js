import test from 'node:test';
import assert from 'node:assert/strict';
import { parseInvoiceText, parseInvoicePdf, parseAmount, parseDate, matchClient, recipientFromItems } from '../server/invoice-import.js';
import { makePdf } from '../server/pdf.js';

// Données entièrement fictives.
const abby = `Facture
N° F-2031-0042
ÉMETTEUR
STUDIO EXEMPLE EI
1 rue de l'Essai
10000 Troyes France
contact@studio.example
DESTINATAIRE
GARAGE DES TILLEULS
12 Rue des Tests
75000 Paris France
+33600000000
DATE D'ÉMISSION
05/03/2031
DATE D'EXIGIBILITÉ DU PAIEMENT
04/04/2031
# Désignation Unité Quantité Prix unitaire Montant HT
1 001
organisation du catalogue
Prestation de service
unité 45.4 9,74\u202f€ 442,20\u202f€
CONDITIONS DE PAIEMENT
Délai de paiement 30 jours
Total HT 442,20 €
Total HT 442,20 €
TVA non applicable, art. 293 B du CGI
N° SIRET : 00000000000000 Facture N° F-2031-0042 • 1/1`;

test('Facture façon Abby', () => {
    const r = parseInvoiceText(abby);
    assert.equal(r.reference, 'F-2031-0042');
    assert.equal(r.issuedDate, '2031-03-05');
    assert.equal(r.dueDate, '2031-04-04');
    assert.deepEqual(r.client, { name: 'GARAGE DES TILLEULS', phone: '+33600000000', address: '12 Rue des Tests\n75000 Paris France' });
    assert.equal(r.items.length, 1);
    assert.equal(r.items[0].name, '001 organisation du catalogue');
    assert.deepEqual([r.items[0].quantityMilli, r.items[0].unitCents, r.items[0].vatBps], [45400, 974, 0]);
    assert.deepEqual([r.totalHtCents, r.vatCents, r.totalTtcCents], [44220, 0, 44220]);
    assert.deepEqual(r.missing, []);
});

test('Facture façon studio avec TVA et montants à milliers', () => {
    const r = parseInvoiceText(`FACTURE / FAC-2031-007
ÉMETTEUR CLIENT
STUDIO EXEMPLE
SIRET 00000000000000
BOULANGERIE FICTIVE
3 place du Four
compta@fictive.example
Site
Date : 2031-01-10 | Échéance : 2031-02-09
PRESTATIONS
Site vitrine 1 234,50 EUR
Design et intégration
1 x 1234,50 EUR | TVA 20%
Sous-total HT 1234,50 EUR
Remises 0,00 EUR
TVA 246,90 EUR
TOTAL TTC 1 481,40 EUR`);
    assert.equal(r.reference, 'FAC-2031-007');
    assert.equal(r.issuedDate, '2031-01-10');
    assert.equal(r.dueDate, '2031-02-09');
    assert.equal(r.client.name, 'BOULANGERIE FICTIVE');
    assert.equal(r.client.email, 'compta@fictive.example');
    assert.deepEqual(r.items.map(i => [i.name, i.unitCents, i.vatBps]), [['Site vitrine', 123450, 2000]]);
    assert.deepEqual([r.totalHtCents, r.vatCents, r.totalTtcCents], [123450, 24690, 148140]);
});

test('Lignes non lisibles : une seule ligne reprend le total HT', () => {
    const r = parseInvoiceText('Facture n° 2031-12\nDate de facture : 3 février 2031\nTotal HT : 800,00 €\nTVA 20 % 160,00 €\nNet à payer : 960,00 €');
    assert.equal(r.issuedDate, '2031-02-03');
    assert.deepEqual(r.items.map(i => [i.quantityMilli, i.unitCents, i.vatBps]), [[1000, 80000, 2000]]);
    assert.deepEqual(r.missing.sort(), ['client', 'dueDate']);
});

test('Champs absents et entrées illisibles : aucune erreur', async () => {
    for (const input of ['', 'bonjour', 'N° SIRET : 00000000000000', undefined]) {
        const r = parseInvoiceText(input);
        assert.equal(r.reference, undefined);
        assert.deepEqual(r.items, []);
        assert.ok(r.missing.includes('total'));
    }
    const broken = await parseInvoicePdf(Buffer.from('%PDF-1.4 cassé'));
    assert.ok(broken.warnings.length);
});

test('Montants et dates français', () => {
    for (const [input, cents] of [['1 234,56', 123456], ['1.234,56', 123456], ['1,234.56', 123456], ['442,20', 44220], ['9.74', 974], ['12', 1200]]) assert.equal(parseAmount(input), cents, input);
    assert.equal(parseDate('31/12/2031'), '2031-12-31');
    assert.equal(parseDate('2031-12-31'), '2031-12-31');
    assert.equal(parseDate('31/02/2031'), undefined);
});

test('Destinataire lu par colonne', () => {
    const items = [{ str: 'ÉMETTEUR', x: 44, y: 700 }, { str: 'CLIENT', x: 310, y: 700 }, { str: 'STUDIO', x: 44, y: 680 }, { str: 'ATELIER FICTIF', x: 310, y: 680 }, { str: '1 rue A', x: 310, y: 663 }, { str: 'Total', x: 310, y: 400 }];
    assert.deepEqual(recipientFromItems(items), ['ATELIER FICTIF', '1 rue A']);
});

test('PDF généré par le studio relu de bout en bout', async () => {
    const bytes = await makePdf({ reference: 'FAC-2031-009', title: 'Refonte', issuedDate: '2031-05-01', dueDate: '2031-05-31', status: 'sent', discountBps: 0, conditions: '', legalNotice: 'TVA non applicable, art. 293 B du CGI.', issuerSnapshot: { name: 'Studio Exemple', address: '1 rue de l’Essai', siret: '00000000000000', email: 'a@studio.example' }, clientSnapshot: { name: 'Fleurs Imaginaires', address: '8 allée des Roses\n10000 Troyes', email: 'f@fleurs.example' }, items: [{ name: 'Maintenance annuelle', description: 'Forfait', quantityMilli: 2000, unitCents: 15000 }] }, 'Facture');
    const r = await parseInvoicePdf(bytes);
    assert.equal(r.reference, 'FAC-2031-009');
    assert.deepEqual([r.issuedDate, r.dueDate, r.totalTtcCents], ['2031-05-01', '2031-05-31', 30000]);
    assert.equal(r.client.name, 'Fleurs Imaginaires');
    assert.equal(r.client.email, 'f@fleurs.example');
    assert.deepEqual(r.items.map(i => [i.name, i.quantityMilli, i.unitCents]), [['Maintenance annuelle', 2000, 15000]]);
});

test('Suggestion de client insensible à la casse, aux accents et à la forme juridique', () => {
    const clients = [{ id: '1', name: 'Garage des Tilleuls SARL', email: 'a@b.example' }, { id: '2', name: 'Éléphant Bleu', email: '' }];
    assert.equal(matchClient({ name: 'GARAGE DES TILLEULS' }, clients).id, '1');
    assert.equal(matchClient({ name: 'elephant bleu' }, clients).id, '2');
    assert.equal(matchClient({ name: 'Inconnu' }, clients), null);
});
