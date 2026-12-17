import { useEffect, useRef, useState } from "react";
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

/** 规范化工作台地址：仅接受 http(s)，并去掉末尾斜杠（防止 //logout）。 */
function normalizeHome(url: string): string {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "https://workspace.timeminer.cc";
    return u.origin;
  } catch {
    return "https://workspace.timeminer.cc";
  }
}

// 与工作台 identity-display 一致：同一个人在所有站颜色/缩写相同
const AVATAR_PALETTE = [
  "79 70 229",
  "124 58 237",
  "2 132 199",
  "13 148 136",
  "217 119 6",
  "190 24 93",
  "67 56 202",
  "4 120 87",
];

function avatarColorOf(email: string): string {
  let h = 2166136261;
  const s = email.toLowerCase();
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return AVATAR_PALETTE[Math.abs(h) % AVATAR_PALETTE.length];
}

function initialsOf(displayName: string, email: string): string {
  const name = displayName.trim();
  if (name) {
    const first = Array.from(name)[0] ?? "";
    return /[a-zA-Z]/.test(first) ? first.toUpperCase() : first;
  }
  const local = email.split("@")[0] ?? "?";
  return (Array.from(local)[0] ?? "?").toUpperCase();
}

export function WorkspaceAccountMenu({ onAuthLost }: { onAuthLost?: () => void }) {
  const [me, setMe] = useState<MeResponse | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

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

  useEffect(() => {
    if (!open) return;
    function onDocClick(e: MouseEvent) {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    }
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (failed) {
    return (
      <a
        className="ws-login-link"
        href={`${fallbackWorkspaceUrl()}/login?return_to=${encodeURIComponent(`${fallbackWorkspaceUrl()}/go/scanevm`)}`}
      >
        去工作台登录
      </a>
    );
  }
  if (!me?.user) return null;

  const home = normalizeHome(me.workspaceUrl || fallbackWorkspaceUrl());
  const name = me.user.displayName || me.user.email;
  const color = avatarColorOf(me.user.email);
  const initials = initialsOf(me.user.displayName, me.user.email);

  return (
    <div className="ws-account" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className="ws-account-trigger"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`账号菜单：${name}（${me.user.email}）`}
        title={`${name} <${me.user.email}>`}
      >
        <span className="ws-avatar" style={{ background: `rgb(${color})` }} aria-hidden="true">
          {initials}
        </span>
        <span className="ws-account-text">
          <strong>{name}</strong>
          <small>{me.user.email}</small>
        </span>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" className={open ? "is-open" : ""}>
          <path d="M1 3.5 5 7.5 9 3.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
        </svg>
      </button>
      {open && (
        <div className="ws-account-pop" role="menu">
          <div className="ws-account-head">
            <span className="ws-avatar ws-avatar-lg" style={{ background: `rgb(${color})` }} aria-hidden="true">
              {initials}
            </span>
            <div>
              <strong>{name}</strong>
              <span>{me.user.email}</span>
            </div>
          </div>
          <hr />
          <a role="menuitem" href={home}>
            返回工作台
          </a>
          <hr />
          <a role="menuitem" className="danger" href={`${home}/logout`}>
            退出登录
          </a>
        </div>
      )}
    </div>
  );
}
