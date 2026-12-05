import { redirect } from "next/navigation";
import { BrowserInvitation } from "@/components/BrowserInvitation";

export default function ConnectPage() {
  if (process.env.NEXT_PUBLIC_SOLO === "1") return <BrowserInvitation />;
  redirect("/workspace/connect");
}
