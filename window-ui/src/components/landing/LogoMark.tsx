import { cn } from "@/lib/utils"

export function LogoMark({ className }: { className?: string }) {
  return (
    <img src="/icon.svg" alt="" aria-hidden="true" className={cn("shrink-0", className)} />
  )
}
