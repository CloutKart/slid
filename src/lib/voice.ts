import { pool } from "@/lib/db";
import type { AppSession } from "@/lib/session";

// The user's writing voice. This is the single biggest lever on "does this read
// like a human wrote it": a model given two real emails you've sent will mirror
// your register, sentence length and sign-off far better than any instruction to
// "sound natural".
//
// app_user is deliberately NOT RLS-scoped (names must resolve for the founder
// read-across), so every write here is scoped by `id = session.userId` in the SQL.

export type Voice = {
  signoff: string | null; // how you actually end an email ("Shivam" / "Cheers, Shivam")
  samples: string | null; // 1-3 emails you've really written, free text
};

export const EMPTY_VOICE: Voice = { signoff: null, samples: null };

export async function getVoice(userId: string): Promise<Voice> {
  const res = await pool().query<{ voice_signoff: string | null; voice_samples: string | null }>(
    `SELECT voice_signoff, voice_samples FROM app_user WHERE id = $1`,
    [userId],
  );
  const row = res.rows[0];
  return row ? { signoff: row.voice_signoff, samples: row.voice_samples } : EMPTY_VOICE;
}

/** Own-only: scoped by session.userId, never by a caller-supplied id. */
export async function setVoice(session: AppSession, voice: Voice): Promise<Voice> {
  const res = await pool().query<{ voice_signoff: string | null; voice_samples: string | null }>(
    `UPDATE app_user SET voice_signoff = $2, voice_samples = $3
     WHERE id = $1 RETURNING voice_signoff, voice_samples`,
    [session.userId, voice.signoff?.trim() || null, voice.samples?.trim() || null],
  );
  const row = res.rows[0];
  return row ? { signoff: row.voice_signoff, samples: row.voice_samples } : EMPTY_VOICE;
}
