// Lecture d'une facture PDF produite ailleurs (Abby, à la main, ou par le studio).
// Heuristiques : tout champ peut manquer et doit rester vérifiable par l'utilisateur.
import { extractText, getDocumentProxy } from 'unpdf';
import { lineTotal, ratio } from '../shared/money.js';
import { date as isoDate } from '../shared/contracts.js';

const MAX_PAGES = 10, MAX_TEXT = 60_000, RAW_LIMIT = 4000;
const NUM = String.raw`\d{1,3}(?:[ .]\d{3})+(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?`;
const CUR = String.raw`(?:€|EUR\b|euros?\b)`;
// Un montant est suivi d'une devise, ou porte au moins deux décimales.
const AMOUNT = String.raw`((?:${NUM})(?=\s*${CUR})|(?:\d{1,3}(?:[ .]\d{3})+|\d+)[.,]\d{2}(?!\d))`;
const DATE = String.raw`(\d{4}-\d{2}-\d{2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{4}|\d{1,2}(?:er)?\s+(?:janvier|février|mars|avril|mai|juin|juillet|août|septembre|octobre|novembre|décembre)\s+\d{4})`;
const MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const RECIPIENT = /^(?:destinataire|client|factur[ée]e?\s+[àa]|adress[ée]e?\s+[àa])\s*:?$/i;
const BLOCK_END = /^(?:date|#|désignation|description|facture|objet|référence|prestations?|émetteur|conditions|total)\b/i;

const clean = (s) => String(s ?? '').normalize('NFC').replace(/[\u00a0\u202f\u2009]/g, ' ').replace(/’/g, "'").replace(/[\x00-\x09\x0b-\x1f]/g, ' ').replace(/ {2,}/g, ' ');

export function parseAmount(value) {
    let s = String(value).replace(/[^\d.,]/g, '');
    if (/^\d{1,3}(?:\.\d{3})+(?:,\d+)?$/.test(s)) s = s.replaceAll('.', '');
    else if (s.lastIndexOf('.') > s.lastIndexOf(',')) s = s.replaceAll(',', '');
    else s = s.replaceAll('.', '');
    const n = Math.round(Number(s.replace(',', '.')) * 100);
    return s && Number.isSafeInteger(n) && n <= 100_000_000 ? n : undefined;
}

export function parseDate(value) {
    const s = String(value).trim().toLowerCase();
    let m, out;
    if ((m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/))) out = s;
    else if ((m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/))) out = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    else if ((m = s.match(/^(\d{1,2})(?:er)?\s+(\S+)\s+(\d{4})$/)) && MONTHS.includes(m[2])) out = `${m[3]}-${String(MONTHS.indexOf(m[2]) + 1).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    return out && isoDate.safeParse(out).success ? out : undefined;
}

function firstMatch(text, patterns) {
    for (const p of patterns) { const m = text.match(p); if (m) return m[1]; }
}
function lastAmount(text, label) {
    const found = [...text.matchAll(new RegExp(`(?:${label})[ \\t]*:?\\s*${AMOUNT}`, 'gim'))].at(-1);
    return found ? parseAmount(found[1]) : undefined;
}

function findReference(text) {
    const ref = String.raw`((?=[A-Z_./-]{0,30}\d)[A-Z0-9][A-Z0-9_./-]{0,58}[A-Z0-9])`;
    return firstMatch(text, [
        new RegExp(String.raw`facture[ \t]*(?:n[ \t]*[°ºo]\.?|num[ée]ro|#)[ \t]*:?\s*${ref}`, 'i'),
        new RegExp(String.raw`facture[ \t]*/[ \t]*${ref}`, 'i'),
        new RegExp(String.raw`^[ \t]*n[ \t]*[°º]\.?[ \t]*:?[ \t]*${ref}`, 'im'),
        new RegExp(String.raw`(?:num[ée]ro|référence)(?: de)?(?: la)? facture[ \t]*:?\s*${ref}`, 'i'),
        new RegExp(String.raw`^[ \t]*facture[ \t]*:?[ \t]+${ref}[ \t]*$`, 'im'),
    ]);
}

function findDates(text) {
    const pick = (labels) => parseDate(firstMatch(text, [new RegExp(`(?:${labels})[ \\t]*:?\\s*${DATE}`, 'i')]) ?? '');
    let issuedDate = pick(String.raw`date d'émission|date de (?:la )?facture|date de facturation|émise? le|^[ \t]*date(?= *:| +\d)`)
        ?? parseDate(firstMatch(text, [new RegExp(`^[ \\t]*date[ \\t]*:?\\s*${DATE}`, 'im')]) ?? '');
    const dueDate = pick(String.raw`date d'exigibilité(?: du paiement)?|date d'échéance|échéance|à (?:régler|payer) (?:avant|au plus tard) le|date limite de (?:paiement|règlement)`);
    if (!issuedDate) {
        const all = [...new Set([...text.matchAll(new RegExp(DATE, 'gi'))].map(m => parseDate(m[1])).filter(d => d && d !== dueDate))];
        if (all.length === 1) issuedDate = all[0];
    }
    return { issuedDate, dueDate };
}

// Bloc destinataire à partir des positions : insensible à la mise en page en colonnes.
export function recipientFromItems(items) {
    const header = items.find(i => RECIPIENT.test(clean(i.str).trim()));
    if (!header) return [];
    const right = items.filter(i => Math.abs(i.y - header.y) <= 3 && i.x > header.x + 40).map(i => i.x);
    const limit = right.length ? Math.min(...right) - 4 : header.x + 230;
    const column = items.filter(i => i.str.trim() && i.y < header.y - 3 && i.x >= header.x - 12 && i.x < limit).sort((a, b) => b.y - a.y || a.x - b.x);
    const lines = [];
    let previous = header.y, current;
    for (const item of column) {
        if (current && Math.abs(current.y - item.y) <= 2) { current.text += ' ' + item.str; continue; }
        if (previous - item.y > 32 || lines.length >= 8) break;
        current = { y: item.y, text: item.str };
        previous = item.y;
        lines.push(current);
    }
    return lines.map(l => clean(l.text).trim());
}

function recipientFromText(lines) {
    let start = lines.findIndex(l => RECIPIENT.test(l));
    if (start >= 0) start++;
    else {
        // Deux colonnes sur la même ligne (« ÉMETTEUR CLIENT ») : le client suit le SIRET de l'émetteur.
        const both = lines.findIndex(l => /^émetteur\s+(?:client|destinataire)$/i.test(l));
        if (both < 0) return [];
        const siret = lines.findIndex((l, i) => i > both && /^(?:n° )?siret\b/i.test(l));
        if (siret < 0) return [];
        start = siret + 1;
    }
    const block = [];
    for (const line of lines.slice(start, start + 8)) { if (BLOCK_END.test(line)) break; block.push(line); }
    return block;
}

function readClient(block) {
    if (!block.length) return undefined;
    const client = { name: block[0].slice(0, 200) }, address = [], contact = [];
    for (const line of block.slice(1)) {
        const email = line.match(/[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,5}/)?.[0];
        const siret = line.match(/siret\D{0,4}(\d[\d ]{12,18}\d)/i)?.[1].replaceAll(' ', '');
        if (email) client.email = email;
        else if (siret) { if (siret.length === 14) client.siret = siret; }
        else if (/^(?:tél\.?\s*:?\s*)?\+?[\d .()-]{9,20}$/i.test(line)) client.phone = line.replace(/^tél\.?\s*:?\s*/i, '');
        else if (/^(?:n° )?tva\b/i.test(line)) continue;
        else if (/\d/.test(line) || address.length) address.push(line);
        else contact.push(line);
    }
    if (address.length) client.address = address.join('\n').slice(0, 1000);
    if (contact.length) client.contact = contact[0].slice(0, 200);
    return client;
}

const line = (name, description, quantityMilli, unitCents, extra = {}) => ({ name: (name || 'Prestation').slice(0, 200), description: description.slice(0, 2000), quantityMilli, unitCents, discountBps: 0, ...extra });
const quantity = (s) => { const q = Math.round(Number(s.replace(',', '.')) * 1000); return q >= 1 && q <= 1_000_000 ? q : undefined; };

function readLines(lines) {
    const items = [];
    // Format du studio : « Désignation 442,20 EUR » / description / « 45.4 x 9,74 EUR | TVA 0% ».
    const studio = new RegExp(`^(\\d+(?:[.,]\\d+)?) x (${NUM}) ?(?:€|EUR)(?: \\| Remise (\\d+(?:\\.\\d+)?)%)? \\| TVA (\\d+(?:\\.\\d+)?)%(.*)$`);
    const studioTitle = new RegExp(`^(.+?) (${NUM}) ?(?:€|EUR)$`);
    let floor = 0;
    lines.forEach((l, index) => {
        const m = l.match(studio);
        if (!m) return;
        let at = index - 1;
        while (at >= floor && at >= index - 8 && !studioTitle.test(lines[at])) at--;
        const title = at >= floor ? lines[at]?.match(studioTitle) : null;
        floor = index + 1;
        if (!title || /\/(?:mois|an)/.test(m[5]) || /\(option non retenue\)/i.test(title[1])) return;
        const q = quantity(m[1]), unit = parseAmount(m[2]);
        if (q && unit !== undefined) items.push({ item: line(title[1], lines.slice(at + 1, index).join('\n'), q, unit, { discountBps: Math.round(Number(m[3] || 0) * 100), vatBps: Math.round(Number(m[4]) * 100) }) });
    });
    if (items.length) return items.map(i => i.item);
    // Tableau (Abby et similaires) : « [désignation] [unité] quantité prix € [TVA %] montant € ».
    const row = new RegExp(`^(?:(.*?) )??(\\d+(?:[.,]\\d+)?) (?:x )?(${NUM}) ?(?:€|EUR) (?:(\\d+(?:[.,]\\d+)?) ?% )?(${NUM}) ?(?:€|EUR)$`);
    let buffer = [], inTable = false;
    for (const l of lines) {
        if (/désignation|description/i.test(l) && /montant|total|prix/i.test(l)) { inTable = true; buffer = []; continue; }
        const m = l.length < 400 && l.match(row);
        if (!m) {
            if (/^(?:sous[- ]total|total|conditions|net à payer|tva\b)/i.test(l)) { inTable = false; buffer = []; }
            else buffer.push(l);
            continue;
        }
        const q = quantity(m[2]), unit = parseAmount(m[3]), total = parseAmount(m[5]);
        const before = (m[1] ?? '').replace(/(?:^| )(?:unités?|u|heures?|h|jours?|j|forfait|mois)$/i, '').trim();
        const words = (inTable ? buffer : buffer.slice(-1)).concat(before || []);
        // Retire le numéro de ligne (« 1 … ») et recolle une référence purement numérique à sa désignation.
        if (words[0]) words[0] = words[0].replace(new RegExp(`^${items.length + 1}(?: |$)`), '');
        const named = words.filter(Boolean);
        if (named.length > 1 && /^\d+$/.test(named[0])) named.splice(0, 2, `${named[0]} ${named[1]}`);
        buffer = [];
        if (!q || unit === undefined || total === undefined) continue;
        const item = line(named[0], named.slice(1).join('\n'), q, unit, m[4] ? { vatBps: Math.round(Number(m[4].replace(',', '.')) * 100) } : {});
        const gross = ratio(unit, q, 1000);
        // Une remise de ligne non lisible se déduit du montant imprimé.
        if (total < gross) item.discountBps = ratio(gross - total, 10000, gross);
        items.push({ item, total });
    }
    return items.every(i => Math.abs(lineTotal({ ...i.item, vatBps: 0 }).net - i.total) <= 1) ? items.map(i => i.item) : [];
}

export function parseInvoiceText(input, { recipient } = {}) {
    const text = clean(input).slice(0, MAX_TEXT);
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
    const reference = findReference(text);
    const { issuedDate, dueDate } = findDates(text);
    const client = readClient(recipient?.length ? recipient : recipientFromText(lines));
    const vatExempt = /tva\s+non\s+applicable|293\s*b\b|franchise en base/i.test(text);
    let totalTtcCents = lastAmount(text, String.raw`total(?: général)? t\.?t\.?c\.?|net à (?:payer|régler)|montant(?: total)? t\.?t\.?c\.?|total à (?:payer|régler)`)
        ?? lastAmount(text, String.raw`^total`);
    let totalHtCents = lastAmount(text, String.raw`(?<!sous[- ])total(?: net)? h\.?t\.?|montant total h\.?t\.?`);
    let vatCents = vatExempt ? 0 : lastAmount(text, String.raw`total (?:de la )?t\.?v\.?a\.?|^tva(?: ?\(?\d+(?:[.,]\d+)? ?%\)?)?|montant(?: de la)? tva`);
    if (totalHtCents === undefined && totalTtcCents !== undefined && vatCents !== undefined && vatCents <= totalTtcCents) totalHtCents = totalTtcCents - vatCents;
    if (totalHtCents === undefined) totalHtCents = lastAmount(text, String.raw`sous[- ]total h\.?t\.?`);
    if (vatCents === undefined && totalTtcCents !== undefined && totalHtCents !== undefined && totalTtcCents >= totalHtCents) vatCents = totalTtcCents - totalHtCents;
    if (totalTtcCents === undefined && totalHtCents !== undefined && vatCents !== undefined) totalTtcCents = totalHtCents + vatCents;

    const vatBps = totalHtCents && vatCents ? Math.min(10000, ratio(vatCents, 10000, totalHtCents)) : 0;
    const complete = (i) => ({ ...i, vatBps: vatExempt ? 0 : i.vatBps ?? vatBps, category: 'Sur mesure', section: 'Prestations', frequency: 'once', optional: false, selected: true });
    let items = [], singleLine = false;
    try {
        items = readLines(lines).slice(0, 100).map(complete);
        const sum = items.reduce((n, i) => n + lineTotal(i).net, 0);
        if (totalHtCents !== undefined && (!items.length || Math.abs(sum - totalHtCents) > 1)) {
            items = [complete(line(items[0]?.name, '', 1000, totalHtCents, { vatBps }))];
            singleLine = true;
        }
        else if (totalHtCents === undefined && items.length) totalHtCents = sum;
    }
    catch { items = []; }

    const warnings = [];
    if (!text.trim()) warnings.push('Aucun texte lisible dans ce PDF (scan ou image) : saisissez les champs à la main.');
    if (/\bsp[ée]cimen\b/i.test(text)) warnings.push('Ce PDF porte la mention « SPECIMEN » (document de test) : vérifiez qu’il s’agit bien d’une facture à comptabiliser.');
    if (/\bavoir\b\s*(?:n[°o]|\/)/i.test(text)) warnings.push('Ce document ressemble à un avoir, qui n’est pas pris en charge.');
    if (/\bbrouillon\b/i.test(text)) warnings.push('Ce PDF porte la mention « BROUILLON ».');
    if (singleLine) warnings.push('Le détail des lignes n’a pas été lu avec certitude : une seule ligne reprend le total HT.');
    const missing = Object.entries({ reference, client: client?.name, issuedDate, dueDate, total: totalTtcCents ?? totalHtCents }).filter(([, v]) => v === undefined).map(([k]) => k);
    return { reference, issuedDate, dueDate, client, title: items[0]?.name, items, totalHtCents, vatCents, totalTtcCents, vatExempt, warnings, missing, rawText: text.slice(0, RAW_LIMIT) };
}

// Ne lève jamais : un PDF illisible donne un formulaire vide avec un avertissement.
export async function parseInvoicePdf(buffer) {
    try {
        // Copie : pdf.js détache le tampon qu'on lui confie.
        const pdf = await getDocumentProxy(new Uint8Array(buffer), { isEvalSupported: false });
        try {
            if (pdf.numPages > MAX_PAGES) throw new Error('Trop de pages');
            const { text } = await extractText(pdf, { mergePages: false });
            const content = await (await pdf.getPage(1)).getTextContent();
            const items = content.items.filter(i => i.str?.trim()).map(i => ({ str: i.str, x: i.transform[4], y: i.transform[5] }));
            return parseInvoiceText(text.join('\n'), { recipient: recipientFromItems(items) });
        }
        finally { await pdf.destroy?.(); }
    }
    catch {
        const empty = parseInvoiceText('');
        return { ...empty, warnings: ['Ce PDF n’a pas pu être lu : saisissez les champs à la main.'] };
    }
}

const LEGAL_FORMS = new Set(['sarl', 'sas', 'sasu', 'eurl', 'ei', 'eirl', 'sa', 'sci', 'snc']);
export const normalizeName = (s) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w && !LEGAL_FORMS.has(w)).join(' ');

// Suggestion seulement : email identique, puis nom identique, puis nom contenu (sans ambiguïté).
export function matchClient(client, clients) {
    if (!client) return null;
    const email = client.email?.toLowerCase(), name = normalizeName(client.name);
    const byEmail = email && clients.find(c => c.email?.toLowerCase() === email);
    if (byEmail) return byEmail;
    if (!name) return null;
    const exact = clients.find(c => normalizeName(c.name) === name);
    if (exact) return exact;
    const near = clients.filter(c => { const other = normalizeName(c.name); return Math.min(other.length, name.length) >= 4 && (` ${other} `.includes(` ${name} `) || ` ${name} `.includes(` ${other} `)); });
    return near.length === 1 ? near[0] : null;
}
