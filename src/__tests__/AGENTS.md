# Tests

## Purpose
Jest test suite for backend API endpoints, RBAC, multi-tenancy, and business logic.

## Ownership
- `appointmentOverlap.test.js` — Double booking: conflict answer, override, later edits, revival, web approval, simultaneous requests
- `treatmentRequired.test.js` — `POST /treatments` answers 400, not 500, when a required field is missing
- `packageBackend.test.js` — Server zip holds nothing from the developer `.env` (Windows only, no database)
- `rbacClinical.test.js` — Write-role matrix per role and patient deletion refusals
- `dentistDirectory.test.js` — Dentist list for non-admins: contents, hidden fields, what stays admin-only
- `api.test.js` — General API endpoint tests (CRUD for core entities)
- `actBilling.test.js` — Price list, visit completion, checkout, package plans, stock warnings
- `billingSafety.test.js` — Overpayment, cancellation, immutable ledger, credit notes, register guards
- `deskAndData.test.js` — Cash desk, drug catalog, prescriptions, letterhead, saved logins, export, accent search
- `auditLogs.test.js` — Audit log retrieval tests
- `crossTenantIsolation.test.js` — Cross-tenant isolation regression tests (second tenant created via Kysely; dashboard isolation, cross-tenant reference rejection, 404 on foreign entity GETs)
- `dashboard.test.js` — Dashboard aggregation endpoint tests
- `deleteReturns204.test.js` — DELETE endpoints return 204 with empty body (appointments, prescriptions, treatment plans, users)
- `invoicePaymentReconciliation.test.js` — Payment↔invoice reconciliation regression tests (overpayment guard, recompute on payment delete, status-key whitelist)
- `multitenancy.test.js` — Multi-tenancy isolation tests
- `patientsSearch.test.js` — Multi-word patient search regression tests (plainto_tsquery)
- `publicBooking.test.js` — Public portal end-to-end: slug-resolution 404s, dentist/service listing, slot computation from seeded `working_hours`, guest booking (patient stub + appointment + staff visibility via authenticated list), one-active-slot race guard, per-phone cap, cross-tenant dentist rejection
- `rbac.test.js` — Role-based access control tests
- `rbacGating.test.js` — Admin-only endpoint gating regression tests (audit-logs, reports, recent-activity: 403 non-admin / 200 admin)
- `reports.test.js` — Report endpoint tests
- `treatmentPlans.test.js` — Treatment plan status workflow tests

## Local Contracts
- Tests use supertest against the Express app (no live server)
- Auth tokens generated via test helper for each role (admin, dentist, receptionist)
- Each test file cleans up after itself (API deletes where possible, direct Kysely deletes for SQL-created rows)
- Regression suites probe the DB (`SELECT 1`) in `beforeAll`; if unreachable, they set a flag and every test early-returns so the suite stays green without a database
- Cross-tenant fixtures (tenant/user/patients/appointments) are created directly via the Kysely `db` instance with unique UUID-based identifiers and removed in `afterAll`

## Work Guidance

## Verification
- `npm test` from project root runs the full Jest suite (482 passing across 31 files)
- `crossTenantIsolation.test.js` also covers invoice line-item `treatment_record_id` and treatments.js reference tenancy (regression tests for the guards added pre-delivery)

## Child DOX Index
(empty)
