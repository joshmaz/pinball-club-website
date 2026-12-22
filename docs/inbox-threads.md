# Club Inbox staging test guide

[Issue #358](https://github.com/joshmaz/pinball-club-website/issues/358) tracks live provider validation. The staging build uses synthetic conversations only.

## Try the preview

1. Confirm the staging banner and staging Supabase project `eptbdrwmcwogxcjleudv`. A Website Administrator can enable **Club Inbox threads** under **Operations → Feature Flags**. Record the test reason. The server flag defaults to off.
2. Open **Club Inbox**. Before the first sync, all three mailbox links should remain visible with unread counts unavailable. These links open real Resend mailboxes. Keep testing inside the preview.
3. As an administrator, select **Load sample threads**. This writes eight reusable test conversations to staging. Refresh and load them again to check for duplicates. No mail is sent. Users with only the Inbox role can view results but cannot load samples.
4. Expect Info and Webmaster to show zero unread threads and Support to show one. Compare the change in attention against existing staging mail. The samples add four pending threads.

| Sample | Needs attention | Check |
| --- | --- | --- |
| Unread, Read | Yes | Opening the inbound preview leaves attention unchanged |
| Responded | No | The reply is in the same conversation |
| Reopened | Yes | Expand the three messages and preview each inbound message |
| Forward | Yes | An outgoing forward is insufficient |
| Archive, Trash, Spam | No | All mail retains the history |

5. Select **Simulate outage**. Verify the warning, prior counts, prior attention state and mailbox links. **Load sample threads** restores a successful sync. Samples older than 12 minutes also appear stale. Fixtures represent states and do not exercise real Resend deliveries.
6. Use **Operations → Messaging → Inbound** to create an Unassigned sample. Forward it from **Club Inbox → Unassigned**. Confirm success clears attention and the original remains in history. Verify a non-admin cannot forward or run fixtures. A user without either Inbox role should have no access.
7. Disable the feature flag to return to the original view. Existing staging sample messages persist.

## Deployment and live validation

Apply only `20261222210000_inbox_threads.sql` and deploy `operations` (JWT enabled) and `inbound-email` (signed webhook, gateway JWT disabled) with their local imports. The client opts in with `threads: true`. Older clients retain the flat response. The service-only RPCs use the existing role boundary. Both authorized roles currently cover all three mailboxes. Alert recipients are notification settings.

Live ingestion requires both the release flag and `INBOX_SYNC_MODE=live` outside staging. Keep live ingestion off pending the remaining checks in #358. Use a separate isolated environment and test account for real signed webhook tests. Never attach production mail to staging.

- Check `RESEND_INBOX_API_KEY` or the fallback `RESEND_INBOUND_API_KEY` with the actual deployment. Validate list pagination, folder values, read counts, mobile and desktop replies and signatures. Continue delivering existing receipt and bounce events. Add `inbox.thread.created`, `inbox.email.received`, `inbox.email.sent` and `inbox.thread.folder.updated` to the signed endpoint after handler validation.
- A signed dashboard send must also match the latest inbound correspondent or Reply-To and reply subject in the same thread. This is a conservative heuristic. Historical sends without source evidence, agent/API sends and ambiguous forwards stay open unless otherwise handled. Check edited subjects, automatic responders, forwarded mail, bounces, missing send evidence and replies after archive before promotion.
- The existing five-minute worker scans all folders and reads paginated thread metadata. Check runtime and team rate limits before enabling. Verify recovery after a missed webhook, partial listing, duplicate, delayed event or 429. Missing threads retain prior state. Test restore and permanent deletion separately.
- Only pre-webhook inbound history is imported silently. Later deliveries use existing routing and classification. A missing receipt needs investigation. Confirm the historical match counts again and check preserved manual acknowledgements, preview availability and alerts. The original on-demand preview endpoint may have expired older content.
