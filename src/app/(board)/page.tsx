import { redirect } from "next/navigation";
import { getAppSession, resolveViewOwner } from "@/lib/session";
import { getBoard, listTeam } from "@/lib/queries";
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
  const viewOwner = resolveViewOwner(session, owner ?? null);
  const contacts = await getBoard(session, viewOwner);
  const team = session.role === "founder" ? await listTeam(session) : [];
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
      session={{ userId: session.userId, role: session.role, name: session.name ?? "You" }}
      team={team}
      onSignOut={doSignOut}
      onReconnect={doReconnect}
    />
  );
}
