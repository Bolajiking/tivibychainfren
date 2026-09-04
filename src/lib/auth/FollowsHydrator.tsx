"use client";

import { useEffect } from "react";
import { getFollowedChannels } from "@/lib/profile-client";
import { useSession } from "@/lib/store/session";

/** Reconciles the local navigation cache with canonical server follows. */
export function FollowsHydrator() {
  const walletAddress = useSession((state) => state.user?.walletAddress);
  const replaceFollows = useSession((state) => state.replaceFollows);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (!walletAddress) {
      replaceFollows([]);
      return () => { active = false; };
    }
    const load = (attempt: number) => {
      const expectedRevision = useSession.getState().followRevision;
      void getFollowedChannels(walletAddress).then((channels) => {
        if (!active) return;
        if (channels) {
          const applied = replaceFollows(channels, expectedRevision);
          if (!applied && attempt < 4) timer = setTimeout(() => load(attempt + 1), 0);
        }
        else if (attempt < 4) timer = setTimeout(() => load(attempt + 1), 300 * 2 ** attempt);
      });
    };
    load(0);
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [replaceFollows, walletAddress]);

  return null;
}
