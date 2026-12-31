# What the extras need

To use Cairn only on one computer, you need a Mac or a Windows PC and an account for the agent you want to use. You do not need a domain or a Cloudflare account for that.
The list below says what else to have for each thing you add.

| You want | You need |
|---|---|
| A review by another company's model | An account with that company. If Claude writes your code, a Codex account gets you a review from OpenAI. See [Reviews](reviews.md). |
| The web app on your phone, or a second computer | A web address: a Cloudflare account and a domain you own |
| The work board | A Linear account |
| Pull requests | A GitHub account. See [GitHub tokens](install/lane-github-tokens.md). |
| One shared gateway for your agents' accounts | Docker on the computer that runs the gateway, and a web address |

Setup asks for Cloudflare only when you choose a web address. To add one to a local host, run [`cairn setup connect`](install/day-two.md#add-a-web-address). To switch a web host back to local use, uninstall and reinstall. [Install Cairn](onboarding.md) has the whole list for setup.

## Which computers can run agents

- Macs with Apple Silicon.
- Intel Macs. If the Intel Mac is your host, choose
  Codex during setup. Claude Code can't be set up fully on an Intel host.
- Windows PCs with a 64-bit Intel or AMD processor.

Windows on ARM doesn't work. Linux can't be the host and the installer doesn't support it, but a
Linux computer can be a member (one of the other computers).
