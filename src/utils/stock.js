/**
 * Inventory effects of treatments (bill of materials). Stock never goes below zero:
 * what is missing is reported back instead of failing the clinical record.
 */
async function consumeActMaterials(trx, { tenantId, actId, treatmentId, userId }) {
  if (!actId) return [];
  const materials = await trx
    .selectFrom('clinical_act_materials as m')
    .innerJoin('inventory_items as i', 'i.id', 'm.inventory_item_id')
    .select(['m.inventory_item_id', 'm.quantity_consumed', 'i.name'])
    .where('m.clinical_act_id', '=', actId)
    .where('i.tenant_id', '=', tenantId)
    .orderBy('m.inventory_item_id') // stable lock order
    .execute();

  const warnings = [];
  for (const material of materials) {
    const item = await trx
      .selectFrom('inventory_items')
      .select(['current_stock'])
      .where('id', '=', material.inventory_item_id)
      .where('tenant_id', '=', tenantId)
      .forUpdate()
      .executeTakeFirst();
    const required = Number(material.quantity_consumed);
    const deducted = Math.max(0, Math.min(required, Number(item?.current_stock ?? 0)));
    if (deducted > 0) {
      await trx
        .insertInto('stock_movements')
        .values({
          tenant_id: tenantId,
          inventory_item_id: material.inventory_item_id,
          movement_type: 'OUT',
          quantity: -deducted,
          reference_type: 'treatment_record',
          reference_id: treatmentId,
          notes: `Treatment record ${treatmentId}`,
          created_by: userId || null,
        })
        .execute();
    }
    if (deducted < required) {
      warnings.push({
        inventory_item_id: material.inventory_item_id,
        name: material.name,
        required,
        deducted,
      });
    }
  }
  return warnings;
}

/** Returns to stock exactly what the treatment actually took. */
async function reverseTreatmentStock(trx, { tenantId, treatmentId, userId }) {
  const rows = await trx
    .selectFrom('stock_movements')
    .select(['inventory_item_id', 'quantity'])
    .where('tenant_id', '=', tenantId)
    .where('reference_type', '=', 'treatment_record')
    .where('reference_id', '=', treatmentId)
    .execute();

  const net = new Map();
  for (const row of rows) {
    net.set(row.inventory_item_id, (net.get(row.inventory_item_id) || 0) + Number(row.quantity));
  }
  for (const [itemId, quantity] of [...net.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const back = Math.round(-quantity * 1000) / 1000;
    if (back <= 0) continue;
    await trx
      .insertInto('stock_movements')
      .values({
        tenant_id: tenantId,
        inventory_item_id: itemId,
        movement_type: 'IN',
        quantity: back,
        reference_type: 'treatment_record',
        reference_id: treatmentId,
        notes: `Reversal of treatment record ${treatmentId}`,
        created_by: userId || null,
      })
      .execute();
  }
}

module.exports = { consumeActMaterials, reverseTreatmentStock };
