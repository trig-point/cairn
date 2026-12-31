import { CAIRN_SOURCE_REPOSITORY, GITHUB_WEB_ORIGIN } from "@cairn/contract/config-values";

export function fileOnMain(path: string, section?: string): string {
  const file = `${GITHUB_WEB_ORIGIN}/${CAIRN_SOURCE_REPOSITORY}/blob/main/${path}`;
  return section === undefined ? file : `${file}#${section}`;
}
