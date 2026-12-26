# Recover the Gemini gateway management secret

The CLIProxyAPI named volume holds `/data/config.yaml`, the authentication directory at `/data/auth`, and the owner-only plaintext file at `/data/management-secret`. The proxy stores a bcrypt hash in its config after startup.

1. Stop the recorded CLIProxyAPI container on the gateway. Keep its named volume in place.
2. Restore the original management secret from an owner-only backup to `/data/management-secret`. Use a private temporary file in the volume and rename it into place with mode 0600 and owner root. Pass the secret through stdin. One trailing newline is optional.
3. If the original secret is unavailable, generate a new random secret of exactly 32 bytes and encode it as unpadded base64url (43 characters). In a private copy of the existing config, replace only `secret-key` under `management`. Rename both files into place from private temporary files in the volume. Keep the client keys under `access`, the `gemini` pool under `api-keys`, and `/data/auth` intact.
4. Rerun the gateway setup. It checks that the secret and config agree before starting the container. CLIProxyAPI hashes the replacement secret on startup.

Keep secret values out of shell arguments, environment variables, Docker logs, and terminal output. If setup reports configuration drift, it names the setting. If that is the management page, run `cairn model-gateway close gemini` on the gateway, then `cairn model-gateway open gemini`. For any other setting, run `cairn model-gateway open gemini` there and put it back on the page, or restore it from a verified backup while preserving the key lists and authentication directory.

Run this from a shell with access to the gateway's Docker engine. Set `VOLUME` to the recorded named volume and `IMAGE` to the recorded CLIProxyAPI image digest. Redirect stdin from an owner-only backup file. To replace the config, use the same command with `config.yaml` in place of `management-secret` and redirect stdin from the private config copy.

```sh
docker run --rm -i --network none --log-driver none --cap-drop ALL --security-opt no-new-privileges \
  --mount "type=volume,src=$VOLUME,dst=/data" --entrypoint sh "$IMAGE" -c \
  'umask 077; temp=$(mktemp /data/.recovery-XXXXXX) || exit; trap "rm -f \"$temp\"" EXIT; cat > "$temp" && mv -f "$temp" "/data/$1"' \
  sh management-secret < private-backup-file
```

If setup reports that the tmpfs at `/data/auth/logs` is missing or differs, remove the CLIProxyAPI container, keep its volume and run the same command again. Setup creates a new container with your keys and settings.

## Go back to a Cairn version without the Gemini page

An older version refuses the page's settings, and its connector lets other machines reach the page. Before you install it, run this on the gateway machine:

```sh
cairn model-gateway close gemini
```

## Reissue machine keys after losing ownership records

If Cairn has no record for a machine key, it cannot confirm which CLIProxyAPI entry belongs to that machine. To reset client access on the gateway:

1. Stop the recorded CLIProxyAPI container. Keep its named volume and take an owner-only backup of the config and any remaining Cairn key records.
2. In a private copy of `/data/config.yaml`, set `access.api-keys` to the existing unissued placeholder alone. This invalidates every other client key, including any keys added outside Cairn. Use the private replacement procedure above to publish the config.
3. Start the recorded container with the same volume. Check that a keyless request and any old client key you still have both return HTTP 401 at `/v1beta/models`.
4. Bring the gateway connector and admitted machines online. A Gemini-only gateway issues and delivers a replacement even when a member still reports its old key. On a mixed gateway, bring every configured balancer online so Cairn can enroll a replacement across them before delivering it. Members keep their existing keys while recovery waits. Check that the replacement returns HTTP 200 at `/v1beta/models` and that the list still holds the placeholder.
