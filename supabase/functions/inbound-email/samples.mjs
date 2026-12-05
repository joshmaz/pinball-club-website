export function isInboundStaging(url) {
  return url === "https://eptbdrwmcwogxcjleudv.supabase.co";
}

export const inboundSamples = {
  message: ["A question about visiting the club", {}, "Hi, when can I stop by to see the club?"],
  reply: ["Re: Club visit", { "In-Reply-To": "<visit@example.test>" }, "Thanks. Saturday works for me."],
  auto_reply: ["Out of office", { "Auto-Submitted": "auto-replied" }, "I will respond when I return."],
  bounce: ["Delivery status notification", { "Content-Type": "multipart/report; report-type=delivery-status" }, "The sample mailbox could not be reached."],
  suspected_spam: ["Sample junk mail", { "X-Spam-Flag": "YES" }, "This message exercises the suspected spam classification."],
  unassigned: ["A message for an unassigned address", {}, "This synthetic message exercises the Club Inbox forwarding action."],
};

const sampleKinds = Object.keys(inboundSamples);
const samplePrefix = "5a6a9a10-4f27-4b10-";

export function sampleId(kind) {
  const index = sampleKinds.indexOf(kind);
  if (index === -1) return null;
  return samplePrefix + index + crypto.randomUUID().slice(20);
}

export function getInboundSample(id) {
  const match = /^5a6a9a10-4f27-4b10-([0-9])[0-9a-f]{3}-[0-9a-f]{12}$/.exec(id);
  return match ? inboundSamples[sampleKinds[Number(match[1])]] ?? null : null;
}
