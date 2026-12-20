import type { KeyDescriptor, KeyDescriptorReading } from "@cairn/host-service";

export function windowsDescriptor(overrides: Partial<KeyDescriptor> = {}): Extract<KeyDescriptorReading, { kind: "read" }> {
  const user = "S-1-5-21-1-2-3-1001";
  return {
    kind: "read",
    descriptor: {
      daclPresent: true,
      daclNull: false,
      owner: user,
      user,
      groups: ["S-1-1-0", "S-1-5-32-545", "S-1-5-11"],
      entries: [{ type: 0, flags: 0, sid: user, mask: 0x1f_01ff }],
      label: [],
      readable: true,
      openFailure: "",
      ...overrides,
    },
  };
}

export function privatePublicationReply(fields: Readonly<{ status: "secured" | "failed" | "absent" | "holders"; identity?: string; message?: string; nativeErrorCode?: number;
  strict?: boolean; links?: number; bytes?: string; digest?: string; holders?: readonly string[] }>) {
  return { exitCode: fields.status === "failed" ? 1 : 0, stdout: `cairn-private-publication:${JSON.stringify(fields)}`, stderr: "" };
}
