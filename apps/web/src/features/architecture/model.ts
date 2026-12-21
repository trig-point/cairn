/** What a box on the architecture map stands for. Each kind has one allowed parent kind. */
export type BoxKind = "person" | "system" | "outside-service" | "program" | "store" | "part";

/** How a connection between two boxes travels at run time. */
export type ConnectionKind = "http" | "websocket" | "socket" | "process" | "file" | "call";

/** A repository path (forward slashes) plus text that must appear in that file. */
export type CodePointer = {
  readonly path: string;
  readonly symbol: string;
};

export type ArchitectureBox = {
  readonly id: string;
  readonly kind: BoxKind;
  readonly name: string;
  readonly technology: string;
  readonly description: string;
  readonly parent: string | null;
  /** Only a program lists the libraries it uses. */
  readonly libraries?: readonly string[];
  readonly pointers: readonly CodePointer[];
};

/** A runtime link, stored between the finest boxes it joins: neither end has parts. */
export type ArchitectureConnection = {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly kind: ConnectionKind;
  readonly label: string;
  readonly pointers: readonly CodePointer[];
};

export type ArchitectureModel = {
  readonly boxes: readonly ArchitectureBox[];
  readonly connections: readonly ArchitectureConnection[];
};
