/**
 * Runs inside the codex-lb container as `python3 -` with `/app` as its working directory, after a
 * header line defining INPUT. Three operations through codex-lb's own key service, the path its
 * `admin` CLI uses:
 * - `add` creates a key with the value Cairn minted. The service's key generator is replaced in
 *   this process only, so the running server is untouched. It also turns on
 *   `api_key_auth_enabled`. A row already holding that key under its name is left as it is; a
 *   name any other row holds is refused and nothing is written.
 * - `delete` removes the named rows whose names certify their own stored hash, and never any
 *   other.
 * - `list` reports Cairn rows by stored hash, with whether each one would be accepted now, and the
 *   creation time that orders them.
 * Writes bump the cache namespaces so the running server drops what it cached (about 5 s). The
 * script refuses before writing when a name it calls is missing. No key is printed, on success or
 * failure.
 */
export const CODEX_LB_KEYS_SCRIPT = String.raw`
import asyncio
import datetime
import json
import re
import sys

MANAGED_NAME = re.compile(r"cairn-[A-Za-z0-9][A-Za-z0-9._-]{0,63}-([0-9a-f]{12})")


def certified(row):
    match = MANAGED_NAME.fullmatch(row.name) if isinstance(row.name, str) else None
    return match is not None and isinstance(row.key_hash, str) and row.key_hash[:12] == match.group(1)


def load():
    try:
        from app.db.session import SessionLocal
        from app.modules.api_keys import service as service_module
        from app.modules.api_keys.repository import ApiKeysRepository
        from app.modules.api_keys.service import ApiKeyCreateData, ApiKeysService
        from app.modules.settings.repository import SettingsRepository
        from app.core.cache.invalidation import CacheInvalidationPoller, NAMESPACE_API_KEY, NAMESPACE_SETTINGS
    except Exception:
        return None
    for owner, name in (
        (ApiKeysService, "create_key"),
        (ApiKeysService, "delete_key"),
        (ApiKeysRepository, "list_all"),
        (SettingsRepository, "get_or_create"),
        (SettingsRepository, "update"),
        (CacheInvalidationPoller, "bump"),
        (service_module, "_generate_plain_key"),
        (service_module, "_hash_key"),
    ):
        if not callable(getattr(owner, name, None)):
            return None
    return {
        "session": SessionLocal,
        "module": service_module,
        "repository": ApiKeysRepository,
        "keys": lambda session: ApiKeysService(ApiKeysRepository(session)),
        "create": lambda name: ApiKeyCreateData(name=name, allowed_models=None),
        "settings": SettingsRepository,
        "poller": lambda: CacheInvalidationPoller(SessionLocal),
        "namespaces": (NAMESPACE_API_KEY, NAMESPACE_SETTINGS),
    }


async def add(api, session):
    stored = api["module"]._hash_key(INPUT["key"])
    if stored[:12] != INPUT["name"][-12:]:
        return "gateway-container-mismatch"
    named = [row for row in await api["repository"](session).list_all() if row.name == INPUT["name"]]
    if any(row.key_hash != stored for row in named):
        return "gateway-key-name-taken"
    if not named:
        api["module"]._generate_plain_key = lambda: INPUT["key"]
        await api["keys"](session).create_key(api["create"](INPUT["name"]))
    await api["settings"](session).update(api_key_auth_enabled=True)
    return None


async def delete(api, session):
    doomed = set(INPUT["names"])
    service = api["keys"](session)
    for row in await api["repository"](session).list_all():
        if row.name in doomed and certified(row):
            await service.delete_key(row.id)


def utc_seconds(moment):
    if moment is None:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=datetime.timezone.utc)
    return moment.timestamp()


async def listing(api, session):
    settings = await api["settings"](session).get_or_create()
    auth = bool(getattr(settings, "api_key_auth_enabled", False))
    now = datetime.datetime.now(datetime.timezone.utc).timestamp()
    entries = []
    for row in await api["repository"](session).list_all():
        if not certified(row):
            continue
        expires = utc_seconds(row.expires_at)
        accepted = auth and bool(row.is_active) and (expires is None or expires > now)
        entries.append({"name": row.name, "fingerprint": row.key_hash, "accepted": accepted})
    return entries


# Only a take-over asks: the names of the rows that are not Cairn's, and whether keys are checked at all.
async def others(api, session):
    if not INPUT.get("others"):
        return {}
    settings = await api["settings"](session).get_or_create()
    left = [row.name for row in await api["repository"](session).list_all() if not certified(row)]
    names = [name for name in left if isinstance(name, str) and name]
    return {"others": names, "unnamed": len(left) - len(names), "keyless": not getattr(settings, "api_key_auth_enabled", False)}


async def run():
    api = load()
    if api is None:
        return {"refused": "gateway-container-mismatch"}
    try:
        async with api["session"]() as session:
            if INPUT["op"] == "list":
                return {"entries": await listing(api, session), **await others(api, session)}
            if INPUT["op"] == "add":
                refusal = await add(api, session)
                if refusal is not None:
                    return {"refused": refusal}
            else:
                await delete(api, session)
        poller = api["poller"]()
        for namespace in api["namespaces"]:
            if not await poller.bump(namespace):
                return {"refused": "gateway-container-unreachable"}
        return {"done": True}
    except Exception:
        return {"refused": "gateway-container-unreachable"}


sys.stdout.write(json.dumps(asyncio.run(run())))
`;
