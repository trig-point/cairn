import type { ServerMessage } from "@cairn/contract";

// Replies captured from a real sidecar and canonical connector run over a temporary authoring root.
// Regenerate them from a run; a hand-typed reply proves nothing about the wire.
export const corpusInboxCapturedFrames: Readonly<Record<string, ServerMessage>> = {
  "feedStatus": {
    "type": "agent.feed.status",
    "nodeId": "mac",
    "status": "feed-available",
    "actionCapabilities": [
      "workspace.create",
      "agent.start",
      "pane.occupancy",
      "pane.readiness",
      "pane.input",
      "agent.prompt",
      "pane.keys",
      "pane.close",
      "cancel",
      "pane.read",
      "pane.resize",
      "agent.forget",
      "corpus.write",
      "corpus.inbox",
      "corpus.promote",
      "corpus.discard"
    ]
  },
  "listingEmpty": {
    "type": "corpus.inbox.listing",
    "requestId": "list-empty",
    "entries": []
  },
  "listing": {
    "type": "corpus.inbox.listing",
    "requestId": "list-full",
    "entries": [
      {
        "stagedRelativePath": "_inbox/_global/personal/cairn/2026-09-24-inbox-capture-live.md",
        "promotesTo": "_global/personal/cairn/2026-09-24-inbox-capture-live.md",
        "title": "Inbox capture live document",
        "op": "update",
        "source": "cairn-plane:owner:cff87095-5561-4493-bd11-4bd997fd0f22",
        "stagedAt": "2026-09-24T08:39:32.268Z",
        "updatesPath": "_global/personal/cairn/2026-09-24-inbox-capture-live.md",
        "baseSha256": "7f5bd17e6b428e6c1a39d993ddd17ccfb5196934134c00dce5beb27c3abbaeaf",
        "proposedTopics": [],
        "proposedStatus": null,
        "clearProposedStatus": false,
        "modifiedAt": "2026-09-24T21:28:16.602Z",
        "bytes": 601,
        "contentSha256": "1cd4cd8518387e609911cc96bdaf5ec74e25c8d44b9d58688133aa977c31310b",
        "diff": [
          {
            "type": "ctx",
            "text": "---"
          },
          {
            "type": "del",
            "text": "trust: trusted"
          },
          {
            "type": "add",
            "text": "trust: untrusted"
          },
          {
            "type": "ctx",
            "text": "source: cairn-plane:owner:cff87095-5561-4493-bd11-4bd997fd0f22"
          },
          {
            "type": "ctx",
            "text": "cairn_mcp_version: 0.4.0"
          },
          {
            "type": "ctx",
            "text": "convention_version: 2"
          },
          {
            "type": "del",
            "text": "staged_at: 2026-09-24T08:39:26.474Z"
          },
          {
            "type": "add",
            "text": "staged_at: 2026-09-24T08:39:32.268Z"
          },
          {
            "type": "ctx",
            "text": "---"
          },
          {
            "type": "ctx",
            "text": "# Inbox capture live document"
          },
          {
            "type": "ctx",
            "text": ""
          },
          {
            "type": "ctx",
            "text": "The web inbox renders the diff rows the canonical machine computes."
          },
          {
            "type": "ctx",
            "text": ""
          },
          {
            "type": "ctx",
            "text": "## Section one"
          },
          {
            "type": "ctx",
            "text": ""
          },
          {
            "type": "ctx",
            "text": "This line stays the same."
          },
          {
            "type": "del",
            "text": "This line is replaced by the staged update."
          },
          {
            "type": "add",
            "text": "This line was rewritten by the staged update."
          },
          {
            "type": "add",
            "text": "And this line was added."
          },
          {
            "type": "ctx",
            "text": ""
          },
          {
            "type": "ctx",
            "text": "## Section two"
          },
          {
            "type": "ctx",
            "text": ""
          },
          {
            "type": "ctx",
            "text": "Closing paragraph kept as context."
          }
        ],
        "stagedBody": null,
        "stagedBodyTruncated": false
      },
      {
        "stagedRelativePath": "_inbox/_global/personal/cairn/2026-09-24-inbox-capture-new-note.md",
        "promotesTo": "_global/personal/cairn/2026-09-24-inbox-capture-new-note.md",
        "title": "Inbox capture new note",
        "op": "create",
        "source": "cairn-plane:owner:cff87095-5561-4493-bd11-4bd997fd0f22",
        "stagedAt": "2026-09-24T08:39:31.236Z",
        "updatesPath": null,
        "baseSha256": null,
        "proposedTopics": [
          "cairn-web"
        ],
        "proposedStatus": "Reference",
        "clearProposedStatus": false,
        "modifiedAt": "2026-09-24T21:28:16.602Z",
        "bytes": 401,
        "contentSha256": "c624db007a235486eb824dd6e2f61a0c4a68b58f02af6b0f16d69316866a66b8",
        "diff": null,
        "stagedBody": "---\ntrust: untrusted\nsource: cairn-plane:owner:cff87095-5561-4493-bd11-4bd997fd0f22\ncairn_mcp_version: 0.4.0\nconvention_version: 2\ninbox_topics: cairn-web\ninbox_status: Reference\nstaged_at: 2026-09-24T08:39:31.236Z\n---\n# Inbox capture new note\n\nA staged create the operator reads before promoting it.\n\n## What it holds\n\n- the body the plane now carries\n- **bold** and `code` as the desktop shows them\n",
        "stagedBodyTruncated": false
      },
      {
        "stagedRelativePath": "_inbox/_global/personal/cairn/2026-09-24-inbox-capture-research.md",
        "promotesTo": "_global/personal/cairn/2026-09-24-inbox-capture-research.md",
        "title": "Inbox capture research note",
        "op": "create",
        "source": "cairn-plane:owner:cff87095-5561-4493-bd11-4bd997fd0f22",
        "stagedAt": "2026-09-24T08:39:32.724Z",
        "updatesPath": null,
        "baseSha256": null,
        "proposedTopics": [],
        "proposedStatus": null,
        "clearProposedStatus": false,
        "modifiedAt": "2026-09-24T21:28:16.603Z",
        "bytes": 249,
        "contentSha256": "67853c80dd865cd34e6ac8734fe53dd8dfb70f95a85594566291b5d4187cbab0",
        "diff": null,
        "stagedBody": "---\ntrust: untrusted\nsource: cairn-plane:owner:cff87095-5561-4493-bd11-4bd997fd0f22\ncairn_mcp_version: 0.4.0\nconvention_version: 2\nstaged_at: 2026-09-24T08:39:32.724Z\n---\n# Inbox capture research note\n\nA research note held by the verification gate.\n",
        "stagedBodyTruncated": false
      },
      {
        "stagedRelativePath": "_inbox/_global/personal/cairn/2026-09-24-inbox-capture-scratch.md",
        "promotesTo": "_global/personal/cairn/2026-09-24-inbox-capture-scratch.md",
        "title": "Inbox capture scratch note",
        "op": "create",
        "source": "cairn-plane:owner:cff87095-5561-4493-bd11-4bd997fd0f22",
        "stagedAt": "2026-09-24T08:39:31.723Z",
        "updatesPath": null,
        "baseSha256": null,
        "proposedTopics": [],
        "proposedStatus": null,
        "clearProposedStatus": false,
        "modifiedAt": "2026-09-24T21:28:16.603Z",
        "bytes": 237,
        "contentSha256": "0d27e7e05f4e4159e5787937320bf9a254f12f29a48cb2eb6876ccb7fc09186f",
        "diff": null,
        "stagedBody": "---\ntrust: untrusted\nsource: cairn-plane:owner:cff87095-5561-4493-bd11-4bd997fd0f22\ncairn_mcp_version: 0.4.0\nconvention_version: 2\nstaged_at: 2026-09-24T08:39:31.723Z\n---\n# Inbox capture scratch note\n\nScratch text the operator discards.\n",
        "stagedBodyTruncated": false
      },
      {
        "stagedRelativePath": "_inbox/_topics/inbox-review.md",
        "promotesTo": "_topics/inbox-review.md",
        "title": "Inbox review",
        "op": "create-topic",
        "source": "cairn-plane:owner:cff87095-5561-4493-bd11-4bd997fd0f22",
        "stagedAt": "2026-09-24T08:39:30.762Z",
        "updatesPath": null,
        "baseSha256": null,
        "proposedTopics": [],
        "proposedStatus": null,
        "clearProposedStatus": false,
        "modifiedAt": "2026-09-24T21:28:16.604Z",
        "bytes": 219,
        "contentSha256": "3de7f9218293a51d8762572a07f57ba392d86708f93e959d1d8efbe34fc843ee",
        "diff": null,
        "stagedBody": "---\ntitle: Inbox review\nsource: cairn-plane:owner:cff87095-5561-4493-bd11-4bd997fd0f22\ninbox_op: create-topic\nstaged_at: 2026-09-24T08:39:30.762Z\n---\nStaged documents waiting for an operator to promote or discard them.\n",
        "stagedBodyTruncated": false
      }
    ]
  },
  "promotedWithProposals": {
    "type": "corpus.promoted",
    "requestId": "promote-6",
    "stagedRelativePath": "_inbox/_global/personal/cairn/2026-09-24-inbox-capture-new-note.md",
    "promotesTo": "_global/personal/cairn/2026-09-24-inbox-capture-new-note.md",
    "stagedCleanupFailed": false,
    "lockReleaseFailed": false
  },
  "promotedUpdate": {
    "type": "corpus.promoted",
    "requestId": "promote-7",
    "stagedRelativePath": "_inbox/_global/personal/cairn/2026-09-24-inbox-capture-live.md",
    "promotesTo": "_global/personal/cairn/2026-09-24-inbox-capture-live.md",
    "stagedCleanupFailed": false,
    "lockReleaseFailed": false
  },
  // Captured from the CAI-2086 boundary smoke: a plane that applies proposals and reports them.
  "promotedAppliedProposals": {
    "type": "corpus.promoted",
    "requestId": "promote-6",
    "stagedRelativePath": "_inbox/_global/personal/cairn/2026-09-27-cai-2086-proposals-smoke.md",
    "promotesTo": "_global/personal/cairn/2026-09-27-cai-2086-proposals-smoke.md",
    "stagedCleanupFailed": false,
    "lockReleaseFailed": false,
    "proposals": {
      "topicsApplied": [
        "cairn-web"
      ],
      "topicsSkipped": [
        "retired-topic"
      ],
      "topicsFailed": [],
      "statusApplied": "Reference",
      "statusCleared": false
    }
  },
  "discarded": {
    "type": "corpus.discarded",
    "requestId": "discard-8",
    "stagedRelativePath": "_inbox/_global/personal/cairn/2026-09-24-inbox-capture-scratch.md"
  },
  "refusedEntryNotFoundPromote": {
    "type": "error",
    "requestId": "promote-9",
    "code": "corpus-inbox-refused",
    "message": "no staged entry at _inbox/_global/personal/cairn/2026-09-24-inbox-capture-new-note.md: already promoted, discarded, or never staged",
    "corpusInboxRefusal": "entry-not-found"
  },
  "refusedEntryNotFoundDiscard": {
    "type": "error",
    "requestId": "discard-10",
    "code": "corpus-inbox-refused",
    "message": "no staged entry at _inbox/_global/personal/cairn/2026-09-24-inbox-capture-scratch.md: already promoted, discarded, or never staged",
    "corpusInboxRefusal": "entry-not-found"
  },
  "refusedOutsideInbox": {
    "type": "error",
    "requestId": "discard-11",
    "code": "corpus-inbox-refused",
    "message": "_inbox/../outside.md is not a staged markdown file under the inbox",
    "corpusInboxRefusal": "outside-inbox"
  },
  "refusedCollision": {
    "type": "error",
    "requestId": "promote-12",
    "code": "corpus-inbox-refused",
    "message": "a file already exists at /private/var/folders/hl/80t8brvs565cdqv752qqgphr0000gn/T/cairn-corpus-inbox-smoke-hzuLiv/authoring/_global/personal/cairn/2026-09-24-inbox-capture-collision.md; refusing to overwrite",
    "corpusInboxRefusal": "collision"
  },
  "refusedStale": {
    "type": "error",
    "requestId": "promote-13",
    "code": "corpus-inbox-refused",
    "message": "/private/var/folders/hl/80t8brvs565cdqv752qqgphr0000gn/T/cairn-corpus-inbox-smoke-hzuLiv/authoring/_global/personal/cairn/2026-09-24-inbox-capture-stale.md changed since this update was staged; the diff is against a stale version. Discard this entry and regenerate the update.",
    "corpusInboxRefusal": "stale"
  },
  "refusedWipe": {
    "type": "error",
    "requestId": "promote-15",
    "code": "corpus-inbox-refused",
    "message": "refusing to promote: this would replace /private/var/folders/hl/80t8brvs565cdqv752qqgphr0000gn/T/cairn-corpus-inbox-smoke-hzuLiv/authoring/_global/personal/cairn/2026-09-24-inbox-capture-wipe.md (5,798 bytes) with only 205 bytes: 96% of the document would be DELETED, and AIDB has no version history to restore it from. If the edit was meant to be additive, it is a wipe: discard it. Promote anyway only if you really do intend to replace the whole document.",
    "corpusInboxRefusal": "wipe"
  },
  "promotedAllowWipe": {
    "type": "corpus.promoted",
    "requestId": "promote-16",
    "stagedRelativePath": "_inbox/_global/personal/cairn/2026-09-24-inbox-capture-wipe.md",
    "promotesTo": "_global/personal/cairn/2026-09-24-inbox-capture-wipe.md",
    "stagedCleanupFailed": false,
    "lockReleaseFailed": false
  },
  "promotedAfterStaleOverride": {
    "type": "corpus.promoted",
    "requestId": "promote-19",
    "stagedRelativePath": "_inbox/_global/personal/cairn/2026-09-24-inbox-capture-research-allowed.md",
    "promotesTo": "_global/personal/cairn/2026-09-24-inbox-capture-research-allowed.md",
    "stagedCleanupFailed": false,
    "lockReleaseFailed": false
  },
  "refusedTokenSession": {
    "type": "error",
    "requestId": "token-list",
    "code": "operator-session-required",
    "message": "The corpus inbox is open only to an operator signed in through Cloudflare Access"
  },
  "listingAfter": {
    "type": "corpus.inbox.listing",
    "requestId": "list-after",
    "entries": [
      {
        "stagedRelativePath": "_inbox/_global/personal/cairn/2026-09-24-inbox-capture-collision.md",
        "promotesTo": "_global/personal/cairn/2026-09-24-inbox-capture-collision.md",
        "title": "Collision target",
        "op": "create",
        "source": "cairn-plane:owner:cff87095-5561-4493-bd11-4bd997fd0f22",
        "stagedAt": "2026-09-24T08:39:33.726Z",
        "updatesPath": null,
        "baseSha256": null,
        "proposedTopics": [],
        "proposedStatus": null,
        "clearProposedStatus": false,
        "modifiedAt": "2026-09-24T21:28:16.640Z",
        "bytes": 246,
        "contentSha256": "077182512c5ba9486f9c0590e4f49e21ee24f71040150f63a0fbab65bb01b1ae",
        "diff": null,
        "stagedBody": "---\ntrust: untrusted\nsource: cairn-plane:owner:cff87095-5561-4493-bd11-4bd997fd0f22\ncairn_mcp_version: 0.4.0\nconvention_version: 2\nstaged_at: 2026-09-24T08:39:33.726Z\n---\n# Collision target\n\nA create whose target already exists in the live tree.\n",
        "stagedBodyTruncated": false
      },
      {
        "stagedRelativePath": "_inbox/_topics/inbox-review.md",
        "promotesTo": "_topics/inbox-review.md",
        "title": "Inbox review",
        "op": "create-topic",
        "source": "cairn-plane:owner:cff87095-5561-4493-bd11-4bd997fd0f22",
        "stagedAt": "2026-09-24T08:39:30.762Z",
        "updatesPath": null,
        "baseSha256": null,
        "proposedTopics": [],
        "proposedStatus": null,
        "clearProposedStatus": false,
        "modifiedAt": "2026-09-24T21:28:16.641Z",
        "bytes": 219,
        "contentSha256": "3de7f9218293a51d8762572a07f57ba392d86708f93e959d1d8efbe34fc843ee",
        "diff": null,
        "stagedBody": "---\ntitle: Inbox review\nsource: cairn-plane:owner:cff87095-5561-4493-bd11-4bd997fd0f22\ninbox_op: create-topic\nstaged_at: 2026-09-24T08:39:30.762Z\n---\nStaged documents waiting for an operator to promote or discard them.\n",
        "stagedBodyTruncated": false
      }
    ]
  },
  // Captured from the CAI-2067 boundary smoke: the rescan refuses a token in a body, in a path and in a
  // topic proposal, and a protocol-22 page receives the narrowed internal error.
  "refusedSecretDetected": {
    "type": "error",
    "requestId": "promote-token",
    "code": "corpus-inbox-refused",
    "message": "not promoted: this entry contains token-like content (GitHub personal access token at line 10). Edit the staged entry so the match is gone, or discard it.",
    "corpusInboxRefusal": "secret-detected",
    "secretScan": {
      "findings": [
        {
          "kind": "GitHub personal access token",
          "where": "text",
          "line": 10,
          "column": null
        }
      ],
      "topicProposal": false,
      "destinationSha256": "351a763fd773d8dd1e8958036c42abec4eaa0bf2959f3d45e987f964f48af725",
      "destinationDisplay": "_global/personal/cairn/2026-09-29-cai-2067-token-in-body.md"
    }
  },
  "refusedSecretDetectedPath": {
    "type": "error",
    "requestId": "promote-path",
    "code": "corpus-inbox-refused",
    "message": "not promoted: this entry contains token-like content (GitHub personal access token in the destination path). Edit the staged entry so the match is gone, or discard it.",
    "corpusInboxRefusal": "secret-detected",
    "secretScan": {
      "findings": [
        {
          "kind": "GitHub personal access token",
          "where": "path",
          "line": null,
          "column": null
        }
      ],
      "topicProposal": false,
      "destinationSha256": "9e29f0dcd8078ab9f3322cff0e2d0f40f9682dbd038b06163ce8b6bca2d1831e",
      "destinationDisplay": "_global/personal/cairn/2026-09-29-cai-2067-‹redacted:GitHub personal access token›.md"
    }
  },
  "refusedSecretDetectedTopic": {
    "type": "error",
    "requestId": "promote-topic",
    "code": "corpus-inbox-refused",
    "message": "not promoted: this entry contains token-like content (GitHub personal access token at line 7). Edit the staged entry so the match is gone, or discard it. Topic proposals cannot be promoted with token-like content.",
    "corpusInboxRefusal": "secret-detected",
    "secretScan": {
      "findings": [
        {
          "kind": "GitHub personal access token",
          "where": "text",
          "line": 7,
          "column": null
        }
      ],
      "topicProposal": true,
      "destinationSha256": "0b457ea124f239b1ceb3ef6eed217a3142d4e8e6dd516b52475006399831d577",
      "destinationDisplay": "_topics/cai-2067-smoke-topic.md"
    }
  },
  "refusedSecretDetectedProtocol22": {
    "type": "error",
    "requestId": "promote-token-22",
    "code": "internal",
    "message": "Not promoted: this entry contains token-like content (GitHub personal access token). Edit the staged entry so the match is gone, or discard it."
  },
  // Not reachable in a live run, since the scanner is pure and in process: the frame this build's
  // connector and sidecar produce for a promotion whose scanner throws (connector corpus-inbox test).
  "refusedSecretScanFailed": {
    "type": "error",
    "requestId": "promote-scan-failed",
    "code": "corpus-inbox-refused",
    "message": "not promoted: the secret scan could not run; the entry is still staged",
    "corpusInboxRefusal": "secret-scan-failed"
  }
};
