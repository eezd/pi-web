import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { createUsageReader, usageClock } from "@/lib/token-usage-reader";

const readUsage = createUsageReader(getAgentDir());

export async function GET(request: Request) {
  let clock;
  try {
    clock = usageClock(new URL(request.url).searchParams.get("timeZone") ?? "UTC");
  } catch {
    return Response.json({ error: "Invalid time zone" }, { status: 400 });
  }
  return Response.json(await readUsage(clock), { headers: { "Cache-Control": "private, no-store" } });
}
