/*
 * The POS payment methods every business starts with (Settings → Payment methods; owners can rename, re-number,
 * switch off or add more): cash in Somali shilling notes and the usual Somali mobile wallets.
 * Each wallet pays into its own money account, so Cash & bank shows a balance per wallet.
 */
export const CASH_METHOD_NAME = "Cash (Somali shilling)";
export const DEFAULT_WALLETS = [
  { name: "EVC Plus", number: "617882222" },
  { name: "E-Dahab", number: "992822" },
  { name: "Merchant account", number: "*789*990099*$#" }
];

/** Adds the default wallets a business does not have yet (matched by name). db: a connection or pool. */
export async function addDefaultWallets(db, bid) {
  const [[o]] = await db.query("SELECT COALESCE(MAX(sort_order), -1) m FROM payment_methods WHERE business_id = ?", [bid]);
  let order = Number(o.m) + 1;
  for (const w of DEFAULT_WALLETS) {
    const [[has]] = await db.query("SELECT id FROM payment_methods WHERE business_id = ? AND name = ?", [bid, w.name]);
    if (has) continue;
    const accName = `${w.name} (${w.number})`;
    await db.query("INSERT IGNORE INTO cash_accounts (business_id, name, is_default) VALUES (?, ?, 0)", [bid, accName]);
    const [[acc]] = await db.query("SELECT id FROM cash_accounts WHERE business_id = ? AND name = ?", [bid, accName]);
    await db.query("INSERT INTO payment_methods (business_id, name, number, kind, cash_account_id, sort_order) VALUES (?, ?, ?, 'mobile_money', ?, ?)",
      [bid, w.name, w.number, acc.id, order++]);
  }
}
