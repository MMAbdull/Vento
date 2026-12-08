# Stage 2.1 Milestone 4 isolated verification

These scripts do not load dotenv, do not use MONGODB_URI, and are deliberately not
part of automatic npm test discovery. They are manual integration resources.

Before running, obtain owner approval for the local MongoDB process and synthetic
database writes. Never use Atlas or existing Vento databases. The URI guard accepts
only mongodb://127.0.0.1:37147/vento_m4_<lowercase-alphanumeric-or-underscore> with no
credentials, options, hostname aliases, remote hosts or fallback. A unique database
name per execution preserves earlier fixtures; there is no drop/delete cleanup.

PowerShell example, only with approved infrastructure:

    $env:VENTO_M4_TEST_URI='mongodb://127.0.0.1:37147/vento_m4_example_run'
    node server/integration/m4Run.cjs

The runner verifies actual MongoDB bind/port, server 8.0, disabled TTL, and disabled
automatic index setup before testing. Uses fake clocks for policy and actual local
MongoDB operations, multiple clients and separate application processes. Child
configuration/secrets travel by IPC, not command arguments or environment logs.
Passwords/signing secrets/IDs are generated in memory. Output records case names,
PASS/FAIL and error classes only. Data is retained. Real failure details must not be
dumped casually because driver/HTTP diagnostics may contain secrets.

The known publication-check/insert race is a reproduction check: PASS means the
limitation was demonstrated, not that publication and insertion are atomic.

m4Browser.cjs starts a temporary front-end at 127.0.0.1:38148 and API at :38149 using
only a guarded local database. It is not product UI. Use only with synthetic data.
Its advance-clock endpoint changes only the in-memory test clock. Stop the harness
after verification and preserve the local MongoDB data. Do not install certificates
or change browser security settings to test TLS without separate approval.

m4MongooseProbe.cjs checks the two dependency advisory payloads in a separate Node
process and isolated synthetic collection. Before the correction, 9.10.1 ignored
connection sanitization and wrote a harmless process-prototype property (archived
results in the first M4 package). The corrected probe now requires exactly 9.12.2 and
asserts both vulnerable behaviors are absent, allowing the expected CastError for
the sanitized operator query and rejection of the unsafe virtual path. It first
checks a legitimate query as a control. Never import this probe in application or
shared test runtime, and never run it in production. Library reproduction alone
does not prove remote exploitability through Vento's whitelist boundaries.

VENTO-033 additionally checks four internal-operator payloads (including nested
logical filters) and four hidden-field projection payloads, default hidden-field
exclusion and intentional server-controlled selection. Existing assertions remain.
Use a fresh `vento_m4_vento033_probe_<unique_suffix>` database with VENTO_M4_TEST_URI.
The probe verifies loopback binding, port 37147, disabled TTL and an empty database
before inserting any synthetic fixture. Do not reuse an earlier probe database.

No script installs infrastructure, starts mongod, enables TTL, creates custom indexes,
deletes records, or modifies application implementation. Standard MongoDB implicit
_id indexes arise with newly written synthetic collections. The external infrastructure
folder contains the approved mongod config, official checksum manifest and retained
database/log files. Those data files and raw logs must never go into a review ZIP.

## Stage 3 M5-03 protocol verification

m503DraftSave.cjs requires explicit VENTO_M503_TEST_URI matching only
mongodb://127.0.0.1:37147/vento_m4_m503_20261205_<hexsuffix>. It verifies the actual
loopback binding, port, disabled TTL and an empty database before any fixtures.
No dotenv/defaults, custom indexes, migrations, drops or cleanup. Use a new suffix
per run and obtain owner authorization; never use Atlas or normal app databases.

    $env:VENTO_M503_TEST_URI='mongodb://127.0.0.1:37147/vento_m4_m503_20261205_<fresh_hex>'
    node server/integration/m503DraftSave.cjs

The original 17 native MongoDB/HTTP checks cover immutable reservation, competing requests,
first-create uniqueness, delayed inserts/explicit continuation, lost responses,
acknowledgement repair, newer fields, Event/recovery fences, frozen publication,
RSVP, strict security and malformed state. --serve retains only the synthetic API
at 127.0.0.1:38153 (allowed origin 127.0.0.1:38154). Launch with interactive stdin
(tty=true) for manual controls; send stop to close and preserve all data. Stdin-only
JSON actions: hold-next-create with the synthetic eventId; release; or
drop-next-save-response with the synthetic working-copy id. No control HTTP route
is exposed. Never import this runner or its controls into application runtime.

Historical regressions: stage3Automated.cjs --m503 writes separate evidence under
external Stage3_Handoffs/M503_2026-12-05/<database>/ without overwriting older reports.
Use its existing guarded fresh VENTO_STAGE3_TEST_URI target, plus fresh targets for
the existing M5-02 runner and Mongoose probe. Report new/old native scenarios and
mocked unit/HTTP/browser evidence separately; do not double-count repeated runs.

## M5-06 recovery verification

M5-06 adds an 18th m503DraftSave.cjs check: near-limit legacy-sized UTF-8 manual
content remains valid through reservation/execution, while autosave's narrower
validation remains intact. The original guarded target naming rules remain.

stage3Automated.cjs --m506 writes evidence beneath external
Stage3_Handoffs/M506_2026-12-07/<database>/. Its --serve mode adds stdin-only
hold-next-create with a synthetic eventId; release unblocks that insert and any
held response. It is installed only after the native checks and never exposed
as an HTTP control route or imported by the application. Existing request
disconnect/delay and synthetic session-expiry controls remain isolated.

m506BrowserProbe.cjs is read-only. It requires explicit VENTO_STAGE3_TEST_URI
matching mongodb://127.0.0.1:37147/vento_m4_stage3_at_m506<approved_suffix>.
It verifies loopback/TTL settings, inspects only M506-marked synthetic progress,
checks owner/reserved identity and total browser Event count, and validates
the named synthetic declined RSVP has numeric zero guests. No dotenv, writes,
cleanup, customer target fallback or credentials. It does not replace browser
interaction or establish replica-set durability.

For a production-bundle browser check, build with process-local VITE_API_URL
explicitly set to the isolated API, then serve on the approved loopback client
port. Never allow a preview to fall back to the normal application's API.
Sanitize syntheticPassword out of retained browser-environment JSON on shutdown.

## M5-07 restoration verification

m502WorkingCopies.cjs now has 18 checks: the original 15 plus independently
authenticated-session restoration/discovery, exact activity-only BSON changes
with passive-read/throttle checks, and native activity-versus-preservation CAS.
Its existing explicitly guarded fresh M5-02 target namespace remains unchanged.
m503DraftSave.cjs retains 18 cases. stage3Automated.cjs --m507 retains the 16
historical cases and writes only to external M507_2026-12-07/<database>/ evidence.
Its --serve mode remains synthetic/loopback-only and stdin-controlled.

m506BrowserProbe.cjs --m507 is a read-only reuse of the existing probe. The flag
requires a vento_m4_stage3_at_m507<suffix> target, selects only M507-marked browser
content/RSVP fixtures, and also reports lastMeaningfulActivityAt. Without the flag
the original M506 guard/fixture selection remains. Never use either probe against
ventdb, Atlas or a default URI. Synthetic records are retained, not cleaned up.

Actual browser checks remain separate evidence: guest memory/login continuity,
acknowledged draft refresh and tab reopening, owner resume list, private/public
isolation, two-tab conflicts, stale route response, account denial, expiry and RTL.
An independent HTTP session and fresh JS store cover cross-session semantics;
neither simulates a physical second device or replica-set failover.

## M5-08 publication and session verification

stage3Automated.cjs --m508 retains its 16 native tests and writes evidence only
under external M508_2026-12-07/<fresh database>/. Existing --serve fault controls
support delayed restoration/autosave responses and lost committed Save responses
for actual browser checks. m506BrowserProbe.cjs --m508 uses the correspondingly
guarded vento_m4_stage3_at_m508<suffix> target and M508 synthetic fixture prefix.
Earlier M506/M507 flag behavior is retained. No runtime backend protocol changed.

Cross-tab notifications are checked separately with same-origin real browser tabs
and frontend channel doubles. Notifications do not replace native owner/CSRF/CAS
tests. Check logout/account switch, stale loads/writes, same-account conflicts,
all three dirty-publication actions, explicit updates, stable URL/RSVP, recovery
and measured Arabic/English responsive behavior. Only fresh synthetic local data;
retain records, stop own services and sanitize runtime metadata on completion.

## M5-09 final integration evidence

stage3Automated.cjs --m509 selects external M509_2026-12-07/<fresh database>/
without changing the historical 16 checks or the existing synthetic controls.
Run the separate guarded M5-02 and M5-03 runners as well (18 checks each).
m506BrowserProbe.cjs --m509 requires a vento_m4_stage3_at_m509<suffix> target.
It additionally reads only authentication/activity/expiry dates from synthetic
sessions, excluding session IDs and credentials, for passive-versus-edit evidence.
No probe writes, production fallback, migrations or cleanup are introduced.

Actual tab reopening is distinct from a browser-process restart or a physical
second device. Record unavailable checks as NOT EXECUTED. BroadcastChannel is
best effort; an already-dispatched authorized request may still commit after
logout. Neither limitation is removed by a successful synthetic browser check.
