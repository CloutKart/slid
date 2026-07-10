/**
 * Quick Web Push health check. Usage: npx tsx scripts/smoke-push.ts
 */
import { Client } from "pg";
import webpush from "web-push";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* no .env.local */
}

const pub = process.env.VAPID_PUBLIC_KEY;
const priv = process.env.VAPID_PRIVATE_KEY;
const subj = process.env.VAPID_SUBJECT || "mailto:noreply@example.com";
const dbUrl = process.env.DATABASE_URL;

function ok(label: string, pass: boolean) {
  console.log(`${pass ? "✓" : "✗"} ${label}`);
  return pass;
}

async function main() {
  ok("VAPID_PUBLIC_KEY set", !!pub);
  ok("VAPID_PRIVATE_KEY set", !!priv);
  if (!dbUrl) {
    console.log("✗ DATABASE_URL not set");
    process.exit(1);
  }

  const client = new Client({ connectionString: dbUrl });
  await client.connect();
  try {
    const tbl = await client.query<{ tbl: string | null }>(
      "SELECT to_regclass('public.push_subscription') AS tbl",
    );
    ok("push_subscription table exists", !!tbl.rows[0]?.tbl);

    const count = await client.query<{ n: string }>("SELECT count(*)::text AS n FROM push_subscription");
    console.log(`  subscriptions in DB: ${count.rows[0]?.n ?? "0"}`);

    if (!pub || !priv) {
      process.exit(0);
    }

    webpush.setVapidDetails(subj, pub, priv);

    const subs = await client.query<{ endpoint: string; p256dh: string; auth: string }>(
      "SELECT endpoint, p256dh, auth FROM push_subscription LIMIT 3",
    );
    if (subs.rows.length === 0) {
      console.log("  (no subscriptions — enable browser notifications in the slid bell menu)");
      process.exit(0);
    }

    for (const s of subs.rows) {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify({ title: "slid test", body: "Push pipeline OK", url: "/", tag: "smoke-test" }),
        );
        ok(`send to ${s.endpoint.slice(0, 48)}…`, true);
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        ok(`send to ${s.endpoint.slice(0, 48)}… (status ${status ?? "?"})`, false);
        console.error("   ", (err as Error).message ?? err);
      }
    }
  } finally {
    await client.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
