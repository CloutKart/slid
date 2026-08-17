/**
 * Phase 13 verification — inbound leads.
 *
 * slid used to create cards only from mail you SENT, so a genuine enquiry was
 * invisible until typed in by hand. This suite guards the filter that decides
 * whether a stranger's email is a person or a system.
 *
 * The bias under test is deliberate and lopsided: missing a lead loses one
 * opportunity, while a Loom notification on the board costs trust in every card.
 * So the refusals matter more than the acceptances, and there are more of them.
 *
 * Usage: npx tsx scripts/smoke-inbound.ts   (DB parts need DATABASE_URL)
 */
import { inboundConfigFromEnv, inboundVerdict, type InboundConfig } from "@/lib/inbound-lead";
import { applyInboundReply } from "@/lib/email-account";
import { addContact, getBoard } from "@/lib/queries";
import type { ParsedMessage } from "@/lib/gmail";
import type { AppSession } from "@/lib/session";

try {
  (process as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(".env.local");
} catch {
  /* rely on process.env */
}

const ALICE_ID = "00000000-0000-0000-0000-00000000000a";
const ALICE: AppSession = { userId: ALICE_ID, role: "member", name: "Alice", email: "alice@cloutkart.com" };
const MAILBOX = "alice@cloutkart.com";

let failures = 0;
function check(label: string, ok: boolean) {
  console.log(`  ${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failures++;
}

const CONFIG: InboundConfig = {
  teamDomains: ["cloutkart.com", "tryonepatch.com"],
  ignoreDomains: ["oldvendor.example"],
  enabled: true,
};

/** A plausible human enquiry. Every refusal case below is this, spoiled in
 *  exactly one way, so each test isolates a single rule. */
function msg(over: Partial<ParsedMessage> = {}): ParsedMessage {
  return {
    id: "m1",
    threadId: "t1",
    from: "Priya Raman <priya@northwindstudio.co>",
    fromEmail: "priya@northwindstudio.co",
    toRecipients: [{ name: "Alice", email: MAILBOX }],
    ccRecipients: [],
    inReplyTo: null,
    subject: "Looking for help with our Q4 campaigns",
    snippet: "",
    body: "Hi Alice — we're a DTC skincare brand and we're looking for help running outbound. Do you have capacity this quarter?",
    calendarNotice: null,
    deliveryStatus: null,
    labelIds: ["INBOX", "UNREAD"],
    internalDate: null,
    bulk: { listUnsubscribe: false, listId: false, precedenceBulk: false, autoSubmitted: false },
    ...over,
  };
}

const why = (m: ParsedMessage, c: InboundConfig = CONFIG) => {
  const v = inboundVerdict(m, MAILBOX, c);
  return v.create ? "create" : v.reason;
};

async function main() {
  console.log("a person writing to a person:");
  {
    check("a plain enquiry becomes a lead", why(msg()) === "create");
    check("from a free provider too — real people use gmail", why(msg({
      from: "Dan <dan.mercer@gmail.com>", fromEmail: "dan.mercer@gmail.com",
    })) === "create");
    check("cc'd rather than to'd still counts", why(msg({
      toRecipients: [{ name: null, email: "someone@else.com" }],
      ccRecipients: [{ name: "Alice", email: MAILBOX }],
    })) === "create");
    // Header parsing can fail; absence of recipients is not evidence of a blast.
    check("no parsed recipients is not held against it", why(msg({ toRecipients: [], ccRecipients: [] })) === "create");
  }

  console.log("\nwhat Gmail already knows:");
  {
    check("promotions is not a lead", why(msg({ labelIds: ["INBOX", "CATEGORY_PROMOTIONS"] })).includes("promotions"));
    check("updates is not a lead", why(msg({ labelIds: ["INBOX", "CATEGORY_UPDATES"] })).includes("updates"));
    check("social is not a lead", why(msg({ labelIds: ["INBOX", "CATEGORY_SOCIAL"] })).includes("social"));
    check("forums is not a lead", why(msg({ labelIds: ["INBOX", "CATEGORY_FORUMS"] })).includes("forums"));
    check("spam is not a lead", why(msg({ labelIds: ["SPAM"] })) === "in spam");
    check("archived/never-in-inbox is not a lead", why(msg({ labelIds: ["UNREAD"] })) === "not in the inbox");
  }

  console.log("\nthe RFC markers of machine mail:");
  {
    const bulk = (k: keyof ParsedMessage["bulk"]) =>
      msg({ bulk: { listUnsubscribe: false, listId: false, precedenceBulk: false, autoSubmitted: false, [k]: true } });
    check("List-Unsubscribe means you subscribed, not wrote", why(bulk("listUnsubscribe")) === "has List-Unsubscribe");
    check("List-Id is a mailing list", why(bulk("listId")) === "has List-Id");
    check("Precedence: bulk is bulk", why(bulk("precedenceBulk")) === "Precedence: bulk");
    check("Auto-Submitted is a robot", why(bulk("autoSubmitted")) === "auto-submitted");
  }

  console.log("\nproducts that write like people:");
  {
    const from = (addr: string, name = "Team") =>
      msg({ from: `${name} <${addr}>`, fromEmail: addr });
    check("instantly.ai", why(from("hello@instantly.ai")) === "product notification");
    check("apollo.io", why(from("news@apollo.io")) === "product notification");
    check("youtube", why(from("noreply@youtube.com")) !== "create");
    check("loom", why(from("hi@loom.com")) === "product notification");
    check("atlassian, including subdomains", why(from("jira@mail.atlassian.com")) === "product notification");
    check("stripe", why(from("receipts@stripe.com")) === "product notification");
    check("a domain added by the deployment", why(from("someone@oldvendor.example")) === "ignored domain");
    // The list is a backstop, not the mechanism: a brand-new SaaS still gets
    // caught by its headers or its sender name.
    check("an unlisted product with a robot name", why(from("hi@brandnewtool.io", "The Brandnew Team")) === "transactional sender name");
    check("an unlisted product with a receipt subject",
      why(msg({ from: "Brandnew <hi@brandnewtool.io>", fromEmail: "hi@brandnewtool.io", subject: "Your invoice for August" })) === "transactional subject");
  }

  console.log("\nother refusals:");
  {
    check("no-reply addresses", why(msg({ from: "X <no-reply@somewhere.io>", fromEmail: "no-reply@somewhere.io" })) === "machinery address");
    check("a colleague is not a lead", why(msg({ from: "Bob <bob@cloutkart.com>", fromEmail: "bob@cloutkart.com" })) === "internal");
    check("the other org's domain is internal too", why(msg({ from: "R <r@tryonepatch.com>", fromEmail: "r@tryonepatch.com" })) === "internal");
    check("ourselves", why(msg({ from: "me", fromEmail: MAILBOX })) === "from ourselves");
    check("a bounce report", why(msg({ deliveryStatus: "Final-Recipient: rfc822; x@y.com" })) === "delivery report");
    check("a mailshot to many, us among them", why(msg({
      toRecipients: [
        { name: null, email: MAILBOX },
        ...Array.from({ length: 6 }, (_, i) => ({ name: null, email: `p${i}@x.com` })),
      ],
    })) === "sent to many recipients");
    check("a blast we were bcc'd on", why(msg({
      toRecipients: [{ name: null, email: "list@x.com" }], ccRecipients: [{ name: null, email: "other@x.com" }],
    })) === "not addressed to us");
    check("an empty body", why(msg({ body: "ok", snippet: "" })) === "no meaningful body");
    check("the kill switch stops everything", why(msg(), { ...CONFIG, enabled: false }) === "inbound capture disabled");
  }

  console.log("\nconfig from env:");
  {
    process.env.TEAM_DOMAIN = "clout-kart.com";
    process.env.IGNORE_SENDER_DOMAINS = "@Foo.com, bar.io";
    delete process.env.INBOUND_CAPTURE;
    const c = inboundConfigFromEnv();
    check("team domains come from TEAM_DOMAIN", c.teamDomains.includes("clout-kart.com"));
    check("ignore list is normalised", c.ignoreDomains.join(",") === "foo.com,bar.io");
    check("enabled unless explicitly disabled", c.enabled === true);
    process.env.INBOUND_CAPTURE = "false";
    check("INBOUND_CAPTURE=false disables it", inboundConfigFromEnv().enabled === false);
    process.env.INBOUND_CAPTURE = "true";
  }

  if (process.env.DATABASE_URL) {
    console.log("\nwhat lands on the board (db):");
    const uniq = Date.now();
    const sender = `enquiry${uniq}@northwindstudio.co`;

    const r1 = await applyInboundReply(ALICE_ID, {
      senderEmail: sender, senderName: "Priya Raman", threadId: `t-${uniq}`,
      messageId: `in-${uniq}`, snippet: "Do you have capacity this quarter?",
      subject: "Looking for help", mayCreate: true, tags: ["auto", "inbound"],
    });
    check("an accepted enquiry creates a card", r1.matched && r1.created === true);

    const board = await getBoard(ALICE, ALICE_ID);
    const card = board.find((c) => c.id === r1.contactId)!;
    // The accounting rule. 'contacted' would claim we reached out; 'replied'
    // would count someone who found US as an answer to outreach, inflating the
    // reply rate for ever.
    check("it sits in queued, not contacted or replied", card.stage === "queued");
    check("it is unread, so Today surfaces it", card.unread === true);
    check("tagged #inbound so it is separable", card.tags.includes("inbound"));
    check("named from the sender", card.name === "Priya Raman");
    check("company guessed from the domain", card.company === "Northwindstudio");

    // A second message from the same person must NOT make a second card, and
    // must behave like the ordinary reply it now is.
    const r2 = await applyInboundReply(ALICE_ID, {
      senderEmail: sender, threadId: `t-${uniq}`, messageId: `in2-${uniq}`,
      snippet: "Following up", mayCreate: true, tags: ["auto", "inbound"],
    });
    const after = (await getBoard(ALICE, ALICE_ID)).find((c) => c.id === r1.contactId)!;
    check("a follow-up matches the same card", r2.contactId === r1.contactId && !r2.created);
    check("and moves it to replied, as a reply should", after.stage === "replied");

    // The default everywhere else in the app: refuse.
    const before = (await getBoard(ALICE, ALICE_ID)).length;
    const r3 = await applyInboundReply(ALICE_ID, {
      senderEmail: `stranger${uniq}@nowhere.test`, threadId: null,
      messageId: `in3-${uniq}`, snippet: "hello",
    });
    const count = (await getBoard(ALICE, ALICE_ID)).length;
    check("without mayCreate an unknown sender is dropped", r3.matched === false);
    check("and no card is created", count === before);

    // An existing card must never be duplicated by the new path.
    const known = await addContact(ALICE, { name: "Known", channel: "email", email: `known${uniq}@x.test`, hook: "h" });
    const r4 = await applyInboundReply(ALICE_ID, {
      senderEmail: `known${uniq}@x.test`, threadId: null, messageId: `in4-${uniq}`,
      snippet: "replying to your note", mayCreate: true, tags: ["auto", "inbound"],
    });
    check("mail from someone we know matches their card", r4.contactId === known!.id && !r4.created);
  }

  console.log(failures === 0 ? "\n✓ inbound smoke passed" : `\n✗ ${failures} check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("✗ smoke-inbound failed to run:", err);
  process.exit(1);
});
