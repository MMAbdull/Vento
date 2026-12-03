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
