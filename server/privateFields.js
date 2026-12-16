// Fields the generic entity API returns to admin-panel roles only.
//
// Entities listed here stay publicly readable; only these fields are withheld
// from guests and customers. `cost` is the legacy name of `cost_usd`.
export const ADMIN_ONLY_FIELDS = {
  Product: ['cost_usd', 'cost'],
};

/** Copy of `record` without its admin-only fields. */
export function stripAdminOnlyFields(entity, record) {
  const fields = ADMIN_ONLY_FIELDS[entity];
  if (!fields || !record) return record;
  const out = { ...record };
  for (const f of fields) delete out[f];
  return out;
}

/**
 * True when a list request filters or sorts on an admin-only field. Removing
 * the field from the response is not enough: `q={"cost_usd":9.46}` or
 * `sort=cost_usd` would still let a visitor work the value out.
 */
export function usesAdminOnlyField(entity, { query, sort } = {}) {
  const fields = ADMIN_ONLY_FIELDS[entity];
  if (!fields) return false;
  const sortField = String(sort || '').replace(/^-/, '');
  return fields.some((f) => f === sortField || Object.hasOwn(query || {}, f));
}
