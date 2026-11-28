import { backfillContacts } from "@cergo/core";
import { createDb, runMigrations } from "@cergo/db";

/**
 * Paso de pre-deploy: aplica las migraciones pendientes (incluida la de RLS) y une al CRM lo que
 * haya quedado sin ficha de contacto. Después sale.
 */
const url = process.env.DATABASE_URL;
if (!url) throw new Error("Falta DATABASE_URL");
const { db, close } = createDb(url, { max: 1, applicationName: "cergo-migrate" });
try {
  await runMigrations(db);
  process.stdout.write("Migraciones aplicadas\n");
  const linked = await backfillContacts(db);
  process.stdout.write(`Contactos del CRM: ${linked} registros vinculados\n`);
} finally {
  await close();
}
