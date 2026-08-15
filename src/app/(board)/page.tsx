import { redirect } from "next/navigation";
import { getAppSession, resolveViewOwner } from "@/lib/session";
import { getAutoMove, getBoard, listTeam } from "@/lib/queries";
import { orgLabel } from "@/lib/org";
import { signIn, signOut } from "@/lib/auth";
import Board from "./board";

export default async function BoardPage({
  searchParams,
}: {
  searchParams: Promise<{ owner?: string }>;
}) {
  const session = await getAppSession();
  if (!session) redirect("/signin");

  const { owner } = await searchParams;
  // An observer has no board of its own — it owns nothing, by design — so
  // landing here without naming someone would render an empty board with the
  // observer's own name on it. Send them to the picker instead.
  if (session.role === "observer" && !owner) redirect("/observer/members");
  // Whose boards this person may open: everyone (founder), their org (read-across),
  // or just themselves. Fetched before resolving the view so an owner id that
  // isn't on the roster falls back to their own board instead of rendering an
  // empty one with a stranger's name in the header.
  const team = await listTeam(session);
  const requested = resolveViewOwner(session, owner ?? null);
  const viewOwner =
    requested === session.userId || team.some((t) => t.id === requested) ? requested : session.userId;
  const contacts = await getBoard(session, viewOwner);
  const autoMove = await getAutoMove(session.userId);
  const viewOwnerName =
    team.find((t) => t.id === viewOwner)?.name ?? session.name ?? "You";

  async function doSignOut() {
    "use server";
    await signOut({ redirectTo: "/signin" });
  }

  async function doReconnect() {
    "use server";
    // Re-run Google OAuth to (re)grant the gmail.readonly scope + refresh token.
    await signIn("google", { redirectTo: "/" });
  }

  return (
    <Board
      key={viewOwner}
      initialContacts={contacts}
      viewOwner={viewOwner}
      viewOwnerName={viewOwnerName}
      session={{
        userId: session.userId,
        role: session.role,
        name: session.name ?? "You",
        orgLabel: orgLabel(session.email, session.org),
      }}
      observing={session.role === "observer" ? (orgLabel(null, session.org) ?? session.org ?? "team") : null}
      autoMove={autoMove}
      // Reading the clock is exactly the point: this is the moment the HTML was
      // built, and the board hydrates its relative times from it so the client's
      // first paint matches what the server sent. The purity rule guards against
      // an unstable value across re-renders, which a server component does not
      // have — it renders once, per request.
      // eslint-disable-next-line react-hooks/purity
      serverNow={Date.now()}
      team={team}
      onSignOut={doSignOut}
      onReconnect={doReconnect}
    />
  );
}
