// Read-only evidence from the explicitly approved synthetic browser target.
// No dotenv, customer database fallback, writes, cleanup or credentials.
const assert = require('node:assert/strict');
const { MongoClient } = require('mongodb');
const { approvedUri } = require('./m4Guard.cjs');
const uri = approvedUri(process.env.VENTO_STAGE3_TEST_URI);
const milestone = process.argv.includes('--m509') ? 'M509' : process.argv.includes('--m508') ? 'M508' : process.argv.includes('--m507') ? 'M507' : 'M506';
assert.match(uri, new RegExp(`^mongodb://127\\.0\\.0\\.1:37147/vento_m4_stage3_at_${milestone.toLowerCase()}[a-z0-9_]+$`));

async function main() {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 2000, promoteLongs: false });
  try {
    await client.connect();
    const db = client.db();
    const startup = await db.admin().command({ getCmdLineOpts: 1 });
    assert.equal(startup.parsed.net.bindIp, '127.0.0.1');
    assert.equal(startup.parsed.net.port, 37147);
    assert.equal((await db.admin().command({ getParameter: 1, ttlMonitorEnabled: 1 })).ttlMonitorEnabled, false);
    const copies = await db.collection('draft_recoveries').find({ 'fields.title': new RegExp('^' + milestone) }).toArray();
    const evidence = [];
    for (const copy of copies) {
      const event = await db.collection('events').findOne({ _id: copy.eventId });
      const count = await db.collection('events').countDocuments({ _id: copy.eventId });
      const declines = await db.collection('rsvps').find({ event: copy.eventId, guestName: milestone + ' synthetic decline' }).toArray();
      for (const decline of declines) {
        assert.equal(decline.status, 'not-attending');
        assert.equal(decline.guestCount, 0);
      }
      assert.ok(count <= 1);
      if (event) assert.equal(String(event.owner), String(copy.owner));
      evidence.push({ id: copy._id, eventId: String(copy.eventId), revision: String(copy.writeRevision),
        title: copy.fields.title, manualTitle: copy.manualBaseline?.fields.title ?? null,
        activityAt: copy.lastMeaningfulActivityAt?.toISOString() ?? null,
        pendingSave: copy.saveIntent?.state ?? null, receipt: copy.lastSave?.outcome ?? null,
        eventsAtReservedIdentity: count, eventTitle: event?.title ?? null,
        eventRevision: event ? String(event.writeRevision) : null,
        publishedTitle: event?.publishedSnapshot?.fields?.title ?? null, slug: event?.slug ?? null,
        rsvpCount: await db.collection('rsvps').countDocuments({ event: copy.eventId }), verifiedNumericDeclines: declines.length });
    }
    const browserEventCount = await db.collection('events').countDocuments({ title: new RegExp('^' + milestone) });
    assert.equal(browserEventCount, evidence.filter(item => item.eventTitle !== null).length,
      'A browser Event must use its original reserved identity; no detached duplicate is allowed');
    const sessionClocks = milestone === 'M509' ? await db.collection('vento_sessions').find(
      { 'vento.revokedAt': null }, { projection: { _id: 0, 'vento.authenticatedAt': 1,
        'vento.lastActivityAt': 1, 'vento.absoluteExpiresAt': 1, expires: 1 } },
    ).sort({ 'vento.authenticatedAt': 1 }).toArray() : undefined;
    console.log(JSON.stringify({ database: db.databaseName, browserEventCount, evidence,
      ...(sessionClocks ? { sessionClocks } : {}) }, null, 2));
  } finally { await client.close(); }
}
main().catch(error => { console.error(error.name, error.message); process.exitCode = 1; });
