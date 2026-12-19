'use strict';
/* Copy an old JSON database (data/db.json) into PostgreSQL.
   Usage:  DATABASE_URL=postgres://... node scripts/import-json.js [path/to/db.json]
   Safe to run more than once: rows that already exist are skipped, nothing is overwritten.
   Drivers keep their PINs (the scrypt hashes are copied as they are). */
const fs = require('fs'), path = require('path');
const { pool, tx, migrate } = require('../db');

const iso = v => (v ? new Date(v) : null);

async function main() {
  const file = process.argv[2] || path.join(__dirname, '..', 'data', 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  await migrate();
  const n = { drivers: 0, subscribers: 0, requests: 0, history: 0, skipped: 0 };

  await tx(async c => {
    for (const d of db.drivers || []) {
      const r = await c.query(
        'INSERT INTO drivers (id, nm, ph, active, salt, pin_hash, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING',
        [d.id, d.nm, d.ph, d.active !== false, d.salt, d.pinHash, iso(d.createdAt) || new Date(), iso(d.updatedAt)]);
      n.drivers += r.rowCount; n.skipped += 1 - r.rowCount;
    }

    for (const s of db.subscribers || []) {
      const pay = s.payment || {};
      const r = await c.query(
        `INSERT INTO subscribers (id, code, nm, ph, pl, vt, pack, days, amount, pay_method, pay_amount, pay_status, consent, status, created_at, activated_at, expires_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) ON CONFLICT DO NOTHING`,
        [s.id, s.code, s.nm, s.ph, s.pl, s.vt, s.pack, s.days, s.amount, pay.method, pay.amount ?? s.amount, pay.status || 'pending',
          s.consent || {}, s.status, iso(s.createdAt) || new Date(), iso(s.activatedAt), iso(s.expiresAt), iso(s.updatedAt)]);
      n.subscribers += r.rowCount; n.skipped += 1 - r.rowCount;
    }

    // Only link to drivers / subscribers that really exist, so foreign keys never fail
    const drivers = new Set((await c.query('SELECT id FROM drivers')).rows.map(x => x.id));
    const subs = new Set((await c.query('SELECT id FROM subscribers')).rows.map(x => x.id));
    let maxSeq = 0;
    for (const q of db.requests || []) {
      const m = /^R(\d+)$/.exec(q.ref || '');
      const seq = m ? Number(m[1]) : Number((await c.query("SELECT nextval('request_ref_seq') AS n")).rows[0].n);
      maxSeq = Math.max(maxSeq, seq);
      const p = q.payer || {}, pay = q.payment, loc = q.location;
      const r = await c.query(
        `INSERT INTO requests (id, seq, ref, status, eta_min, note, driver_id, fault, lang, lat, lng, acc, payer_type, subscriber_id, payer_code,
           payer_nm, payer_ph, payer_pl, payer_vt, payer_consent, pay_method, pay_amount, pay_status, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25) ON CONFLICT DO NOTHING`,
        [q.id, seq, q.ref || 'R' + String(seq).padStart(5, '0'), q.status, q.etaMin ?? null, q.note || '',
          drivers.has(q.driverId) ? q.driverId : null, q.fault, q.lang || 'fr',
          loc ? loc.lat : null, loc ? loc.lng : null, loc ? loc.acc ?? null : null,
          p.type === 'subscriber' ? 'subscriber' : 'guest', subs.has(p.subscriberId) ? p.subscriberId : null, p.code || null,
          p.nm, p.ph, p.pl, p.vt, p.consent || null,
          pay ? pay.method : null, pay ? pay.amount : null, pay ? pay.status : null,
          iso(q.createdAt) || new Date(), iso(q.updatedAt) || iso(q.createdAt) || new Date()]);
      if (!r.rowCount) { n.skipped++; continue; }
      n.requests++;
      for (const h of q.history || []) {
        await c.query('INSERT INTO request_history (request_id, status, at, by) VALUES ($1,$2,$3,$4)', [q.id, h.status, iso(h.at) || new Date(), h.by || null]);
        n.history++;
      }
    }

    // Next new request continues after the highest number already used
    const dbMax = Number((await c.query('SELECT coalesce(max(seq), 0) AS m FROM requests')).rows[0].m);
    const top = Math.max(dbMax, maxSeq, (db.counters && db.counters.request) || 0);
    await c.query("SELECT setval('request_ref_seq', $1, $2)", [Math.max(top, 1), top > 0]);
  });

  console.log(`[import] ${file}: ${n.drivers} drivers, ${n.subscribers} subscribers, ${n.requests} requests, ${n.history} history rows imported; ${n.skipped} already present`);
}

main().then(() => pool.end()).catch(e => { console.error('[import] failed, nothing was written:', e.message); pool.end(); process.exit(1); });
