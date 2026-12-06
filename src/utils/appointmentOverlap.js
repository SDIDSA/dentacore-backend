// Dentist double-booking: staff are told who is in the way and may confirm anyway (allow_overlap).
// The public portal never overrides; its availability is computed in utils/availability.
const { sql } = require('kysely');

const OVERLAP_ERROR = 'appointment.error.overlap';
const INACTIVE_STATUSES = ['appt.status.cancelled', 'appt.status.no_show'];

const isActive = (statusKey) => !INACTIVE_STATUSES.includes(statusKey);
const wantsOverlap = (body) => body.allow_overlap === true || body.allow_overlap === 'true';

/** Active bookings of the dentist that intersect [date, date + duration). */
async function findOverlaps(executor, tenantId, { dentistId, date, duration, excludeId }) {
  let query = executor
    .selectFrom('appointments')
    .innerJoin('patients', 'patients.id', 'appointments.patient_id')
    .select(['appointments.id', 'patients.full_name as patient_name', 'appointments.appointment_date',
      'appointments.duration_minutes'])
    .where('appointments.dentist_id', '=', dentistId)
    .where('appointments.tenant_id', '=', tenantId)
    .where('appointments.appointment_date', '<', sql`${date}::timestamptz + (${duration} || ' minutes')::interval`)
    .where(sql`${date}::timestamptz`, '<',
      sql`appointments.appointment_date + (appointments.duration_minutes || ' minutes')::interval`)
    .where('appointments.status_key', 'not in', INACTIVE_STATUSES);
  if (excludeId) query = query.where('appointments.id', '!=', excludeId);
  return query.orderBy('appointments.appointment_date').limit(10).execute();
}

class OverlapError extends Error {
  constructor(conflicts) {
    super(OVERLAP_ERROR);
    this.conflicts = conflicts;
  }
}

/** Throws OverlapError unless the caller confirmed; returns the ids that were overridden. */
async function guardOverlap(executor, tenantId, slot, allowed) {
  const conflicts = await findOverlaps(executor, tenantId, slot);
  if (conflicts.length && !allowed) throw new OverlapError(conflicts);
  return conflicts.map((c) => c.id);
}

/**
 * Runs a booking in a SERIALIZABLE transaction: two staff saving the same slot at once cannot both
 * pass the check. The loser is run again and then sees the winner.
 */
async function bookingTransaction(db, work, attempts = 3) {
  try {
    return await db.transaction().execute(async (trx) => {
      await sql`SET TRANSACTION ISOLATION LEVEL SERIALIZABLE`.execute(trx);
      return work(trx);
    });
  } catch (error) {
    if (error.code !== '40001' || attempts <= 1) throw error;
    return bookingTransaction(db, work, attempts - 1);
  }
}

/** Answers an OverlapError; returns false for any other error. */
function sendOverlap(res, error) {
  if (!(error instanceof OverlapError)) return false;
  res.status(409).json({ error: OVERLAP_ERROR, conflicts: error.conflicts });
  return true;
}

/** The audit values of a booking, noting the bookings it was knowingly placed over. */
const withOverride = (values, overridden) => (
  overridden.length ? { ...values, overlap_override: overridden } : values
);

module.exports = {
  isActive, wantsOverlap, findOverlaps, guardOverlap, bookingTransaction, sendOverlap, withOverride,
};
