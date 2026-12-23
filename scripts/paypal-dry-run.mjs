import { sandboxReport } from "../supabase/functions/_shared/paypal-report.mjs";

const end = new Date(Date.now() - 3 * 3600000);
const start = new Date(end.getTime() - 48 * 3600000);
try {
  const rows = await sandboxReport({
    clientId: process.env.PAYPAL_SANDBOX_CLIENT_ID,
    secret: process.env.PAYPAL_SANDBOX_SECRET, start, end,
  });
  console.log(JSON.stringify({ start, end, records: rows.length,
    withReference: rows.filter(row => row.reference).length,
    withEmail: rows.filter(row => row.email).length }));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
