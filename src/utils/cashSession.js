const { sql } = require('kysely');

/**
 * Id of the tenant's open cash register session, or null. Only cash movements are
 * attached to a session.
 */
async function openCashSessionId(executor, tenantId, paymentMethodKey) {
  if (paymentMethodKey !== 'pay.method.cash') return null;
  const row = await executor
    .selectFrom('cash_register_sessions')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('status', '=', 'OPEN')
    .executeTakeFirst();
  return row ? row.id : null;
}

/**
 * Cash in the drawer for a session: float + cash payments - cash expenses - cash
 * refunds. A row counts once: through its session id, or (rows recorded without one)
 * by having been entered while the session was open.
 */
async function sessionCash(executor, tenantId, session) {
  const method = await executor
    .selectFrom('payment_methods')
    .select('id')
    .where('method_key', '=', 'pay.method.cash')
    .executeTakeFirst();

  const sum = async (table, extra) => {
    let query = executor
      .selectFrom(table)
      .select(sql`COALESCE(SUM(amount_dzd), 0)`.as('total'))
      .where('tenant_id', '=', tenantId)
      .where('payment_method_id', '=', method.id)
      .where((eb) => eb.or([
        eb('cash_session_id', '=', session.id),
        eb.and([
          eb('cash_session_id', 'is', null),
          eb('created_at', '>=', session.opened_at),
          ...(session.closed_at ? [eb('created_at', '<=', session.closed_at)] : []),
        ]),
      ]));
    if (extra) query = extra(query);
    return Number((await query.executeTakeFirst())?.total ?? 0);
  };

  const cashPayments = await sum('payments');
  const cashExpenses = await sum('expenses');
  const cashRefunds = await sum('credit_notes', (q) => q.where('kind', '=', 'refund'));
  const expected = Number(session.opening_float_dzd ?? 0) + cashPayments - cashExpenses - cashRefunds;
  return {
    cash_payments_dzd: cashPayments,
    cash_expenses_dzd: cashExpenses,
    cash_refunds_dzd: cashRefunds,
    expected_cash_dzd: Math.round(expected * 100) / 100,
  };
}

module.exports = { openCashSessionId, sessionCash };
