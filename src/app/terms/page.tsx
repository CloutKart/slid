import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Terms of Service | slid",
  description: "Terms of Service for slid by CloutKart.",
};

const updated = "July 9, 2026";

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section style={{ marginTop: 28 }}>
      <h2 style={{ fontSize: 16, margin: "0 0 10px", color: "var(--fg)" }}>{title}</h2>
      <div style={{ color: "var(--fg-dim)", display: "grid", gap: 10 }}>{children}</div>
    </section>
  );
}

export default function TermsPage() {
  return (
    <main style={{ minHeight: "100dvh", padding: "48px 20px" }}>
      <article style={{ width: "min(760px, 100%)", margin: "0 auto" }}>
        <p className="eyebrow" style={{ marginBottom: 8 }}>
          cloutkart outreach
        </p>
        <h1 style={{ fontSize: 32, margin: "0 0 8px" }}>Terms of Service</h1>
        <p style={{ color: "var(--fg-faint)", margin: 0 }}>Last updated: {updated}</p>

        <Section title="Agreement">
          <p>
            These Terms govern access to slid, a private outreach workflow tool
            operated by CloutKart. By using slid, you agree to use it only for
            authorized CloutKart business purposes and in accordance with these
            Terms.
          </p>
        </Section>

        <Section title="Eligibility and Accounts">
          <p>
            slid is intended for authorized users only. Access may be restricted by
            email domain, allowlist, role, or administrator approval. You are
            responsible for keeping your Google account secure and for all activity
            performed through your account.
          </p>
        </Section>

        <Section title="Acceptable Use">
          <p>
            You may use slid to manage outreach contacts, log communications,
            review replies, schedule confirmed meetings, and maintain team workflow.
            You may not use slid to send spam, violate platform terms, access data
            you are not authorized to view, reverse engineer the service, disrupt
            the system, or use the service for unlawful activity.
          </p>
        </Section>

        <Section title="Google Services">
          <p>
            When you connect Google services, slid uses the permissions you approve
            only for the features described in the app and privacy policy. Gmail
            access is read-only and used to detect/log relevant inbound replies.
            Calendar access is used only to create meeting events that you confirm.
            slid does not send email on your behalf.
          </p>
        </Section>

        <Section title="AI Suggestions">
          <p>
            slid may provide AI-assisted summaries, draft replies, classification,
            and meeting or task suggestions. These outputs are suggestions only.
            You are responsible for reviewing and approving any action before it is
            used or shared.
          </p>
        </Section>

        <Section title="Data and Confidentiality">
          <p>
            Outreach records, notes, and connected account information may contain
            confidential business information. You agree to handle this information
            responsibly and only for authorized purposes. CloutKart may monitor,
            suspend, or revoke access to protect users, customers, and the service.
          </p>
        </Section>

        <Section title="Availability and Changes">
          <p>
            slid is provided as an internal business tool. The service may change,
            be interrupted, or be discontinued. CloutKart may update these Terms as
            the product, legal requirements, or security needs evolve.
          </p>
        </Section>

        <Section title="Contact">
          <p>
            For questions about these Terms, contact CloutKart at{" "}
            <a href="mailto:shivam@clout-kart.com" style={{ color: "var(--fg)" }}>
              shivam@clout-kart.com
            </a>
            .
          </p>
        </Section>

        <p style={{ marginTop: 36, color: "var(--fg-faint)" }}>
          <Link href="/" style={{ color: "var(--fg)" }}>
            Return to slid
          </Link>
        </p>
      </article>
    </main>
  );
}
