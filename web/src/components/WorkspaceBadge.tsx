import { useEffect, useState } from "react";
import { api } from "../lib/api";
import type { MeResponse } from "../lib/types";

function fallbackWorkspaceUrl(): string {
  if (typeof window === "undefined") return "https://workspace.timeminer.cc";
  const h = window.location.hostname;
  if (h === "localhost" || h === "127.0.0.1" || h.endsWith(".localhost")) {
    return "http://localhost:3300";
  }
  return "https://workspace.timeminer.cc";
}

export function WorkspaceBadge({ onAuthLost }: { onAuthLost?: () => void }) {
  const [me, setMe] = useState<MeResponse | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    api
      .me()
      .then((data) => {
        if (!alive) return;
        setMe(data);
        setFailed(false);
      })
      .catch(() => {
        if (!alive) return;
        setFailed(true);
        onAuthLost?.();
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (failed) {
    return (
      <span className="ws-badge">
        <a className="ws-login-link" href={`${fallbackWorkspaceUrl()}/login?return_to=${encodeURIComponent(`${fallbackWorkspaceUrl()}/go/scanevm`)}`}>
          去工作台登录
        </a>
      </span>
    );
  }
  if (!me?.user) return null;

  const home = me.workspaceUrl || fallbackWorkspaceUrl();
  const logoutUrl = `${home.replace(/\/$/, "")}/logout`;

  return (
    <span className="ws-badge">
      <a className="ws-user" href={home} title={`${me.user.displayName} <${me.user.email}> · 返回工作台`}>
        <span className="ws-avatar" aria-hidden="true">
          {(me.user.displayName || me.user.email).slice(0, 1).toUpperCase()}
        </span>
        <span className="ws-name">{me.user.displayName || me.user.email}</span>
      </a>
      <a className="ws-logout" href={logoutUrl} title="退出登录（注销所有业务站）">
        退出
      </a>
    </span>
  );
}
