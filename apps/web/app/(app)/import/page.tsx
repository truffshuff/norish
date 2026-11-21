import ImportLinkPrompt from "@/components/imports/import-link-prompt";
import { readImportLink } from "@/lib/import-link";
import { readRequestProfile } from "@/lib/request-profile";
import { serverPackage } from "@/lib/server-package";

const { isImportLinkCode } =
  await serverPackage<typeof import("@norish/config/crypto")>("@norish/config/crypto");

export default async function ImportPage({ searchParams }: PageProps<"/import">) {
  const [{ url, text, code }, { userId }] = await Promise.all([searchParams, readRequestProfile()]);
  const hasValidCode = typeof code === "string" && !!userId && isImportLinkCode(userId, code);

  return <ImportLinkPrompt link={readImportLink({ url, text })} startAtOnce={hasValidCode} />;
}
