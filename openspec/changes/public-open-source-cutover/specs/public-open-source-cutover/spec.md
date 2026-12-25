## ADDED Requirements

### Requirement: Public repository builds, hosted CI, and private replica install operations
Public `trig-point/cairn` SHALL run all pull-request workflows strictly on GitHub-hosted runners (`ubuntu-latest`, `windows-latest`, `macos-latest`), publish build tarballs to GitHub Releases, run free nightly ephemeral install checks on hosted runners, and keep self-hosted replica install workflows and credentials exclusively in private `trig-point/cairn-install-ops`.

#### Scenario: Pull request CI runs on GitHub-hosted runners only
- **WHEN** a pull request triggers `.github/workflows/ci.yml` on `trig-point/cairn`
- **THEN** every job runs on GitHub-hosted runners (`ubuntu-latest`, `windows-latest`, or `macos-latest`) with no `self-hosted`, `pull_request_target`, or `issue_comment` triggers

#### Scenario: Hosted install check verifies public release install and uninstall
- **WHEN** `.github/workflows/install-hosted.yml` runs on a build published in the `builds` GitHub pre-release
- **THEN** the workflow downloads the release archive, executes install, setup, health, and uninstall checks on `macos-latest`, and validates download and elevated-session refusal on `windows-latest`

#### Scenario: Private replica install workflows run outside the public repository
- **WHEN** self-hosted replica install runs execute for real-reboot and Cloudflare Tunnel verification
- **THEN** those workflows, secrets, and replica runners execute exclusively in private `trig-point/cairn-install-ops` against public `trig-point/cairn` release archives