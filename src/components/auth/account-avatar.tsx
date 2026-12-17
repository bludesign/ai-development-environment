import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";

export function AccountAvatar({
  user,
  large = false,
}: {
  user: { name: string; email: string; image?: string | null };
  large?: boolean;
}) {
  const initials = user.name
    .trim()
    .split(/\s+/)
    .map((part) => part[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();
  return (
    <Avatar
      aria-hidden="true"
      className={
        large
          ? "size-14 overflow-hidden rounded-xl after:rounded-xl"
          : "overflow-hidden rounded-lg after:rounded-lg"
      }
    >
      {user.image && (
        <AvatarImage
          referrerPolicy="no-referrer"
          src={user.image}
          alt=""
          className="rounded-none"
        />
      )}
      <AvatarFallback
        className={
          large
            ? "rounded-none bg-sidebar-accent text-lg font-semibold text-sidebar-foreground"
            : "rounded-none bg-sidebar-accent text-xs font-semibold text-sidebar-foreground"
        }
      >
        {initials || user.email[0]?.toUpperCase()}
      </AvatarFallback>
    </Avatar>
  );
}
