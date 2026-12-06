const express = require('express');
const { body, validationResult } = require('express-validator');
const { authenticate, adminOnly, frontDesk } = require('../middleware/auth');
const conflictResolution = require('../middleware/conflictResolution');
const { sql } = require('kysely');
const db = require('../config/database');
const { parsePagination, wrapPaginatedResponse } = require('../utils/paginate');
const { generateCsv, sendCsv, sanitizeCsvValue } = require('../utils/csv');

const { fold } = require('../utils/text');
const { patientBilling, BALANCE_SQL } = require('../utils/billing');
const { foldedMatch } = require('../utils/search');
const router = express.Router();

router.use(authenticate);
router.use(conflictResolution);

// Get all patients
router.get('/', async (req, res, next) => {
  try {
    const { search } = req.query;
    const pag = parsePagination(req);

    let query = db
      .selectFrom('patients')
      .select(['patients.id'])
      .where('patients.tenant_id', '=', req.tenantId)

    let countQuery = db
      .selectFrom('patients')
      .select(sql`COUNT(*)`.as('count'))
      .where('patients.tenant_id', '=', req.tenantId)

    if (search) {
      const searchFilter = (eb) =>
        eb.or([
          foldedMatch('patients.full_name', search),
          foldedMatch('patients.patient_code', search),
          foldedMatch('patients.phone', search)
        ]);
      query = query.where(searchFilter);
      countQuery = countQuery.where(searchFilter);
    }

    const patients = await query
      .orderBy('patients.created_at', 'desc')
      .limit(pag.paginate ? pag.limit : null)
      .offset(pag.paginate ? pag.offset : null)
      .execute();

    const patientIds = patients.map(p => p.id);
    if (pag.paginate) {
      const countResult = await countQuery.executeTakeFirst();
      res.json(wrapPaginatedResponse(patientIds, Number.parseInt(countResult.count), pag.limit, pag.offset));
    } else {
      res.json(patientIds);
    }
  } catch (error) {
    next(error);
  }
});

// Search patients by query
router.get('/search', async (req, res, next) => {
  try {
    const { search: query } = req.query;
    if (!query || query.trim().length === 0) {
      return res.json([]);
    }

    const results = await db
      .selectFrom('patients')
      .select(['patients.id'])
      .where('patients.tenant_id', '=', req.tenantId)
      .where((eb) =>
        eb.or([
          foldedMatch('patients.full_name', query),
          foldedMatch('patients.patient_code', query),
          foldedMatch('patients.phone', query),
          foldedMatch('patients.email', query),
        ])
      )
      .limit(20)
      .execute();

    res.json(results.map(r => r.id));
  } catch (error) {
    next(error);
  }
});

// Get patients by IDs (batch)
router.get('/batch', async (req, res, next) => {
  try {
    const { ids } = req.query;
    if (!ids) {
      return res.status(400).json({ error: 'ids query parameter is required' });
    }

    const idArray = ids.split(',').map(id => id.trim()).filter(id => id.length > 0);
    if (idArray.length === 0) {
      return res.json([]);
    }

    const patients = await db
      .selectFrom('patients')
      .leftJoin('wilayas', 'patients.wilaya_id', 'wilayas.id')
      .select([
        'patients.id',
        'patients.patient_code',
        'patients.full_name',
        'patients.date_of_birth',
        'patients.gender',
        'patients.phone',
        'patients.email',
        'patients.wilaya_id',
        'patients.address',
        'patients.emergency_contact_name',
        'patients.emergency_contact_phone',
        'patients.medical_history',
        'patients.allergies',
        'patients.blood_type',
        'patients.remarks',
        'patients.status_key',
        'patients.created_at',
        'wilayas.name_key as wilaya_name_key',
        (eb) => eb
          .selectFrom('appointments')
          .select('appointments.appointment_date')
          .whereRef('appointments.patient_id', '=', 'patients.id')
          .whereRef('appointments.tenant_id', '=', 'patients.tenant_id')
          .where('appointments.appointment_date', '<', sql`NOW()`)
          .where('appointments.status_key', '=', 'appt.status.completed')
          .orderBy('appointments.appointment_date', 'desc')
          .limit(1)
          .as('last_visit_date'),
        (eb) => eb
          .selectFrom('appointments')
          .select('appointments.appointment_date')
          .whereRef('appointments.patient_id', '=', 'patients.id')
          .whereRef('appointments.tenant_id', '=', 'patients.tenant_id')
          .where('appointments.status_key', 'in', ['appt.status.scheduled', 'appt.status.confirmed'])
          .where('appointments.appointment_date', '>', sql`NOW()`)
          .orderBy('appointments.appointment_date', 'asc')
          .limit(1)
          .as('next_appointment_date')
      ])
      .where('patients.id', 'in', idArray)
      .where('patients.tenant_id', '=', req.tenantId)
      .execute();

    res.json(patients);
  } catch (error) {
    next(error);
  }
});

// Unbilled work, open invoices and balance of one patient
router.get('/:id/billing', async (req, res, next) => {
  try {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) {
      return res.status(400).json({ error: 'validation.error' });
    }
    const patient = await db
      .selectFrom('patients')
      .select(['id', 'full_name', 'patient_code'])
      .where('id', '=', req.params.id)
      .where('tenant_id', '=', req.tenantId)
      .executeTakeFirst();
    if (!patient) return res.status(404).json({ error: 'patient.error.not_found' });
    res.json({ patient, ...(await patientBilling(db, req.tenantId, patient.id)) });
  } catch (error) {
    next(error);
  }
});

// Patients already using a phone number: lets clients warn about a possible duplicate
// (a shared family number is allowed).
router.get('/phone-matches', async (req, res, next) => {
  try {
    const phone = String(req.query.phone || '').trim();
    if (!/^\+213\d{9}$/.test(phone)) return res.json([]);
    const rows = await db
      .selectFrom('patients')
      .select(['id', 'patient_code', 'full_name', 'date_of_birth', 'phone'])
      .where('tenant_id', '=', req.tenantId)
      .where('phone', '=', phone)
      .orderBy('full_name')
      .limit(20)
      .execute();
    res.json(rows);
  } catch (error) {
    next(error);
  }
});

// Export patients as CSV
router.get('/export', frontDesk, async (req, res, next) => {
  try {
    const patients = await db
      .selectFrom('patients')
      .leftJoin('wilayas', 'patients.wilaya_id', 'wilayas.id')
      .select([
        'patients.id',
        'patients.patient_code',
        'patients.full_name',
        'patients.date_of_birth',
        'patients.gender',
        'patients.phone',
        'patients.email',
        'wilayas.name_key as wilaya_name',
        'patients.status_key',
        'patients.created_at',
        (eb) => eb
          .selectFrom('appointments')
          .select('appointments.appointment_date')
          .whereRef('appointments.patient_id', '=', 'patients.id')
          .whereRef('appointments.tenant_id', '=', 'patients.tenant_id')
          .where('appointments.appointment_date', '<', sql`NOW()`)
          .where('appointments.status_key', '=', 'appt.status.completed')
          .orderBy('appointments.appointment_date', 'desc')
          .limit(1)
          .as('last_visit_date'),
        (eb) => eb
          .selectFrom('appointments')
          .select('appointments.appointment_date')
          .whereRef('appointments.patient_id', '=', 'patients.id')
          .whereRef('appointments.tenant_id', '=', 'patients.tenant_id')
          .where('appointments.status_key', 'in', ['appt.status.scheduled', 'appt.status.confirmed'])
          .where('appointments.appointment_date', '>', sql`NOW()`)
          .orderBy('appointments.appointment_date', 'asc')
          .limit(1)
          .as('next_appointment_date')
      ])
      .where('patients.tenant_id', '=', req.tenantId)
      .orderBy('patients.created_at', 'desc')
      .limit(10000)
      .execute();

    const columns = ['id', 'patient_code', 'full_name', 'date_of_birth', 'gender', 'phone', 'email', 'wilaya_name', 'status_key', 'last_visit_date', 'next_appointment_date', 'created_at'];
    const sanitized = patients.map(p => ({
      ...p,
      full_name: sanitizeCsvValue(p.full_name),
      phone: sanitizeCsvValue(p.phone),
      email: sanitizeCsvValue(p.email),
      patient_code: sanitizeCsvValue(p.patient_code),
    }));
    const csv = generateCsv(sanitized, columns);
    sendCsv(res, csv, 'patients-export.csv');
  } catch (error) {
    next(error);
  }
});

// Get patient by ID
router.get('/:id', async (req, res, next) => {
  try {
    let patient = await db
      .selectFrom('patients')
      .leftJoin('wilayas', 'patients.wilaya_id', 'wilayas.id')
      .select([
        'patients.id',
        'patients.patient_code',
        'patients.full_name',
        'patients.date_of_birth',
        'patients.gender',
        'patients.phone',
        'patients.email',
        'patients.wilaya_id',
        'patients.address',
        'patients.emergency_contact_name',
        'patients.emergency_contact_phone',
        'patients.medical_history',
        'patients.allergies',
        'patients.blood_type',
        'patients.remarks',
        'patients.status_key',
        'patients.created_at',
        'wilayas.name_key as wilaya_name_key',
        // Subquery for last visit date (most recent completed appointment)
        (eb) => eb
          .selectFrom('appointments')
          .select('appointments.appointment_date')
          .whereRef('appointments.patient_id', '=', 'patients.id')
          .whereRef('appointments.tenant_id', '=', 'patients.tenant_id')
          .where('appointments.appointment_date', '<', sql`NOW()`)
          .where('appointments.status_key', '=', 'appt.status.completed')
          .orderBy('appointments.appointment_date', 'desc')
          .limit(1)
          .as('last_visit_date'),
        // Subquery for next appointment date (next scheduled/confirmed appointment)
        (eb) => eb
          .selectFrom('appointments')
          .select('appointments.appointment_date')
          .whereRef('appointments.patient_id', '=', 'patients.id')
          .whereRef('appointments.tenant_id', '=', 'patients.tenant_id')
          .where('appointments.status_key', 'in', ['appt.status.scheduled', 'appt.status.confirmed'])
          .where('appointments.appointment_date', '>', sql`NOW()`)
          .orderBy('appointments.appointment_date', 'asc')
          .limit(1)
          .as('next_appointment_date')
      ])
      .where('patients.id', '=', req.params.id)
      .where('patients.tenant_id', '=', req.tenantId)
      .executeTakeFirst();

    if (!patient) {
      patient = (await db
        .selectFrom('audit_logs')
        .select('old_values')
        .where('entity_type', '=', 'patients')
        .where('action', '=', 'DELETE')
        .where('entity_id', '=', req.params.id)
        .where('tenant_id', '=', req.tenantId)
        .executeTakeFirst())?.old_values;

      if (!patient) {
        return res.status(404).json({ error: 'patient.error.not_found' });
      }
    }

    res.json(patient);
  } catch (error) {
    next(error);
  }
});

// Create patient
router.post('/',
  body('full_name').trim().notEmpty(),
  body('date_of_birth').isDate(),
  body('gender').isIn(['patient.gender.male', 'patient.gender.female']),
  body('phone').matches(/^\+213\d{9}$/),
  body('blood_type').optional().isString(),
  body('remarks').optional().isString(),
  async (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'validation.error', details: errors.array() });
    }

    try {
      const {
        full_name, date_of_birth, gender, phone, email,
        wilaya_id, address, emergency_contact_name, emergency_contact_phone,
        medical_history, allergies, blood_type, remarks
      } = req.body;

      // Generate patient code in a transaction to prevent duplicates
      const patient = await db.transaction().execute(async (trx) => {
        await sql`SET TRANSACTION ISOLATION LEVEL SERIALIZABLE`.execute(trx);

        const year = new Date().getFullYear();
        // numeric max over the trailing sequence (not string ordering) —
        // lexicographic sort puts PAT-YYYY-9999 above PAT-YYYY-10000 and
        // would reset numbering to 1, colliding with the UNIQUE constraint
        const highestCodeResult = await trx
          .selectFrom('patients')
          .select(sql`MAX(CAST(SUBSTRING(patient_code FROM '[0-9]+$') AS INTEGER))`.as('maxnum'))
          .where('patient_code', 'like', `PAT-${year}-%`)
          .where('tenant_id', '=', req.tenantId)
          .executeTakeFirst();

        let nextNum = Number(highestCodeResult?.maxnum ?? 0) + 1;

        const patient_code = `PAT-${year}-${String(nextNum).padStart(4, '0')}`;
        return await trx
          .insertInto('patients')
          .values({
            tenant_id: req.tenantId,
            patient_code,
            full_name,
            date_of_birth,
            gender,
            phone,
            email: email || null,
            wilaya_id: wilaya_id || null,
            address: address || null,
            emergency_contact_name: emergency_contact_name || null,
            emergency_contact_phone: emergency_contact_phone || null,
            medical_history: medical_history || null,
            allergies: allergies || null,
            blood_type: blood_type || null,
            remarks: remarks || null,
            created_by: req.user.id
          })
          .returningAll()
          .executeTakeFirst();
      });

      // Log the patient creation
      if (req.audit) {
        await req.audit.log({
          action: 'CREATE',
          entityType: 'patients',
          entityId: patient.id,
          tenantId: req.tenantId,
          newValues: patient
        });
      }

      res.status(201).json(patient);
    } catch (error) {
      next(error);
    }
  }
);

// Update patient
router.patch('/:id',
  body('full_name').optional().trim().notEmpty(),
  body('date_of_birth').optional().isDate(),
  body('gender').optional().isIn(['patient.gender.male', 'patient.gender.female']),
  body('phone').optional().matches(/^\+213\d{9}$/),
  body('blood_type').optional().isString(),
  body('remarks').optional().isString(),
  body('status_key').optional().isIn([
    'patient.status.active',
    'patient.status.new',
    'patient.status.inactive',
    'patient.status.archived',
    'patient.status.blocked'
  ]),
  async (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'validation.error', details: errors.array() });
    }

    try {
      const {
        full_name, date_of_birth, gender, phone, email,
        wilaya_id, address, emergency_contact_name, emergency_contact_phone,
        medical_history, allergies, blood_type, remarks, status_key
      } = req.body;

      // Get current state for audit logging
      const currentPatient = await db
        .selectFrom('patients')
        .selectAll()
        .where('id', '=', req.params.id)
        .where('tenant_id', '=', req.tenantId)
        .executeTakeFirst();

      if (!currentPatient) {
        return res.status(404).json({ error: 'patient.error.not_found' });
      }

      if (res.conflictCheck(currentPatient)) return;

      const updateData = {};
      if (full_name !== undefined) updateData.full_name = full_name;
      if (date_of_birth !== undefined) updateData.date_of_birth = date_of_birth;
      if (gender !== undefined) updateData.gender = gender;
      if (phone !== undefined) updateData.phone = phone;
      if (email !== undefined) updateData.email = email;
      if (wilaya_id !== undefined) updateData.wilaya_id = wilaya_id;
      if (address !== undefined) updateData.address = address;
      if (emergency_contact_name !== undefined) updateData.emergency_contact_name = emergency_contact_name;
      if (emergency_contact_phone !== undefined) updateData.emergency_contact_phone = emergency_contact_phone;
      if (medical_history !== undefined) updateData.medical_history = medical_history;
      if (allergies !== undefined) updateData.allergies = allergies;
      if (blood_type !== undefined) updateData.blood_type = blood_type;
      if (remarks !== undefined) updateData.remarks = remarks;
      if (status_key !== undefined) updateData.status_key = status_key;
      updateData.updated_at = new Date();

      const patient = await db
        .updateTable('patients')
        .set(updateData)
        .where('id', '=', req.params.id)
        .where('tenant_id', '=', req.tenantId)
        .returningAll()
        .executeTakeFirst();

      // Log the update
      if (req.audit) {
        await req.audit.log({
          action: 'UPDATE',
          entityType: 'patients',
          entityId: patient.id,
          tenantId: req.tenantId,
          oldValues: currentPatient,
          newValues: patient
        });
      }

      res.json(patient);
    } catch (error) {
      next(error);
    }
  }
);

// Update patient status
router.patch('/:id/status',
  body('status_key').isIn([
    'patient.status.active',
    'patient.status.new',
    'patient.status.inactive',
    'patient.status.archived',
    'patient.status.blocked'
  ]),
  async (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'validation.error', details: errors.array() });
    }

    try {
      const { status_key } = req.body;

      // Get current state for audit logging
      const currentPatient = await db
        .selectFrom('patients')
        .selectAll()
        .where('id', '=', req.params.id)
        .where('tenant_id', '=', req.tenantId)
        .executeTakeFirst();

      if (!currentPatient) {
        return res.status(404).json({ error: 'patient.error.not_found' });
      }

      const patient = await db
        .updateTable('patients')
        .set({
          status_key,
          updated_at: new Date()
        })
        .where('id', '=', req.params.id)
        .where('tenant_id', '=', req.tenantId)
        .returningAll()
        .executeTakeFirst();

      // Log the update
      if (req.audit) {
        await req.audit.log({
          action: 'UPDATE',
          entityType: 'patients',
          entityId: patient.id,
          tenantId: req.tenantId,
          oldValues: { status_key: currentPatient.status_key },
          newValues: { status_key: patient.status_key }
        });
      }

      res.json(patient);
    } catch (error) {
      next(error);
    }
  }
);

// What makes a patient record part of the clinical history: such a patient is archived, not deleted
const CLINICAL_RECORDS = [
  'treatment_records', 'prescriptions', 'treatment_plans', 'xrays', 'odontogram_conditions',
];

async function deletionRefusal(trx, tenantId, patientId) {
  const owned = (table) => trx
    .selectFrom(table)
    .select(`${table}.id`)
    .where(`${table}.patient_id`, '=', patientId)
    .where(`${table}.tenant_id`, '=', tenantId);

  // invoices (and the credit notes hanging off them) are ON DELETE RESTRICT
  if (await owned('invoices').limit(1).executeTakeFirst()) return 'patient.error.has_invoices';
  for (const table of CLINICAL_RECORDS) {
    if (await owned(table).limit(1).executeTakeFirst()) return 'patient.error.has_records';
  }
  // locked so that a visit cannot be completed between this check and the delete
  const appointments = await owned('appointments').select('appointments.status_key').forUpdate().execute();
  return appointments.some((a) => a.status_key === 'appt.status.completed')
    ? 'patient.error.has_records' : null;
}

// Delete patient: only an empty record (a duplicate, a mistake)
router.delete('/:id', adminOnly, async (req, res, next) => {
  try {
    const patientId = req.params.id;

    const { patient, refusal } = await db.transaction().execute(async (trx) => {
      // the lock also holds back new records, which must reference this row
      const found = await trx
        .selectFrom('patients')
        .selectAll()
        .where('id', '=', patientId)
        .where('tenant_id', '=', req.tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (!found) return {};

      const reason = await deletionRefusal(trx, req.tenantId, patientId);
      if (!reason) {
        await trx
          .deleteFrom('patients')
          .where('id', '=', patientId)
          .where('tenant_id', '=', req.tenantId)
          .execute();
      }
      return { patient: found, refusal: reason };
    });

    if (!patient) {
      return res.status(404).json({ error: 'patient.error.not_found' });
    }
    if (refusal) {
      return res.status(400).json({ error: refusal });
    }

    // Log the deletion
    patient.status_key = 'patient.status.deleted';
    if (req.audit) {
      await req.audit.log({
        action: 'DELETE',
        entityType: 'patients',
        entityId: patientId,
        tenantId: req.tenantId,
        oldValues: patient
      });
    }

    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

// Get patient detail with related records (appointments, treatments, invoices)
router.get('/:id/detail', async (req, res, next) => {
  try {
    const patientId = req.params.id;

    let patient = await db
      .selectFrom('patients')
      .leftJoin('wilayas', 'patients.wilaya_id', 'wilayas.id')
      .select([
        'patients.id',
        'patients.patient_code',
        'patients.full_name',
        'patients.date_of_birth',
        'patients.gender',
        'patients.phone',
        'patients.email',
        'patients.wilaya_id',
        'patients.address',
        'patients.emergency_contact_name',
        'patients.emergency_contact_phone',
        'patients.medical_history',
        'patients.allergies',
        'patients.blood_type',
        'patients.remarks',
        'patients.status_key',
        'patients.created_at',
        'wilayas.name_key as wilaya_name_key',
      ])
      .where('patients.id', '=', patientId)
      .where('patients.tenant_id', '=', req.tenantId)
      .executeTakeFirst();

    if (!patient) {
      return res.status(404).json({ error: 'patient.error.not_found' });
    }

    const appointments = await db
      .selectFrom('appointments')
      .leftJoin('users', 'appointments.dentist_id', 'users.id')
      .select([
        'appointments.id',
        'appointments.appointment_date',
        'appointments.duration_minutes',
        'appointments.status_key',
        'appointments.reason',
        'appointments.notes',
        'users.full_name as dentist_name',
      ])
      .where('appointments.patient_id', '=', patientId)
      .where('appointments.tenant_id', '=', req.tenantId)
      .orderBy('appointments.appointment_date', 'desc')
      .limit(20)
      .execute();

    const treatments = await db
      .selectFrom('treatment_records')
      .leftJoin('users', 'treatment_records.dentist_id', 'users.id')
      .select([
        'treatment_records.id',
        'treatment_records.treatment_date',
        'treatment_records.tooth_number',
        'treatment_records.diagnosis',
        'treatment_records.treatment_performed',
        'treatment_records.notes',
        'treatment_records.estimated_cost_dzd',
        'users.full_name as dentist_name',
      ])
      .where('treatment_records.patient_id', '=', patientId)
      .where('treatment_records.tenant_id', '=', req.tenantId)
      .orderBy('treatment_records.treatment_date', 'desc')
      .limit(20)
      .execute();

    const invoices = await db
      .selectFrom('invoices')
      .select([
        'invoices.id',
        'invoices.invoice_number',
        'invoices.issue_date',
        'invoices.due_date',
        'invoices.subtotal_dzd',
        'invoices.discount_dzd',
        'invoices.total_dzd',
        'invoices.paid_amount_dzd',
        'invoices.reduced_amount_dzd',
        BALANCE_SQL.as('balance_dzd'),
        'invoices.payment_status_key',
        'invoices.notes',
      ])
      .where('invoices.patient_id', '=', patientId)
      .where('invoices.tenant_id', '=', req.tenantId)
      .orderBy('invoices.issue_date', 'desc')
      .limit(20)
      .execute();

    const invoiceIds = invoices.map(inv => inv.id);
    let payments = [];
    if (invoiceIds.length > 0) {
      payments = await db
        .selectFrom('payments')
        .leftJoin('payment_methods', 'payments.payment_method_id', 'payment_methods.id')
        .select([
          'payments.id',
          'payments.invoice_id',
          'payments.amount_dzd',
          'payments.payment_date',
          'payments.notes',
          'payment_methods.method_key as payment_method_key',
        ])
        .where('payments.invoice_id', 'in', invoiceIds)
        .where('payments.tenant_id', '=', req.tenantId)
        .orderBy('payments.payment_date', 'desc')
        .execute();
    }

    const paymentsByInvoice = {};
    for (const payment of payments) {
      if (!paymentsByInvoice[payment.invoice_id]) {
        paymentsByInvoice[payment.invoice_id] = [];
      }
      paymentsByInvoice[payment.invoice_id].push(payment);
    }

    const invoicesWithPayments = invoices.map(inv => ({
      ...inv,
      payments: paymentsByInvoice[inv.id] || [],
    }));

    const plans = await db
      .selectFrom('treatment_plans')
      .selectAll()
      .where('treatment_plans.patient_id', '=', patientId)
      .where('treatment_plans.tenant_id', '=', req.tenantId)
      .orderBy('treatment_plans.created_at', 'desc')
      .execute();

    const planIds = plans.map(p => p.id);
    let aggregates = [];
    if (planIds.length > 0) {
      aggregates = await db
        .selectFrom('treatment_records')
        .select([
          'plan_id',
          db.fn.sum('estimated_cost_dzd').as('actual_total'),
          db.fn.count('id').as('treatment_count'),
        ])
        .where('plan_id', 'in', planIds)
        .where('tenant_id', '=', req.tenantId)
        .groupBy('plan_id')
        .execute();
    }

    const aggMap = {};
    for (const agg of aggregates) {
      aggMap[agg.plan_id] = agg;
    }

    const plansWithDetails = plans.map(plan => ({
      ...plan,
      actual_total_dzd: aggMap[plan.id]?.actual_total || 0,
      treatment_count: Number.parseInt(aggMap[plan.id]?.treatment_count || '0'),
    }));

    res.json({
      patient,
      appointments,
      treatments,
      invoices: invoicesWithPayments,
      plans: plansWithDetails,
    });
  } catch (error) {
    next(error);
  }
});

// Import patients from CSV
router.post('/import',
  frontDesk,
  require('multer')({ storage: require('multer').memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } }).single('file'),
  async (req, res, next) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'validation.error', details: 'CSV file required' });
      }

      const csv = req.file.buffer.toString('utf-8');
      const lines = csv.split('\n').map(l => l.trim()).filter(l => l.length > 0);
      if (lines.length < 2) {
        return res.status(400).json({ error: 'validation.error', details: 'CSV must have a header row and at least one data row' });
      }

      const header = lines[0].split(',').map(h => h.replace(/^"|"$/g, '').trim());
      const nameIdx = header.indexOf('full_name');
      const phoneIdx = header.indexOf('phone');
      const emailIdx = header.indexOf('email');
      const genderIdx = header.indexOf('gender');
      const dobIdx = header.indexOf('date_of_birth');

      if (nameIdx === -1) {
        return res.status(400).json({ error: 'validation.error', details: 'CSV must contain a "full_name" column' });
      }

      const created = [];
      const errors = [];

      for (let i = 1; i < lines.length; i++) {
        const cols = parseCsvLine(lines[i]);
        const fullName = cols[nameIdx]?.replace(/^"|"$/g, '').trim();
        if (!fullName) {
          errors.push({ row: i + 1, error: 'full_name is required' });
          continue;
        }

        try {
          // phones may be shared, so a repeated import is detected by phone AND name
          const importPhone = phoneIdx >= 0 ? cols[phoneIdx]?.replace(/^"|"$/g, '').trim() || null : null;
          if (importPhone) {
            const sameNumber = await db
              .selectFrom('patients')
              .select('full_name')
              .where('tenant_id', '=', req.tenantId)
              .where('phone', '=', importPhone)
              .execute();
            if (sameNumber.some((p) => fold(p.full_name) === fold(fullName))) {
              errors.push({ row: i + 1, error: 'error.duplicate_entry' });
              continue;
            }
          }
          const result = await db
            .insertInto('patients')
            .values({
              tenant_id: req.tenantId,
              full_name: fullName,
              phone: phoneIdx >= 0 ? cols[phoneIdx]?.replace(/^"|"$/g, '').trim() || null : null,
              email: emailIdx >= 0 ? cols[emailIdx]?.replace(/^"|"$/g, '').trim() || null : null,
              gender: genderIdx >= 0 ? cols[genderIdx]?.replace(/^"|"$/g, '').trim() || null : null,
              date_of_birth: dobIdx >= 0 ? cols[dobIdx]?.replace(/^"|"$/g, '').trim() || null : null,
              status_key: 'patient.status.active',
              created_by: req.user.id,
            })
            .returning('id')
            .executeTakeFirst();

          created.push(result.id);
        } catch (err) {
          // map driver errors to stable keys — raw err.message can leak
          // column names/constraint names to clients
          const mapped = err.code === '23505'
            ? 'error.duplicate_entry'
            : err.code === '23503'
              ? 'error.foreign_key_violation'
              : 'validation.error';
          errors.push({ row: i + 1, error: mapped });
        }
      }

      res.status(201).json({ created: created.length, errors, total: lines.length - 1 });
    } catch (error) {
      next(error);
    }
  }
);

function parseCsvLine(line) {
  const result = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && i + 1 < line.length && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current);
  return result;
}

module.exports = router;

