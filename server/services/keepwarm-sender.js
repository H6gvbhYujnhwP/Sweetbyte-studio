/**
 * keepwarm-sender.js — Phase 2: actually sending the keep-warm emails.
 *
 * Phase 1 built the audience, the generation and the review screen and stopped
 * dead there, on purpose: no send button, and no route behind one. This file is
 * the send, and it is deliberately shaped so that the dangerous parts are hard
 * to reach by accident.
 *
 * THE MODEL
 * Pressing send does not send. It creates a RUN — one row in keepwarm_runs
 * naming the approved draft, plus one row per recipient in keepwarm_recipients
 * — and dates the run a few seconds into the future. Nothing leaves the
 * building until that moment passes and a worker picks the run up. Undo is
 * therefore not a trick: for those few seconds there is genuinely nothing to
 * take back, because nothing has been sent.
 *
 * WHY ONE ROW PER RECIPIENT
 * Three things fall out of it that are otherwise impossible:
 *   1. Pressing send twice cannot double-send. A row is claimed before its
 *      message goes, so the second pass finds nothing to claim.
 *   2. A restart mid-send resumes rather than restarting. Render redeploys
 *      whenever main moves, and a 1,000-person send takes minutes.
 *   3. The Sent tab can say who the August email actually went to, not who
 *      would qualify today. The audience shifts as WorkTrackr stages change,
 *      so a live recount would quietly rewrite history.
 *
 * WHAT IT REUSES RATHER THAN REBUILDS
 *   - `sendEmail` from ses.js. Its three tracking switches all default to off,
 *     so a keep-warm email carries no pixel and no rewritten links without
 *     anyone having to remember to disable anything. That was the operator's
 *     decision: replies and opt-outs are things a person did on purpose, and an
 *     open rate is mostly Apple Mail loading an image by itself.
 *   - `isSuppressed` and `unsubUrlFor` from service-email-sender.js. One
 *     opt-out list and one signed link cover the cold intro email and every
 *     keep-warm that follows it, which is what a recipient assumes when they
 *     click unsubscribe.
 *   - `renderEmailHtml` from keepwarm-generator.js — the same renderer the
 *     review screen previews with, so what was approved is what is delivered.
 *
 * NO SILENT FALLBACKS
 * A missing from-address, an unapproved draft, an empty audience or an audience
 * larger than the cap all refuse the run with a plain reason. None of them
 * invent a default. The cap exists because an audience that jumps from 140 to
 * 4,000 is a WorkTrackr stage glitch, not a good day.
 */

import { v4 as uuid } from 'uuid';
import db from '../db.js';
import { sendEmail } from './ses.js';
import { isSuppressed, unsubUrlFor } from './service-email-sender.js';
import { buildAudience, getDraft, draftSkips, emailedThisFortnight, topicsHadByEmail, nextTopicFor, INTEREST_KEYS, RETIRED_INTERESTS, SCHEDULE_ORDER } from './keepwarm-store.js';
import { renderEmailHtml, htmlToText } from './keepwarm-generator.js';
import { examplesHtmlForDraft, draftNeedsExamples } from './keepwarm-examples.js';
import { signatureImages } from './email-signature.js';
import { londonNow, isSendDay, nextSendDay, sendDayLabel } from './keepwarm-reminders.js';

// ─────────────────────────────────────────────────────────────────────────────
// Configuration
// ─────────────────────────────────────────────────────────────────────────────

// The undo window. Clamped rather than trusted: a zero would remove undo
// altogether and a very large number would leave the operator staring at a
// screen wondering whether they had pressed the button at all.
const UNDO_SECONDS = (() => {
  const raw = Number(process.env.KEEPWARM_UNDO_SECONDS);
  if (!Number.isFinite(raw)) return 10;
  return Math.min(60, Math.max(5, Math.round(raw)));
})();

// How often the fortnightly slot comes round. Env-overridable mainly so it can
// be shortened on a test instance without editing code.
const CADENCE_DAYS = (() => {
  const raw = Number(process.env.KEEPWARM_CADENCE_DAYS);
  if (!Number.isFinite(raw) || raw < 1) return 14;
  return Math.round(raw);
})();

// Refuse rather than send if the audience is bigger than this. Set high enough
// that ordinary growth never trips it — the operator expects to reach four
// figures — and low enough that a runaway is caught before SES sees it.
const MAX_RECIPIENTS = (() => {
  const raw = Number(process.env.KEEPWARM_MAX_RECIPIENTS);
  if (!Number.isFinite(raw) || raw < 1) return 2000;
  return Math.round(raw);
})();

// Pacing. Matches the campaign sender's shape (ten at a time, a short gap
// between batches) because that combination is already proven against this SES
// account's rate limit. A thousand recipients works out at roughly two minutes.
const BATCH_SIZE = 10;
const BATCH_DELAY_MS = 800;

// These emails go out over Billy's name and from Billy's address, the same as
// the introduction they follow. Reusing the service-email variables keeps that
// true without a second set of settings to forget to fill in.
const FROM_EMAIL = process.env.KEEPWARM_FROM || process.env.SERVICE_EMAIL_FROM || '';
const FROM_NAME  = process.env.KEEPWARM_FROM_NAME || process.env.SERVICE_EMAIL_FROM_NAME || '';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ─────────────────────────────────────────────────────────────────────────────
// Schema
// ─────────────────────────────────────────────────────────────────────────────
//
// Owned here rather than in db.js or keepwarm-store.js, following the same
// pattern service-email-sender.js uses: the file that writes the rows owns the
// table, so there is one place to look when a column is in question.

db.exec(`
  CREATE TABLE IF NOT EXISTS keepwarm_runs (
    id              TEXT PRIMARY KEY,
    draft_id        TEXT NOT NULL,
    subject         TEXT NOT NULL,
    html_body       TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'queued',
    recipient_count INTEGER NOT NULL DEFAULT 0,
    send_after      TEXT NOT NULL,
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    started_at      TEXT,
    finished_at     TEXT,
    cancelled_by    TEXT,
    error           TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_kw_runs_due
    ON keepwarm_runs(status, send_after);

  CREATE TABLE IF NOT EXISTS keepwarm_recipients (
    id                  TEXT PRIMARY KEY,
    run_id              TEXT NOT NULL,
    external_company_id TEXT,
    company_name        TEXT,
    contact_name        TEXT,
    email               TEXT NOT NULL,
    stage               TEXT,
    greeting            TEXT,
    status              TEXT NOT NULL DEFAULT 'queued',
    message_id          TEXT,
    error               TEXT,
    sent_at             TEXT,
    created_at          TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_kw_recip_run
    ON keepwarm_recipients(run_id, status);
  CREATE INDEX IF NOT EXISTS idx_kw_recip_email
    ON keepwarm_recipients(email);
`);

// Added after the first runs existed. Rows queued before this fall back to
// deriving the greeting from their stored contact name at send time, which is
// what they would have done anyway.
try {
  const cols = db.prepare(`PRAGMA table_info(keepwarm_recipients)`).all().map(c => c.name);
  if (!cols.includes('greeting')) {
    db.exec(`ALTER TABLE keepwarm_recipients ADD COLUMN greeting TEXT`);
    console.log('[keepwarm] added greeting column');
  }
} catch (err) {
  console.error('[keepwarm] greeting migration failed:', err.message);
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

const normEmail = (e) => String(e || '').trim().toLowerCase();

function nowIso() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

function isoPlusSeconds(seconds) {
  return new Date(Date.now() + seconds * 1000)
    .toISOString().replace('T', ' ').slice(0, 19);
}

// "Dave Smith" → "Dave". The generated copy greets by first name and falls back
// to "there", so a missing or odd name degrades to a normal-sounding greeting
// rather than "Hi Mr D Smith-Jones (Accounts),".
function firstNameOf(contactName) {
  const t = String(contactName || '').trim().split(/\s+/)[0] || '';
  return /^[A-Za-z][A-Za-z'’-]{1,}$/.test(t) ? t : null;
}

/**
 * A run that is queued or already sending. Only one at a time is allowed —
 * two overlapping runs would mean two emails landing on the same person within
 * minutes of each other, which reads as a fault whatever the copy says.
 */
export function activeRun() {
  return db.prepare(`
    SELECT * FROM keepwarm_runs
     WHERE status IN ('queued', 'sending')
     ORDER BY created_at ASC
     LIMIT 1
  `).get() || null;
}

export function lastCompletedRun() {
  return db.prepare(`
    SELECT * FROM keepwarm_runs
     WHERE status = 'sent'
     ORDER BY COALESCE(finished_at, created_at) DESC
     LIMIT 1
  `).get() || null;
}

/**
 * When the next send day falls.
 *
 * The 2nd and 4th Tuesday of the month, from keepwarm-reminders.js — the same
 * calendar the reminder emails are driven by, so the date on the Schedule tab
 * and the date in the inbox can never disagree.
 *
 * Previously this counted CADENCE_DAYS forward from the last completed send.
 * That drifted: a send that slipped to a Thursday moved every send after it to
 * a Thursday. A named day does not drift. KEEPWARM_CADENCE_DAYS is no longer
 * used for scheduling and is kept only so an existing Render setting cannot
 * break the boot; the queue behind the first draft now lands on the send days
 * that follow it.
 */
export function nextDueDate() {
  const { date } = londonNow();
  // A send day stays open once something has gone out on it.
  //
  // It used to roll forward the moment one email was sent, back when a send day
  // meant one email. It now means one email PER TOPIC: the Website lane and the
  // Microsoft 365 lane reach different people, so both can go out on the same
  // Tuesday morning, and closing the day after the first would make the second
  // wait a fortnight for no reason.
  //
  // Nobody is at risk of two emails from this. One email per person per
  // fortnight is enforced on the server when each run is queued, whatever the
  // calendar says.
  if (isSendDay(date)) return date;

  return nextSendDay(date);
}

export function cadenceConfig() {
  return {
    cadenceDays:   CADENCE_DAYS,
    // The calendar rule in words, derived from the calendar itself. The screen
    // used to say "Every 14 days", which the 1st-and-3rd rule made untrue.
    calendarLabel: sendDayLabel(),
    undoSeconds:   UNDO_SECONDS,
    maxRecipients: MAX_RECIPIENTS,
    fromConfigured: Boolean(FROM_EMAIL && FROM_NAME),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Queueing a send
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Freeze an approved draft and its audience into a run.
 *
 * `only` is an optional array of addresses. When present the run goes to just
 * those people — the operator has unticked the rest for this one send. It is
 * intersected with the live audience rather than trusted: an address that is
 * not currently in the loop, or has unsubscribed since the screen was drawn,
 * must not become sendable by arriving in a request body.
 *
 * Returns { ok: true, runId, recipientCount, sendAfter } or
 * { ok: false, reason } where reason is one of:
 *   not_configured | no_draft | not_approved | already_sent |
 *   run_in_progress | empty_audience | no_match | over_cap
 */
/**
 * The slice of the audience one draft is allowed to reach.
 *
 * '__none' is General IT support: the people with nothing ticked, plus anyone
 * who has already had every topic they are ticked for. It is the only general
 * email there is now — the old "everyone in the loop" General email was merged
 * into it (see keepwarm-store.js).
 *
 * A draft with no lane at all is treated as General IT support. Nothing writes
 * one any more and the store moves any that are left, so this is the backstop:
 * the one outcome that must never happen is a lane-less draft quietly reaching
 * everyone, including people whose fortnight belongs to a service email.
 */
function laneOf(included, interest) {
  const key = String(interest || '').trim() || '__none';

  // WHOSE TURN IT IS, not merely who is ticked.
  //
  // Somebody ticked for Website and Custom apps is in two lanes but is only due
  // one topic at a time, and which one is decided by the order in
  // keepwarm-store.js — never by the order the operator happens to press Send.
  // Enforcing it here rather than on screen is what makes the send order stop
  // mattering: queue the nine lanes in any order and every person still gets
  // their correct next topic.
  const had = topicsHadByEmail();
  const nextFor = p => nextTopicFor(p.interests, had.get(normEmail(p.email)));

  if (key === '__none') {
    // The general email, which is also where somebody lands once they have had
    // every topic they are ticked for. They carry on hearing from Sweetbyte
    // rather than dropping out of the programme.
    return included.filter(p => !(p.interests || []).length || nextFor(p) === null);
  }
  return included.filter(p => (p.interests || []).includes(key) && nextFor(p) === key);
}

export function queueRun(draftId, { only = null, exclude = null } = {}) {
  if (!FROM_EMAIL || !FROM_NAME) {
    return { ok: false, reason: 'not_configured' };
  }

  const existing = activeRun();
  if (existing) {
    return { ok: false, reason: 'run_in_progress', runId: existing.id };
  }

  const draft = getDraft(draftId);
  if (!draft) return { ok: false, reason: 'no_draft' };
  if (draft.status === 'sent') return { ok: false, reason: 'already_sent' };
  if (draft.status !== 'approved') return { ok: false, reason: 'not_approved' };

  // A DRAFT FOR A LANE THAT NO LONGER EXISTS IS REFUSED OUTRIGHT.
  //
  // Not narrowed to nobody, not quietly widened to everybody — refused, with a
  // reason the screen can print. An approved IT support or backups draft is a
  // decision that was reversed after it was written, and the one outcome nobody
  // wants is it going out to whoever still happens to match. Retiring a lane has
  // to make its queued drafts unsendable, or retiring it did not really happen.
  if (draft.interest && draft.interest !== '__none'
      && !INTEREST_KEYS.some(x => x.key === draft.interest)) {
    return {
      ok: false,
      reason: RETIRED_INTERESTS.has(draft.interest) ? 'retired_lane' : 'unknown_lane',
      lane: draft.interest,
    };
  }

  // A Website email is there to show sites Sweetbyte has built. One with no
  // examples on it is refused here, whatever the screen thought, so it cannot
  // go out by accident. The fix is the "Add example sites" button on the email.
  if (draftNeedsExamples(draft)) return { ok: false, reason: 'no_examples' };

  const { included } = buildAudience();
  if (!included.length) return { ok: false, reason: 'empty_audience' };

  // THE LANE IS ENFORCED HERE, not on the screen.
  //
  // A draft carrying a service interest may only reach the people ticked for
  // that service. Doing it in the browser would mean a tab left open since this
  // morning, or a request built by hand, could put the Microsoft 365 email in
  // front of all 295 people — and it would look completely normal in the send
  // log afterwards. So the narrowing happens against the live audience at the
  // moment the run is queued, before the operator's ticks are even read.
  let recipients = laneOf(included, draft.interest);
  if (!recipients.length) return { ok: false, reason: 'empty_lane' };

  // ONE EMAIL PER PERSON PER FORTNIGHT, enforced here for every send — lane and
  // general alike. Somebody in two lanes gets the first one queued and is passed
  // over by the second, so the pair of emails that would otherwise land within
  // an hour of each other cannot happen. Read at the moment the run is queued
  // rather than when the screen was drawn, because the other lane may have gone
  // out while this page sat open.
  // Counted as at today's date, the same whole-day rule the Schedule card used
  // for this day — so the number on the card is the number that goes.
  const already = emailedThisFortnight(londonNow().date);
  if (already.size) {
    recipients = recipients.filter(p => !already.has(normEmail(p.email)));
    if (!recipients.length) return { ok: false, reason: 'all_had_one' };
  }

  // Who the operator unticked in the lane panel, stored against this draft
  // rather than held in the browser. A fortnight is several lane sends on the
  // same day and each one has its own list; a single shared selection cannot
  // hold nine lists at once.
  const skipped = draft.interest ? draftSkips(draft.id) : null;
  if (skipped && skipped.size) {
    recipients = recipients.filter(p => !skipped.has(normEmail(p.email)));
  }

  // Two ways to hand-pick, because the screen has two shapes of tick. "Select
  // all then untick three" sends an exclude list; "deselect all then tick
  // myself" sends an only list. Sending the resolved list instead would mean
  // the browser deciding who is in the audience, and a stale tab could then
  // mail somebody who went dead an hour ago.
  const pool = recipients;
  if (Array.isArray(only) && only.length) {
    const wanted = new Set(only.map(normEmail).filter(Boolean));
    recipients = pool.filter(p => wanted.has(normEmail(p.email)));
  } else if (Array.isArray(exclude) && exclude.length) {
    const dropped = new Set(exclude.map(normEmail).filter(Boolean));
    recipients = pool.filter(p => !dropped.has(normEmail(p.email)));
  }

  if (!recipients.length) {
    // Either everything was unticked, or every ticked address has dropped out
    // of the audience since the screen was drawn. Refusing is right: falling
    // back to the full list would be the opposite of what the ticks asked for.
    return { ok: false, reason: 'no_match' };
  }

  if (recipients.length > MAX_RECIPIENTS) {
    return { ok: false, reason: 'over_cap', count: recipients.length, cap: MAX_RECIPIENTS };
  }

  const runId = uuid();
  const sendAfter = isoPlusSeconds(UNDO_SECONDS);

  const insertRun = db.prepare(`
    INSERT INTO keepwarm_runs
      (id, draft_id, subject, html_body, status, recipient_count, send_after)
    VALUES (?, ?, ?, ?, 'queued', ?, ?)
  `);
  const insertRecipient = db.prepare(`
    INSERT INTO keepwarm_recipients
      (id, run_id, external_company_id, company_name, contact_name, email, stage, greeting, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued')
  `);

  // One transaction: a half-written run — the header with no recipients, or
  // recipients with no header — would be picked up by the worker as an empty
  // send and marked complete, quietly skipping a fortnight.
  const write = db.transaction(() => {
    insertRun.run(runId, draft.id, draft.subject, draft.html_body, recipients.length, sendAfter);
    for (const p of recipients) {
      insertRecipient.run(
        uuid(), runId,
        p.externalCompanyId || null,
        p.companyName || null,
        p.contactName || null,
        normEmail(p.email),
        p.stage || null,
        // Frozen with the row. The greeting a person got is then a fact you can
        // read back weeks later, not something recomputed from a contact name
        // that may have changed in WorkTrackr since.
        p.greeting || null,
      );
    }
  });
  write();

  const partial = recipients.length !== included.length;
  console.log(
    `[keepwarm] run ${runId} queued — ${recipients.length} recipient(s)`
    + (partial ? ` (hand-picked from ${included.length} in the loop)` : '')
    + `, sending after ${sendAfter}`
  );

  // Fire when the window closes rather than waiting for the next tick. The
  // ticker is the safety net if the process restarts inside the window.
  setTimeout(() => {
    processDue().catch(err =>
      console.error('[keepwarm] post-undo send failed:', err && err.stack || err));
  }, UNDO_SECONDS * 1000 + 500).unref?.();

  return {
    ok: true, runId, sendAfter,
    recipientCount: recipients.length,
    audienceCount: included.length,
    partial,
    undoSeconds: UNDO_SECONDS,
  };
}

/**
 * Send one copy of a draft to a single address, immediately.
 *
 * Deliberately NOT a run. It writes nothing to keepwarm_runs, marks no
 * recipients, does not touch the draft's status and never appears in the Sent
 * tab. That matters: the obvious way to test — untick everyone but yourself on
 * a real send — marks the draft sent and it can never go to the other people
 * afterwards. A good email gets burned proving the plumbing works, and nobody
 * notices for a fortnight.
 *
 * The suppression list is still honoured. A test is a real email arriving in a
 * real inbox, and "it was only a test" is not a defence to someone who asked
 * not to be emailed.
 */
export async function sendTest({ draftId, toEmail }) {
  if (!FROM_EMAIL || !FROM_NAME) return { ok: false, reason: 'not_configured' };

  const email = normEmail(toEmail);
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return { ok: false, reason: 'bad_email' };
  }

  const draft = getDraft(draftId);
  if (!draft) return { ok: false, reason: 'no_draft' };

  if (isSuppressed(email)) return { ok: false, reason: 'suppressed' };

  const html = renderEmailHtml({
    bodyHtml:  draft.html_body,
    unsubUrl:  unsubUrlFor(email),
    firstName: null,
    // The example websites frozen onto this draft, so a test send is the real
    // email and not a version of it with the last line missing.
    examplesHtml: examplesHtmlForDraft(draft.id),
    // The signature's pictures travel inside the message. Outlook blocks
    // remote images on mail from outside the recipient's organisation, so a
    // hosted logo arrives as a placeholder nobody clicks.
    inline:    true,
  });

  try {
    const { messageId } = await sendEmail({
      to:        email,
      fromName:  FROM_NAME,
      fromEmail: FROM_EMAIL,
      replyTo:   FROM_EMAIL,
      // Marked in the subject so a test sitting in the inbox next to the real
      // thing a fortnight later cannot be mistaken for it.
      subject:   `[TEST] ${draft.subject}`,
      htmlBody:  html,
      plainBody: htmlToText(html),
      inlineImages: signatureImages(),
      // The Unsubscribe button Gmail and Outlook draw beside the sender's name.
      // Same signed link as the one in the email, so both routes end at the
      // same opt-out. A test send carries it too, because a test that behaves
      // differently from a real send proves nothing.
      listUnsubscribeUrl: unsubUrlFor(email),
    });
    console.log(`[keepwarm] test of draft ${draftId} sent to ${email}`);
    return { ok: true, messageId: messageId || null };
  } catch (err) {
    const msg = (err && err.message) ? err.message.slice(0, 500) : 'send failed';
    console.error('[keepwarm] test send failed:', msg);
    return { ok: false, reason: 'send_failed', detail: msg };
  }
}

/**
 * The Read button on the Schedule tab: one approved email, exactly as one real
 * recipient would get it.
 *
 * Built with the same renderEmailHtml call the real send makes, with the same
 * greeting rule, the same frozen example websites, signature, opt-out line and
 * disclaimer. Two deliberate differences, both invisible to the eye:
 *   - The unsubscribe link points nowhere. The real one is a signed link that
 *     works for whoever clicks it, and a preview must not be able to opt a real
 *     person out because the operator clicked the wrong thing.
 *   - The signature pictures load from the website rather than travelling
 *     inside the message, because a browser cannot show an attached picture.
 *     They are the same pictures.
 *
 * The sample person is the first one on this email's own list right now —
 * the lane for a lane email, the whole loop for a general one, minus anyone
 * unticked for this draft. If the list is empty the greeting falls back to
 * "there", which is exactly what an unnamed recipient would see, and the
 * screen says so rather than inventing a name.
 *
 * Read only. Nothing is written anywhere.
 */
//
// `forEmail` picks whose copy to show, from the "Who gets it" list on screen.
// It is only honoured if that address is actually on this email's list; an
// address that is not falls back to the first person rather than showing a
// copy nobody will receive.
//
// The list comes back with every person's greeting, worked out by the same
// rule the real send uses, so a wrong or missing name can be spotted before
// the email goes rather than after.
export function readCopy(draftId, forEmail = null) {
  const draft = getDraft(draftId);
  if (!draft) return { ok: false, reason: 'no_draft' };

  const greetingFor = (p) => p.greeting || firstNameOf(p.contactName) || null;

  let people = [];
  try {
    const { included } = buildAudience();
    people = laneOf(included, draft.interest);
    const skipped = draft.interest ? draftSkips(draft.id) : null;
    if (skipped && skipped.size) {
      people = people.filter(p => !skipped.has(normEmail(p.email)));
    }
  } catch (err) {
    // The preview is still worth showing with a generic greeting; the screen
    // is told there was no sample rather than given a made-up one.
    console.error('[keepwarm] read copy: audience lookup failed:', err.message);
    people = [];
  }

  const wanted = forEmail ? normEmail(forEmail) : null;
  const sample = (wanted && people.find(p => normEmail(p.email) === wanted)) || people[0] || null;
  const listSize = people.length;

  const firstName = sample ? greetingFor(sample) : null;

  const html = renderEmailHtml({
    bodyHtml:     draft.html_body,
    unsubUrl:     '#',
    firstName,
    examplesHtml: examplesHtmlForDraft(draft.id),
    inline:       false,
  });

  return {
    ok: true,
    draftId:  draft.id,
    status:   draft.status,
    subject:  draft.subject,
    from:     (FROM_EMAIL && FROM_NAME) ? { name: FROM_NAME, email: FROM_EMAIL } : null,
    to: sample ? {
      name:    sample.contactName || null,
      email:   normEmail(sample.email),
      company: sample.companyName || null,
    } : null,
    greetingName: firstName || 'there',
    listSize,
    people: people.map(p => ({
      name:     p.contactName || null,
      email:    normEmail(p.email),
      company:  p.companyName || null,
      greeting: greetingFor(p) || 'there',
    })),
    html,
  };
}

/**
 * Undo. Only bites while the run is still queued — once the worker has claimed
 * it the first messages are with SES and there is nothing to recall.
 */
export function cancelRun(runId, by = 'operator') {
  const res = db.prepare(`
    UPDATE keepwarm_runs
       SET status = 'cancelled', cancelled_by = ?, finished_at = datetime('now')
     WHERE id = ? AND status = 'queued'
  `).run(String(by), String(runId));

  if (!res.changes) return { ok: false, reason: 'too_late' };

  db.prepare(`
    UPDATE keepwarm_recipients
       SET status = 'cancelled'
     WHERE run_id = ? AND status = 'queued'
  `).run(String(runId));

  console.log(`[keepwarm] run ${runId} cancelled during the undo window`);
  return { ok: true };
}

// ─────────────────────────────────────────────────────────────────────────────
// Sending
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Send everything that is due.
 *
 * Picks up two kinds of run: a queued one whose undo window has closed, and a
 * run left half-sent by a restart. The second is why recipients are claimed
 * individually — resuming means "send the ones still marked queued", which is
 * correct whether the process died after ten of them or after nine hundred.
 */
export async function processDue() {
  const results = { runs: 0, sent: 0, failed: 0, suppressed: 0 };

  const due = db.prepare(`
    SELECT * FROM keepwarm_runs
     WHERE (status = 'queued' AND send_after <= ?)
        OR status = 'sending'
     ORDER BY created_at ASC
  `).all(nowIso());

  for (const run of due) {
    // Claim the run. The WHERE clause is the lock: if a second caller got here
    // first, changes is 0 and this one leaves it alone.
    if (run.status === 'queued') {
      const claimed = db.prepare(`
        UPDATE keepwarm_runs
           SET status = 'sending', started_at = COALESCE(started_at, datetime('now'))
         WHERE id = ? AND status = 'queued'
      `).run(run.id);
      if (!claimed.changes) continue;
    }

    results.runs += 1;
    const runResult = await sendRun(run);
    results.sent       += runResult.sent;
    results.failed     += runResult.failed;
    results.suppressed += runResult.suppressed;
  }

  return results;
}

async function sendRun(run) {
  const out = { sent: 0, failed: 0, suppressed: 0 };

  // The example websites frozen onto the draft this run came from. Read once
  // for the whole run rather than per recipient: everybody on one send sees the
  // same pair, which is the whole of the rotation decision.
  const frozenExamples = examplesHtmlForDraft(run.draft_id);

  const pending = db.prepare(`
    SELECT * FROM keepwarm_recipients
     WHERE run_id = ? AND status = 'queued'
     ORDER BY created_at ASC
  `).all(run.id);

  const claim = db.prepare(`
    UPDATE keepwarm_recipients SET status = 'sending'
     WHERE id = ? AND status = 'queued'
  `);
  const markSent = db.prepare(`
    UPDATE keepwarm_recipients
       SET status = 'sent', message_id = ?, sent_at = datetime('now'), error = NULL
     WHERE id = ?
  `);
  const markFailed = db.prepare(`
    UPDATE keepwarm_recipients SET status = 'failed', error = ? WHERE id = ?
  `);
  const markSuppressed = db.prepare(`
    UPDATE keepwarm_recipients SET status = 'suppressed', error = ? WHERE id = ?
  `);

  for (let i = 0; i < pending.length; i += BATCH_SIZE) {
    // Cancelling mid-send is not offered in the UI, but a row edited by hand or
    // a future stop button should take effect at the next batch rather than
    // after the last message.
    const state = db.prepare('SELECT status FROM keepwarm_runs WHERE id = ?').get(run.id);
    if (!state || state.status !== 'sending') break;

    const batch = pending.slice(i, i + BATCH_SIZE);

    await Promise.all(batch.map(async (r) => {
      if (!claim.run(r.id).changes) return; // someone else has it

      // Re-checked here, not just when the run was queued. Somebody can
      // unsubscribe during the undo window or midway through a long send, and
      // the whole point of an opt-out is that it takes effect immediately.
      if (isSuppressed(r.email)) {
        markSuppressed.run('unsubscribed before send', r.id);
        out.suppressed += 1;
        return;
      }

      try {
        const html = renderEmailHtml({
          bodyHtml:  run.html_body,
          unsubUrl:  unsubUrlFor(r.email),
          // Read from the draft this run was frozen from, so what goes out is
          // the pair that was on screen when it was approved. Editing the list
          // of sites afterwards changes the next email, never this one.
          examplesHtml: frozenExamples,
          // Pictures embedded, exactly as in the test send above.
          inline:    true,
          // The greeting stored when the run was frozen. Older rows have none,
          // so they fall back to the contact name the way they always did.
          firstName: r.greeting || firstNameOf(r.contact_name),
        });

        // Tracking flags are left at their defaults, which are all false. No
        // pixel, no rewritten links — the operator's decision, recorded at the
        // top of this file.
        const { messageId } = await sendEmail({
          to:        r.email,
          toName:    r.contact_name || null,
          fromName:  FROM_NAME,
          fromEmail: FROM_EMAIL,
          replyTo:   FROM_EMAIL,
          subject:   run.subject,
          htmlBody:  html,
          plainBody: htmlToText(html),
          inlineImages: signatureImages(),
          // The Unsubscribe button Gmail and Outlook draw beside the sender's
          // name. It is the same signed link that is in the email, so both
          // routes end at the same opt-out and neither can miss the other.
          // Bulk senders are expected to carry it; without it a reader who
          // wants out reaches for "junk" instead, which costs the domain.
          listUnsubscribeUrl: unsubUrlFor(r.email),
        });

        markSent.run(messageId || null, r.id);
        out.sent += 1;
      } catch (err) {
        const msg = (err && err.message) ? err.message.slice(0, 500) : 'send failed';
        markFailed.run(msg, r.id);
        out.failed += 1;
        console.error(`[keepwarm] send to ${r.email} failed:`, msg);
      }
    }));

    if (i + BATCH_SIZE < pending.length) await sleep(BATCH_DELAY_MS);
  }

  // Anything still marked sending belongs to a batch that died mid-flight.
  // Put it back so a later sweep retries it rather than leaving it stranded.
  db.prepare(`
    UPDATE keepwarm_recipients SET status = 'queued'
     WHERE run_id = ? AND status = 'sending'
  `).run(run.id);

  const remaining = db.prepare(`
    SELECT COUNT(*) AS n FROM keepwarm_recipients
     WHERE run_id = ? AND status = 'queued'
  `).get(run.id).n;

  if (remaining === 0) {
    db.prepare(`
      UPDATE keepwarm_runs
         SET status = 'sent', finished_at = datetime('now')
       WHERE id = ? AND status = 'sending'
    `).run(run.id);

    // The draft is marked sent only once every message has gone, so a draft can
    // never show as sent while part of its audience is still waiting.
    db.prepare(`
      UPDATE keepwarm_drafts
         SET status = 'sent', sent_at = datetime('now')
       WHERE id = ?
    `).run(run.draft_id);

    console.log(`[keepwarm] run ${run.id} finished — ${out.sent} sent, ${out.failed} failed, ${out.suppressed} suppressed`);
  }

  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// Reading, for the Schedule and Sent tabs
// ─────────────────────────────────────────────────────────────────────────────

/**
 * What the Schedule tab shows: the run in flight if there is one, the next due
 * date, and the approved drafts lined up behind it with a projected date each.
 *
 * Each email's count is "who qualifies on its own send day", counted in whole
 * days, so it does not change with the time of day somebody looks. The real
 * list is still worked out fresh when the operator presses send, by the same
 * rule — a projection presented as a fact is how somebody ends up surprised by
 * who got an email.
 */
export function schedule(limit = 10) {
  const active = activeRun();
  const due = nextDueDate();
  const { included } = buildAudience();

  // SCHEDULE_ORDER comes from keepwarm-store.js, which is also what the up/down
  // arrows sort by. One definition, so an arrow cannot move a draft past a
  // neighbour the screen was not showing it next to.
  const approved = db.prepare(`
    SELECT id, subject, created_at, approved_at, schedule_position, interest, send_on
      FROM keepwarm_drafts
     WHERE status = 'approved'
     ORDER BY ${SCHEDULE_ORDER}
     LIMIT ?
  `).all(Math.max(1, Math.min(50, limit)));

  // Slot dates run forward from whichever is later: the next due date, or
  // today. A due date in the past means the slot is open now, not overdue by a
  // fortnight's worth of catching up.
  const startMs = Math.max(
    due ? Date.parse(due + 'T00:00:00Z') : Date.now(),
    Date.now(),
  );

  // WHICH DAY EACH EMAIL LANDS ON
  //
  // Several emails can share a send day now, because a lane email reaches only
  // the people whose turn that topic is. Website and Microsoft 365 on the same
  // Tuesday cannot reach the same person — the rotation decided that before
  // either was written — so there is no reason to make them wait a fortnight
  // for each other.
  //
  // General IT support is a lane like the others since the merge, so it sits
  // on the same day as the service emails: the rotation means nobody is due
  // both.
  //
  // What can NOT share a day is two emails of the SAME type. The second would
  // reach nobody — the first takes everybody in that lane and the fortnight
  // rule stops anybody getting two — so it moves to the next send day. That
  // matters most for General IT support, where several approved drafts are
  // normal; it used to be handled by giving every general email a day of its
  // own.
  //
  // A draft pinned to a day by hand overrules all of this for itself. The
  // grouping is a sensible default, not a rule, and the screen lets any email
  // be moved to another Tuesday.
  const firstDay = nextSendDay(new Date(startMs).toISOString().slice(0, 10))
    || new Date(startMs).toISOString().slice(0, 10);

  const dayAfter = (ymd) => {
    const after = new Date(ymd + 'T12:00:00Z');
    after.setUTCDate(after.getUTCDate() + 1);
    return nextSendDay(after.toISOString().slice(0, 10)) || ymd;
  };

  // Which days each type already has an email on. Seeded with the pinned
  // ones, so an automatic email never lands on a day a hand-pinned email of
  // the same type already holds.
  const typeOf = (d) => d.interest || '__none';
  const daysByType = new Map();
  const take = (type, day) => {
    if (!daysByType.has(type)) daysByType.set(type, new Set());
    daysByType.get(type).add(day);
  };
  for (const d of approved) if (d.send_on) take(typeOf(d), d.send_on);

  const slotDates = approved.map((d) => {
    // Pinned by hand. Never moved, even onto a day that already has an email
    // of the same type: the screen shows what that costs, and overruling
    // somebody's explicit choice silently would be worse than letting them see
    // it.
    if (d.send_on) return d.send_on;

    // The first send day this type does not already have an email on.
    const type = typeOf(d);
    const used = daysByType.get(type) || new Set();
    let day = firstDay;
    for (let guard = 0; used.has(day) && guard < 200; guard += 1) day = dayAfter(day);
    take(type, day);
    return day;
  });

  // Who has already had one, counted as at EACH email's own send day rather
  // than as at this minute. Read once per day, not once per row.
  const alreadyByDay = new Map();
  const alreadyFor = (day) => {
    if (!alreadyByDay.has(day)) alreadyByDay.set(day, emailedThisFortnight(day));
    return alreadyByDay.get(day);
  };

  // Everybody an earlier email on the SAME DAY would reach.
  //
  // Without this, a general email parked behind the lane emails would promise
  // 317 people and deliver five, because the fortnight rule stops anybody
  // getting two — and the person pressing Send would only find out afterwards.
  // Counted here so the number on the screen is the number that goes out.
  const claimedByDay = new Map();

  const slots = approved.map((d, idx) => {
    const day = slotDates[idx];
    const when = new Date(day + 'T12:00:00Z');

    const claimed = claimedByDay.get(day) || new Set();
    const alreadyEmailed = alreadyFor(day);
    const reaches = whoFor(d, included, alreadyEmailed, claimed);
    for (const e of reaches) claimed.add(e);
    claimedByDay.set(day, claimed);
    return {
      draftId:        d.id,
      subject:        d.subject,
      date:           when.toISOString().slice(0, 10),
      // Sendable when its day has arrived — not only when it is top of the
      // queue. Several emails can sit on one day now, and each is its own
      // decision to press.
      dueNow:         day <= londonNow().date,
      // A lane draft is counted against its own lane, minus anybody unticked
      // for it. Showing the whole loop's headcount next to a Microsoft 365
      // email would be the screen promising a send the server would refuse to
      // make.
      interest:       d.interest || null,
      projectedCount: reaches.length,
      // Pinned to this day by hand, rather than put there by the grouping.
      pinned:         !!d.send_on,
      // How many this email would have reached had it been on a day of its own.
      // Shown next to the count when the two differ, so a small number on a big
      // email explains itself instead of looking like people have gone missing.
      countAlone:     countFor(d, included, alreadyEmailed),
      // Whether the arrows are pressable. Worked out here rather than in the
      // browser because the browser only ever sees `limit` rows — with more
      // approved drafts than that, the last row on screen is not the last row
      // in the queue, and a greyed-out arrow would be a lie.
      canMoveUp:      idx > 0,
      canMoveDown:    idx < approved.length - 1,
      // Queue position, kept so the sort below can keep queue order within a day.
      queueIndex:     idx,
    };
  });

  // Shown by DATE, queue order within each day. The screen starts a new date
  // heading whenever the date changes from one row to the next, so a list in
  // queue order showed "Tue 3 Nov" twice once same-type emails were spread
  // over different days — and an email moved to another day stayed where it
  // was in the list, looking as though it had not moved. The arrows still move
  // an email in the queue, which decides which of two same-type emails goes
  // first.
  slots.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.queueIndex - b.queueIndex));

  return {
    activeRun: active
      ? {
          id: active.id,
          status: active.status,
          subject: active.subject,
          recipientCount: active.recipient_count,
          sendAfter: active.send_after,
          progress: runProgress(active.id),
        }
      : null,
    nextDueDate: due,
    audienceCount: included.length,
    // How many of the loop have already had their one email this fortnight, so
    // the screen can explain a headcount that is smaller than the audience
    // instead of leaving it looking like people have gone missing. Counted as
    // at the next send day, like the cards.
    hadOneThisFortnight: alreadyFor(firstDay).size,
    slots,
    // The Tuesdays an email can be moved to, for the day picker on each row.
    // Worked out here because the calendar rule lives here; the screen should
    // not be doing date arithmetic of its own and getting a different answer.
    sendDays: (() => {
      const out = [];
      let d = firstDay;
      for (let i = 0; i < 6; i += 1) {
        out.push(d);
        d = dayAfter(d);
      }
      return out;
    })(),
    config: cadenceConfig(),
  };
}

/**
 * Pin an approved draft to a send day, or let the queue place it again.
 *
 * Refuses a day that is not a send day and a day in the past, rather than
 * quietly rounding to the nearest one: "it went out on a Wednesday" is not
 * something to discover afterwards.
 */
export function setDraftSendDay(draftId, ymd) {
  const row = db.prepare(`SELECT id, status FROM keepwarm_drafts WHERE id = ?`).get(String(draftId || ''));
  if (!row) return { error: 'That email is not in the queue any more.' };
  if (row.status !== 'approved') return { error: 'Only an approved email can be given a day.' };

  const day = String(ymd || '').trim();

  // Empty puts it back under the queue's own grouping.
  if (!day) {
    db.prepare(`UPDATE keepwarm_drafts SET send_on = NULL WHERE id = ?`).run(row.id);
    return { id: row.id, sendOn: null };
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return { error: 'That is not a date Studio understands.' };
  if (!isSendDay(day)) return { error: `${day} is not a send day. ${sendDayLabel()}.` };
  if (day < londonNow().date) return { error: 'That day has already been and gone.' };

  db.prepare(`UPDATE keepwarm_drafts SET send_on = ? WHERE id = ?`).run(day, row.id);
  return { id: row.id, sendOn: day };
}

/**
 * Who one approved draft would actually reach, as the queue stands.
 *
 * `claimed` is everybody an earlier email on the same day already takes. The
 * server applies the same rule at send time, so this is a projection of what
 * will happen rather than a separate opinion about it.
 */
function whoFor(draft, included, already, claimed) {
  let pool = laneOf(included, draft.interest);
  if (already && already.size) pool = pool.filter(p => !already.has(normEmail(p.email)));
  if (claimed && claimed.size) pool = pool.filter(p => !claimed.has(normEmail(p.email)));
  if (draft.interest) {
    const skipped = draftSkips(draft.id);
    if (skipped.size) pool = pool.filter(p => !skipped.has(normEmail(p.email)));
  }
  return pool.map(p => normEmail(p.email));
}

/**
 * How many people one approved draft would actually reach, as the queue stands.
 */
function countFor(draft, included, already) {
  let pool = laneOf(included, draft.interest);
  // The same fortnight rule the send applies. Without it the queue would promise
  // 303 people for an email that will reach 299, and the number on the Schedule
  // screen is the number the operator is agreeing to.
  if (already && already.size) pool = pool.filter(p => !already.has(normEmail(p.email)));
  if (!draft.interest) return pool.length;
  const skipped = draftSkips(draft.id);
  return skipped.size ? pool.filter(p => !skipped.has(normEmail(p.email))).length : pool.length;
}

function runProgress(runId) {
  const row = db.prepare(`
    SELECT
      COUNT(*)                                                   AS total,
      SUM(CASE WHEN status = 'sent'       THEN 1 ELSE 0 END)     AS sent,
      SUM(CASE WHEN status = 'failed'     THEN 1 ELSE 0 END)     AS failed,
      SUM(CASE WHEN status = 'suppressed' THEN 1 ELSE 0 END)     AS suppressed
    FROM keepwarm_recipients WHERE run_id = ?
  `).get(runId);
  return {
    total:      row.total || 0,
    sent:       row.sent || 0,
    failed:     row.failed || 0,
    suppressed: row.suppressed || 0,
  };
}

/**
 * What the Sent tab shows. Opt-outs are counted as unsubscribes recorded after
 * the run went out — the number that says a piece of copy misfired.
 */
export function sentRuns(limit = 20) {
  const runs = db.prepare(`
    SELECT * FROM keepwarm_runs
     WHERE status IN ('sent', 'cancelled')
     ORDER BY COALESCE(finished_at, created_at) DESC
     LIMIT ?
  `).all(Math.max(1, Math.min(100, limit)));

  return runs.map(r => {
    const p = runProgress(r.id);

    // Opt-outs attributable to this send: an address that was on it and
    // unsubscribed after it left. Attribution by time is imperfect — somebody
    // could have opted out from an older email the same afternoon — so the
    // screen calls this "opt-outs since", not "opt-outs caused by".
    const optOuts = db.prepare(`
      SELECT COUNT(*) AS n
        FROM service_email_unsubscribes u
        JOIN keepwarm_recipients kr
          ON kr.email = u.email AND kr.run_id = ?
       WHERE u.unsubscribed_at >= COALESCE(?, ?)
    `).get(r.id, r.started_at, r.created_at).n;

    return {
      id:         r.id,
      subject:    r.subject,
      status:     r.status,
      sentAt:     r.finished_at || r.created_at,
      total:      p.total,
      sent:       p.sent,
      failed:     p.failed,
      suppressed: p.suppressed,
      optOuts,
    };
  });
}

/**
 * The people on one run, for the drill-down. Capped because a thousand rows
 * through the admin API is a slow page nobody reads to the bottom of.
 */
export function runRecipients(runId, limit = 1000) {
  return db.prepare(`
    SELECT company_name, contact_name, email, stage, greeting, status, sent_at, error
      FROM keepwarm_recipients
     WHERE run_id = ?
     ORDER BY company_name IS NULL, company_name ASC, email ASC
     LIMIT ?
  `).all(String(runId), Math.max(1, Math.min(2000, limit)));
}
