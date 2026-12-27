import { withAccountAccess } from "@/lib/auth-v1";
import { listHistoryOwned } from "@/lib/account-mistakes";
import { withAccess } from "@/lib/request-guard";

// Legacy callers cannot read snapshots. Account-scoped v1 sessions only see
// their own immutable mistake history (including after logical deletion).
export const GET = withAccountAccess(
  withAccess(async () => Response.json({ error: { code: "SESSION_REQUIRED", message: "需要账号会话" } }, { status: 401 })),
  listHistoryOwned,
);
