/** What a box on the architecture map stands for. Each kind has one allowed parent kind. */
export type BoxKind = "person" | "system" | "outside-service" | "program" | "store" | "part";

/** How a connection between two boxes travels at run time. */
export type ConnectionKind = "http" | "websocket" | "socket" | "process" | "file" | "call";

/** A repository path (forward slashes) plus text that must appear in that file. */
type CodePointer = {
  readonly path: string;
  readonly symbol: string;
};

type ArchitectureBox = {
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
type ArchitectureConnection = {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly kind: ConnectionKind;
  readonly label: string;
  readonly pointers: readonly CodePointer[];
};

/** What the level rule reads: boxes and connections only. */
export type ArchitectureModel = {
  readonly boxes: readonly ArchitectureBox[];
  readonly connections: readonly ArchitectureConnection[];
};

/** A named group of boxes on one level, drawn as one section of that level. */
type ArchitectureGroup = {
  readonly name: string;
  readonly boxes: readonly string[];
};

/** The groups of one level, in order. A null level is the system level; otherwise it is the id of the box whose children it shows. */
type ArchitectureLevelGroups = {
  readonly level: string | null;
  readonly groups: readonly ArchitectureGroup[];
};

/** The full checked-in model: every box has a Details text and every level is split into groups. */
export type GroupedArchitectureModel = {
  readonly boxes: readonly (ArchitectureBox & { readonly details: string })[];
  readonly connections: readonly ArchitectureConnection[];
  readonly levels: readonly ArchitectureLevelGroups[];
};
