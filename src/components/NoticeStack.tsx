/** The one place for top-right banners: they stack and never overlap. */
import type { ReactNode } from "react";
import { useViewport } from "../lib/viewport";

export function NoticeStack({ children }: { children: ReactNode }) {
  const { isCompact } = useViewport();
  return (
    <div
      className={`fixed z-banner flex flex-col gap-3 pointer-events-none [&>*]:pointer-events-auto ${isCompact ? "items-center [&>*]:!w-full [&>*]:max-w-[420px]" : "items-end"}`}
      style={{
        top: "calc(72px + var(--safe-top))",
        right: isCompact ? "max(12px, var(--safe-right))" : "max(20px, var(--safe-right))",
        left: isCompact ? "max(12px, var(--safe-left))" : undefined,
      }}
    >
      {children}
    </div>
  );
}
