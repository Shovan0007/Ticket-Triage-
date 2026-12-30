import { Suspense } from "react";
import AuthForm from "@/components/AuthForm";

export const metadata = { title: "Waiting for approval" };

export default function Page() {
  return <Suspense><AuthForm kind="pending" /></Suspense>;
}
