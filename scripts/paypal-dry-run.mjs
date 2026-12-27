import { dryRun } from "../supabase/functions/_shared/paypal-report.mjs";

const end = new Date(Date.now() - 3 * 3600000);
try {
  console.log(JSON.stringify(await dryRun(process.argv.slice(2), process.env, end)));
} catch (error) {
  console.error(/^(Missing PAYPAL_|PayPal HTTP |Expected --live)/.test(error.message)
    ? error.message : "PayPal report failed. No results published.");
  process.exitCode = 1;
}
