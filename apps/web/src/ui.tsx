/** Presentational helpers shared by the screens: a tiny inline icon set, the logo mark, avatars, due-date labels. */

import type { CSSProperties, ReactNode, SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

/** 24×24 stroke icons, decorative (aria-hidden): the button or text next to them carries the name. */
function Icon({ size = 20, children, ...rest }: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className="ic"
      {...rest}
    >
      {children}
    </svg>
  );
}

export const IconCheck = (p: IconProps) => (
  <Icon {...p}>
    <path d="M5 12.5l4.5 4.5L19 7.5" />
  </Icon>
);
export const IconPlus = (p: IconProps) => (
  <Icon {...p}>
    <path d="M12 5v14M5 12h14" />
  </Icon>
);
export const IconBack = (p: IconProps) => (
  <Icon {...p}>
    <path d="M15 5l-7 7 7 7" />
  </Icon>
);
export const IconChevron = (p: IconProps) => (
  <Icon {...p}>
    <path d="M9 5l7 7-7 7" />
  </Icon>
);
export const IconChevronDown = (p: IconProps) => (
  <Icon {...p}>
    <path d="M6 9l6 6 6-6" />
  </Icon>
);
export const IconLock = (p: IconProps) => (
  <Icon {...p}>
    <rect x="5" y="11" width="14" height="10" rx="2.5" />
    <path d="M8 11V8a4 4 0 0 1 8 0v3" />
  </Icon>
);
export const IconTasks = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="6" cy="7" r="2" />
    <circle cx="6" cy="17" r="2" />
    <path d="M11 7h9M11 17h9" />
  </Icon>
);
export const IconUsers = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="9" cy="8" r="3.5" />
    <path d="M2.5 20a6.5 6.5 0 0 1 13 0" />
    <path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.2a6.5 6.5 0 0 1 3.5 5.8" />
  </Icon>
);
export const IconSync = (p: IconProps) => (
  <Icon {...p}>
    <path d="M20 11a8 8 0 0 0-14.3-4.9L4 8" />
    <path d="M4 4v4h4" />
    <path d="M4 13a8 8 0 0 0 14.3 4.9L20 16" />
    <path d="M20 20v-4h-4" />
  </Icon>
);
export const IconCloudOff = (p: IconProps) => (
  <Icon {...p}>
    <path d="M3 3l18 18" />
    <path d="M8.5 6.4A6 6 0 0 1 17.7 10h.3a4 4 0 0 1 2.4 7.2M17 18H7a5 5 0 0 1-1.6-9.7" />
  </Icon>
);
export const IconAlert = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7.5v5M12 16.2v.3" />
  </Icon>
);
export const IconTrash = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" />
  </Icon>
);
export const IconCalendar = (p: IconProps) => (
  <Icon {...p}>
    <rect x="3.5" y="5" width="17" height="15.5" rx="3" />
    <path d="M3.5 10h17M8 3v4M16 3v4" />
  </Icon>
);
export const IconFlag = (p: IconProps) => (
  <Icon {...p}>
    <path d="M5 21V4M5 4h11l-2 4 2 4H5" />
  </Icon>
);
export const IconKey = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="8" cy="15" r="4.5" />
    <path d="M11.2 11.8L20 3M16 7l3 3M14 9l2 2" />
  </Icon>
);
export const IconFolder = (p: IconProps) => (
  <Icon {...p}>
    <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H10l2 2.5h6.5A2.5 2.5 0 0 1 21 10v7.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z" />
  </Icon>
);
export const IconLink = (p: IconProps) => (
  <Icon {...p}>
    <path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1" />
    <path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1" />
  </Icon>
);
export const IconCopy = (p: IconProps) => (
  <Icon {...p}>
    <rect x="8.5" y="8.5" width="12" height="12" rx="2.5" />
    <path d="M15.5 8.5V6a2.5 2.5 0 0 0-2.5-2.5H6A2.5 2.5 0 0 0 3.5 6v7A2.5 2.5 0 0 0 6 15.5h2.5" />
  </Icon>
);
export const IconDownload = (p: IconProps) => (
  <Icon {...p}>
    <path d="M12 4v11M7 10.5l5 5 5-5M5 20h14" />
  </Icon>
);
export const IconShield = (p: IconProps) => (
  <Icon {...p}>
    <path d="M12 3l7.5 3v5.5c0 4.6-3.2 8.3-7.5 9.5-4.3-1.2-7.5-4.9-7.5-9.5V6z" />
    <path d="M8.8 12.2l2.2 2.2 4.2-4.4" />
  </Icon>
);

/**
 * The Strandbox mark: separate strands (each member's own log) braiding into one check, inside the box only members
 * open. Same drawing as public/icon.svg; `small` is public/favicon.svg (fewer, thicker strands for tiny sizes).
 */
export function Logo({ size = 40, small = false }: { size?: number; small?: boolean }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" focusable="false" className="logo">
      <rect width="64" height="64" rx={small ? 14 : 15} fill="var(--logo-bg)" />
      {small ? (
        <g fill="none" strokeLinecap="round" strokeLinejoin="round">
          <path d="M8 17c9 0 10 12 16 18" stroke="var(--logo-strand)" strokeWidth="8" />
          <path d="M8 50c9 0 10-9 16-15" stroke="var(--logo-strand)" strokeWidth="8" />
          <path d="M24 35l7 9L56 16" stroke="var(--logo-fg)" strokeWidth="10" />
        </g>
      ) : (
        <g fill="none" strokeLinecap="round" strokeLinejoin="round">
          <path d="M11 18c8 0 9 12 14 17" stroke="var(--logo-strand)" strokeWidth="4.5" />
          <path d="M11 47c8 0 9-7 14-12" stroke="var(--logo-strand)" strokeWidth="4.5" />
          <path d="M11 32.5c6 0 9 1 14 2.5" stroke="var(--logo-strand-2)" strokeWidth="4.5" />
          <path d="M25 35l6.5 8.5L53 19" stroke="var(--logo-fg)" strokeWidth="7" />
        </g>
      )}
    </svg>
  );
}

/** Two letters for an email address or a name: "alice.martin@x" → "AM", "bob@x" → "BO". */
export function initials(label: string): string {
  const local = label.split("@")[0] ?? label;
  const parts = local.split(/[\s._+-]+/).filter(Boolean);
  const s = parts.length >= 2 ? `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}` : local.replace(/[^\p{L}\p{N}]/gu, "").slice(0, 2);
  return (s || "?").toUpperCase();
}

/** A stable hue (0–359) for a label, so the same person or list always gets the same color. */
export function hue(label: string): number {
  let h = 0;
  for (const c of label.toLowerCase()) h = (h * 31 + (c.codePointAt(0) ?? 0)) % 360;
  return h;
}

export function Avatar({ label, size = "md" }: { label: string; size?: "sm" | "md" | "lg" }) {
  return (
    <span className={`avatar ${size}`} style={{ "--h": hue(label) } as CSSProperties} aria-hidden="true">
      {initials(label)}
    </span>
  );
}

const DAY = 86_400_000;
const localDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());

/** The calendar day of an ISO 8601 due value, read as a local date ("2026-12-21" stays the 21st in every time zone). */
export function dueDate(due: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(due);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const t = Date.parse(due);
  return Number.isNaN(t) ? null : localDay(new Date(t));
}

/** "Today", "Tomorrow", "Yesterday", "Mon 23", "23 Jan 2027"; `late` when the day is past. */
export function dueLabel(due: string, now = new Date()): { text: string; late: boolean; soon: boolean } | null {
  const d = dueDate(due);
  if (!d) return null;
  const days = Math.round((d.getTime() - localDay(now).getTime()) / DAY);
  const late = days < 0;
  const soon = days >= 0 && days <= 1;
  if (days === 0) return { text: "Today", late, soon };
  if (days === 1) return { text: "Tomorrow", late, soon };
  if (days === -1) return { text: "Yesterday", late, soon };
  const weekday = d.toLocaleDateString("en-GB", { weekday: "short" });
  if (days > 1 && days < 7) return { text: weekday, late, soon };
  const sameYear = d.getFullYear() === now.getFullYear();
  if (Math.abs(days) < 45) return { text: `${weekday} ${d.getDate()}`, late, soon };
  return { text: d.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }) }), late, soon };
}

/** YYYY-MM-DD for an <input type="date">, from a stored ISO 8601 due value. */
export function dateInputValue(due: string | null): string {
  if (!due) return "";
  const d = dueDate(due);
  if (!d) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export const PRIORITIES = ["None", "Low", "Medium", "High"] as const;

/** The sync pill's look, from the session's status line (the text itself is shown unchanged). */
export function syncTone(status: string): "ok" | "busy" | "offline" | "attention" {
  if (status.startsWith("Offline")) return "offline";
  if (status.startsWith("Reconnect")) return "attention";
  if (status === "Synced") return "ok";
  return "busy";
}

/** The empty-list illustration: a calm checklist with a sprig. */
export function EmptyArt() {
  return (
    <svg width="168" height="120" viewBox="0 0 168 120" aria-hidden="true" focusable="false" className="empty-art">
      <ellipse cx="84" cy="108" rx="62" ry="7" fill="var(--art-shadow)" />
      <rect x="40" y="14" width="88" height="88" rx="18" fill="var(--art-card)" stroke="var(--art-line)" strokeWidth="2" />
      <circle cx="62" cy="40" r="7" fill="var(--art-accent)" />
      <path
        d="M58.5 40l2.5 2.5 4.5-5"
        stroke="var(--art-card)"
        strokeWidth="2.4"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect x="76" y="37" width="36" height="6" rx="3" fill="var(--art-line)" />
      <circle cx="62" cy="60" r="7" fill="none" stroke="var(--art-line)" strokeWidth="2.4" />
      <rect x="76" y="57" width="28" height="6" rx="3" fill="var(--art-line)" />
      <circle cx="62" cy="80" r="7" fill="none" stroke="var(--art-line)" strokeWidth="2.4" />
      <rect x="76" y="77" width="32" height="6" rx="3" fill="var(--art-line)" />
      <path d="M134 96c0-18 6-30 16-38" stroke="var(--art-accent)" strokeWidth="2.4" fill="none" strokeLinecap="round" />
      <path d="M141 74c-8-1-12-6-12-12 7 0 12 5 12 12zM146 64c1-8 6-12 12-12 0 7-5 12-12 12z" fill="var(--art-accent)" opacity="0.75" />
      <circle cx="28" cy="34" r="3" fill="var(--art-accent)" opacity="0.5" />
      <circle cx="20" cy="56" r="2" fill="var(--art-accent)" opacity="0.35" />
    </svg>
  );
}
