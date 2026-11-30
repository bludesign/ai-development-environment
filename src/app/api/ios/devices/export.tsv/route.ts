import { getServerServices } from "@/services/server-services";
import { requireUserRequest } from "@/services/auth";

export const runtime = "nodejs";

export async function GET(request: Request): Promise<Response> {
  const authenticationError = await requireUserRequest(request);
  if (authenticationError) return authenticationError;
  return tsvResponse(await getServerServices().iosDevicesService.exportTsv());
}

export async function POST(request: Request): Promise<Response> {
  const authenticationError = await requireUserRequest(request);
  if (authenticationError) return authenticationError;
  const body = await request.json().catch(() => null);
  const ids: unknown = body?.ids;
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    !ids.every((id) => typeof id === "string" && id.trim().length > 0)
  ) {
    return new Response("Provide a nonempty list of device IDs", {
      status: 400,
    });
  }
  return tsvResponse(
    await getServerServices().iosDevicesService.exportTsv(ids),
  );
}

function tsvResponse(tsv: string): Response {
  return new Response(`${tsv}\n`, {
    headers: {
      "cache-control": "private, no-store",
      "content-disposition": 'attachment; filename="ios-devices.txt"',
      "content-type": "text/tab-separated-values; charset=utf-8",
      "x-content-type-options": "nosniff",
    },
  });
}
