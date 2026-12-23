# Club Inbox staging test guide

[Issue #358](https://github.com/joshmaz/pinball-club-website/issues/358) tracks live provider validation. The staging build uses synthetic conversations only.

## Try the preview

1. Confirm the staging banner and staging Supabase project `eptbdrwmcwogxcjleudv`. A Website Administrator can enable **Club Inbox threads** under **Operations → Feature Flags**. Record the test reason. The server flag defaults to off.
2. Open **Club Inbox**. Before the first sync, all three mailbox links should remain visible with unread counts unavailable. These links open real Resend mailboxes. Keep testing inside the preview.
3. As an administrator, select **Load sample threads**. This writes ten reusable test conversations to staging. Refresh and load them again to check for duplicates. No mail is sent. Users with only the Inbox role can view results but cannot load samples.
4. Expect Info and Webmaster to show zero unread threads and Support to show one. Compare the change in attention against existing staging mail. The samples add five pending threads.

| Sample | Needs attention | Check |
| --- | --- | --- |
| Unread, Read | Yes | Opening the inbound preview leaves attention unchanged |
| Responded | No | The reply is in the same conversation |
| Reopened | Yes | Expand the three messages and preview each received message and the outgoing reply |
| Forward | Yes | An outgoing forward is insufficient |
| Archive, Trash, Spam | No | All mail retains the history |
| Sent invitation | No | All mail shows the recipient, Sent status and a preview of the original invitation |
| Invitation answered | Yes | The original sent message and incoming reply share one thread |

Check **Operations → Messaging → Inbound** against Club Inbox. Use **Show all mail** and verify the same conversations, inline Preview links and attention total. Previewing any message must leave the count unchanged.

5. Select **Simulate outage**. Verify the warning, prior counts, prior attention state and mailbox links. **Load sample threads** restores a successful sync. Samples older than 12 minutes also appear stale. Fixtures represent states and do not exercise real Resend deliveries.
6. Use **Operations → Messaging → Inbound** to create an Unassigned sample. Forward it from **Club Inbox → Unassigned**. Confirm success clears attention and the original remains in history. Verify a non-admin cannot forward or run fixtures. A user without either Inbox role should have no access.
7. Disable the feature flag to return to the original view. Existing staging sample messages persist.

## Deployment and live validation

Apply the migrations in order through `20261223035400_inbox_reply_evidence.sql`. Deploy `operations` (gateway JWT enabled) and `inbound-email` (gateway JWT disabled, signed provider requests or worker secret required) with their imports. Both conversation RPCs use the same private reply view. Only the service role can write evidence.

### Reply recognition

- On a signed event or the existing ten-minute scan, fetch the current thread. A later accepted outbound message must have a matching Re: subject and include the latest inbound Reply-To (or sender) in To or Cc. The inbound record must be classified as a message or reply. Newer inbound mail reopens the thread. Missing events can be recovered without extra scheduled calls.
- Resend labels `inbox.email.sent` as `system` even for a human reply. Never interpret that source as proof of authorship. Reject recognizable auto-replies, forwards, API or agent evidence, standalone drafts and replies targeting an earlier message. Without distinctive metadata, an automatic response may still resemble a human reply.
- A signed `inbox.draft.sent` contributes identifiers, source and draft kind only. It cannot create a reply. The draft may be absent or arrive before or after acceptance. Evidence is keyed by mailbox, thread, message and event kind. Replays are idempotent. A late conflicting draft can reopen a thread. No draft text is saved.
- See [Resend's event specification](https://github.com/resend/resend-openapi/blob/main/resend.yaml#L4539).

### Staging and promotion

1. Use only isolated staging samples. Responded exercises missing evidence, Reopened uses draft then system send, and Forward uses the reverse order. Reload samples to exercise duplicates. Check both panels for identical pending counts. Staging never consumes production mail.
2. After production approval, deploy the migration and functions first. On the existing signed Resend endpoint add `inbox.draft.sent` while retaining `email.received`, `email.bounced`, `inbox.thread.created`, `inbox.email.received`, `inbox.email.sent` and `inbox.thread.folder.updated`. Keep the endpoint, signing secret and worker schedule unchanged. Verify the subscription and successful deliveries. No second endpoint is needed.
3. With controlled mail, reply without archiving, then receive a follow-up. Verify the reply clears attention and the follow-up reopens it. Check reply-all on mobile and desktop, forwards, edited subjects, automatic mail, rejected sends and later bounces. Verify draft source and parent IDs when present. Monitor delayed events, retries, provider throttling, worker duration, stale state and recovery.
