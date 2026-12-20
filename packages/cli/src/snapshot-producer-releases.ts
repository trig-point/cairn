import type { SNAPSHOT_PRODUCER_MODULES } from "@cairn/contract/install-config";

/**
 * SHA-256 of every version of each producer module that a Cairn commit on main has shipped, oldest first. A deployed module
 * with one of these digests was copied there by a Cairn install; any other content is not Cairn's.
 */
export const SHIPPED_SNAPSHOT_PRODUCER_DIGESTS: Readonly<Record<(typeof SNAPSHOT_PRODUCER_MODULES)[number], readonly string[]>> = {
  "cleanup.mts": ["9b900b5bb59c0496788d152ac86150f7832e56b68cadbe9ea4a397e0de7da740", "57b438a53fe1adfd6bcfb0f834a97e6d29241dcd9923a35982517624981b129f"],
  "config.mts": ["1e0e10113940bce29bc174cd9c7192b9e2446997e6c30c94f0b83a558ed9ef3d"],
  "credentials.mts": ["f5b2418df7df4e2043219524182c9f9429339400b317ed50b222100823359a6b", "d0f2146c30b79afb81a04dad4462899596aad455a7061c6d91bf8737a6b568c5"],
  "current-pointer.mts": ["ff60e4d8b438a71edc6287532dfc88b9d7e39508f20c0dbcacffe7384d481e53"],
  "fetch-status.mts": ["f08df250064c77d354a456852e20996510dc02b1c9e29671ba86de8173e84f08", "3df5a83a62346e4a2efafa157ce659faaa10c039b5f6f612cbe2f1880d30f136"],
  "install.mts": [
    "da4031a2b001536b1d1ea9b86f8852880b83d0debbd31f5d4d02aa60f7e0496b", "bc95ae276e11b1d960b0c04221d9efb024b009baceffb8d653501baad38df4d4",
    "0959780d1ccea68bc9efb76b348d2f0c4cc82fcb5a2614e80f4859491fb7312a", "a4773c131cff920b231b6536135dc41f4f894f5c20c7749f0caa57e8f1cb0d63",
  ],
  "installer-lock.mts": ["09817798d2ac5ae0f297130f6ed5e4d06bc099aab6325fc25ff5fe37e14cb963"],
  "load-agent.mts": [
    "a7f245c0550e033221f4eed4c0e1943450ce5cf0623d0de9b6626b79172e3b01", "1953c5a5d836e237dd35eaba9cfb5649875ab8d966ca539985c9f406748f3bcc",
    "3e32f06880716e78a1f83810801fd27dea50ad7f49f14abe367e5c88c88f9c4d", "c845ad311378d11d17119ce445c895df8971fd6596e36c6831709cf63990a7df",
  ],
  "setup-credentials.mts": ["f0e3133f1c338b1d93c94a02e6152ba44bf6944d610a8e980fbd2e194a06e997", "8456b5426d0fe6e068f726ae11ab044890c029d65c757821eb025e33a852e730"],
  "snapshot.mts": ["515ca754d2ea235e91db551a8a83c5056805d33f897ecdea1edf7d45eb4c8d7f", "27295fab0bc771807b9d2a283093e97f302e7ca13076fe722a654d454269f34a"],
};
