import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Privacy Policy | slid",
  description: "Privacy policy for slid by CloutKart.",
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

export default function PrivacyPage() {
  return (
    <main style={{ minHeight: "100dvh", padding: "48px 20px" }}>
      <article style={{ width: "min(760px, 100%)", margin: "0 auto" }}>
        <p className="eyebrow" style={{ marginBottom: 8 }}>
          cloutkart outreach
        </p>
        <h1 style={{ fontSize: 32, margin: "0 0 8px" }}>Privacy Policy</h1>
        <p style={{ color: "var(--fg-faint)", margin: 0 }}>Last updated: {updated}</p>

        <Section title="Overview">
          <p>
            slid is a private outreach workflow tool for CloutKart. It helps authorized
            team members keep track of outreach contacts, replies, meetings, notes,
            and follow-up tasks.
          </p>
          <p>
            Access is limited by approved email domain or allowlist. The application
            uses Google sign-in for authentication and stores only the information
            needed to operate the outreach board.
          </p>
        </Section>

        <Section title="Information We Collect">
          <p>
            We collect account information provided by Google sign-in, such as your
            name, email address, and Google account identifier. We also store outreach
            data you add or generate in the app, including contacts, companies,
            stages, notes, messages you log, meeting times, tasks, templates, and
            AI-assisted summaries or drafts.
          </p>
        </Section>

        <Section title="Google User Data">
          <p>
            If you choose to connect Google services, slid may request access to
            Gmail read-only data and Google Calendar event creation. Gmail access is
            used only to detect and log inbound replies related to outreach threads
            on your board. Calendar access is used only when you explicitly confirm
            a meeting event from within the app.
          </p>
          <p>
            slid does not send email, modify Gmail messages, delete messages, scrape
            unrelated mailbox data, or use Google user data for advertising. slid
            does not sell Google user data or share it with third parties except as
            necessary to provide the app, comply with law, or protect the service.
          </p>
          <p>
            Our use and transfer of information received from Google APIs follows
            the Google API Services User Data Policy, including the Limited Use
            requirements.
          </p>
        </Section>

        <Section title="How We Use Information">
          <p>
            We use information to authenticate users, display and update the outreach
            board, match inbound replies to contacts, generate private journal
            entries, schedule confirmed meetings, produce optional AI suggestions,
            maintain security controls, and troubleshoot the service.
          </p>
        </Section>

        <Section title="Storage and Security">
          <p>
            slid stores application data in a PostgreSQL database with row-level
            security. Google OAuth tokens are encrypted before storage. Access is
            scoped to authorized users, and the application connects to the database
            through a limited runtime role.
          </p>
        </Section>

        <Section title="Your Choices">
          <p>
            You can revoke slid&apos;s Google access at any time from your Google
            Account permissions page. You may also ask the CloutKart administrator
            to remove your account data or outreach records where retention is not
            required for legitimate business or legal purposes.
          </p>
        </Section>

        <Section title="Data Retention">
          <p>
            We retain outreach records while they are needed for team workflow,
            audit, and customer communication history. Records may be deleted when
            they are no longer needed or when an authorized administrator requests
            deletion.
          </p>
        </Section>

        <Section title="Contact">
          <p>
            For privacy questions, contact CloutKart at{" "}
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
