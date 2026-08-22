import { getAccessToken } from "@/lib/auth/privy-bridge";
import type { PlaybackInfo } from "@/lib/livepeer/playback";

/**
 * The sole browser entry point to protected playback. Privy's current access
 * token is attached to TiVi's resource-id route; provider IDs and manifests
 * never become browser-controlled request targets.
 */
export async function fetchProtectedPlayback(
  tiviPlaybackId: string,
  mode: "live" | "vod",
  fetcher: typeof fetch = fetch,
): Promise<PlaybackInfo> {
  const token = await getAccessToken();
  const headers = new Headers();
  if (token) headers.set("authorization", `Bearer ${token}`);
  const response = await fetcher(
    `/api/livepeer/playback/${encodeURIComponent(tiviPlaybackId)}?mode=${mode}`,
    { cache: "no-store", headers },
  );
  return response.json();
}
