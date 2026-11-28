import Link from "next/link";

export default function Home() {
  return (
    <main className="mx-auto flex min-h-screen max-w-[480px] flex-col items-center justify-center gap-4 px-6 text-center">
      <h1 className="text-4xl font-semibold tracking-tight">Lock In</h1>
      <p className="text-muted-foreground">Make a pact, show up daily, keep your streak.</p>
      <Link href="/login" className="underline">
        Get started
      </Link>
    </main>
  );
}
