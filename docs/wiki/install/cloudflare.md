# Cloudflare

[Install overview](../onboarding.md)

Cloudflare is how your browser reaches the host and how members find it. Setup configures Cloudflare from the host using a token and your answers.

For a new Cloudflare account, turn on Zero Trust before running setup. In the Cloudflare dashboard, open Zero Trust, select your account, choose a team name and the Free plan, and finish onboarding.

See [Operator access](operator-access.md) for the email used to control agents.

## The token

After the machine and agent questions, setup says `Create the cairn-setup token, then paste it.` before asking for the domain and hostnames. It opens Cloudflare's token page in your browser. Over SSH, or if no browser opens, it prints the link on its own line under `Open in a browser:`. If Cloudflare asks you to select an account, choose yours to fill in the form.

If the form is empty or incomplete, choose **Create Custom Token** and add any missing permissions. Set resources to **All accounts** and **All zones**.

- Account, Cloudflare Tunnel, Edit
- Zone, DNS, Edit
- Account, Access: Apps and Policies, Edit
- Account, Access: Organizations, Identity Providers, and Groups, Edit
- Account, Account Settings, Read
- Zone, Zone, Read

Create the token and copy it. Cloudflare only shows it once.

Setup then opens a private file in Notepad on Windows or TextEdit on macOS and prints `Paste the token into <file>, then save.` Paste the token, save, and close the editor. Setup prints `Read the token (<n> characters).` and deletes the file. If the file is empty or Cloudflare rejects the token, setup prints one line saying why and reopens the file. Over SSH or on Linux, setup asks for the token at a hidden terminal prompt instead. Setup keeps the token in memory for this run, never between runs.

## Domain and hostnames

With the token, setup lists your Cloudflare domains. At `Your domain on Cloudflare?`, type the number or domain name, such as `example.com`. If there is one domain, Enter selects it. Setup uses the account that owns the chosen domain. Setup then asks for a hostname for each address Cairn needs, makes a DNS record for each one under that domain, and points it at the tunnel it creates:

- `Browser hostname?` is the web app you open. Cloudflare Access lets in only the email address you gave, with a one-time PIN sent to it.
- `Uplink hostname?` is how members reach the host.
- `Gateway relay hostname?` carries gateway traffic. Setup asks for it only if you use a gateway.

Each hostname sits directly under the domain, and the three must differ. A short name such as `cairn` gets the domain added; a full name such as `cairn.example.com` works too. On a fresh host, setup checks DNS before offering `cairn`, `cairn-uplink` and `cairn-relay` under your domain. If a name exists, it checks numbered variants such as `cairn-2` and offers the first free one. If it cannot offer a free default, enter another name. Reruns offer your saved names. Typed names must also be unused. Setup creates a record for a name that has none, keeps the record it made on an earlier run, and repoints a single CNAME left on a deleted or missing tunnel. Any other record stops setup with `Choose another hostname for <hostname>: rerun setup and answer no to Continue.` This includes multiple records with that name, a non-CNAME record, or a CNAME pointing elsewhere, such as another live tunnel.

With `example.com` and a gateway:

| Question | Answer | Address |
| --- | --- | --- |
| `Your domain on Cloudflare?` | `example.com` | |
| `Browser hostname?` | `cairn` | `https://cairn.example.com`, the web app |
| `Uplink hostname?` | `cairn-uplink` | `cairn-uplink.example.com`, for members |
| `Gateway relay hostname?` | `cairn-relay` | `cairn-relay.example.com`, for gateway traffic |

If a rerun uses saved answers without asking the domain questions, a token that sees multiple accounts gets `Cloudflare account ID (...)?`. Enter the ID shown beside the account that owns the domain. With `--answers`, use a token scoped to that account.

## The domain

Your domain has to be on Cloudflare DNS and visible to the token. If the token sees no domains, setup asks you to add one and rerun. If your saved domain is missing from the choices, select a listed domain or restore the domain and token access in Cloudflare, then rerun. A saved domain checked without the domain questions gets `Add your domain to Cloudflare.` if it is missing. If it's added but not active, setup says `Activate your Cloudflare DNS zone.` Setup waits and checks, so go on once Cloudflare shows the domain as active.

## Zero Trust

Setup asks `Zero Trust team name?`, which becomes part of your Cloudflare Access address. It defaults to the first part of your domain. If the name is taken, setup asks again, up to three times, and then stops with `Choose another Zero Trust team name, then rerun setup.` On a brand new account it says `Finish Zero Trust onboarding with the free plan.` and opens Cloudflare's onboarding page. Pick the free plan there, and setup carries on.

## What setup does itself

It adds the One-time PIN login method, creates the tunnel and its credentials, adds the DNS records for your hostnames, and creates the Access application for the browser hostname. It hands those values to the host install and saves your answer to **Allowed sign-in email?** as the operator email. For a manual install or an older host missing the setting, see [Operator access](operator-access.md).

When setup finishes it prints `Delete the cairn-setup token.`, with the link to Cloudflare's token page on its own line. Do that, because Cairn doesn't need the token once the host is set up, and on Windows, Notepad can keep a copy of it.

If setup stops after using an active or unchecked token, it says `Keep the cairn-setup token; paste it again when you rerun setup.` Paste the same token when the next run asks for it. If you deleted it or Cloudflare rejects it or reports it disabled or expired, create a new token before rerunning setup.

With `--cloudflare-token-file`, keep the private file and pass the same option on rerun.
