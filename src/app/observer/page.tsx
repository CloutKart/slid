import { redirect } from "next/navigation";
import { signIn } from "@/lib/auth";
import { getAppSession } from "@/lib/session";
import { observerOrgs, verifyPin } from "@/lib/observer";
import { orgLabel } from "@/lib/org";
import ObserverForm from "./form";

/**
 * The PIN door.
 *
 * The check runs in a server action, never in the browser: the PINs live in the
 * server's environment and this page must not become the thing that leaks them.
 * The client component below holds only the typed digits and whatever message
 * comes back.
 */
export default async function ObserverPage() {
  // Same reasoning as /signin: this page and /observer/members must agree about
  // what a valid session is, or an expired observer bounces between them.
  const session = await getAppSession();
  if (session) redirect(session.role === "observer" ? "/observer/members" : "/");

  const orgs = observerOrgs().map((o) => ({
    domain: o.domain,
    label: orgLabel(null, o.domain) ?? o.domain,
  }));
  if (orgs.length === 0) redirect("/signin");

  async function attempt(org: string, pin: string): Promise<{ error: string }> {
    "use server";
    const check = await verifyPin(org, pin);
    if (!check.ok) {
      // Distinguish "locked" from "wrong": being told to wait is actionable,
      // being told "incorrect" while locked would send someone into a loop of
      // correct guesses that all fail.
      if (check.reason === "locked") {
        const m = check.retryInMinutes ?? 15;
        return { error: `Too many attempts — try again in ${m} minute${m === 1 ? "" : "s"}.` };
      }
      if (check.reason === "unknown_org") return { error: "That team isn't set up for observer mode." };
      return { error: "Incorrect PIN." };
    }
    // Throws a redirect on success, which is how Auth.js server actions signal
    // completion — so nothing after this line runs on the happy path.
    await signIn("observer", { org, pin, redirectTo: "/observer/members" });
    return { error: "" };
  }

  return <ObserverForm orgs={orgs} attempt={attempt} />;
}
