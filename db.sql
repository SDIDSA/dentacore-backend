-- ============================================================================
-- ALGERIAN DENTAL MANAGEMENT SYSTEM (DMS) - MULTI-TENANT SAAS
-- Database: PostgreSQL 14+
-- Architecture: Single Database, Shared Schema, Discriminator Column
-- Currency: DZD (Algerian Dinar)
-- Localization: Translation Key Strategy
-- ============================================================================

-- Extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ============================================================================
-- 1. TENANTS (Multi-Tenant Core)
-- ============================================================================

CREATE TABLE IF NOT EXISTS tenants (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name VARCHAR(255) NOT NULL,
    subdomain VARCHAR(100) NOT NULL UNIQUE,
    logo_url TEXT,
    primary_color VARCHAR(7), -- Hex color code
    subscription_status VARCHAR(50) NOT NULL DEFAULT 'tenant.status.trial',
    subscription_plan VARCHAR(50),
    subscription_started_at TIMESTAMPTZ,
    subscription_ends_at TIMESTAMPTZ,
    settings JSONB DEFAULT '{}'::jsonb,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    
    CONSTRAINT chk_subdomain_format CHECK (subdomain ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'),
    CONSTRAINT chk_subscription_status CHECK (subscription_status IN (
        'tenant.status.trial',
        'tenant.status.active',
        'tenant.status.suspended',
        'tenant.status.cancelled',
        'tenant.status.expired'
    )),
    CONSTRAINT chk_primary_color CHECK (primary_color ~ '^#[0-9A-Fa-f]{6}$' OR primary_color IS NULL)
);

COMMENT ON TABLE tenants IS 'Dental clinic tenants - each represents an independent practice';
COMMENT ON COLUMN tenants.subdomain IS 'Unique subdomain for clinic access (e.g., clinic.dms.dz)';

COMMENT ON COLUMN tenants.settings IS 'JSONB for branding, features, and custom configurations';

CREATE INDEX IF NOT EXISTS idx_tenants_subdomain ON tenants(subdomain);
CREATE INDEX IF NOT EXISTS idx_tenants_status ON tenants(subscription_status);
CREATE INDEX IF NOT EXISTS idx_tenants_active ON tenants(is_active);

-- ============================================================================
-- 2. RBAC - ROLE MANAGEMENT (Global)
-- ============================================================================

CREATE TABLE IF NOT EXISTS roles (
    id SERIAL PRIMARY KEY,
    role_key VARCHAR(100) NOT NULL UNIQUE,
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE roles IS 'System roles using translation keys (e.g., auth.role.admin)';
COMMENT ON COLUMN roles.role_key IS 'Unique translation key for frontend mapping';

CREATE INDEX IF NOT EXISTS idx_roles_key ON roles(role_key);

-- ============================================================================
-- 3. GEOGRAPHIC DATA - ALGERIA (Global)
-- ============================================================================

CREATE TABLE IF NOT EXISTS wilayas (
    id SMALLINT PRIMARY KEY,
    code VARCHAR(2) NOT NULL UNIQUE,
    name_key VARCHAR(100) NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE wilayas IS '58 Algerian provinces with translation keys';
COMMENT ON COLUMN wilayas.code IS 'Official wilaya code (01-58)';
COMMENT ON COLUMN wilayas.name_key IS 'Translation key (e.g., geo.wilaya.16)';

CREATE INDEX IF NOT EXISTS idx_wilayas_code ON wilayas(code);

-- ============================================================================
-- 4. PAYMENT METHODS (Global)
-- ============================================================================

CREATE TABLE IF NOT EXISTS payment_methods (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    method_key VARCHAR(100) NOT NULL UNIQUE,
    description TEXT,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE payment_methods IS 'Available payment methods in Algeria';

CREATE INDEX IF NOT EXISTS idx_payment_methods_key ON payment_methods(method_key);
CREATE INDEX IF NOT EXISTS idx_payment_methods_active ON payment_methods(is_active);

-- ============================================================================
-- 4b. MEDICAL RISK FACTORS (Global)
-- ============================================================================

CREATE TABLE IF NOT EXISTS medical_risk_factors (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    code VARCHAR(50) UNIQUE NOT NULL,
    category VARCHAR(50) NOT NULL,
    name_key VARCHAR(100) NOT NULL,
    severity_level VARCHAR(20) NOT NULL DEFAULT 'HIGH',
    clinical_advisory TEXT NOT NULL
);

COMMENT ON TABLE medical_risk_factors IS 'Global reference list of medical risk factors and allergies';
COMMENT ON COLUMN medical_risk_factors.code IS 'Unique identifier code (e.g., RISK-PENICILLIN)';
COMMENT ON COLUMN medical_risk_factors.category IS 'Category (e.g., ALLERGY, CARDIOVASCULAR, HEMATOLOGY, ENDOCRINE, PREGNANCY)';
COMMENT ON COLUMN medical_risk_factors.name_key IS 'Translation key for display';
COMMENT ON COLUMN medical_risk_factors.severity_level IS 'Severity: CRITICAL, HIGH, MODERATE';

CREATE INDEX IF NOT EXISTS idx_medical_risk_factors_code ON medical_risk_factors(code);
CREATE INDEX IF NOT EXISTS idx_medical_risk_factors_category ON medical_risk_factors(category);

-- ============================================================================
-- 5. USER MANAGEMENT (Tenant-Scoped)
-- ============================================================================

CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    email VARCHAR(255) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    full_name VARCHAR(255) NOT NULL,
    phone VARCHAR(20) NOT NULL,
    wilaya_id SMALLINT REFERENCES wilayas(id) ON DELETE SET NULL,
    address TEXT,
    status_key VARCHAR(50) NOT NULL DEFAULT 'user.status.active',
    last_login_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    
    CONSTRAINT chk_phone_format CHECK (phone ~ '^\+213[0-9]{9}$'),
    CONSTRAINT chk_user_status CHECK (status_key IN ('user.status.active', 'user.status.inactive', 'user.status.deleted')),
    CONSTRAINT uq_users_tenant_phone UNIQUE (tenant_id, phone)
);

COMMENT ON TABLE users IS 'Tenant-scoped users (Admins, Dentists, Receptionists)';
COMMENT ON COLUMN users.tenant_id IS 'Isolates users per tenant';
COMMENT ON COLUMN users.phone IS 'Algerian format: +213XXXXXXXXX';

CREATE INDEX IF NOT EXISTS idx_users_tenant ON users(tenant_id);
CREATE INDEX IF NOT EXISTS idx_users_email ON users(tenant_id, email);
CREATE INDEX IF NOT EXISTS idx_users_status ON users(tenant_id, status_key);

-- Multi-role cleanup: the legacy users.role_id column was removed (roles now live
-- solely in user_roles). db.sql is idempotent and never drops columns on its own,
-- so drop it here from any database provisioned before that change.
ALTER TABLE users DROP COLUMN IF EXISTS role_id;

-- ============================================================================
-- 5b. USER ↔ ROLE (many-to-many) — the SOLE source of a user's roles.
--     A user may hold any number of roles (e.g. a solo-dentist owner who is
--     both admin and dentist). All roles are equal; there is no primary.
-- ============================================================================
CREATE TABLE IF NOT EXISTS user_roles (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
    assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, role_id)
);

CREATE INDEX IF NOT EXISTS idx_user_roles_user ON user_roles(user_id);
CREATE INDEX IF NOT EXISTS idx_user_roles_role ON user_roles(role_id);

COMMENT ON TABLE user_roles IS 'Sole source of a user''s roles; all roles equal (no primary)';



-- ============================================================================
-- 6. PATIENT MANAGEMENT (Tenant-Scoped)
-- ============================================================================

CREATE TABLE IF NOT EXISTS patients (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    patient_code VARCHAR(20) NOT NULL,
    full_name VARCHAR(255) NOT NULL,
    -- date_of_birth / gender are nullable: guests booking via the public portal
    -- provide name + phone only; staff complete the profile at the first visit.
    date_of_birth DATE,
    gender VARCHAR(50),
    phone VARCHAR(20) NOT NULL,
    email VARCHAR(255),
    wilaya_id SMALLINT REFERENCES wilayas(id) ON DELETE SET NULL,
    address TEXT,
    emergency_contact_name VARCHAR(255),
    emergency_contact_phone VARCHAR(20),
    medical_history TEXT,
    allergies TEXT,
    blood_type VARCHAR(5),
    remarks TEXT,
    status_key VARCHAR(50) NOT NULL DEFAULT 'patient.status.new',
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    
    CONSTRAINT chk_patient_phone CHECK (phone ~ '^\+213[0-9]{9}$'),
    CONSTRAINT chk_patient_gender CHECK (gender IN ('patient.gender.male', 'patient.gender.female')),
    CONSTRAINT chk_patient_status CHECK (status_key IN (
        'patient.status.active',
        'patient.status.new',
        'patient.status.inactive',
        'patient.status.archived',
        'patient.status.blocked'
    )),
    CONSTRAINT uq_patients_tenant_code UNIQUE (tenant_id, patient_code)
);

COMMENT ON TABLE patients IS 'Tenant-scoped patient records';
COMMENT ON COLUMN patients.tenant_id IS 'Isolates patients per tenant';
COMMENT ON COLUMN patients.patient_code IS 'Auto-generated, tenant-scoped (e.g., PAT-2024-0001)';

CREATE INDEX IF NOT EXISTS idx_patients_tenant ON patients(tenant_id);
CREATE INDEX IF NOT EXISTS idx_patients_code ON patients(tenant_id, patient_code);
CREATE INDEX IF NOT EXISTS idx_patients_name ON patients(tenant_id, full_name);
CREATE INDEX IF NOT EXISTS idx_patients_phone ON patients(tenant_id, phone);
CREATE INDEX IF NOT EXISTS idx_patients_status ON patients(tenant_id, status_key);
CREATE INDEX IF NOT EXISTS idx_patients_dob ON patients(date_of_birth);

-- ============================================================================
-- 6b. PATIENT MEDICAL ALERTS (Tenant-Scoped)
-- ============================================================================

CREATE TABLE IF NOT EXISTS patient_medical_alerts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
    risk_factor_id UUID NOT NULL REFERENCES medical_risk_factors(id) ON DELETE RESTRICT,
    specific_notes TEXT,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_patient_risk UNIQUE (tenant_id, patient_id, risk_factor_id)
);

COMMENT ON TABLE patient_medical_alerts IS 'Tenant-scoped patient medical alerts, allergies, and systemic conditions';

CREATE INDEX IF NOT EXISTS idx_patient_alerts_tenant ON patient_medical_alerts(tenant_id);
CREATE INDEX IF NOT EXISTS idx_patient_alerts_patient ON patient_medical_alerts(tenant_id, patient_id);
CREATE INDEX IF NOT EXISTS idx_patient_alerts_active ON patient_medical_alerts(tenant_id, patient_id) WHERE is_active = TRUE;



-- ============================================================================
-- 7. TREATMENT CATEGORIES (Hybrid: Global + Tenant-Specific)
-- ============================================================================

CREATE TABLE IF NOT EXISTS treatment_categories (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    category_key VARCHAR(100) NOT NULL,
    parent_id UUID REFERENCES treatment_categories(id) ON DELETE CASCADE,
    description TEXT,
    default_duration_minutes INTEGER NOT NULL DEFAULT 30,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    
    CONSTRAINT uq_treatment_cat_key UNIQUE (tenant_id, category_key),
    CONSTRAINT chk_cat_duration CHECK (default_duration_minutes > 0 AND default_duration_minutes <= 480)
);

COMMENT ON TABLE treatment_categories IS 'Hybrid: NULL tenant_id = Global defaults, SET tenant_id = Custom categories';
COMMENT ON COLUMN treatment_categories.tenant_id IS 'NULL for system defaults, UUID for tenant-specific';

CREATE INDEX IF NOT EXISTS idx_treatment_cat_tenant ON treatment_categories(tenant_id);
CREATE INDEX IF NOT EXISTS idx_treatment_cat_key ON treatment_categories(tenant_id, category_key);
CREATE INDEX IF NOT EXISTS idx_treatment_cat_parent ON treatment_categories(parent_id);
CREATE INDEX IF NOT EXISTS idx_treatment_cat_global ON treatment_categories(tenant_id) WHERE tenant_id IS NULL;

-- ============================================================================
-- 7b. CLINICAL ACTS (Procedure Catalog - Hybrid: System Standard + Tenant Custom)
-- ============================================================================

CREATE TABLE IF NOT EXISTS clinical_acts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    category_id UUID REFERENCES treatment_categories(id) ON DELETE SET NULL,
    act_code VARCHAR(30) NOT NULL,
    name VARCHAR(255) NOT NULL,
    standard_cost_dzd DECIMAL(12, 2) NOT NULL CHECK (standard_cost_dzd >= 0),
    default_duration_minutes INTEGER NOT NULL DEFAULT 30,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE clinical_acts IS 'Master procedure catalog with standard cost, duration, and optional tenant scope';
COMMENT ON COLUMN clinical_acts.tenant_id IS 'NULL = System Standard Act, UUID = Tenant Custom Act';

CREATE UNIQUE INDEX IF NOT EXISTS uq_clinical_act_system ON clinical_acts (act_code) WHERE tenant_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_clinical_act_tenant ON clinical_acts (tenant_id, act_code) WHERE tenant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_clinical_acts_category ON clinical_acts(tenant_id, category_id);
CREATE INDEX IF NOT EXISTS idx_clinical_acts_tenant ON clinical_acts(tenant_id);

-- ============================================================================
-- 8. APPOINTMENTS (Tenant-Scoped)
-- ============================================================================

CREATE TABLE IF NOT EXISTS appointments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
    dentist_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    category_id UUID REFERENCES treatment_categories(id) ON DELETE SET NULL,
    appointment_date TIMESTAMPTZ NOT NULL,
    duration_minutes INTEGER NOT NULL DEFAULT 30,
    status_key VARCHAR(50) NOT NULL,
    reason TEXT,
    notes TEXT,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    
    CONSTRAINT chk_appt_status CHECK (status_key IN (
        'appt.status.scheduled',
        'appt.status.confirmed',
        'appt.status.in_progress',
        'appt.status.completed',
        'appt.status.cancelled',
        'appt.status.no_show'
    )),
    CONSTRAINT chk_duration CHECK (duration_minutes > 0 AND duration_minutes <= 480)
);

COMMENT ON TABLE appointments IS 'Tenant-scoped patient appointments';

CREATE INDEX IF NOT EXISTS idx_appt_tenant ON appointments(tenant_id);
CREATE INDEX IF NOT EXISTS idx_appt_patient ON appointments(tenant_id, patient_id);
CREATE INDEX IF NOT EXISTS idx_appt_dentist ON appointments(tenant_id, dentist_id);
CREATE INDEX IF NOT EXISTS idx_appt_category ON appointments(category_id);
CREATE INDEX IF NOT EXISTS idx_appt_date ON appointments(tenant_id, appointment_date);
CREATE INDEX IF NOT EXISTS idx_appt_status ON appointments(tenant_id, status_key);
CREATE INDEX IF NOT EXISTS idx_appt_dentist_date ON appointments(tenant_id, dentist_id, appointment_date);

-- One active appointment per dentist per exact start time (public portal race guard).
-- Cancelled / no-show / soft-deleted rows free the slot again.
CREATE UNIQUE INDEX IF NOT EXISTS uq_appt_active_slot
    ON appointments(dentist_id, appointment_date)
    WHERE status_key NOT IN ('appt.status.cancelled', 'appt.status.no_show');

-- ============================================================================
-- 8.5 WORKING HOURS (Tenant-Scoped, public booking availability)
-- ============================================================================
-- Weekly availability template per dentist. day_of_week follows the JS
-- getDay() convention: 0 = Sunday ... 6 = Saturday. Slot granularity is
-- per-row so a clinic can run 20-minute hygiene slots alongside 60-minute
-- consultations by declaring two ranges for the same day.
CREATE TABLE IF NOT EXISTS working_hours (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    dentist_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    day_of_week SMALLINT NOT NULL CHECK (day_of_week BETWEEN 0 AND 6),
    start_time TIME NOT NULL,
    end_time TIME NOT NULL,
    slot_minutes SMALLINT NOT NULL DEFAULT 30 CHECK (slot_minutes BETWEEN 10 AND 120),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT chk_wh_time CHECK (start_time < end_time),
    CONSTRAINT uq_working_hours UNIQUE (dentist_id, day_of_week, start_time)
);

COMMENT ON TABLE working_hours IS 'Weekly bookable availability per dentist; drives /public/:clinic/slots';
COMMENT ON COLUMN working_hours.day_of_week IS 'JS getDay() convention: 0=Sunday .. 6=Saturday';

CREATE INDEX IF NOT EXISTS idx_wh_tenant_day ON working_hours(tenant_id, day_of_week);
CREATE INDEX IF NOT EXISTS idx_wh_dentist ON working_hours(dentist_id);



-- ============================================================================
-- 9. TREATMENT RECORDS (Tenant-Scoped)
-- ============================================================================

CREATE TABLE IF NOT EXISTS treatment_records (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
    appointment_id UUID REFERENCES appointments(id) ON DELETE SET NULL,
    dentist_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    category_id UUID REFERENCES treatment_categories(id) ON DELETE SET NULL,
    clinical_act_id UUID REFERENCES clinical_acts(id) ON DELETE SET NULL,
    treatment_date TIMESTAMPTZ NOT NULL,
    tooth_number VARCHAR(10),
    diagnosis TEXT NOT NULL,
    treatment_performed TEXT NOT NULL,
    notes TEXT,
    estimated_cost_dzd DECIMAL(12, 2),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    
    CONSTRAINT chk_tooth_number CHECK (
        tooth_number IS NULL OR tooth_number IN (
            -- Permanent (Adult) Dentition (32)
            '11', '12', '13', '14', '15', '16', '17', '18',
            '21', '22', '23', '24', '25', '26', '27', '28',
            '31', '32', '33', '34', '35', '36', '37', '38',
            '41', '42', '43', '44', '45', '46', '47', '48',
            -- Deciduous (Pediatric) Dentition (20)
            '51', '52', '53', '54', '55',
            '61', '62', '63', '64', '65',
            '71', '72', '73', '74', '75',
            '81', '82', '83', '84', '85'
        )
    ),
    CONSTRAINT chk_treatment_cost CHECK (estimated_cost_dzd >= 0)
);

COMMENT ON TABLE treatment_records IS 'Tenant-scoped clinical treatment records';

CREATE INDEX IF NOT EXISTS idx_treatment_tenant ON treatment_records(tenant_id);
CREATE INDEX IF NOT EXISTS idx_treatment_patient ON treatment_records(tenant_id, patient_id);
CREATE INDEX IF NOT EXISTS idx_treatment_dentist ON treatment_records(tenant_id, dentist_id);
CREATE INDEX IF NOT EXISTS idx_treatment_date ON treatment_records(tenant_id, treatment_date);
CREATE INDEX IF NOT EXISTS idx_treatment_category ON treatment_records(category_id);
CREATE INDEX IF NOT EXISTS idx_treatment_clinical_act ON treatment_records(clinical_act_id);



-- ============================================================================
-- 10. INVOICES (Tenant-Scoped)
-- ============================================================================

CREATE TABLE IF NOT EXISTS invoices (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    invoice_number VARCHAR(30) NOT NULL,
    patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
    issue_date TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    due_date TIMESTAMPTZ,
    subtotal_dzd DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
    discount_dzd DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
    total_dzd DECIMAL(12, 2) NOT NULL,
    paid_amount_dzd DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
    payment_status_key VARCHAR(50) NOT NULL,
    notes TEXT,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    
    CONSTRAINT chk_invoice_payment_status CHECK (payment_status_key IN (
        'invoice.status.unpaid',
        'invoice.status.partial',
        'invoice.status.paid',
        'invoice.status.overdue',
        'invoice.status.cancelled'
    )),
    CONSTRAINT chk_invoice_amounts CHECK (
        subtotal_dzd >= 0 AND
        discount_dzd >= 0 AND
        total_dzd >= 0 AND
        paid_amount_dzd >= 0 AND
        paid_amount_dzd <= total_dzd
    ),
    CONSTRAINT uq_invoices_tenant_number UNIQUE (tenant_id, invoice_number)
);

COMMENT ON TABLE invoices IS 'Tenant-scoped patient invoices in DZD';

CREATE INDEX IF NOT EXISTS idx_invoice_tenant ON invoices(tenant_id);
CREATE INDEX IF NOT EXISTS idx_invoice_number ON invoices(tenant_id, invoice_number);
CREATE INDEX IF NOT EXISTS idx_invoice_patient ON invoices(tenant_id, patient_id);
CREATE INDEX IF NOT EXISTS idx_invoice_status ON invoices(tenant_id, payment_status_key);
CREATE INDEX IF NOT EXISTS idx_invoice_date ON invoices(tenant_id, issue_date);



-- ============================================================================
-- 11. INVOICE ITEMS (Tenant-Scoped)
-- ============================================================================

CREATE TABLE IF NOT EXISTS invoice_items (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
    treatment_record_id UUID REFERENCES treatment_records(id) ON DELETE SET NULL,
    description TEXT NOT NULL,
    quantity INTEGER NOT NULL DEFAULT 1,
    unit_price_dzd DECIMAL(12, 2) NOT NULL,
    total_price_dzd DECIMAL(12, 2) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    
    CONSTRAINT chk_item_quantity CHECK (quantity > 0),
    CONSTRAINT chk_item_prices CHECK (
        unit_price_dzd >= 0 AND
        total_price_dzd >= 0 AND
        total_price_dzd = (quantity * unit_price_dzd)
    )
);

COMMENT ON TABLE invoice_items IS 'Tenant-scoped line items for invoices';

CREATE INDEX IF NOT EXISTS idx_invoice_items_tenant ON invoice_items(tenant_id);
CREATE INDEX IF NOT EXISTS idx_invoice_items_invoice ON invoice_items(tenant_id, invoice_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_invoice_items_treatment ON invoice_items (treatment_record_id) WHERE treatment_record_id IS NOT NULL;

-- ============================================================================
-- 11b. CASH REGISTER SESSIONS (Caisse Shifts - Tenant-Scoped)
-- ============================================================================

CREATE TABLE IF NOT EXISTS cash_register_sessions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    opened_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    closed_by UUID REFERENCES users(id) ON DELETE RESTRICT,
    opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    closed_at TIMESTAMPTZ,
    opening_float_dzd DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
    expected_cash_dzd DECIMAL(12, 2),
    counted_cash_dzd DECIMAL(12, 2),
    discrepancy_dzd DECIMAL(12, 2),
    status VARCHAR(20) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED')),
    notes TEXT
);

COMMENT ON TABLE cash_register_sessions IS 'Tenant-scoped daily cash desk shifts and reconciliation';

CREATE INDEX IF NOT EXISTS idx_cash_sessions_tenant ON cash_register_sessions(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_cash_sessions_opened_by ON cash_register_sessions(opened_by);

-- ============================================================================
-- 12. PAYMENTS (Tenant-Scoped)
-- ============================================================================

CREATE TABLE IF NOT EXISTS payments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
    payment_method_id UUID NOT NULL REFERENCES payment_methods(id) ON DELETE RESTRICT,
    cash_session_id UUID REFERENCES cash_register_sessions(id) ON DELETE RESTRICT,
    amount_dzd DECIMAL(12, 2) NOT NULL,
    payment_date TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    transaction_reference VARCHAR(100),
    notes TEXT,
    received_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    
    CONSTRAINT chk_payment_amount CHECK (amount_dzd > 0)
);

COMMENT ON TABLE payments IS 'Tenant-scoped payment transactions in DZD';

CREATE INDEX IF NOT EXISTS idx_payment_tenant ON payments(tenant_id);
CREATE INDEX IF NOT EXISTS idx_payment_invoice ON payments(tenant_id, invoice_id);
CREATE INDEX IF NOT EXISTS idx_payment_method ON payments(payment_method_id);
CREATE INDEX IF NOT EXISTS idx_payment_date ON payments(tenant_id, payment_date);
CREATE INDEX IF NOT EXISTS idx_payments_cash_session ON payments(cash_session_id);

-- ============================================================================
-- 12b. CREDIT NOTES (Avoirs - Tenant-Scoped)
-- ============================================================================

CREATE TABLE IF NOT EXISTS credit_notes (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    credit_note_number VARCHAR(30) NOT NULL,
    invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
    patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
    amount_dzd DECIMAL(12, 2) NOT NULL CHECK (amount_dzd > 0),
    reason TEXT NOT NULL,
    issued_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_credit_notes_tenant_number UNIQUE (tenant_id, credit_note_number)
);

COMMENT ON TABLE credit_notes IS 'Tenant-scoped credit notes (Avoirs) for invoice refunds and adjustments';

CREATE INDEX IF NOT EXISTS idx_credit_notes_tenant ON credit_notes(tenant_id);
CREATE INDEX IF NOT EXISTS idx_credit_notes_invoice ON credit_notes(tenant_id, invoice_id);
CREATE INDEX IF NOT EXISTS idx_credit_notes_patient ON credit_notes(tenant_id, patient_id);



-- ============================================================================
-- 13. SUPPLIERS (Tenant-Scoped)
-- ============================================================================

CREATE TABLE IF NOT EXISTS suppliers (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    supplier_code VARCHAR(20) NOT NULL,
    name VARCHAR(255) NOT NULL,
    contact_person VARCHAR(255),
    email VARCHAR(255),
    phone VARCHAR(20),
    wilaya_id SMALLINT REFERENCES wilayas(id) ON DELETE SET NULL,
    address TEXT,
    payment_terms_days INTEGER DEFAULT 30,
    status_key VARCHAR(50) NOT NULL DEFAULT 'supplier.status.active',
    notes TEXT,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    
    CONSTRAINT chk_supplier_phone CHECK (phone ~ '^\+213[0-9]{9}$' OR phone IS NULL),
    CONSTRAINT chk_supplier_status CHECK (status_key IN (
        'supplier.status.active',
        'supplier.status.inactive',
        'supplier.status.blocked'
    )),
    CONSTRAINT chk_payment_terms CHECK (payment_terms_days >= 0),
    CONSTRAINT uq_suppliers_tenant_code UNIQUE (tenant_id, supplier_code)
);

COMMENT ON TABLE suppliers IS 'Tenant-scoped supplier/vendor management';
COMMENT ON COLUMN suppliers.supplier_code IS 'Auto-generated, tenant-scoped (e.g., SUP-2025-0001)';

CREATE INDEX IF NOT EXISTS idx_suppliers_tenant ON suppliers(tenant_id);
CREATE INDEX IF NOT EXISTS idx_suppliers_code ON suppliers(tenant_id, supplier_code);
CREATE INDEX IF NOT EXISTS idx_suppliers_name ON suppliers(tenant_id, name);
CREATE INDEX IF NOT EXISTS idx_suppliers_status ON suppliers(tenant_id, status_key);

-- ============================================================================
-- 14. INVENTORY CATEGORIES (Hybrid: Global + Tenant-Specific)
-- ============================================================================

CREATE TABLE IF NOT EXISTS inventory_categories (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    category_key VARCHAR(100) NOT NULL,
    parent_id UUID REFERENCES inventory_categories(id) ON DELETE CASCADE,
    description TEXT,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    
    CONSTRAINT uq_inventory_cat_key UNIQUE (tenant_id, category_key)
);

COMMENT ON TABLE inventory_categories IS 'Hybrid: NULL tenant_id = Global defaults, SET tenant_id = Custom categories';
COMMENT ON COLUMN inventory_categories.tenant_id IS 'NULL for system defaults, UUID for tenant-specific';

CREATE INDEX IF NOT EXISTS idx_inventory_cat_tenant ON inventory_categories(tenant_id);
CREATE INDEX IF NOT EXISTS idx_inventory_cat_key ON inventory_categories(tenant_id, category_key);
CREATE INDEX IF NOT EXISTS idx_inventory_cat_parent ON inventory_categories(parent_id);
CREATE INDEX IF NOT EXISTS idx_inventory_cat_global ON inventory_categories(tenant_id) WHERE tenant_id IS NULL;

-- ============================================================================
-- 15. INVENTORY ITEMS (Tenant-Scoped)
-- ============================================================================

CREATE TABLE IF NOT EXISTS inventory_items (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    item_code VARCHAR(30) NOT NULL,
    name VARCHAR(255) NOT NULL,
    description TEXT,
    category_id UUID REFERENCES inventory_categories(id) ON DELETE SET NULL,
    unit_of_measure VARCHAR(20) NOT NULL DEFAULT 'unit',
    current_stock DECIMAL(10, 3) NOT NULL DEFAULT 0,
    min_stock_level DECIMAL(10, 3) NOT NULL DEFAULT 0,
    max_stock_level DECIMAL(10, 3),
    reorder_point DECIMAL(10, 3),
    unit_cost_dzd DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
    selling_price_dzd DECIMAL(12, 2),
    expiry_tracking BOOLEAN NOT NULL DEFAULT FALSE,
    status_key VARCHAR(50) NOT NULL DEFAULT 'item.status.active',
    notes TEXT,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    
    CONSTRAINT chk_item_status CHECK (status_key IN (
        'item.status.active',
        'item.status.inactive',
        'item.status.discontinued'
    )),
    CONSTRAINT chk_stock_levels CHECK (
        current_stock >= 0 AND
        min_stock_level >= 0 AND
        (max_stock_level IS NULL OR max_stock_level >= min_stock_level) AND
        (reorder_point IS NULL OR reorder_point >= 0)
    ),
    CONSTRAINT chk_item_prices CHECK (
        unit_cost_dzd >= 0 AND
        (selling_price_dzd IS NULL OR selling_price_dzd >= 0)
    ),
    CONSTRAINT uq_inventory_tenant_code UNIQUE (tenant_id, item_code)
);

COMMENT ON TABLE inventory_items IS 'Tenant-scoped inventory items with stock tracking';
COMMENT ON COLUMN inventory_items.item_code IS 'Auto-generated, tenant-scoped (e.g., ITM-2025-0001)';
COMMENT ON COLUMN inventory_items.unit_of_measure IS 'unit, box, bottle, kg, ml, etc.';

CREATE INDEX IF NOT EXISTS idx_inventory_tenant ON inventory_items(tenant_id);
CREATE INDEX IF NOT EXISTS idx_inventory_code ON inventory_items(tenant_id, item_code);
CREATE INDEX IF NOT EXISTS idx_inventory_name ON inventory_items(tenant_id, name);
CREATE INDEX IF NOT EXISTS idx_inventory_category ON inventory_items(category_id);
CREATE INDEX IF NOT EXISTS idx_inventory_status ON inventory_items(tenant_id, status_key);
CREATE INDEX IF NOT EXISTS idx_inventory_low_stock ON inventory_items(tenant_id, current_stock, min_stock_level) 
    WHERE current_stock <= min_stock_level;

-- ============================================================================
-- 15b. CLINICAL ACT MATERIALS (Bill of Materials - Tenant-Scoped / Act-Scoped)
-- ============================================================================

CREATE TABLE IF NOT EXISTS clinical_act_materials (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    clinical_act_id UUID NOT NULL REFERENCES clinical_acts(id) ON DELETE CASCADE,
    inventory_item_id UUID NOT NULL REFERENCES inventory_items(id) ON DELETE RESTRICT,
    quantity_consumed DECIMAL(10, 3) NOT NULL CHECK (quantity_consumed > 0),
    CONSTRAINT uq_act_material UNIQUE (clinical_act_id, inventory_item_id)
);

COMMENT ON TABLE clinical_act_materials IS 'Bill of Materials linking clinical acts to inventory consumables deducted upon execution';

CREATE INDEX IF NOT EXISTS idx_act_materials_act ON clinical_act_materials(clinical_act_id);
CREATE INDEX IF NOT EXISTS idx_act_materials_item ON clinical_act_materials(inventory_item_id);

-- ============================================================================
-- 16. PURCHASE ORDERS (Tenant-Scoped)
-- ============================================================================

CREATE TABLE IF NOT EXISTS purchase_orders (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    po_number VARCHAR(30) NOT NULL,
    supplier_id UUID NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
    order_date TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expected_delivery_date TIMESTAMPTZ,
    actual_delivery_date TIMESTAMPTZ,
    subtotal_dzd DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
    shipping_dzd DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
    total_dzd DECIMAL(12, 2) NOT NULL,
    status_key VARCHAR(50) NOT NULL DEFAULT 'po.status.draft',
    notes TEXT,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    approved_by UUID REFERENCES users(id) ON DELETE SET NULL,
    approved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    
    CONSTRAINT chk_po_status CHECK (status_key IN (
        'po.status.draft',
        'po.status.pending_approval',
        'po.status.approved',
        'po.status.sent',
        'po.status.partially_received',
        'po.status.received',
        'po.status.cancelled'
    )),
    CONSTRAINT chk_po_amounts CHECK (
        subtotal_dzd >= 0 AND
        shipping_dzd >= 0 AND
        total_dzd >= 0
    ),
    CONSTRAINT uq_po_tenant_number UNIQUE (tenant_id, po_number)
);

COMMENT ON TABLE purchase_orders IS 'Tenant-scoped purchase orders for inventory';
COMMENT ON COLUMN purchase_orders.po_number IS 'Auto-generated, tenant-scoped (e.g., PO-2025-0001)';

CREATE INDEX IF NOT EXISTS idx_po_tenant ON purchase_orders(tenant_id);
CREATE INDEX IF NOT EXISTS idx_po_number ON purchase_orders(tenant_id, po_number);
CREATE INDEX IF NOT EXISTS idx_po_supplier ON purchase_orders(tenant_id, supplier_id);
CREATE INDEX IF NOT EXISTS idx_po_status ON purchase_orders(tenant_id, status_key);
CREATE INDEX IF NOT EXISTS idx_po_date ON purchase_orders(tenant_id, order_date);

-- ============================================================================
-- 17. PURCHASE ORDER ITEMS (Tenant-Scoped)
-- ============================================================================

CREATE TABLE IF NOT EXISTS purchase_order_items (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    purchase_order_id UUID NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
    inventory_item_id UUID NOT NULL REFERENCES inventory_items(id) ON DELETE RESTRICT,
    quantity_ordered DECIMAL(10, 3) NOT NULL,
    quantity_received DECIMAL(10, 3) NOT NULL DEFAULT 0,
    unit_cost_dzd DECIMAL(12, 2) NOT NULL,
    total_cost_dzd DECIMAL(12, 2) NOT NULL,
    expiry_date TIMESTAMPTZ,
    batch_number VARCHAR(50),
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    
    CONSTRAINT chk_po_item_quantities CHECK (
        quantity_ordered > 0 AND
        quantity_received >= 0 AND
        quantity_received <= quantity_ordered
    ),
    CONSTRAINT chk_po_item_costs CHECK (
        unit_cost_dzd >= 0 AND
        total_cost_dzd >= 0 AND
        total_cost_dzd = (quantity_ordered * unit_cost_dzd)
    )
);

COMMENT ON TABLE purchase_order_items IS 'Tenant-scoped line items for purchase orders';

CREATE INDEX IF NOT EXISTS idx_po_items_tenant ON purchase_order_items(tenant_id);
CREATE INDEX IF NOT EXISTS idx_po_items_po ON purchase_order_items(tenant_id, purchase_order_id);
CREATE INDEX IF NOT EXISTS idx_po_items_inventory ON purchase_order_items(inventory_item_id);
CREATE INDEX IF NOT EXISTS idx_po_items_expiry ON purchase_order_items(expiry_date) WHERE expiry_date IS NOT NULL;

-- ============================================================================
-- 18. STOCK MOVEMENTS (Tenant-Scoped)
-- ============================================================================

CREATE TABLE IF NOT EXISTS stock_movements (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    inventory_item_id UUID NOT NULL REFERENCES inventory_items(id) ON DELETE RESTRICT,
    movement_type VARCHAR(50) NOT NULL,
    quantity DECIMAL(10, 3) NOT NULL,
    unit_cost_dzd DECIMAL(12, 2),
    reference_type VARCHAR(50),
    reference_id UUID,
    batch_number VARCHAR(50),
    expiry_date TIMESTAMPTZ,
    notes TEXT,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    
    CONSTRAINT chk_movement_type CHECK (movement_type IN (
        'stock.movement.purchase',
        'stock.movement.usage',
        'stock.movement.adjustment',
        'stock.movement.transfer',
        'stock.movement.expired',
        'stock.movement.damaged',
        'stock.movement.return',
        'OUT',
        'IN'
    )),
    CONSTRAINT chk_movement_quantity CHECK (quantity != 0),
    CONSTRAINT chk_movement_cost CHECK (unit_cost_dzd IS NULL OR unit_cost_dzd >= 0)
);

COMMENT ON TABLE stock_movements IS 'Tenant-scoped inventory movement tracking';
COMMENT ON COLUMN stock_movements.movement_type IS 'Type of stock movement (in/out/adjustment)';
COMMENT ON COLUMN stock_movements.reference_type IS 'purchase_order, treatment_record, adjustment, etc.';
COMMENT ON COLUMN stock_movements.reference_id IS 'ID of the referenced entity';

CREATE INDEX IF NOT EXISTS idx_stock_movements_tenant ON stock_movements(tenant_id);
CREATE INDEX IF NOT EXISTS idx_stock_movements_item ON stock_movements(tenant_id, inventory_item_id);
CREATE INDEX IF NOT EXISTS idx_stock_movements_type ON stock_movements(tenant_id, movement_type);
CREATE INDEX IF NOT EXISTS idx_stock_movements_date ON stock_movements(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_stock_movements_reference ON stock_movements(reference_type, reference_id);

-- ============================================================================
-- 19. EXPENSES (Tenant-Scoped)
-- ============================================================================

CREATE TABLE IF NOT EXISTS expenses (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    expense_number VARCHAR(30) NOT NULL,
    category_key VARCHAR(100) NOT NULL,
    subcategory_key VARCHAR(100),
    description TEXT NOT NULL,
    amount_dzd DECIMAL(12, 2) NOT NULL,
    expense_date TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    payment_method_id UUID REFERENCES payment_methods(id) ON DELETE SET NULL,
    supplier_id UUID REFERENCES suppliers(id) ON DELETE SET NULL,
    purchase_order_id UUID REFERENCES purchase_orders(id) ON DELETE SET NULL,
    cash_session_id UUID REFERENCES cash_register_sessions(id) ON DELETE RESTRICT,
    receipt_number VARCHAR(100),
    is_recurring BOOLEAN NOT NULL DEFAULT FALSE,
    recurring_frequency VARCHAR(20),
    status_key VARCHAR(50) NOT NULL DEFAULT 'expense.status.pending',
    approved_by UUID REFERENCES users(id) ON DELETE SET NULL,
    approved_at TIMESTAMPTZ,
    paid_at TIMESTAMPTZ,
    notes TEXT,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    
    CONSTRAINT chk_expense_amount CHECK (amount_dzd > 0),
    CONSTRAINT chk_expense_status CHECK (status_key IN (
        'expense.status.pending',
        'expense.status.approved',
        'expense.status.paid',
        'expense.status.cancelled'
    )),
    CONSTRAINT chk_recurring_frequency CHECK (
        (is_recurring = FALSE) OR 
        (is_recurring = TRUE AND recurring_frequency IN ('monthly', 'quarterly', 'yearly'))
    ),
    CONSTRAINT uq_expenses_tenant_number UNIQUE (tenant_id, expense_number)
);

COMMENT ON TABLE expenses IS 'Tenant-scoped expense tracking for financial reporting';
COMMENT ON COLUMN expenses.category_key IS 'expense.category.inventory, expense.category.utilities, etc.';
COMMENT ON COLUMN expenses.expense_number IS 'Auto-generated, tenant-scoped (e.g., EXP-2025-0001)';

CREATE INDEX IF NOT EXISTS idx_expenses_tenant ON expenses(tenant_id);
CREATE INDEX IF NOT EXISTS idx_expenses_number ON expenses(tenant_id, expense_number);
CREATE INDEX IF NOT EXISTS idx_expenses_category ON expenses(tenant_id, category_key);
CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(tenant_id, expense_date);
CREATE INDEX IF NOT EXISTS idx_expenses_status ON expenses(tenant_id, status_key);
CREATE INDEX IF NOT EXISTS idx_expenses_supplier ON expenses(supplier_id);
CREATE INDEX IF NOT EXISTS idx_expenses_po ON expenses(purchase_order_id);
CREATE INDEX IF NOT EXISTS idx_expenses_cash_session ON expenses(cash_session_id);

-- ============================================================================
-- 20. AUDIT LOG (Tenant-Scoped)
-- ============================================================================

CREATE TABLE IF NOT EXISTS audit_logs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    action VARCHAR(50) NOT NULL,
    entity_type VARCHAR(50) NOT NULL,
    entity_id UUID,
    old_values JSONB,
    new_values JSONB,
    ip_address INET,
    user_agent TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE audit_logs IS 'Tenant-scoped audit trail';

CREATE INDEX IF NOT EXISTS idx_audit_tenant ON audit_logs(tenant_id);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_logs(tenant_id, user_id);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_logs(tenant_id, entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_audit_date ON audit_logs(tenant_id, created_at);



-- ============================================================================
-- 21. MEDIA (Tenant-Scoped, Cloudinary-backed)
-- ============================================================================

CREATE TABLE IF NOT EXISTS media (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    cloudinary_public_id TEXT NOT NULL,
    cloudinary_url TEXT NOT NULL,
    original_filename TEXT,
    mime_type TEXT,
    file_size BIGINT,
    uploaded_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE media IS 'Tenant-scoped media files stored on Cloudinary';
COMMENT ON COLUMN media.cloudinary_public_id IS 'Cloudinary public ID for deletion/management';
COMMENT ON COLUMN media.cloudinary_url IS 'Full Cloudinary URL with transformations';

CREATE INDEX IF NOT EXISTS idx_media_tenant ON media(tenant_id);
CREATE INDEX IF NOT EXISTS idx_media_uploaded_by ON media(uploaded_by);

-- ============================================================================
-- 22. X-RAYS (Tenant-Scoped, extends media)
-- ============================================================================

CREATE TABLE IF NOT EXISTS xrays (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    media_id UUID NOT NULL UNIQUE REFERENCES media(id) ON DELETE CASCADE,
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
    treatment_record_id UUID REFERENCES treatment_records(id) ON DELETE SET NULL,
    tooth_number VARCHAR(10),
    description TEXT,
    captured_date DATE DEFAULT CURRENT_DATE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE xrays IS 'Tenant-scoped X-ray images linked to media and patients';
COMMENT ON COLUMN xrays.media_id IS 'FK to media table holding the Cloudinary file reference';
COMMENT ON COLUMN xrays.treatment_record_id IS 'Optional link to a specific treatment record';

CREATE INDEX IF NOT EXISTS idx_xrays_tenant ON xrays(tenant_id);
CREATE INDEX IF NOT EXISTS idx_xrays_media ON xrays(media_id);
CREATE INDEX IF NOT EXISTS idx_xrays_patient ON xrays(patient_id);
CREATE INDEX IF NOT EXISTS idx_xrays_treatment ON xrays(treatment_record_id);
CREATE INDEX IF NOT EXISTS idx_xrays_date ON xrays(tenant_id, captured_date);

-- ============================================================================
-- TRIGGERS FOR UPDATED_AT
-- ============================================================================

CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trg_tenants_updated_at BEFORE UPDATE ON tenants
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE OR REPLACE TRIGGER trg_roles_updated_at BEFORE UPDATE ON roles
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE OR REPLACE TRIGGER trg_users_updated_at BEFORE UPDATE ON users
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE OR REPLACE TRIGGER trg_patients_updated_at BEFORE UPDATE ON patients
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE OR REPLACE TRIGGER trg_treatment_cat_updated_at BEFORE UPDATE ON treatment_categories
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE OR REPLACE TRIGGER trg_appointments_updated_at BEFORE UPDATE ON appointments
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE OR REPLACE TRIGGER trg_treatment_records_updated_at BEFORE UPDATE ON treatment_records
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE OR REPLACE TRIGGER trg_invoices_updated_at BEFORE UPDATE ON invoices
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE OR REPLACE TRIGGER trg_suppliers_updated_at BEFORE UPDATE ON suppliers
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE OR REPLACE TRIGGER trg_inventory_cat_updated_at BEFORE UPDATE ON inventory_categories
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE OR REPLACE TRIGGER trg_inventory_items_updated_at BEFORE UPDATE ON inventory_items
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE OR REPLACE TRIGGER trg_purchase_orders_updated_at BEFORE UPDATE ON purchase_orders
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE OR REPLACE TRIGGER trg_expenses_updated_at BEFORE UPDATE ON expenses
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE OR REPLACE TRIGGER trg_media_updated_at BEFORE UPDATE ON media
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE OR REPLACE TRIGGER trg_xrays_updated_at BEFORE UPDATE ON xrays
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================================================
-- AUTO-GENERATION FUNCTIONS (Tenant-Scoped)
-- ============================================================================

-- Function to generate patient codes (tenant-scoped)
CREATE OR REPLACE FUNCTION generate_patient_code(p_tenant_id UUID)
RETURNS VARCHAR(20) AS $$
DECLARE
    new_code VARCHAR(20);
    year_str VARCHAR(4);
    sequence_num INTEGER;
BEGIN
    year_str := TO_CHAR(CURRENT_DATE, 'YYYY');
    
    -- Get the next sequence number for this tenant and year
    SELECT COALESCE(MAX(
        CAST(SUBSTRING(patient_code FROM 10) AS INTEGER)
    ), 0) + 1
    INTO sequence_num
    FROM patients
    WHERE tenant_id = p_tenant_id
      AND patient_code LIKE 'PAT-' || year_str || '-%';
    
    new_code := 'PAT-' || year_str || '-' || LPAD(sequence_num::TEXT, 4, '0');
    
    RETURN new_code;
END;
$$ LANGUAGE plpgsql;

-- Function to generate invoice numbers (tenant-scoped)
CREATE OR REPLACE FUNCTION generate_invoice_number(p_tenant_id UUID)
RETURNS VARCHAR(30) AS $$
DECLARE
    new_number VARCHAR(30);
    year_str VARCHAR(4);
    month_str VARCHAR(2);
    sequence_num INTEGER;
BEGIN
    year_str := TO_CHAR(CURRENT_DATE, 'YYYY');
    month_str := TO_CHAR(CURRENT_DATE, 'MM');
    
    -- Get the next sequence number for this tenant and month
    SELECT COALESCE(MAX(
        CAST(SUBSTRING(invoice_number FROM 12) AS INTEGER)
    ), 0) + 1
    INTO sequence_num
    FROM invoices
    WHERE tenant_id = p_tenant_id
      AND invoice_number LIKE 'INV-' || year_str || month_str || '-%';
    
    new_number := 'INV-' || year_str || month_str || '-' || LPAD(sequence_num::TEXT, 4, '0');
    
    RETURN new_number;
END;
$$ LANGUAGE plpgsql;

-- Function to generate supplier codes (tenant-scoped)
CREATE OR REPLACE FUNCTION generate_supplier_code(p_tenant_id UUID)
RETURNS VARCHAR(20) AS $$
DECLARE
    new_code VARCHAR(20);
    year_str VARCHAR(4);
    sequence_num INTEGER;
BEGIN
    year_str := TO_CHAR(CURRENT_DATE, 'YYYY');
    
    SELECT COALESCE(MAX(
        CAST(SUBSTRING(supplier_code FROM 10) AS INTEGER)
    ), 0) + 1
    INTO sequence_num
    FROM suppliers
    WHERE tenant_id = p_tenant_id
      AND supplier_code LIKE 'SUP-' || year_str || '-%';
    
    new_code := 'SUP-' || year_str || '-' || LPAD(sequence_num::TEXT, 4, '0');
    
    RETURN new_code;
END;
$$ LANGUAGE plpgsql;

-- Function to generate inventory item codes (tenant-scoped)
CREATE OR REPLACE FUNCTION generate_item_code(p_tenant_id UUID)
RETURNS VARCHAR(30) AS $$
DECLARE
    new_code VARCHAR(30);
    year_str VARCHAR(4);
    sequence_num INTEGER;
BEGIN
    year_str := TO_CHAR(CURRENT_DATE, 'YYYY');
    
    SELECT COALESCE(MAX(
        CAST(SUBSTRING(item_code FROM 10) AS INTEGER)
    ), 0) + 1
    INTO sequence_num
    FROM inventory_items
    WHERE tenant_id = p_tenant_id
      AND item_code LIKE 'ITM-' || year_str || '-%';
    
    new_code := 'ITM-' || year_str || '-' || LPAD(sequence_num::TEXT, 4, '0');
    
    RETURN new_code;
END;
$$ LANGUAGE plpgsql;

-- Function to generate purchase order numbers (tenant-scoped)
CREATE OR REPLACE FUNCTION generate_po_number(p_tenant_id UUID)
RETURNS VARCHAR(30) AS $$
DECLARE
    new_number VARCHAR(30);
    year_str VARCHAR(4);
    month_str VARCHAR(2);
    sequence_num INTEGER;
BEGIN
    year_str := TO_CHAR(CURRENT_DATE, 'YYYY');
    month_str := TO_CHAR(CURRENT_DATE, 'MM');
    
    SELECT COALESCE(MAX(
        CAST(SUBSTRING(po_number FROM 11) AS INTEGER)
    ), 0) + 1
    INTO sequence_num
    FROM purchase_orders
    WHERE tenant_id = p_tenant_id
      AND po_number LIKE 'PO-' || year_str || month_str || '-%';
    
    new_number := 'PO-' || year_str || month_str || '-' || LPAD(sequence_num::TEXT, 4, '0');
    
    RETURN new_number;
END;
$$ LANGUAGE plpgsql;

-- Function to generate expense numbers (tenant-scoped)
CREATE OR REPLACE FUNCTION generate_expense_number(p_tenant_id UUID)
RETURNS VARCHAR(30) AS $$
DECLARE
    new_number VARCHAR(30);
    year_str VARCHAR(4);
    month_str VARCHAR(2);
    sequence_num INTEGER;
BEGIN
    year_str := TO_CHAR(CURRENT_DATE, 'YYYY');
    month_str := TO_CHAR(CURRENT_DATE, 'MM');
    
    SELECT COALESCE(MAX(
        CAST(SUBSTRING(expense_number FROM 12) AS INTEGER)
    ), 0) + 1
    INTO sequence_num
    FROM expenses
    WHERE tenant_id = p_tenant_id
      AND expense_number LIKE 'EXP-' || year_str || month_str || '-%';
    
    new_number := 'EXP-' || year_str || month_str || '-' || LPAD(sequence_num::TEXT, 4, '0');
    
    RETURN new_number;
END;
$$ LANGUAGE plpgsql;

-- Trigger to auto-generate patient code (tenant-aware)
CREATE OR REPLACE FUNCTION set_patient_code()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.patient_code IS NULL OR NEW.patient_code = '' THEN
        NEW.patient_code := generate_patient_code(NEW.tenant_id);
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trg_set_patient_code
    BEFORE INSERT ON patients
    FOR EACH ROW
    EXECUTE FUNCTION set_patient_code();

-- Trigger to auto-generate invoice number (tenant-aware)
CREATE OR REPLACE FUNCTION set_invoice_number()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.invoice_number IS NULL OR NEW.invoice_number = '' THEN
        NEW.invoice_number := generate_invoice_number(NEW.tenant_id);
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trg_set_invoice_number
    BEFORE INSERT ON invoices
    FOR EACH ROW
    EXECUTE FUNCTION set_invoice_number();

-- Trigger to auto-generate supplier code (tenant-aware)
CREATE OR REPLACE FUNCTION set_supplier_code()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.supplier_code IS NULL OR NEW.supplier_code = '' THEN
        NEW.supplier_code := generate_supplier_code(NEW.tenant_id);
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trg_set_supplier_code
    BEFORE INSERT ON suppliers
    FOR EACH ROW
    EXECUTE FUNCTION set_supplier_code();

-- Trigger to auto-generate item code (tenant-aware)
CREATE OR REPLACE FUNCTION set_item_code()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.item_code IS NULL OR NEW.item_code = '' THEN
        NEW.item_code := generate_item_code(NEW.tenant_id);
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trg_set_item_code
    BEFORE INSERT ON inventory_items
    FOR EACH ROW
    EXECUTE FUNCTION set_item_code();

-- Trigger to auto-generate PO number (tenant-aware)
CREATE OR REPLACE FUNCTION set_po_number()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.po_number IS NULL OR NEW.po_number = '' THEN
        NEW.po_number := generate_po_number(NEW.tenant_id);
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trg_set_po_number
    BEFORE INSERT ON purchase_orders
    FOR EACH ROW
    EXECUTE FUNCTION set_po_number();

-- Trigger to auto-generate expense number (tenant-aware)
CREATE OR REPLACE FUNCTION set_expense_number()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.expense_number IS NULL OR NEW.expense_number = '' THEN
        NEW.expense_number := generate_expense_number(NEW.tenant_id);
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trg_set_expense_number
    BEFORE INSERT ON expenses
    FOR EACH ROW
    EXECUTE FUNCTION set_expense_number();

-- Trigger to update stock levels on stock movements
CREATE OR REPLACE FUNCTION update_stock_levels()
RETURNS TRIGGER AS $$
DECLARE
    new_stock DECIMAL(10, 3);
BEGIN
    -- Atomically update current stock based on movement
    UPDATE inventory_items 
    SET current_stock = current_stock + NEW.quantity,
        updated_at = NOW()
    WHERE id = NEW.inventory_item_id 
      AND tenant_id = NEW.tenant_id
    RETURNING current_stock INTO new_stock;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'inventory.error.not_found'
            USING DETAIL = format('Inventory item %s for tenant %s not found', NEW.inventory_item_id, NEW.tenant_id);
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trg_update_stock_levels
    AFTER INSERT ON stock_movements
    FOR EACH ROW
    EXECUTE FUNCTION update_stock_levels();



-- ============================================================================
-- VIEWS FOR COMMON QUERIES (Tenant-Aware)
-- ============================================================================

CREATE OR REPLACE VIEW v_patient_summary AS
WITH appt_agg AS (
    SELECT tenant_id, patient_id, 
           COUNT(*) AS total_appointments, 
           MAX(appointment_date) AS last_appointment_date
    FROM appointments
    GROUP BY tenant_id, patient_id
),
treat_agg AS (
    SELECT tenant_id, patient_id, 
           COUNT(*) AS total_treatments
    FROM treatment_records
    GROUP BY tenant_id, patient_id
),
inv_agg AS (
    SELECT tenant_id, patient_id, 
           COALESCE(SUM(total_dzd), 0) AS total_billed_dzd,
           COALESCE(SUM(paid_amount_dzd), 0) AS total_paid_dzd
    FROM invoices
    GROUP BY tenant_id, patient_id
)
SELECT 
    p.tenant_id,
    p.id,
    p.patient_code,
    p.full_name,
    p.phone,
    p.email,
    w.name_key AS wilaya_name_key,
    COALESCE(a.total_appointments, 0) AS total_appointments,
    COALESCE(tr.total_treatments, 0) AS total_treatments,
    COALESCE(i.total_billed_dzd, 0) AS total_billed_dzd,
    COALESCE(i.total_paid_dzd, 0) AS total_paid_dzd,
    a.last_appointment_date
FROM patients p
LEFT JOIN wilayas w ON p.wilaya_id = w.id
LEFT JOIN appt_agg a ON p.id = a.patient_id AND p.tenant_id = a.tenant_id
LEFT JOIN treat_agg tr ON p.id = tr.patient_id AND p.tenant_id = tr.tenant_id
LEFT JOIN inv_agg i ON p.id = i.patient_id AND p.tenant_id = i.tenant_id;

CREATE OR REPLACE VIEW v_outstanding_invoices AS
SELECT 
    i.tenant_id,
    i.id,
    i.invoice_number,
    p.patient_code,
    p.full_name AS patient_name,
    i.total_dzd,
    i.paid_amount_dzd,
    (i.total_dzd - i.paid_amount_dzd) AS balance_dzd,
    i.issue_date,
    i.due_date,
    i.payment_status_key
FROM invoices i
JOIN patients p ON i.patient_id = p.id AND i.tenant_id = p.tenant_id
WHERE i.payment_status_key IN ('invoice.status.unpaid', 'invoice.status.partial', 'invoice.status.overdue')
ORDER BY i.due_date ASC NULLS LAST;

-- Inventory Views
CREATE OR REPLACE VIEW v_low_stock_items AS
SELECT 
    ii.tenant_id,
    ii.id,
    ii.item_code,
    ii.name,
    ii.current_stock,
    ii.min_stock_level,
    ii.reorder_point,
    ic.category_key,
    ii.unit_of_measure,
    ii.unit_cost_dzd,
    (ii.min_stock_level - ii.current_stock) AS shortage_quantity
FROM inventory_items ii
LEFT JOIN inventory_categories ic ON ii.category_id = ic.id
WHERE ii.current_stock <= ii.min_stock_level
  AND ii.status_key = 'item.status.active'
ORDER BY (ii.min_stock_level - ii.current_stock) DESC;

CREATE OR REPLACE VIEW v_inventory_valuation AS
SELECT 
    ii.tenant_id,
    ii.id,
    ii.item_code,
    ii.name,
    ii.current_stock,
    ii.unit_cost_dzd,
    (ii.current_stock * ii.unit_cost_dzd) AS total_value_dzd,
    ic.category_key,
    ii.status_key
FROM inventory_items ii
LEFT JOIN inventory_categories ic ON ii.category_id = ic.id
WHERE ii.current_stock > 0
ORDER BY total_value_dzd DESC;

CREATE OR REPLACE VIEW v_expense_summary AS
SELECT 
    e.tenant_id,
    e.category_key,
    DATE_TRUNC('month', e.expense_date) AS expense_month,
    COUNT(*) AS expense_count,
    SUM(e.amount_dzd) AS total_amount_dzd,
    AVG(e.amount_dzd) AS avg_amount_dzd
FROM expenses e
WHERE e.status_key IN ('expense.status.approved', 'expense.status.paid')
GROUP BY e.tenant_id, e.category_key, DATE_TRUNC('month', e.expense_date)
ORDER BY expense_month DESC, total_amount_dzd DESC;

CREATE OR REPLACE VIEW v_financial_overview AS
WITH monthly_revenue AS (
    SELECT
        tenant_id,
        SUM(total_dzd) AS total_revenue_dzd,
        SUM(paid_amount_dzd) AS collected_revenue_dzd
    FROM invoices
    WHERE DATE_TRUNC('month', issue_date) = DATE_TRUNC('month', CURRENT_DATE)
    GROUP BY tenant_id
),
monthly_expenses AS (
    SELECT
        tenant_id,
        SUM(amount_dzd) AS total_expenses_dzd
    FROM expenses
    WHERE DATE_TRUNC('month', expense_date) = DATE_TRUNC('month', CURRENT_DATE)
      AND status_key IN ('expense.status.approved', 'expense.status.paid')
    GROUP BY tenant_id
),
inventory_value AS (
    SELECT
        tenant_id,
        SUM(current_stock * unit_cost_dzd) AS inventory_value_dzd
    FROM inventory_items
    WHERE status_key = 'item.status.active'
    GROUP BY tenant_id
)
SELECT 
    t.id AS tenant_id,
    t.name AS tenant_name,
    DATE_TRUNC('month', CURRENT_DATE) AS period_month,
    
    -- Revenue metrics (pre-aggregated to avoid cross-product fan-out)
    COALESCE(r.total_revenue_dzd, 0) AS total_revenue_dzd,
    COALESCE(r.collected_revenue_dzd, 0) AS collected_revenue_dzd,
    COALESCE(r.total_revenue_dzd - r.collected_revenue_dzd, 0) AS outstanding_revenue_dzd,
    
    -- Expense metrics
    COALESCE(e.total_expenses_dzd, 0) AS total_expenses_dzd,
    
    -- Profit calculation
    (COALESCE(r.collected_revenue_dzd, 0) - COALESCE(e.total_expenses_dzd, 0)) AS net_profit_dzd,
    
    -- Inventory value
    COALESCE(v.inventory_value_dzd, 0) AS inventory_value_dzd
    
FROM tenants t
LEFT JOIN monthly_revenue r ON r.tenant_id = t.id
LEFT JOIN monthly_expenses e ON e.tenant_id = t.id
LEFT JOIN inventory_value v ON v.tenant_id = t.id;

-- ============================================================================
-- HELPER FUNCTIONS: Get Categories (Global + Tenant-Specific)
-- ============================================================================

CREATE OR REPLACE FUNCTION get_treatment_categories(p_tenant_id UUID)
RETURNS TABLE (
    id UUID,
    category_key VARCHAR(100),
    parent_id UUID,
    description TEXT,
    default_duration_minutes INTEGER,
    is_global BOOLEAN
) AS $$
BEGIN
    RETURN QUERY
    SELECT 
        tc.id,
        tc.category_key,
        tc.parent_id,
        tc.description,
        tc.default_duration_minutes,
        (tc.tenant_id IS NULL) AS is_global
    FROM treatment_categories tc
    WHERE tc.tenant_id IS NULL -- Global defaults
       OR tc.tenant_id = p_tenant_id -- Tenant-specific
    ORDER BY tc.category_key;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION get_inventory_categories(p_tenant_id UUID)
RETURNS TABLE (
    id UUID,
    category_key VARCHAR(100),
    parent_id UUID,
    description TEXT,
    is_global BOOLEAN
) AS $$
BEGIN
    RETURN QUERY
    SELECT 
        ic.id,
        ic.category_key,
        ic.parent_id,
        ic.description,
        (ic.tenant_id IS NULL) AS is_global
    FROM inventory_categories ic
    WHERE ic.tenant_id IS NULL -- Global defaults
       OR ic.tenant_id = p_tenant_id -- Tenant-specific
    ORDER BY ic.category_key;
END;
$$ LANGUAGE plpgsql;

-- ============================================================================
-- Auth Helper Function
-- ============================================================================

\echo 'Creating get_user_by_email function...'
DROP FUNCTION IF EXISTS get_user_by_email(p_email TEXT) CASCADE;
CREATE FUNCTION get_user_by_email(p_email TEXT)
RETURNS TABLE (
    id UUID,
    email VARCHAR,
    password_hash VARCHAR,
    full_name VARCHAR,
    status_key VARCHAR,
    last_login_at TIMESTAMPTZ,
    tenant_id UUID,
    role_keys TEXT[]
) AS $$
BEGIN
    RETURN QUERY
    SELECT 
        u.id,
        u.email,
        u.password_hash,
        u.full_name,
        u.status_key,
        u.last_login_at,
        u.tenant_id,
        ARRAY(
            SELECT rl.role_key FROM user_roles ur
                JOIN roles rl ON rl.id = ur.role_id
                WHERE ur.user_id = u.id
        )::TEXT[]
    FROM users u
    WHERE u.email = p_email;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- ============================================================================
-- P1.1: Trigger to sync invoices.paid_amount_dzd when payments change
-- ============================================================================

CREATE OR REPLACE FUNCTION recompute_invoice_balance(p_invoice_id UUID)
RETURNS VOID AS $$
DECLARE
    v_paid    DECIMAL(12, 2);
    v_refund  DECIMAL(12, 2);
    v_reduced DECIMAL(12, 2);
    v_net     DECIMAL(12, 2);
BEGIN
    SELECT COALESCE(SUM(amount_dzd), 0) INTO v_paid FROM payments WHERE invoice_id = p_invoice_id;
    SELECT COALESCE(SUM(amount_dzd) FILTER (WHERE kind = 'refund'), 0),
           COALESCE(SUM(amount_dzd) FILTER (WHERE kind = 'reduction'), 0)
      INTO v_refund, v_reduced
      FROM credit_notes WHERE invoice_id = p_invoice_id;
    v_net := GREATEST(v_paid - v_refund, 0);

    UPDATE invoices
    SET paid_amount_dzd = LEAST(v_net, total_dzd),
        reduced_amount_dzd = LEAST(v_reduced, total_dzd),
        payment_status_key = CASE
            WHEN payment_status_key = 'invoice.status.cancelled' THEN payment_status_key
            WHEN v_net >= total_dzd - LEAST(v_reduced, total_dzd) THEN 'invoice.status.paid'
            WHEN v_net > 0 THEN 'invoice.status.partial'
            ELSE 'invoice.status.unpaid'
        END,
        updated_at = NOW()
    WHERE id = p_invoice_id;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION sync_invoice_paid_amount()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        PERFORM recompute_invoice_balance(OLD.invoice_id);
        RETURN OLD;
    END IF;
    PERFORM recompute_invoice_balance(NEW.invoice_id);
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trg_sync_invoice_paid_amount
    AFTER INSERT OR UPDATE OR DELETE ON payments
    FOR EACH ROW
    EXECUTE FUNCTION sync_invoice_paid_amount();

-- ============================================================================
-- P1.7: Full-text search index on patient names
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_patients_name_fts ON patients
    USING GIN (to_tsvector('simple', full_name));

-- ============================================================================
-- P1.10: Token blacklist for logout / revocation
-- ============================================================================

CREATE TABLE IF NOT EXISTS token_blacklist (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    jti VARCHAR(255) NOT NULL,
    token_type VARCHAR(20) NOT NULL CHECK (token_type IN ('access', 'refresh')),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_token_blacklist_jti ON token_blacklist(jti);
CREATE INDEX IF NOT EXISTS idx_token_blacklist_expires ON token_blacklist(expires_at);

-- ============================================================================
-- NOTIFICATIONS TABLE (v3.0 - In-App Notifications)
-- ============================================================================

CREATE TABLE IF NOT EXISTS notifications (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    appointment_id UUID REFERENCES appointments(id) ON DELETE SET NULL,
    patient_id UUID REFERENCES patients(id) ON DELETE SET NULL,
    inventory_item_id UUID REFERENCES inventory_items(id) ON DELETE SET NULL,
    type VARCHAR(50) NOT NULL,
    channel VARCHAR(20) NOT NULL,
    recipient VARCHAR(255),
    title TEXT,
    message TEXT NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'unread',
    sent_at TIMESTAMPTZ,
    read_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_notifications_tenant ON notifications(tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_type ON notifications(tenant_id, type);

-- ============================================================================
-- TREATMENT PLANS TABLE (v3.0 - Treatment Planning)
-- ============================================================================

CREATE TABLE IF NOT EXISTS treatment_plans (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
    plan_name VARCHAR(255) NOT NULL,
    description TEXT,
    status_key VARCHAR(50) NOT NULL DEFAULT 'plan.status.draft',
    estimated_total_dzd DECIMAL(12, 2) DEFAULT 0,
    notes TEXT,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_plan_status CHECK (status_key IN (
        'plan.status.draft', 'plan.status.active', 'plan.status.completed', 'plan.status.cancelled'
    ))
);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'treatment_records' AND column_name = 'plan_id'
    ) THEN
        ALTER TABLE treatment_records ADD COLUMN plan_id UUID REFERENCES treatment_plans(id) ON DELETE SET NULL;
    END IF;
END $$;

-- Index for faster plan lookups
CREATE INDEX IF NOT EXISTS idx_treatment_plans_patient ON treatment_plans(tenant_id, patient_id);
CREATE INDEX IF NOT EXISTS idx_treatment_records_plan ON treatment_records(tenant_id, plan_id);

-- ============================================================================
-- PRESCRIPTIONS TABLE (v3.0 - Prescriptions / eRx)
-- ============================================================================

CREATE TABLE IF NOT EXISTS prescriptions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
    dentist_id UUID REFERENCES users(id) ON DELETE SET NULL,
    prescription_number VARCHAR(20) NOT NULL,
    notes TEXT,
    status_key VARCHAR(50) NOT NULL DEFAULT 'prescription.status.active',
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_prescription_status CHECK (status_key IN (
        'prescription.status.active', 'prescription.status.completed', 'prescription.status.cancelled'
    )),
    CONSTRAINT uq_prescriptions_tenant_number UNIQUE (tenant_id, prescription_number)
);

COMMENT ON TABLE prescriptions IS 'Tenant-scoped prescription headers (eRx)';

CREATE INDEX IF NOT EXISTS idx_prescriptions_tenant ON prescriptions(tenant_id, patient_id);
CREATE INDEX IF NOT EXISTS idx_prescriptions_patient ON prescriptions(tenant_id, patient_id, status_key);

-- ============================================================================
-- 27b. PRESCRIPTION ITEMS (v3.0 - Prescriptions / eRx Line Items)
-- ============================================================================

CREATE TABLE IF NOT EXISTS prescription_items (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    prescription_id UUID NOT NULL REFERENCES prescriptions(id) ON DELETE CASCADE,
    medication_name VARCHAR(255) NOT NULL,
    dosage VARCHAR(100) NOT NULL,
    frequency_key VARCHAR(50) NOT NULL,
    duration_days INTEGER NOT NULL CHECK (duration_days > 0),
    instructions TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE prescription_items IS 'Line items for prescriptions (multiple medications per prescription)';

CREATE INDEX IF NOT EXISTS idx_prescription_items_header ON prescription_items(tenant_id, prescription_id);
CREATE INDEX IF NOT EXISTS idx_prescription_items_tenant ON prescription_items(tenant_id);

-- Prescription auto-numbering (RX-YYYYMM-NNNN, per tenant)
CREATE OR REPLACE FUNCTION generate_prescription_number(p_tenant_id UUID)
RETURNS VARCHAR(20) AS $$
DECLARE
    new_number VARCHAR(20);
    year_str VARCHAR(4);
    month_str VARCHAR(2);
    sequence_num INTEGER;
BEGIN
    year_str := TO_CHAR(CURRENT_DATE, 'YYYY');
    month_str := TO_CHAR(CURRENT_DATE, 'MM');

    SELECT COALESCE(MAX(
        CAST(SUBSTRING(prescription_number FROM 11) AS INTEGER)
    ), 0) + 1
    INTO sequence_num
    FROM prescriptions
    WHERE tenant_id = p_tenant_id
      AND prescription_number LIKE 'RX-' || year_str || month_str || '-%';

    new_number := 'RX-' || year_str || month_str || '-' || LPAD(sequence_num::TEXT, 4, '0');

    RETURN new_number;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION set_prescription_number()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.prescription_number IS NULL OR NEW.prescription_number = '' THEN
        NEW.prescription_number := generate_prescription_number(NEW.tenant_id);
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgname = 'trg_set_prescription_number'
    ) THEN
        CREATE OR REPLACE TRIGGER trg_set_prescription_number
            BEFORE INSERT ON prescriptions
            FOR EACH ROW
            EXECUTE FUNCTION set_prescription_number();
    END IF;
END $$;

-- ============================================================================
-- TENANT LIST-SORT INDEXES (default list sorts: WHERE tenant_id = ? ORDER BY created_at DESC)
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_patients_tenant_created
    ON patients(tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_users_tenant_created
    ON users(tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_inventory_items_tenant_created
    ON inventory_items(tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_suppliers_tenant_created
    ON suppliers(tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_media_tenant_created
    ON media(tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_treatment_plans_tenant_created
    ON treatment_plans(tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_notifications_tenant_created
    ON notifications(tenant_id, created_at DESC);

-- ============================================================================
-- ODONTOGRAM CONDITIONS TABLE (v3.0 - Dental Chart)
-- ============================================================================

CREATE TABLE IF NOT EXISTS odontogram_conditions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
    tooth_number VARCHAR(10) NOT NULL,
    condition VARCHAR(50) NOT NULL,
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_odontogram_condition UNIQUE (patient_id, tooth_number, tenant_id)
);

CREATE INDEX IF NOT EXISTS idx_odontogram_conditions_tenant ON odontogram_conditions(tenant_id, patient_id);
CREATE INDEX IF NOT EXISTS idx_odontogram_conditions_patient ON odontogram_conditions(patient_id, tooth_number);

-- ============================================================================
-- REPORTS SUPPORT VIEWS (v3.0 - Reports & Analytics)
-- ============================================================================

-- Monthly revenue breakdown
CREATE OR REPLACE VIEW v_monthly_revenue AS
SELECT
    tenant_id,
    DATE_TRUNC('month', payment_date) AS month,
    COUNT(*) AS transaction_count,
    SUM(amount_dzd) AS total_revenue_dzd
FROM payments
WHERE payment_date IS NOT NULL
GROUP BY tenant_id, DATE_TRUNC('month', payment_date)
ORDER BY month DESC;

-- Procedure frequency by category
CREATE OR REPLACE VIEW v_procedure_frequency AS
SELECT
    tr.tenant_id,
    tr.category_id,
    tc.category_key,
    COUNT(*) AS procedure_count,
    COALESCE(SUM(tr.estimated_cost_dzd), 0) AS total_estimated_dzd
FROM treatment_records tr
LEFT JOIN treatment_categories tc ON tr.category_id = tc.id
WHERE tr.category_id IS NOT NULL
GROUP BY tr.tenant_id, tr.category_id, tc.category_key
ORDER BY procedure_count DESC;

-- New patient registrations by month
CREATE OR REPLACE VIEW v_new_patients_monthly AS
SELECT
    tenant_id,
    DATE_TRUNC('month', created_at) AS month,
    COUNT(*) AS new_patients
FROM patients
GROUP BY tenant_id, DATE_TRUNC('month', created_at)
ORDER BY month DESC;

-- Appointment status summary
CREATE OR REPLACE VIEW v_appointment_summary AS
SELECT
    tenant_id,
    DATE_TRUNC('month', appointment_date) AS month,
    status_key,
    COUNT(*) AS appointment_count
FROM appointments
GROUP BY tenant_id, DATE_TRUNC('month', appointment_date), status_key
ORDER BY month DESC;

-- ============================================================================
-- 20. PLATFORM PLANS (Global â€” SaaS subscription tiers)
-- ============================================================================

CREATE TABLE IF NOT EXISTS platform_plans (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name VARCHAR(100) NOT NULL UNIQUE,
    label VARCHAR(100) NOT NULL,
    monthly_price_dzd DECIMAL(12, 2) NOT NULL DEFAULT 0,
    annual_price_dzd DECIMAL(12, 2) NOT NULL DEFAULT 0,
    max_users INTEGER NOT NULL DEFAULT 5,
    max_patients INTEGER NOT NULL DEFAULT 500,
    features JSONB DEFAULT '[]'::jsonb,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    sort_order SMALLINT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE platform_plans IS 'SaaS subscription tiers managed by the platform operator';

CREATE INDEX IF NOT EXISTS idx_platform_plans_active ON platform_plans(is_active);

-- ============================================================================
-- 21. PLATFORM INVOICES (SaaS billing sent to clinics)
-- ============================================================================

CREATE TABLE IF NOT EXISTS platform_invoices (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    plan_id UUID REFERENCES platform_plans(id) ON DELETE SET NULL,
    invoice_number VARCHAR(30) NOT NULL UNIQUE,
    period_start DATE NOT NULL,
    period_end DATE NOT NULL,
    amount_dzd DECIMAL(12, 2) NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'platform_invoice.draft',
    notes TEXT,
    issued_at TIMESTAMPTZ,
    paid_at TIMESTAMPTZ,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT chk_platform_invoice_status CHECK (status IN (
        'platform_invoice.draft', 'platform_invoice.sent',
        'platform_invoice.paid', 'platform_invoice.void'
    )),
    CONSTRAINT chk_platform_invoice_amount CHECK (amount_dzd >= 0)
);

COMMENT ON TABLE platform_invoices IS 'SaaS subscription invoices issued by the platform operator to clinics';

CREATE INDEX IF NOT EXISTS idx_platform_inv_tenant ON platform_invoices(tenant_id);
CREATE INDEX IF NOT EXISTS idx_platform_inv_status ON platform_invoices(status);
CREATE INDEX IF NOT EXISTS idx_platform_inv_period ON platform_invoices(period_start, period_end);

-- ============================================================================
-- 22. PLATFORM AUDIT LOG (cross-tenant operator actions)
-- ============================================================================

CREATE TABLE IF NOT EXISTS platform_audit_log (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    operator_id UUID NOT NULL,
    operator_email VARCHAR(255) NOT NULL,
    action VARCHAR(100) NOT NULL,
    target_tenant_id UUID,
    target_tenant_name VARCHAR(255),
    details JSONB DEFAULT '{}'::jsonb,
    ip_address VARCHAR(45),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE platform_audit_log IS 'Immutable audit trail for platform operator actions';

CREATE INDEX IF NOT EXISTS idx_platform_audit_operator ON platform_audit_log(operator_id);
CREATE INDEX IF NOT EXISTS idx_platform_audit_action ON platform_audit_log(action);
CREATE INDEX IF NOT EXISTS idx_platform_audit_tenant ON platform_audit_log(target_tenant_id);
CREATE INDEX IF NOT EXISTS idx_platform_audit_created ON platform_audit_log(created_at DESC);

-- ============================================================================
-- 23. API USAGE LOGS (request counting for health dashboard)
-- ============================================================================

CREATE TABLE IF NOT EXISTS api_usage_logs (
    id BIGSERIAL PRIMARY KEY,
    tenant_id UUID,
    method VARCHAR(10) NOT NULL,
    path VARCHAR(500) NOT NULL,
    status_code SMALLINT NOT NULL,
    duration_ms INTEGER NOT NULL,
    ip_address VARCHAR(45),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE api_usage_logs IS 'Per-request logs for API health and usage analytics';

CREATE INDEX IF NOT EXISTS idx_api_usage_tenant ON api_usage_logs(tenant_id);
CREATE INDEX IF NOT EXISTS idx_api_usage_created ON api_usage_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_api_usage_status ON api_usage_logs(status_code);

-- Partition-style auto-prune: keep 30 days
CREATE OR REPLACE FUNCTION fn_prune_api_usage() RETURNS trigger AS $$
BEGIN
    DELETE FROM api_usage_logs WHERE created_at < NOW() - INTERVAL '30 days';
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prune_api_usage ON api_usage_logs;
CREATE TRIGGER trg_prune_api_usage AFTER INSERT ON api_usage_logs
    FOR EACH STATEMENT EXECUTE FUNCTION fn_prune_api_usage();

-- ============================================================================
-- 24. PLATFORM ANNOUNCEMENTS (operator â†’ clinic notifications)
-- ============================================================================

CREATE TABLE IF NOT EXISTS platform_announcements (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    title VARCHAR(255) NOT NULL,
    body TEXT NOT NULL,
    target VARCHAR(30) NOT NULL DEFAULT 'announcement.target.all',
    target_tenant_ids UUID[] DEFAULT '{}',
    channel VARCHAR(30) NOT NULL DEFAULT 'announcement.channel.in_app',
    sent_by UUID NOT NULL,
    sent_by_email VARCHAR(255) NOT NULL,
    sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT chk_announcement_target CHECK (target IN (
        'announcement.target.all', 'announcement.target.selected', 'announcement.target.plan'
    )),
    CONSTRAINT chk_announcement_channel CHECK (channel IN (
        'announcement.channel.in_app', 'announcement.channel.email', 'announcement.channel.both'
    ))
);

COMMENT ON TABLE platform_announcements IS 'Platform-wide or targeted announcements sent to clinics';

CREATE INDEX IF NOT EXISTS idx_announcement_sent ON platform_announcements(sent_at DESC);

-- Clinic-side read tracking
CREATE TABLE IF NOT EXISTS announcement_reads (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    announcement_id UUID NOT NULL REFERENCES platform_announcements(id) ON DELETE CASCADE,
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT uq_announcement_read UNIQUE (announcement_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_announce_reads_tenant ON announcement_reads(tenant_id);

-- Add plan FK to tenants (nullable â€” existing tenants have no plan assigned yet)
DO $$ BEGIN
    ALTER TABLE tenants ADD COLUMN plan_id UUID REFERENCES platform_plans(id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_column THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE patients ADD COLUMN remarks TEXT;
EXCEPTION WHEN duplicate_column THEN NULL;
END $$;

-- Dedicated staging table for public web bookings
CREATE TABLE IF NOT EXISTS web_bookings (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    full_name VARCHAR(120) NOT NULL,
    phone VARCHAR(20) NOT NULL,
    dentist_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    category_id UUID REFERENCES treatment_categories(id) ON DELETE SET NULL,
    appointment_date TIMESTAMPTZ NOT NULL,
    duration_minutes INTEGER NOT NULL DEFAULT 30,
    status_key VARCHAR(50) NOT NULL DEFAULT 'web_booking.status.pending',
    notes TEXT,
    created_patient_id UUID REFERENCES patients(id) ON DELETE SET NULL,
    created_appointment_id UUID REFERENCES appointments(id) ON DELETE SET NULL,
    reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
    reviewed_at TIMESTAMPTZ,
    rejection_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT chk_web_booking_status CHECK (status_key IN (
        'web_booking.status.pending',
        'web_booking.status.approved',
        'web_booking.status.rejected'
    )),
    CONSTRAINT chk_web_booking_phone CHECK (phone ~ '^\+213[0-9]{9}$')
);

CREATE INDEX IF NOT EXISTS idx_web_bookings_tenant ON web_bookings(tenant_id);
CREATE INDEX IF NOT EXISTS idx_web_bookings_tenant_status ON web_bookings(tenant_id, status_key);
CREATE INDEX IF NOT EXISTS idx_web_bookings_dentist_date ON web_bookings(tenant_id, dentist_id, appointment_date);

CREATE UNIQUE INDEX IF NOT EXISTS uq_web_booking_pending_slot
    ON web_bookings(dentist_id, appointment_date)
    WHERE status_key = 'web_booking.status.pending';

-- ============================================================================
-- 26. CLIENT CRASHES & ERROR LOGS (Cross-Tenant / Diagnostics)
-- ============================================================================

CREATE TABLE IF NOT EXISTS client_crashes (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID REFERENCES tenants(id) ON DELETE SET NULL,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    app_version VARCHAR(50) NOT NULL,
    platform VARCHAR(50) NOT NULL,
    os_version VARCHAR(100),
    error_type VARCHAR(255) NOT NULL,
    message TEXT,
    stack_trace TEXT NOT NULL,
    component VARCHAR(100),
    device_info JSONB DEFAULT '{}'::jsonb,
    resolved BOOLEAN NOT NULL DEFAULT FALSE,
    resolved_at TIMESTAMPTZ,
    resolved_by UUID REFERENCES users(id) ON DELETE SET NULL,
    resolution_notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE client_crashes IS 'Client-reported unhandled crashes, fatal errors, and diagnostics across desktop and mobile';

CREATE INDEX IF NOT EXISTS idx_client_crashes_created_at ON client_crashes(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_client_crashes_tenant ON client_crashes(tenant_id);
CREATE INDEX IF NOT EXISTS idx_client_crashes_resolved ON client_crashes(resolved);
CREATE INDEX IF NOT EXISTS idx_client_crashes_error_type ON client_crashes(error_type);
CREATE INDEX IF NOT EXISTS idx_client_crashes_platform ON client_crashes(platform);

-- ============================================================================
-- BILLING, PRICE LIST, DRUG CATALOG AND LETTERHEAD (added 2026-12)
-- Idempotent: applies to a fresh database and upgrades a deployed one on re-apply.
-- ============================================================================

-- Patients may share a phone number (families); keep a plain lookup index.
ALTER TABLE patients DROP CONSTRAINT IF EXISTS uq_patients_tenant_phone;

-- First upgrade only: existing clinics get a billing start date, so work recorded
-- before invoices were linked to treatments does not show up as unbilled.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'invoices' AND column_name = 'reduced_amount_dzd'
    ) THEN
        ALTER TABLE invoices ADD COLUMN reduced_amount_dzd DECIMAL(12, 2) NOT NULL DEFAULT 0.00;
        UPDATE tenants t
        SET settings = jsonb_set(COALESCE(t.settings, '{}'::jsonb), '{billing}',
                                 jsonb_build_object('start_date', TO_CHAR(CURRENT_DATE, 'YYYY-MM-DD')))
        WHERE EXISTS (SELECT 1 FROM treatment_records r WHERE r.tenant_id = t.id)
          AND (t.settings -> 'billing') IS NULL;
    END IF;
END $$;

ALTER TABLE invoices ADD COLUMN IF NOT EXISTS plan_id UUID REFERENCES treatment_plans(id) ON DELETE SET NULL;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS client_request_id UUID;
CREATE UNIQUE INDEX IF NOT EXISTS uq_invoices_client_request
    ON invoices(tenant_id, client_request_id) WHERE client_request_id IS NOT NULL;

ALTER TABLE invoice_items ADD COLUMN IF NOT EXISTS is_voided BOOLEAN NOT NULL DEFAULT FALSE;

-- A treatment can sit on only one live invoice line. Older duplicates are unlinked
-- from the billing guard (the lines themselves are untouched) and reported.
DO $$
DECLARE
    dup RECORD;
BEGIN
    FOR dup IN
        SELECT id, treatment_record_id FROM (
            SELECT id, treatment_record_id,
                   ROW_NUMBER() OVER (PARTITION BY tenant_id, treatment_record_id ORDER BY id) AS n
            FROM invoice_items
            WHERE treatment_record_id IS NOT NULL AND NOT is_voided
        ) x WHERE n > 1
    LOOP
        RAISE WARNING 'Treatment % was billed more than once; invoice line % voided for the billing guard',
            dup.treatment_record_id, dup.id;
        UPDATE invoice_items SET is_voided = TRUE WHERE id = dup.id;
    END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_invoice_item_treatment
    ON invoice_items(tenant_id, treatment_record_id)
    WHERE treatment_record_id IS NOT NULL AND NOT is_voided;

ALTER TABLE treatment_records ADD COLUMN IF NOT EXISTS client_request_id UUID;
-- Set by staff for work that was billed outside the system
ALTER TABLE treatment_records ADD COLUMN IF NOT EXISTS billing_excluded BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_treatment_records_request
    ON treatment_records(tenant_id, client_request_id) WHERE client_request_id IS NOT NULL;

ALTER TABLE treatment_plans ADD COLUMN IF NOT EXISTS billing_mode VARCHAR(10) NOT NULL DEFAULT 'per_act'
    CHECK (billing_mode IN ('per_act', 'package'));
ALTER TABLE treatment_plans ADD COLUMN IF NOT EXISTS agreed_total_dzd DECIMAL(12, 2)
    CHECK (agreed_total_dzd IS NULL OR agreed_total_dzd >= 0);

-- Credit notes: 'refund' gives money back, 'reduction' lowers the amount owed.
ALTER TABLE credit_notes ADD COLUMN IF NOT EXISTS kind VARCHAR(12) NOT NULL DEFAULT 'refund'
    CHECK (kind IN ('refund', 'reduction'));
ALTER TABLE credit_notes ADD COLUMN IF NOT EXISTS payment_method_id UUID REFERENCES payment_methods(id) ON DELETE RESTRICT;
ALTER TABLE credit_notes ADD COLUMN IF NOT EXISTS cash_session_id UUID REFERENCES cash_register_sessions(id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS idx_credit_notes_session ON credit_notes(cash_session_id);

CREATE OR REPLACE TRIGGER trg_sync_invoice_credit_notes
    AFTER INSERT OR UPDATE OR DELETE ON credit_notes
    FOR EACH ROW
    EXECUTE FUNCTION sync_invoice_paid_amount();

-- Invoices touched by credit notes issued before notes affected balances.
SELECT recompute_invoice_balance(x.invoice_id) FROM (SELECT DISTINCT invoice_id FROM credit_notes) x;

-- Money actually moved: payments in, refunds out. Revenue reports read this.
CREATE OR REPLACE VIEW v_cash_movements AS
SELECT p.id, p.tenant_id, p.invoice_id, p.payment_method_id, p.payment_date, p.amount_dzd,
       p.transaction_reference, p.notes, p.created_at
FROM payments p
UNION ALL
SELECT c.id, c.tenant_id, c.invoice_id,
       COALESCE(c.payment_method_id, (SELECT m.id FROM payment_methods m WHERE m.method_key = 'pay.method.cash')),
       c.created_at, -c.amount_dzd, c.credit_note_number, c.reason, c.created_at
FROM credit_notes c
WHERE c.kind = 'refund';

-- Balance views redefined now that price reductions exist
CREATE OR REPLACE VIEW v_patient_summary AS
WITH appt_agg AS (
    SELECT tenant_id, patient_id, 
           COUNT(*) AS total_appointments, 
           MAX(appointment_date) AS last_appointment_date
    FROM appointments
    GROUP BY tenant_id, patient_id
),
treat_agg AS (
    SELECT tenant_id, patient_id, 
           COUNT(*) AS total_treatments
    FROM treatment_records
    GROUP BY tenant_id, patient_id
),
inv_agg AS (
    SELECT tenant_id, patient_id, 
           COALESCE(SUM(total_dzd - reduced_amount_dzd), 0) AS total_billed_dzd,
           COALESCE(SUM(paid_amount_dzd), 0) AS total_paid_dzd
    FROM invoices
    WHERE payment_status_key <> 'invoice.status.cancelled'
    GROUP BY tenant_id, patient_id
)
SELECT 
    p.tenant_id,
    p.id,
    p.patient_code,
    p.full_name,
    p.phone,
    p.email,
    w.name_key AS wilaya_name_key,
    COALESCE(a.total_appointments, 0) AS total_appointments,
    COALESCE(tr.total_treatments, 0) AS total_treatments,
    COALESCE(i.total_billed_dzd, 0) AS total_billed_dzd,
    COALESCE(i.total_paid_dzd, 0) AS total_paid_dzd,
    a.last_appointment_date
FROM patients p
LEFT JOIN wilayas w ON p.wilaya_id = w.id
LEFT JOIN appt_agg a ON p.id = a.patient_id AND p.tenant_id = a.tenant_id
LEFT JOIN treat_agg tr ON p.id = tr.patient_id AND p.tenant_id = tr.tenant_id
LEFT JOIN inv_agg i ON p.id = i.patient_id AND p.tenant_id = i.tenant_id;

CREATE OR REPLACE VIEW v_outstanding_invoices AS
SELECT 
    i.tenant_id,
    i.id,
    i.invoice_number,
    p.patient_code,
    p.full_name AS patient_name,
    i.total_dzd,
    i.paid_amount_dzd,
    (i.total_dzd - i.reduced_amount_dzd - i.paid_amount_dzd) AS balance_dzd,
    i.issue_date,
    i.due_date,
    i.payment_status_key
FROM invoices i
JOIN patients p ON i.patient_id = p.id AND i.tenant_id = p.tenant_id
WHERE i.payment_status_key IN ('invoice.status.unpaid', 'invoice.status.partial', 'invoice.status.overdue')
ORDER BY i.due_date ASC NULLS LAST;

CREATE OR REPLACE VIEW v_financial_overview AS
WITH monthly_revenue AS (
    SELECT
        tenant_id,
        SUM(total_dzd - reduced_amount_dzd) AS total_revenue_dzd,
        SUM(paid_amount_dzd) AS collected_revenue_dzd
    FROM invoices
    WHERE DATE_TRUNC('month', issue_date) = DATE_TRUNC('month', CURRENT_DATE)
      AND payment_status_key <> 'invoice.status.cancelled'
    GROUP BY tenant_id
),
monthly_expenses AS (
    SELECT
        tenant_id,
        SUM(amount_dzd) AS total_expenses_dzd
    FROM expenses
    WHERE DATE_TRUNC('month', expense_date) = DATE_TRUNC('month', CURRENT_DATE)
      AND status_key IN ('expense.status.approved', 'expense.status.paid')
    GROUP BY tenant_id
),
inventory_value AS (
    SELECT
        tenant_id,
        SUM(current_stock * unit_cost_dzd) AS inventory_value_dzd
    FROM inventory_items
    WHERE status_key = 'item.status.active'
    GROUP BY tenant_id
)
SELECT 
    t.id AS tenant_id,
    t.name AS tenant_name,
    DATE_TRUNC('month', CURRENT_DATE) AS period_month,
    
    -- Revenue metrics (pre-aggregated to avoid cross-product fan-out)
    COALESCE(r.total_revenue_dzd, 0) AS total_revenue_dzd,
    COALESCE(r.collected_revenue_dzd, 0) AS collected_revenue_dzd,
    COALESCE(r.total_revenue_dzd - r.collected_revenue_dzd, 0) AS outstanding_revenue_dzd,
    
    -- Expense metrics
    COALESCE(e.total_expenses_dzd, 0) AS total_expenses_dzd,
    
    -- Profit calculation
    (COALESCE(r.collected_revenue_dzd, 0) - COALESCE(e.total_expenses_dzd, 0)) AS net_profit_dzd,
    
    -- Inventory value
    COALESCE(v.inventory_value_dzd, 0) AS inventory_value_dzd
    
FROM tenants t
LEFT JOIN monthly_revenue r ON r.tenant_id = t.id
LEFT JOIN monthly_expenses e ON e.tenant_id = t.id
LEFT JOIN inventory_value v ON v.tenant_id = t.id;

ALTER TABLE prescription_items ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0;

-- Drug catalog (hybrid: NULL tenant_id = shared entry, set = clinic's own)
CREATE TABLE IF NOT EXISTS medications (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    form VARCHAR(100) NOT NULL DEFAULT '',
    strength VARCHAR(100) NOT NULL DEFAULT '',
    usual_dosage VARCHAR(100) NOT NULL DEFAULT '',
    note TEXT,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_medications_tenant ON medications(tenant_id, name);
CREATE UNIQUE INDEX IF NOT EXISTS uq_medication_tenant
    ON medications(tenant_id, LOWER(name), LOWER(form), LOWER(strength)) WHERE tenant_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_medication_system
    ON medications(LOWER(name), LOWER(form), LOWER(strength)) WHERE tenant_id IS NULL;

-- Identity printed on prescriptions, per prescriber (the clinic part lives in tenants.settings.letterhead)
ALTER TABLE users ADD COLUMN IF NOT EXISTS print_name VARCHAR(120);
ALTER TABLE users ADD COLUMN IF NOT EXISTS print_name_ar VARCHAR(120);
ALTER TABLE users ADD COLUMN IF NOT EXISTS print_title VARCHAR(120);
ALTER TABLE users ADD COLUMN IF NOT EXISTS print_title_ar VARCHAR(120);
ALTER TABLE users ADD COLUMN IF NOT EXISTS order_number VARCHAR(60);

-- Accent- and case-insensitive search key (no extension needed).
CREATE OR REPLACE FUNCTION fold_text(p_text TEXT)
RETURNS TEXT AS $$
    SELECT TRANSLATE(LOWER(p_text),
        U&'\00E0\00E1\00E2\00E3\00E4\00E5\00E7\00E8\00E9\00EA\00EB\00EC\00ED\00EE\00EF\00F1\00F2\00F3\00F4\00F5\00F6\00F9\00FA\00FB\00FC\00FD\00FF\00C0\00C1\00C2\00C3\00C4\00C5\00C7\00C8\00C9\00CA\00CB\00CC\00CD\00CE\00CF\00D1\00D2\00D3\00D4\00D5\00D6\00D9\00DA\00DB\00DC\00DD',
        'aaaaaaceeeeiiiinooooouuuuyyaaaaaaceeeeiiiinooooouuuuy')
$$ LANGUAGE sql IMMUTABLE;

-- ============================================================================
-- COMPLETION MESSAGE
-- ============================================================================

DO $$
BEGIN
    RAISE NOTICE '============================================';
    RAISE NOTICE 'Multi-Tenant Dental Management System';
    RAISE NOTICE 'Database schema created successfully!';
    RAISE NOTICE '============================================';
    RAISE NOTICE 'Architecture: Single Database, Shared Schema';
    RAISE NOTICE 'Isolation: app-level tenant_id discriminator (RLS reserved, no policies installed)';
    RAISE NOTICE 'Global Tables: roles, wilayas, payment_methods';
    RAISE NOTICE 'Tenant Tables: users, patients, appointments, etc.';
    RAISE NOTICE 'Hybrid Tables: treatment_categories';
    RAISE NOTICE '============================================';
    RAISE NOTICE 'Next Step: Run seed-prod.sql (required system seed: roles, plans, categories)';
    RAISE NOTICE 'Optional: Run seed.sql for demo data (3 clinics)';
    RAISE NOTICE '============================================';
END $$;
