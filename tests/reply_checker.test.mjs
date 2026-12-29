import test from 'node:test';
import assert from 'node:assert/strict';
import {
  imapConfig,
  inferImapHost,
  matchReplyToApplication,
  classifyReply,
  extractPlainTextPreview,
  buildReplyIssue,
  processMailboxMessages,
  safeImapErrorCode,
} from '../scripts/check-replies.mjs';

const sentApps = [
  {
    scheduled_email_id: 'se-1',
    opportunity_id: 'opp-1',
    recipient: 'recruiting@acme-ai.com',
    subject: 'Application — AI Research Intern',
    sent_at: '2026-12-28T10:00:00Z',
    provider_message_id: '<msg-001@gmail.com>',
    organization: 'Acme AI',
    position: 'AI Research Intern',
  },
  {
    scheduled_email_id: 'se-2',
    opportunity_id: 'opp-2',
    recipient: 'prof.dupont@gmail.com',
    subject: 'Candidature Stage PFE Deep Learning',
    sent_at: '2026-12-28T12:00:00Z',
    provider_message_id: '<msg-002@gmail.com>',
    organization: 'Labo IA',
    position: 'Stage PFE Deep Learning',
  },
];

test('imapConfig infers provider host, supports overrides, and returns null when incomplete', () => {
  assert.equal(inferImapHost('alice@gmail.com'), 'imap.gmail.com');
  assert.equal(inferImapHost('alice@outlook.com'), 'outlook.office365.com');
  assert.equal(inferImapHost('alice@yahoo.fr'), 'imap.mail.yahoo.com');

  const cfg = imapConfig(1, {
    SENDER_1_ADDRESS: 'User@Gmail.com',
    SENDER_1_APP_PASSWORD: 'app-password',
  });
  assert.deepEqual(cfg, {
    slot: 1,
    address: 'user@gmail.com',
    password: 'app-password',
    host: 'imap.gmail.com',
    port: 993,
  });

  const custom = imapConfig(2, {
    SENDER_2_ADDRESS: 'me@domain.org',
    SENDER_2_APP_PASSWORD: 'secret',
    SENDER_2_IMAP_HOST: 'imap.custom.org',
    SENDER_2_IMAP_PORT: '1993',
  });
  assert.equal(custom.host, 'imap.custom.org');
  assert.equal(custom.port, 1993);

  assert.equal(imapConfig(3, { SENDER_3_ADDRESS: 'only@gmail.com' }), null);
});

test('matchReplyToApplication matches by thread id, exact recipient, domain+subject, and bounces', () => {
  // Thread match (even from a different recruiter email at another domain)
  const byThread = matchReplyToApplication({
    fromAddress: 'sarah@partner-recruiting.io',
    inReplyTo: '<msg-001@gmail.com>',
    subject: 'Re: Quick question',
    receivedAt: '2026-12-28T14:00:00Z',
  }, sentApps, 'me1@gmail.com');
  assert.equal(byThread?.app.opportunity_id, 'opp-1');
  assert.equal(byThread?.matchedBy, 'thread_id');

  // Exact recipient match
  const byRecip = matchReplyToApplication({
    fromAddress: 'Prof Dupont <prof.dupont@gmail.com>',
    subject: 'Votre candidature',
    receivedAt: '2026-12-28T15:00:00Z',
  }, sentApps, 'me1@gmail.com');
  assert.equal(byRecip?.app.opportunity_id, 'opp-2');
  assert.equal(byRecip?.matchedBy, 'exact_recipient');

  // Corporate domain + subject match (another person at acme-ai.com replies)
  const byDomain = matchReplyToApplication({
    fromAddress: 'lead-ml@acme-ai.com',
    subject: 'Re: Application — AI Research Intern',
    receivedAt: '2026-12-28T16:00:00Z',
  }, sentApps, 'me1@gmail.com');
  assert.equal(byDomain?.app.opportunity_id, 'opp-1');
  assert.equal(byDomain?.matchedBy, 'domain_and_subject');

  // Freemail domain collision must NOT match unrelated gmail senders
  const freemailCollision = matchReplyToApplication({
    fromAddress: 'stranger@gmail.com',
    subject: 'Re: Candidature Stage PFE Deep Learning',
    receivedAt: '2026-12-28T16:00:00Z',
  }, sentApps, 'me1@gmail.com');
  assert.equal(freemailCollision, null);

  // Delivery bounce matching recipient inside snippet
  const byBounce = matchReplyToApplication({
    fromAddress: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>',
    subject: 'Delivery Status Notification (Failure)',
    snippet: 'Address not found: Your message was not delivered to recruiting@acme-ai.com.',
    receivedAt: '2026-12-28T10:02:00Z',
  }, sentApps, 'me1@gmail.com');
  assert.equal(byBounce?.app.opportunity_id, 'opp-1');
  assert.equal(byBounce?.matchedBy, 'bounce_recipient');

  // Self-sent message is ignored
  const selfMsg = matchReplyToApplication({
    fromAddress: 'me1@gmail.com',
    inReplyTo: '<msg-001@gmail.com>',
    receivedAt: '2026-12-28T16:00:00Z',
  }, sentApps, 'me1@gmail.com');
  assert.equal(selfMsg, null);

  // Message received BEFORE the application was sent is ignored
  const tooOld = matchReplyToApplication({
    fromAddress: 'recruiting@acme-ai.com',
    subject: 'Re: Application — AI Research Intern',
    receivedAt: '2026-12-27T10:00:00Z',
  }, sentApps, 'me1@gmail.com');
  assert.equal(tooOld, null);
});

test('classifyReply distinguishes human replies, bounces, auto-receipts, and interview invites from noreply', () => {
  assert.deepEqual(
    classifyReply({
      fromAddress: 'sarah@acme-ai.com',
      subject: 'Re: Application — AI Research Intern',
      snippet: 'Hi Yassine, thanks for reaching out! Are you free Thursday at 14:00 for a quick chat?',
    }),
    { kind: 'human_reply', isAutoReply: false, reason: 'human_reply' }
  );

  assert.equal(
    classifyReply({
      fromAddress: 'mailer-daemon@googlemail.com',
      subject: 'Delivery Status Notification (Failure)',
      snippet: '550 5.1.1 User unknown',
    }).kind,
    'bounce'
  );

  assert.equal(
    classifyReply({
      fromAddress: 'noreply@acme-ai.com',
      subject: 'Thank you for applying to Acme AI',
      snippet: 'This is an automated email. We have received your application and will review it soon.',
      headers: { 'auto-submitted': 'auto-replied' },
    }).isAutoReply,
    true
  );

  assert.equal(
    classifyReply({
      fromAddress: 'rh@entreprise.fr',
      subject: 'Réponse automatique : Absence du bureau',
      snippet: 'Je suis actuellement absent jusqu au 5 janvier.',
    }).isAutoReply,
    true
  );

  // Critical safety guard: ATS noreply@ sending an interview invite MUST notify!
  const atsInvite = classifyReply({
    fromAddress: 'no-reply@greenhouse.io',
    subject: 'Next steps — Interview invitation for AI Research Intern',
    snippet: 'We would like to invite you to schedule a call using this link: https://calendly.com/acme/30m',
    headers: { 'auto-submitted': 'auto-generated' },
  });
  assert.equal(atsInvite.isAutoReply, false);
  assert.equal(atsInvite.kind, 'human_reply');
});

test('extractPlainTextPreview decodes multipart MIME, quoted-printable, HTML fallback, and strips reply quotes', () => {
  const rawMultipart = [
    'Content-Type: multipart/alternative; boundary="bnd123"',
    '',
    '--bnd123',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    'Bonjour Yassine,=0D=0ANous souhaitons planifier un entretien cette semaine.=0D=0A',
    'On Mon, Dec 28, 2026 at 10:00 AM Yassine wrote:',
    '> Original application text that should be stripped',
    '--bnd123',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<p>HTML version</p>',
    '--bnd123--',
  ].join('\r\n');

  const preview = extractPlainTextPreview(rawMultipart);
  assert.match(preview, /Bonjour Yassine/);
  assert.match(preview, /planifier un entretien/);
  assert.doesNotMatch(preview, /Original application text/);

  const rawHtmlOnly = [
    'Content-Type: text/html; charset=utf-8',
    '',
    '<html><style>body{color:red}</style><body><p>Hello&nbsp;there!</p><div>Next&amp;step</div></body></html>',
  ].join('\r\n');
  const htmlPreview = extractPlainTextPreview(rawHtmlOnly);
  assert.match(htmlPreview, /Hello there!/);
  assert.match(htmlPreview, /Next&step/);
  assert.doesNotMatch(htmlPreview, /color:red/);
});

test('processMailboxMessages enforces strict zero-noise on unmatched & auto-replies and notifies only real replies', async () => {
  const recorded = [];
  const issues = [];
  const attached = [];
  const deleted = [];

  // Case 1: Only unrelated newsletter + automated receipt -> ZERO GitHub issues
  const quietStats = await processMailboxMessages({
    userId: 'user-1',
    senderSlot: 1,
    senderAddress: 'sender1@gmail.com',
    messages: [
      {
        uid: '100',
        fromAddress: 'newsletter@tech.io',
        subject: 'Weekly AI News',
        snippet: 'Top 10 papers this week',
        receivedAt: '2026-12-28T13:00:00Z',
      },
      {
        uid: '101',
        fromAddress: 'recruiting@acme-ai.com',
        subject: 'Thank you for applying',
        snippet: 'This is an automated email. We have received your application.',
        headers: { 'auto-submitted': 'auto-replied' },
        receivedAt: '2026-12-28T13:05:00Z',
      },
    ],
    sentApps,
    seenUids: new Set(),
    inboxConfigured: true,
    mention: 'Yassine-Benchekroun',
    recordReply: async (args) => { recorded.push(args); return { recorded: true, id: `ev-${args.p_message_uid}` }; },
    createIssue: async (payload) => { issues.push(payload); return { number: 42 }; },
    attachIssueToReply: async (id, num) => { attached.push([id, num]); },
    deleteUnnotifiedReply: async (id) => { deleted.push(id); },
  });

  assert.equal(quietStats.scanned, 2);
  assert.equal(quietStats.matched, 1);
  assert.equal(quietStats.auto_replies, 1);
  assert.equal(quietStats.real_replies, 0);
  assert.equal(quietStats.notified, 0);
  assert.equal(issues.length, 0);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].p_is_auto_reply, true);

  // Case 2: Real recruiter reply on Sender 2 -> 1 private GitHub Issue + attached
  const replyStats = await processMailboxMessages({
    userId: 'user-1',
    senderSlot: 2,
    senderAddress: 'sender2@gmail.com',
    messages: [
      {
        uid: '200',
        messageId: '<reply-200@acme-ai.com>',
        inReplyTo: '<msg-001@gmail.com>',
        fromAddress: 'hiring@acme-ai.com',
        subject: 'Re: Application — AI Research Intern',
        snippet: 'Hi Yassine, we loved your CV! Can we schedule a 30-min interview tomorrow?',
        receivedAt: '2026-12-28T17:00:00Z',
      },
    ],
    sentApps,
    seenUids: new Set(),
    inboxConfigured: true,
    mention: 'Yassine-Benchekroun',
    recordReply: async (args) => { recorded.push(args); return { recorded: true, id: `ev-${args.p_message_uid}` }; },
    createIssue: async (payload) => { issues.push(payload); return { number: 99 }; },
    attachIssueToReply: async (id, num) => { attached.push([id, num]); },
    deleteUnnotifiedReply: async (id) => { deleted.push(id); },
  });

  assert.equal(replyStats.real_replies, 1);
  assert.equal(replyStats.notified, 1);
  assert.equal(issues.length, 1);
  assert.match(issues[0].title, /^\[Reply\] Acme AI — AI Research Intern \(Sender 2\)$/);
  assert.deepEqual(issues[0].labels, ['reply']);
  assert.match(issues[0].body, /@Yassine-Benchekroun/);
  assert.match(issues[0].body, /schedule a 30-min interview/);
  assert.deepEqual(attached, [['ev-200', 99]]);

  // Case 3: Transient GitHub error rolls back dedup row so next run retries cleanly
  const retryStats = await processMailboxMessages({
    userId: 'user-1',
    senderSlot: 2,
    senderAddress: 'sender2@gmail.com',
    messages: [
      {
        uid: '201',
        inReplyTo: '<msg-002@gmail.com>',
        fromAddress: 'prof.dupont@gmail.com',
        subject: 'Re: Candidature Stage PFE Deep Learning',
        snippet: 'Bonjour, êtes-vous disponible lundi ?',
        receivedAt: '2026-12-28T18:00:00Z',
      },
    ],
    sentApps,
    seenUids: new Set(),
    inboxConfigured: true,
    mention: 'Yassine-Benchekroun',
    recordReply: async () => ({ recorded: true, id: 'ev-201' }),
    createIssue: async () => { throw new Error('github_http_502'); },
    attachIssueToReply: async () => {},
    deleteUnnotifiedReply: async (id) => { deleted.push(id); },
  });

  assert.equal(retryStats.notified, 0);
  assert.deepEqual(retryStats.errors, ['github_http_502']);
  assert.deepEqual(deleted, ['ev-201']);
});

test('buildReplyIssue and safeImapErrorCode format bounces and safe error codes cleanly', () => {
  const issue = buildReplyIssue({
    senderSlot: 1,
    senderAddress: 'sender1@gmail.com',
    match: { app: sentApps[0], matchedBy: 'bounce_recipient' },
    message: {
      fromAddress: 'mailer-daemon@googlemail.com',
      subject: 'Delivery Status Notification (Failure)',
      receivedAt: '2026-12-28T10:02:00Z',
      snippet: '550 Address not found',
    },
    classification: { kind: 'bounce', isAutoReply: false },
    mention: 'Yassine-Benchekroun',
  });
  assert.match(issue.title, /^\[Bounce\] Acme AI/);
  assert.match(issue.body, /Delivery Bounce on Sender 1/);

  assert.equal(safeImapErrorCode({ responseStatus: 'AUTHENTICATIONFAILED' }), 'imap_auth_failed');
  assert.equal(safeImapErrorCode({ code: 'ETIMEDOUT' }), 'imap_unreachable');
  assert.equal(safeImapErrorCode(new Error('something random')), 'imap_error');
});
