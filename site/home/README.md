# The product's front page

This page describes version 1.0.0 and isn't published yet.

`index.html` is the whole page. Open it in a browser to read it: it loads nothing from outside. It shows `%PRODUCT_NAME%` where publishing puts the product's name.

## Publishing

Publishing does nothing until you switch it on. Before you do, check every sentence on the page against the released version.

Install the publishing tools:

```sh
pnpm --dir site/page-deploy install --ignore-workspace --frozen-lockfile --ignore-scripts
```

The page needs a Cloudflare Pages project of its own, never the download page's: a deploy replaces what the project shows. Create it once:

```sh
pnpm --dir site/page-deploy exec wrangler pages project create <name> --production-branch main
```

Then set these and run `node site/page-deploy/publish-home.mts` from the repository root:

| Variable | Value |
|---|---|
| `CAIRN_PUBLIC_SITE` | `on`. With any other value, or none, the command publishes nothing. |
| `CAIRN_SITE_PAGES_PROJECT` | The name of the page's Pages project. |
| `CAIRN_PAGES_DEPLOY_TOKEN` | A Cloudflare API token that may deploy Pages. |
| `CAIRN_CLOUDFLARE_ACCOUNT_ID` | The Cloudflare account that holds the project. |
| `CAIRN_DOWNLOADS_PAGE_HOST` | The download page's host name. The command refuses to publish over that page's project. |

Only `index.html` is uploaded. Run the command on a Mac or Linux computer: the deploy tool doesn't get the variables it needs on Windows. Then open the published page yourself, because the command doesn't look at it.
