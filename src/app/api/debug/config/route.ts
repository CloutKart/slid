import { NextResponse } from "next/server";

function present(value: string | undefined): { set: boolean; length: number } {
  return { set: Boolean(value), length: value?.length ?? 0 };
}

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({
    auth: {
      NEXTAUTH_URL: process.env.NEXTAUTH_URL ?? null,
      NEXTAUTH_SECRET: present(process.env.NEXTAUTH_SECRET),
      AUTH_SECRET: present(process.env.AUTH_SECRET),
      GOOGLE_CLIENT_ID: present(process.env.GOOGLE_CLIENT_ID),
      GOOGLE_CLIENT_SECRET: present(process.env.GOOGLE_CLIENT_SECRET),
    },
    access: {
      TEAM_DOMAIN: process.env.TEAM_DOMAIN ?? null,
      ALLOWED_EMAILS: present(process.env.ALLOWED_EMAILS),
      FOUNDER_EMAIL: process.env.FOUNDER_EMAIL ?? null,
    },
    services: {
      DATABASE_URL: present(process.env.DATABASE_URL),
      TOKEN_ENCRYPTION_KEY: present(process.env.TOKEN_ENCRYPTION_KEY),
      GMAIL_WEBHOOK_SECRET: present(process.env.GMAIL_WEBHOOK_SECRET),
      GMAIL_PUBSUB_TOPIC: present(process.env.GMAIL_PUBSUB_TOPIC),
      GROQ_API_KEY: present(process.env.GROQ_API_KEY),
      GROQ_MODEL: process.env.GROQ_MODEL ?? null,
    },
  });
}
