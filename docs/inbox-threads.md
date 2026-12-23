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

Apply `20261222201355_inbox_threads.sql` followed by `20261222214124_inbox_sent_mail.sql` then `20261223020010_historical_inbox_replies.sql` once each and deploy `operations` (JWT enabled) and `inbound-email` (signed webhook, gateway JWT disabled) with their local imports. The client opts in with `threads: true, sentMail: true`. Older clients retain the flat response. The service-only RPCs use the existing role boundary. Both authorized roles currently cover all three mailboxes. Alert recipients are notification settings.

Live ingestion requires both the release flag and `INBOX_SYNC_MODE=live` outside staging. Production uses live ingestion. Keep staging on synthetic fixtures and track remaining validation in #358. Use a separate isolated environment and test account for real signed webhook tests. Never attach production mail to staging.

- Check `RESEND_INBOX_API_KEY` or the fallback `RESEND_INBOUND_API_KEY` with the actual deployment. Validate list pagination, folder values, read counts, mobile and desktop replies and signatures. Continue delivering existing receipt and bounce events. Add `inbox.thread.created`, `inbox.email.received`, `inbox.email.sent` and `inbox.thread.folder.updated` to the signed endpoint after handler validation.
- A signed dashboard send must also match the latest inbound correspondent or Reply-To and reply subject in the same thread. This is a conservative heuristic. For messages before the first live sync (2026-12-23 01:36:21 UTC), the conversation view can infer a single-recipient reply immediately after a classified human message when the subject and recipient match. It excludes common auto-reply and forwarding subjects. This is a heuristic and cannot establish who sent an older reply. Later sends still require signed dashboard evidence. A newer inbound message reopens the conversation. Check edited subjects, automatic responders, forwarded mail, bounces, missing send evidence and replies after archive before promotion.
- The production ten-minute worker scans all folders and reads paginated thread metadata. Check runtime and team rate limits before enabling. Verify recovery after a missed webhook, partial listing, duplicate, delayed event or 429. Missing threads retain prior state. Test restore and permanent deletion separately.
- Only pre-webhook inbound history is imported silently. Later deliveries use existing routing and classification. A missing receipt needs investigation. Confirm the historical match counts again and check preserved manual acknowledgements, preview availability and alerts. The original on-demand preview endpoint may have expired older content.
