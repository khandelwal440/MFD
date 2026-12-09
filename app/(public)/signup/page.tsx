import { redirect } from "next/navigation";
import { getAuth } from "@/lib/auth/session";
import SignupForm from "./SignupForm";

export const metadata = { title: "Create an investor account" };

export default async function SignupPage() {
  const auth = await getAuth();
  if (auth) redirect(auth.user.role === "admin" ? "/admin" : "/portal");
  return (
    <div className="auth-wrap">
      <SignupForm />
    </div>
  );
}
