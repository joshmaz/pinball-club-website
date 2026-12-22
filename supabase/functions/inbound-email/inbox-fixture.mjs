import { summarize } from "./inbox-sync.mjs";
import { isInboundStaging } from "./samples.mjs";

// One isolated conversation per scenario. Stable IDs keep repeated runs idempotent.
export async function loadInboxFixtures(db, url, failed) {
  if (!isInboundStaging(url)) throw Error("Staging only");
  const started = new Date().toISOString();
  const id = (index, kind = 0) => "5a6a9a10-4f27-4b10-" + kind + "358-0000000000" + String(index).padStart(2,"0");
  const support = "support@snhpinballclub.com";
  const threads = [];
  if (!failed) {
    for (const [i, scenario] of ["Unread", "Read", "Responded", "Reopened", "Forward", "Archive", "Trash", "Spam", "Sent invitation", "Invitation answered"].entries()) {
      const folder = i === 8 ? "sent" : i === 9 ? "inbox" : i >= 5 ? scenario.toLowerCase() : "inbox";
      const subject = "[STAGING TEST] " + scenario;
      const at = n => new Date(Date.UTC(2026,11,21,12,i,n)).toISOString();
      const emails = [{ id:id(i), direction:"inbound", from:"sample@example.test", subject, received_at:at(0) }];
      if (i >= 8) {
        emails[0] = {id:id(i,2),direction:"outbound",from:support,to:["guest@example.test"],subject,received_at:at(0)};
        if (i === 9) emails.push({id:id(i,1),direction:"inbound",from:"guest@example.test",
          subject:"Re: "+subject,received_at:at(1)});
      }
      if (i >= 2 && i <= 4) {
        emails.push({id:id(i,2),direction:"outbound",from:support,subject:(i===4?"Fwd: ":"Re: ")+subject,
          to:[i===4?"other@example.test":"sample@example.test"],received_at:at(1)});
        const sent = await db.rpc("snh_inbox_send",{p_thread:id(i,9),p_email:id(i,2)});
        if (sent.error) throw sent.error;
      }
      if (i === 3) emails.push({...emails[0],id:id(i,1),subject:"Re: "+subject,received_at:at(2)});
      const snapshot = summarize({id:id(i,9),folder},emails);
      for (const message of snapshot.messages) message.fixture = true;
      threads.push(snapshot);
    }
  }
  for (const name of ["info","support","webmaster"]) {
    const { error } = await db.rpc("snh_sync_inbox", {p_started:started,p_address:name+"@snhpinballclub.com",
      p_failed:failed,p_threads:name==="support"?threads:[],p_unread:failed?null:name==="support"?1:0});
    if (error) throw error;
  }
}
