"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const items = [
  {
    href: "/admin/inbox",
    label: "Inbox",
    icon: "M4 6h16v12H4z M4 7l8 6 8-6",
  },
  {
    href: "/admin",
    label: "Overview",
    icon: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  },
  {
    href: "/admin/tickets",
    label: "Tickets",
    icon: "M4 5h16v14H4z M8 9h8 M8 13h5",
  },
  {
    href: "/admin/clients",
    label: "Clients",
    icon: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M16 3a4 4 0 0 1 0 8 M22 21v-2a4 4 0 0 0-3-3.87 M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0",
  },
  {
    href: "/admin/settings/security",
    label: "Settings",
    icon: "M4 7h16 M4 17h16 M8 4v6 M16 14v6",
  },
];

export default function AdminNavigation({
  pendingTextCount = 0,
}: {
  /** Pending texts waiting in the Inbox, shown on its link. */
  pendingTextCount?: number;
}) {
  const pathname = usePathname();
  return (
    <nav
      aria-label="Admin navigation"
      className="flex gap-1 overflow-x-auto py-1 lg:flex-col lg:overflow-visible"
    >
      {items.map(({ href, label, icon }) => {
        const active =
          href === "/admin" ? pathname === href : pathname.startsWith(href);
        const pending = href === "/admin/inbox" && pendingTextCount > 0 ? pendingTextCount : 0;
        return (
          <Link
            key={href}
            href={href}
            aria-current={active ? "page" : undefined}
            aria-label={pending ? `${label}, ${pending} pending` : undefined}
            className={`flex shrink-0 items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition ${active ? "bg-blue-ncs/15 text-white" : "text-text-secondary hover:bg-white/5 hover:text-white"}`}
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="h-4 w-4 text-blue-ncs"
            >
              <path d={icon} />
            </svg>
            {label}
            {pending ? (
              <span
                aria-hidden="true"
                className="ml-auto rounded-full bg-blue-ncs px-2 py-0.5 text-xs font-semibold text-white"
              >
                {pending}
              </span>
            ) : null}
          </Link>
        );
      })}
    </nav>
  );
}
