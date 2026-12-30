import { Suspense } from "react";
import AuthForm from "@/components/AuthForm";

export const metadata = { title: "Administrator sign-in" };

export default function Page() {
  return <Suspense><AuthForm kind="admin" /></Suspense>;
}
