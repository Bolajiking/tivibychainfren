"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { getAccessToken } from "@/lib/auth/privy-bridge";
import { MOCK_MODE } from "@/lib/config";
import { channelRelationshipSummary, configuredAccessChoices, type AccessPlanOffer, type ContentOffer, type ViewerAccessSummary } from "@/lib/access-ui";

type LoadState = "loading" | "ready" | "error";

export function useViewerAccess(input: {
  username: string;
  resourceKind?: "stream" | "video";
  resourceId?: string;
  legacyFree?: boolean;
  legacyAmountUsd?: number;
}) {
  const [state, setState] = useState<LoadState>("loading");
  const [access, setAccess] = useState<ViewerAccessSummary>({ allowed: false, reason: "access_unavailable" });
  const [content, setContent] = useState<ContentOffer | null>(null);
  const [plans, setPlans] = useState<AccessPlanOffer[]>([]);
  const [recurringSpender, setRecurringSpender] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);

  const requestKey = `${input.username}:${input.resourceKind ?? "channel"}:${input.resourceId ?? ""}:${input.legacyFree ? "free" : "paid"}:${input.legacyAmountUsd ?? ""}:${revision}`;

  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    let active = true;
    void (async () => {
      const token = await getAccessToken();
      const headers = token ? { authorization: `Bearer ${token}` } : undefined;
      const requests: Promise<Response>[] = [
        fetch(`/api/channels/${encodeURIComponent(input.username)}/plans`, { cache: "no-store" }),
      ];
      if (input.resourceKind && input.resourceId) {
        const kind = input.resourceKind === "stream" ? "livestream" : "vod";
        requests.push(fetch(`/api/content/${kind}/${encodeURIComponent(input.resourceId)}/policy`, { cache: "no-store", headers }));
      } else if (token) requests.push(fetch(`/api/channels/${encodeURIComponent(input.username)}/access`, { cache: "no-store", headers }));
      try {
        const [planResponse, policyResponse] = await Promise.all(requests);
        const planJson = await planResponse.json().catch(() => null) as { ok?: boolean; plans?: AccessPlanOffer[]; recurringSpender?: string | null } | null;
        const policyJson = policyResponse
          ? await policyResponse.json().catch(() => null) as { ok?: boolean; policy?: ContentOffer; access?: ViewerAccessSummary; relationship?: unknown } | null
          : null;
        if (!active) return;
        setPlans(planJson?.ok && Array.isArray(planJson.plans) ? planJson.plans : []);
        setRecurringSpender(planJson?.ok && typeof planJson.recurringSpender === "string" ? planJson.recurringSpender : null);
        if (policyJson?.ok && policyJson.policy && policyJson.access) {
          setContent(policyJson.policy);
          setAccess(policyJson.access);
        } else if (!input.resourceId) {
          setAccess(policyJson?.ok ? channelRelationshipSummary(policyJson.relationship) : { allowed: false, reason: "access_denied" });
        } else if (MOCK_MODE) {
          setAccess({ allowed: input.legacyFree === true, reason: input.legacyFree ? "public" : "access_denied" });
          setContent(legacyContentOffer(input.resourceKind, input.legacyFree, input.legacyAmountUsd));
        } else {
          setAccess({ allowed: false, reason: "access_unavailable" });
        }
        setState(planResponse.ok && (!policyResponse || policyResponse.ok || MOCK_MODE) ? "ready" : "error");
        setLoadedKey(requestKey);
      } catch {
        if (!active) return;
        if (MOCK_MODE) {
          setAccess({ allowed: input.legacyFree === true, reason: input.legacyFree ? "public" : "access_denied" });
          setContent(legacyContentOffer(input.resourceKind, input.legacyFree, input.legacyAmountUsd));
          setState("ready");
        } else {
          setAccess({ allowed: false, reason: "access_unavailable" });
          setState("error");
        }
        setLoadedKey(requestKey);
      }
    })();
    return () => { active = false; };
  }, [input.username, input.resourceKind, input.resourceId, input.legacyFree, input.legacyAmountUsd, requestKey]);

  const current = loadedKey === requestKey;
  const visibleContent = current ? content : null;
  const choices = useMemo(() => current
    ? configuredAccessChoices({ content, plans, resourceKind: input.resourceKind })
    : [], [current, content, plans, input.resourceKind]);
  return {
    state: current ? state : "loading" as LoadState,
    access: current ? access : { allowed: false, reason: "access_unavailable" } as ViewerAccessSummary,
    content: visibleContent,
    plans: current ? plans : [],
    choices,
    recurringSpender: current ? recurringSpender : null,
    refresh,
  };
}

function legacyContentOffer(kind: "stream" | "video" | undefined, free: boolean | undefined, amountUsd?: number): ContentOffer | null {
  if (!kind || free) return null;
  return { policy: "one_time_only", amountUsdcUnits: String(Math.max(1, Math.round((amountUsd ?? 1) * 1_000_000))), offerRevision: 1, includesReplay: kind === "stream" };
}
