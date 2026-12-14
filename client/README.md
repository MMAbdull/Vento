# React + Vite

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the ESLint configuration

If you are developing a production application, we recommend using TypeScript with type-aware lint rules enabled. Check out the [TS template](https://github.com/vitejs/vite/tree/main/packages/create-vite/template-react-ts) for information on how to integrate TypeScript and [`typescript-eslint`](https://typescript-eslint.io) in your project.

## Vento editor and authentication (Stage 3 M3)

App.jsx composes routes and providers. EditorProvider/useEditor owns one editable workspace. The editor feature separates its controlled form, guest storage, save coordination and auth/session integration. Pure InvitationPreview renders incomplete content without authentication, save/publish calls or RSVP requests. OwnerActions and the private management route remain separate; public invitations retain their public RSVP form.

While editing, ordinary login/signup navigation opens a dismissible modal over the same design. Dedicated /login and /signup routes remain available directly (and through modified link clicks). Both reuse the M1 auth provider and M2 form. Successful auth preserves the exact draft; saving/publishing requires a new explicit click. No mutation is replayed automatically.

Guest recovery uses sessionStorage key vento.guest-draft.v1 with {version:1, fields}. Only eventType, title, date, time, venue, message, language and theme are stored. No account/event IDs, saved-event payloads, RSVP data or authentication credentials are stored. Restoration validates types, enums, calendar date/time, bounded lengths and version; storage is a recovery copy, not a second editable authority. Editing remains available when storage is corrupt/blocked/full. Read-only initialization does not write or delete records, including Strict Mode replay; recovery is not reloaded over an active workspace.

Only a confirmed successful first save changes the workspace to account-owned and attempts removal of guest recovery. Newer edits made during the request remain in memory and show an unsaved-changes notice. Private edits are never written to guest storage. An ambiguous save may have created an invitation; no automatic retry occurs. If removal is denied, the old guest copy can remain: the UI warns and VENTO-027 tracks this limitation. Account autosave is not implemented; private unsaved fields are lost on a full refresh.

Successful logout clears account-bound editor state and private views; guest-origin unsaved fields remain. Expiry/failed logout hides private editor fields; the same account can resume them in memory and another account cannot view them. No session activity heartbeat or cross-tab synchronization was added.

Run npm test, npm run build and npm run lint from client. Tests use jsdom/mocked fetch; they do not prove browser cookie persistence, physical keyboard/AT, native inert, TLS or SameSite behavior. Handoffs/review archives remain in ../../Vento-Codex/handoffs/Stage3_Handoffs/. No dependency security fixes were installed in M3.

## Stage 3 M4 owner workflow

EditorProvider remains the single editable authority. An immutable last-confirmed saved snapshot is separate from current fields; all eight actual values determine unsaved differences. Publishing verifies the saved server tag, shows an ordinary confirmation for unchanged fields, or exactly Save Changes / Publish Last Saved Version / Cancel for differences. Save only saves; publishing last saved verifies again and requires final confirmation. Authentication never replays either action. Saving modified published invitations requires an explicit live-update warning; there is no frozen published snapshot.

My Invitations provides owner-only cursor pagination, explicit reopening and workspace replacement confirmation. Private management shows server content/RSVPs; editing returns to the shared editor. Manual ambiguous-create recovery requires selecting and confirming an owner-verified record; no title matching or blind retry. Known-event pending/uncertain operation receipts survive route/workspace/account changes in RAM. An unchanged GET cannot resolve a timed-out write; accepting a strictly advanced server revision can fence the old expected revision. Full reload loses these receipts. Exactly-once create and broader cross-tab coordination remain unresolved.

Save/publication use server-issued expectedContentTag; conflict or expiry never causes mutation replay. Server writeRevision advances on every participating update, including identical values. Generated slugs remain stable. Public decline submissions send numeric zero and stay account/CSRF-free. No saved content, IDs, tags, private RSVP data or credentials are stored in browser storage. A manual guest-cleanup retry removes only the exact original record retained in memory, never an unrelated replacement; denied access/reload provenance remain limitations.

M4 local checks: 138 frontend tests, 81 backend tests, client lint/build and git diff --check pass. Backend concurrency evidence uses a deterministic BSON-aware collection double, not MongoDB. See server/config/EVENT_WORKFLOW.md and VENTO-032. No new dependencies, real database writes, background renewal or M5 work.


## Private saved draft and frozen publication — 2026-11-26

This approved feature supersedes the earlier M4 live-save warning and same-record guest rendering. Save updates only the private draft; guests see only the last explicitly published snapshot. Publish Updates remains available on published invitations. Dirty editor comparisons retain exactly Save Changes / Publish Last Saved Version / Cancel, and clean publishing still requires confirmation. Publication never saves current edits or replays after authentication. The private-saved notice explains when guests still see an older version. Existing slugs/RSVP IDs remain stable; copied/view links use the published event type.

EditorProvider still owns the only editable state. Confirmed saved snapshots retain private fields and read-only publication metadata. New v2 tags require a fresh server read; M4 v1 tags are incompatible. No second editable public state or private browser persistence. Guest recovery and in-flight edit/auth protection remain.

Local verification: frontend 142/142 and backend 97/97, lint/build/diff check pass. Real MongoDB/browser/AT/TLS testing remains separate; see the feature handoff under Stage3_Handoffs. No autosave, dependencies or testing branch created.
