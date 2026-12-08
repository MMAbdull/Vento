# Stage 3 M4 event workflow — 2026-11-26

## Private contract

Existing authenticated creation and owner GET remain. GET /api/events lists only the session owner's draft/published/unpublished invitations. Optional limit is 1–50 (default 20); cursor is an opaque bounded base64url createdAt/id pair. Pagination sorts createdAt then _id descending, projects summary fields and never accepts an owner parameter. Concurrent inserts/edits do not provide a transactionally frozen list.

PUT /api/events/:id accepts whitelisted editable fields and expectedContentTag. PUT /api/events/:id/publish accepts only expectedContentTag. Both preserve authentication, CSRF and owner filters. Missing precondition returns 428, malformed 400, stale/conditional mismatch 409; foreign/missing event 404. Invalid stored version/data returns a safe error requiring review. Unrecognized editable-body metadata cannot set ownership, status, slug or revision. Public invitation DTOs omit owner, revision and contentTag. Public RSVP requires neither authentication nor CSRF.

## Version protocol

New records receive signed BSON Int64 writeRevision = 0. The model uses a bounded BigInt schema property; native collection writes explicitly validate a full Mongoose candidate before writing canonicalized editable fields. Native reads/returned images use promoteLongs:false to retain BSON Long. No reliance on timestamps or __v for concurrency. A new create is validated, inserted and returned from the acknowledged inserted values; it has no pre-existing expected revision and no exactly-once retry guarantee.

Before save/publication, read the owner-scoped raw BSON record, verify the supplied server tag, and reject invalid/exhausted counters. conditionalFilter uses _id plus authenticated ObjectId owner and an AND guard for owner, eight editable fields, status, slug, createdAt, updatedAt and writeRevision. Missing fields match $exists:false. Present fields match BOTH aggregation $type and $eq against $literal server-read values. This distinguishes missing/null, dates at exact milliseconds, BSON long versus int/double, and strings under simple collation. No client-provided predicate is used.

The single native findOneAndUpdate uses that filter and:

```js
{ $set: { ...validatedChanges, updatedAt: serverNow },
  $inc: { writeRevision: Long.ONE } }
// returnDocument:'after', includeResultMetadata:false,
// promoteLongs:false, upsert:false, collation:{locale:'simple'}
```

Save changes contain only validated supplied content. Publication changes contain status:'published' and a generated slug only when a first draft publication needs one. Existing valid generated slugs remain unchanged. Already-published, valid matching requests are read-only no-ops, not another write; multiple no-ops may succeed. Invalid published URLs fail safely rather than being regenerated.

An absent legacy revision matches absence and $inc lazily establishes Long(1). No read repair/backfill occurs. Null, non-Long, unsigned, negative and exhausted Long counters fail closed for writes. Long.MAX_VALUE can be read but cannot advance. No bulk migration/index change is authorized.

Server-issued v2 tags contain event id, decimal revision (or missing), and SHA-256 over a fixed tuple of raw field names, types, presence and canonical values. Missing/null differ; Dates encode epoch milliseconds, ObjectIds hex, Longs decimal. Update/publication tags derive from the authoritative returned post-image, not request fields or a second GET. DTO defaults for absent language/theme do not alter raw guards/tags.

## Guarantees and limits

For participating writers, the expected revision and atomic increment admit at most one mutating winner from a shared expected state, including identical writes/frozen timestamps; managed ABA cannot restore an old revision. Exact guards additionally reject different current guarded content even if a non-participating writer failed to increment. Exact matching alone cannot detect an out-of-band ABA restoring all content AND the old counter. Old processes, external writes, rollback, delete/recreate, durability/write-concern changes and exactly-once creation are outside this guarantee. A returned post-image is that operation's state, not a claim that no subsequent write occurred before the response arrived.

Inventoried production writers: repository createEvent, updateOwnedEvent and publishOwnedEvent. All now participate. The existing integration harness's deliberate unpublish race uses conditionalWrite too; that harness was NOT run. No other event mutation entry point was found. Future writers must join the protocol.

Official references: [single-document conditional atomicity](https://www.mongodb.com/docs/manual/core/write-operations-atomicity/) and [Node compound operations/post-images](https://www.mongodb.com/docs/drivers/node/current/crud/compound-operations/). These document the intended database semantics; local deterministic collection-double tests do NOT establish actual MongoDB serialization/atomicity. VENTO-032 requires separately authorized isolated real-MongoDB verification before production reliance.


## Approved frozen publication feature — 2026-11-26

This section supersedes M4 same-record live-save semantics. Existing eight top-level content fields are the private manually saved draft. New records have contentModelVersion:2, publishedSnapshot:null and draftSavedAt. PublishedSnapshot contains only fields plus publishedAt and sourceWriteRevision. No binaries, publication collection or version history.

Manual save updates only private fields/draftSavedAt. Explicit PUT publication copies server-saved fields into the snapshot, advances revision and preserves slug. Already-published matching content is a read-only no-op; changed saved content can be explicitly published as updates. Publication does not change draftSavedAt or editable fields. Owner DTOs include publication metadata, not another editable published object. Owner listing internally reads content needed for comparison but returns only its bounded summary allowlist plus publication metadata.

Public slug lookup returns frozen fields plus existing event ID, slug and status. No private fields, owner, tags, revisions or private RSVP data. Public RSVP eligibility requires published status and a valid snapshot (or valid legacy representation); references remain the original event ID.

Legacy means BOTH representation marker and snapshot absent. Reads retain existing public content without writes. The first manual save of a legacy published record freezes its old raw content and applies private edits in the SAME conditional write. Unknown historical publication time/source revision remain null. Explicit publication establishes a new snapshot with the current confirmed publication time. New-format missing/null/invalid snapshots on published records never fall back to the private draft; unsupported representation fails safely before writes. A new private draft legitimately has a null snapshot. No bulk migration/conversion or read repair.

Tags are now v2, covering existing guards plus representation version, draftSavedAt and the entire snapshot including metadata. Nested BSON is hashed as exact BSON bytes in the fixed outer tuple, preserving raw order/types/presence; harmless reordering can conservatively invalidate a tag. Conditional predicates guard the entire server-read object with object type and literal equality, plus the Int64 revision. New representation marker 2 is written as BSON int. Existing v1-shaped tags conflict (409) and require refresh; malformed tags remain 400, missing 428. A returned update/publication tag is generated from its post-image. Participating writer and out-of-band/rollback limitations remain unchanged; real native Mongo verification is still VENTO-032, not established by collection doubles.

No autosave/account recovery record is introduced. Future recovery must be separate from manually confirmed draft and published snapshot. This code must not run alongside old same-record writers in any later rollout; rollout/testing is separately authorized, not performed here.


## MT-11 explicit revision fence — 2026-12-03

POST /api/events/:id/revision-fence is owner-authenticated and CSRF-protected. Its body accepts only expectedContentTag; no invitation fields, owner, revision, slug or publication settings. Missing tag=428, malformed/extra fields=400, stale/CAS mismatch=409, foreign/missing=404. Invalid BSON counters/exhaustion fail closed. Fence additionally reserves the final counter slot for a later manual Save: revisions at MAX_VALUE-1 or MAX_VALUE cannot be fenced. Missing legacy revision becomes BSON Long(1), without representation conversion or backfill.

Service validates the current owner DTO and full Mongoose candidate without persisting defaults. Repository uses the existing exact conditionalFilter and native collection.findOneAndUpdate with ONLY {$inc:{writeRevision:Long.ONE}}, promoteLongs:false, returnDocument:after, includeResultMetadata:false, upsert:false and simple collation. It never calls model update middleware. The shared conditional executor retains existing Save/Publish update objects unchanged; only the new fence omits $set and therefore preserves updatedAt, draftSavedAt, createdAt, __v, status, slug, owner and the entire published snapshot. Owner DTO/tag derive from returned post-image. No application retry loop.

When the fence wins, participating delayed Save/Publish mutations carrying the older expected version cannot pass their tag/predicate checks. When another mutation wins, fence conflicts and requires explicit recheck/review. Duplicate requests using the same tag admit one mutating winner, not repeated increments or synthetic idempotent success. Already-published no-op reads may still return older state but cannot mutate. A post-image is that operation's state, not a globally latest-state guarantee.

Frontend Check Saved Version remains read-only. For unchanged-revision uncertainty, Fence Pending Write opens explanatory confirmation; Confirm Recovery Fence sends the request. Response verification checks event, owner, exact expected revision increment (missing -> 1), tag shape/revision and all other observable owner DTO properties. The original uncertain receipt survives pending/error/lost-response fences. Successful fence does not adopt a baseline: Accept Verified Saved Baseline remains a separate explicit action and preserves editor fields. A later Save is manual. Cancel before confirmation writes nothing; closing after sending does not imply cancellation, clear uncertainty or reopen the review from a late response. Overlapping fences are blocked synchronously in the editor store.

No schema, index, dependency, autosave, browser credential/private-content storage or existing Save/Publish contract changes. Real MongoDB atomicity/serialization/durability and browser failure behavior remain pending on a separately authorized disposable database. These implementation tests use collection doubles and mocked HTTP/fetch only. Never validate against the user's existing ventdb or Atlas. Original participating-writer/rollback limits and lack of exactly-once first-create recovery remain.

## M5-03 durable Save intent — 2026-12-05

The owner-only recovery API now adds POST /api/draft-recovery/:id/save-intent, /save and /reconcile-save. This extends the separate M5-02 working-copy record; legacy Event Save/Publish/fence contracts and v2 tags remain unchanged. It is backend-only: current UI still uses legacy Save, with future coordinator integration separately approved.

Reservation accepts requestId (lowercase UUIDv4), eight complete fields, expectedContentTag (working copy) and expectedEventTag (null for never-saved). Reuse Event schema validation; persist current submitted editing fields plus immutable canonical intent before Event persistence. The intent binds original working version, owner-scoped reserved/existing Event, server baseline, canonical hash and request identity. Pending payload cannot be replaced; metadata progresses reserved -> attempted under recovery CAS. A single lastSave acknowledgement receipt is optional, not unbounded history. Old records without it retain byte-compatible dr1 tags. Meaningful activity stays untouched.

Save accepts only intentId, expectedContentTag and optional continueFirstCreate boolean. Initial execution claims attempted state before calling the existing Event operation. New invitations insert only the server-reserved ID; no arbitrary Event upsert. Duplicate-key results require exact owner/identity reads; never turn old creates into updates. Attempted existing updates are not replayed. A missing first Event cannot cancel a delayed insert: only explicit continueFirstCreate:true may repeat the same immutable insert/identity. Different stored content conflicts. No exactly-once delivery claim.

Reconcile accepts intentId, expectedContentTag, optional resolution inspect/fence/accept-current and expectedEventTag for explicit baseline acceptance. Inspect may repair acknowledgement after verified equivalent content and an advanced existing-Event revision, without rewriting content. Fence explicitly reuses one guarded Event revision fence for unchanged attempted update uncertainty. Accept-current needs the exact reviewed tag and a revision barrier before superseding an attempted update; first-create absence cannot be accepted away. With no pending intent, intentId:null permits explicit adoption of an owner-verified Event baseline after a legacy route changed it. Editable fields remain untouched by acknowledgement/adoption. A separate new Save is required for newer edits.

Responses: HTTP 200 success envelope contains data.state, data.recovery and data.event; clients must inspect state (reserved/attempted/saved/uncertain/conflict/superseded/baseline-accepted), not infer persistence from HTTP 200 alone. Completed matching repeats may return a receipt against the original now-stale tag without writing. Current tags are required for new attempts/changes. Existing sanitized validation/security/CAS errors and 32KiB limit apply. See external STAGE_3_M5_03_HANDOFF_2026-12-05.md for full contracts/evidence.

No transaction spans Event and recovery records. Content equivalence after a revision barrier does not prove which request wrote it. Returned baselines are confirmed observed states, not a globally latest guarantee. Snapshot, slug and RSVP remain unchanged by private Save. Native MongoDB evidence: new protocol 17/17, M5-02 15/15, historical Stage 3 16/16 plus security probe on fresh loopback-only synthetic databases. No production migration, custom index, cleanup or deployment. M5-04 not begun.

## M5-06 customer Save and bounded recovery — 2026-12-07

The customer editor now uses the existing durable Save protocol. Background
recovery performs bounded owner reads/metadata acknowledgement or the correct
domain's conditional revision barrier; it never creates or updates Event content.
An active explicit Save can finish its previously reserved immutable operation
at the same Event ID and then save its newer captured fields. Matching authoritative
receipts are required before reporting Save success. Newer editable fields remain
untouched. Different server content requires explicit review; repeated races or
unavailable verification remain unknown without a content retry loop.

Manual fields use an exact eight-string whitelist and 32 KiB UTF-8 JSON field
budget, followed by actual Event/Mongoose canonicalization/validation. Manual
intent/baseline integrity is separate from incomplete autosave validation.
Only canonical POST /api/draft-recovery/:id/save-intent has a 36 KiB request
envelope allowance for bounded protocol metadata. Other requests retain 32 KiB;
autosave PUT retains its 2,000/2,000/10,000 field limits and supported date/time/theme
rules. Legacy-sized complete Event fields can initialize recovery; reservation
does not replace bounded progress with an oversized manual payload, and metadata
acknowledgement never rewrites progress to match the manual baseline.

No Event Save/Publish endpoint, ownership/CSRF rule, BSON revision schema,
publication snapshot, slug or RSVP association changed. The frontend retains
one editor state owner and one write coordinator. No browser draft storage,
cross-session restoration, transaction, new index, migration or cleanup was added.
Final evidence and limitations are in the external M5-06 handoff. Owner acceptance
is pending; M5-07 is not authorized by this receipt.

## M5-07 authenticated restoration and foreground activity — 2026-12-07

The approved M5-07 implementation supersedes the preceding restoration deferral.
Owner-only recovery DTOs and summary pages now carry ownerId for client session
binding. Summary entries expose manuallySaved and hasProgress booleans; full
fields, baseline, intent, tags and activity metadata remain absent from listings.
Saved Events retain /edit/:id; acknowledged never-saved progress uses an opaque
/draft/:draftId locator and the Unfinished invitations section of My Invitations.
Compatible progress restores without content writes or confirmation. Divergent
content requires a review choice. Existing durable-intent inspection may acknowledge
an already completed Save, but restoration never executes an Event Save/Publish.
Manual Event baseline and editable working fields remain separate.

POST /api/draft-recovery/:id/activity accepts only expectedContentTag. It uses
existing owner authentication, CSRF, strict validation and exact BSON CAS. A
server-clock signal updates only lastMeaningfulActivityAt and increments the
signed Int64 writeRevision. No Mongoose timestamp middleware, Event, snapshot,
slug, intent or updatedAt modification. A current-tag signal inside 60 seconds
returns the unchanged authoritative DTO; stale tags conflict. A pending Save
intent rejects activity. Invalid/exhausted revisions fail closed. Existing null
activity records remain valid; no migration or backfill.

The client signals the existing /api/auth/activity endpoint only on changed,
foreground editor fields, throttled to one request/minute. Recovery activity uses
the same write coordinator, after those fields are acknowledged and only within
five seconds of a real edit. It is best-effort metadata, not a retention policy or
keystroke history. Slow/offline/hidden/conflicted progress can omit a signal.
Mount, restore, autosave acknowledgement, idle time and visibility changes alone
never count as activity. No heartbeat, global activity listener or M6 cleanup.
The backend can authenticate a signal; it cannot prove physical human input.

Logout/expiry/account changes clear private client fields and operation ledgers;
old physical requests retain exclusion until settlement/deadline, with obsolete
responses unable to adopt. Server records remain. Broader immediate cross-tab
session broadcasting is still deferred; inactive tabs learn session changes via
their next authentication/protected operation. Only acknowledged server content
is recoverable after reload; no private browser storage or guest recovery.

## M5-08 same-origin session notifications — 2026-12-07

The frontend now uses a provider-lifetime BroadcastChannel named vento-session-v1
to invalidate peer authentication at the beginning and settlement of explicit
login/register/logout. Its messages contain only {version:1,phase:'changing'} or
{version:1,phase:'changed'}. A peer immediately revokes authenticated status,
invalidates CSRF/stale auth work and hides private UI. Its existing store retains
fields only while hidden, with writes blocked. Authoritative same-account /me
restores continuity; logout/expiry/different owner clears fields/ledgers through
the existing provider. Queued writes cancel. A settled notification triggers
one authoritative /me check, never an activity renewal or content mutation.
Crossed local auth work is rejected as stale and followed by cookie verification.
Detected session loss also notifies peers, without echoing verification failures.

No account IDs, credentials, private content, tags or tokens are broadcast or
stored. Hints never grant authentication. No polling, heartbeat, storage fallback,
visibility listener or concurrent-content merge. Same-account edits send no
notification and keep existing CAS/recovery rules. Provider cleanup closes the
channel, including Strict Mode replay. Missing/blocked BroadcastChannel leaves
existing server checks intact but cannot provide immediate peer invalidation;
suspended tabs depend on browser delivery/resumption. Already dispatched writes
can still commit under server authorization; invalidation is not cancellation.

Frozen publication, Save, autosave, recovery and restoration implementations are
unchanged. M5-08 adds connected regression/browser verification, not a new
publication model. Physical second-device testing remains owner-deferred M5-09.
