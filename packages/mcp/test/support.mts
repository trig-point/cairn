import {lstat, mkdir, mkdtemp, readdir, readlink, rm, stat, writeFile} from "node:fs/promises";
import type {IncomingMessage} from "node:http";
import {createServer, type Socket} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {resolveCorpusRelaySocketPath} from "@cairn/contract/config";
import type {CorpusRelayLocalReply, CorpusRelayLocalRequest} from "@cairn/contract/fleet";
import {PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, SIDECAR_AUTH_SUBPROTOCOL} from "@cairn/contract/protocol";
import {type WebSocket, WebSocketServer} from "ws";

export const LOOPBACK_HOST = ["127", "0", "0", "1"].join(".");
export const SIDECAR_AUTH_TOKEN = ["forwarding", "test", "token", "0123456789"].join("-");
export const SIDECAR_ORIGIN = `http://${LOOPBACK_HOST}:8421`;

export async function publishedBundle(dist: string): Promise<string> {
	const entry = join(dist, "server.mjs");
	if ((await lstat(entry)).isSymbolicLink()) return readlink(entry);
	const entryIdentity = await stat(entry, {bigint: true});
	for (const name of await readdir(dist)) {
		if (!name.startsWith("server-") || !name.endsWith(".mjs")) continue;
		const identity = await stat(join(dist, name), {bigint: true});
		if (identity.dev === entryIdentity.dev && identity.ino === entryIdentity.ino) return name;
	}
	throw new Error(`no named bundle shares the identity of ${entry}`);
}

/** A config the contract schema accepts, with this machine and the canonical node named by the caller. */
export function cairnConfig(options: {
	nodeId: string;
	canonicalNodeId?: string;
	sidecarPort: number;
	corpusRoot?: string;
	authoringRoot?: string;
	connectorStateRoot?: string;
	corpusPublisher?: {nodePath: string; serverPath: string};
	browserOrigin?: string | undefined;
}): Record<string, unknown> {
	return {
		sidecar: {
			bindHost: LOOPBACK_HOST,
			port: options.sidecarPort,
			helloTimeoutMilliseconds: 5_000,
			allowedOrigins: options.browserOrigin === undefined ? [SIDECAR_ORIGIN] : [SIDECAR_ORIGIN, options.browserOrigin],
			authToken: SIDECAR_AUTH_TOKEN,
		},
		daemon: {baseUrl: `http://${LOOPBACK_HOST}:4000`, stateFeedUrl: "unix:///daemon-socket", nodeId: options.nodeId},
		lease: {ttlMilliseconds: 30_000},
		attach: {
			maxQueueBytes: 262_144,
			stalledSendTimeoutMilliseconds: 15_000,
			maxFrameRingBytes: 524_288,
			rebaselineTimeoutMilliseconds: 5_000,
		},
		input: {
			daemonCallDeadlineMilliseconds: 2_000,
			maxReplyFrameBytes: 1_048_576,
			deliveryTimeoutMilliseconds: 30_000,
			pollIntervalMilliseconds: 250,
			observationLines: 40,
		},
		spawn: {startTimeoutMilliseconds: 60_000, readinessTimeoutMilliseconds: 30_000, daemonCallTimeoutMilliseconds: 10_000},
		kill: {deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000},
		feed: {heartbeatSilenceMilliseconds: 15_000, heartbeatIntervalMilliseconds: 5_000},
		corpus: {
			writeTimeoutMilliseconds: 2_000,
			...(options.canonicalNodeId === undefined ? {} : {canonicalNodeId: options.canonicalNodeId}),
			...(options.authoringRoot === undefined ? {} : {authoringRoot: options.authoringRoot}),
		},
		paths: {sessionRoot: "/sessions", corpusRoot: options.corpusRoot ?? "/corpus"},
		tunnel: {name: "cairn", browserHostname: options.browserOrigin === undefined ? undefined : new URL(options.browserOrigin).hostname},
		...(options.connectorStateRoot === undefined ? {} : {connector: connectorSection(options.connectorStateRoot, options.corpusPublisher)}),
	};
}

function connectorSection(stateRoot: string, corpusPublisher?: {nodePath: string; serverPath: string}): Record<string, unknown> {
	return {
		paths: {stateRoot},
		...(corpusPublisher === undefined ? {} : {corpusPublisher}),
		uplink: {
			url: `ws://${LOOPBACK_HOST}:4200/connector`,
			bindHost: LOOPBACK_HOST,
			port: 4200,
			credentialPath: "/credentials/machine.json",
			helloTimeoutMilliseconds: 5_000,
			keepaliveIntervalMilliseconds: 25_000,
			keepaliveTimeoutMilliseconds: 10_000,
			reconnectInitialDelayMilliseconds: 500,
			reconnectMaxDelayMilliseconds: 30_000,
		},
		daemon: {
			clientSocketUrl: "unix:///daemon-client-socket",
			protocolVersion: 20,
			forkCommit: "8504e5cf4fd5cc0cbe7558fd730be42f6fab3dc8",
			helloTimeoutMilliseconds: 5_000,
			maxFrameBytes: 4_194_304,
		},
		session: {
			defaultGeometryWidth: 120,
			defaultGeometryHeight: 40,
			maxPendingFrames: 256,
			maxPendingBytes: 1_048_576,
			reobserveBudget: 8,
			reobserveWindowMilliseconds: 60_000,
			baselineTimeoutMilliseconds: 5_000,
		},
	};
}

/** A temporary XDG_CONFIG_HOME holding `config` as cairn/config.json, or holding nothing. */
export async function configHome(config?: unknown, prefix = "cairn-mcp-forward-"): Promise<{XDG_CONFIG_HOME: string; configPath: string}> {
	const home = await mkdtemp(join(tmpdir(), prefix));
	const configPath = join(home, "cairn", "config.json");
	if (config !== undefined) {
		await mkdir(join(home, "cairn"), {recursive: true});
		await writeFile(configPath, JSON.stringify(config), "utf8");
	}
	return {XDG_CONFIG_HOME: home, configPath};
}

export interface RecordedConnection {
	readonly protocols: string;
	readonly origin: string | undefined;
	readonly path: string | undefined;
	readonly frames: Record<string, unknown>[];
}

/**
 * A stand-in for the local sidecar: accepts hello, records every connection and frame, and answers
 * every other request with whatever `reply` builds from the frame.
 */
export async function fakeSidecar(
	reply: (frame: Record<string, unknown>, socket: WebSocket) => Record<string, unknown> | Record<string, unknown>[] | undefined,
	options: {
		readonly acknowledgeHello?: boolean;
		readonly host?: string;
		/** Stated in hello.ack; omitted when unset, as the write tests' sidecar always did. */
		/** Sent instead of hello.ack, with the hello's requestId. */
		readonly helloAnswer?: Record<string, unknown>;
		/** Closes this many initial connections with 1013, like a starting sidecar. */
		readonly startingConnections?: number;
		/** Closes the connection with this code when a request other than hello arrives. */
		readonly closeOnRequest?: number;
	} = {},
): Promise<{
	port: number;
	connections: RecordedConnection[];
	waitForFrame: (type: string, sinceConnection: number, deadlineMilliseconds: number) => Promise<Record<string, unknown>>;
	close: () => Promise<void>;
}> {
	const server = new WebSocketServer({host: options.host ?? LOOPBACK_HOST, port: 0, handleProtocols: () => SIDECAR_AUTH_SUBPROTOCOL});
	const connections: RecordedConnection[] = [];
	const frameListeners = new Set<() => void>();
	function recordedFrame(type: string, sinceConnection: number): Record<string, unknown> | undefined {
		return connections.slice(sinceConnection).flatMap((connection) => connection.frames).find((frame) => frame.type === type);
	}
	/** Resolves with the first `type` frame on a connection at or after `sinceConnection`, whenever the server records it. */
	function waitForFrame(type: string, sinceConnection: number, deadlineMilliseconds: number): Promise<Record<string, unknown>> {
		return new Promise((resolve, reject) => {
			const check = (): void => {
				const frame = recordedFrame(type, sinceConnection);
				if (frame === undefined) return;
				clearTimeout(deadline);
				frameListeners.delete(check);
				resolve(frame);
			};
			const deadline = setTimeout(() => {
				frameListeners.delete(check);
				reject(new Error(`the fake sidecar recorded no ${type} frame within ${String(deadlineMilliseconds)} ms`));
			}, deadlineMilliseconds);
			frameListeners.add(check);
			check();
		});
	}
	server.on("connection", (socket: WebSocket, request: IncomingMessage) => {
		const connection: RecordedConnection = {
			protocols: String(request.headers["sec-websocket-protocol"] ?? ""),
			origin: request.headers.origin,
			path: request.url,
			frames: [],
		};
		connections.push(connection);
		if (connections.length <= (options.startingConnections ?? 0)) {
			socket.close(1013, "still starting");
			return;
		}
		socket.on("message", (data) => {
			const frame = JSON.parse((data as Buffer).toString("utf8")) as Record<string, unknown>;
			connection.frames.push(frame);
			for (const listener of [...frameListeners]) listener();
			if (frame.type === "hello") {
				if (options.acknowledgeHello === false) return;
				const acknowledgement = options.helloAnswer ?? {
					type: "hello.ack",
					protocolVersion: PROTOCOL_VERSION_MAX,
					protocolVersions: {min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX},
					capabilities: [],
					ownerId: "fake-owner",
				};
				socket.send(JSON.stringify({...acknowledgement, requestId: frame.requestId}));
				return;
			}
			if (options.closeOnRequest !== undefined) {
				socket.close(options.closeOnRequest);
				return;
			}
			const answer = reply(frame, socket);
			for (const one of answer === undefined ? [] : [answer].flat()) socket.send(JSON.stringify({...one, requestId: frame.requestId}));
		});
	});
	await new Promise<void>((ready) => server.once("listening", () => ready()));
	const address = server.address();
	const port = typeof address === "object" && address !== null ? address.port : 0;
	return {
		port,
		connections,
		waitForFrame,
		close: () =>
			new Promise<void>((closed) => {
				for (const client of server.clients) client.terminate();
				server.close(() => closed());
			}),
	};
}

/**
 * A stand-in for this machine's connector relay socket: records each request line and answers with
 * whatever `reply` builds, closes with no reply on "close" (a connector stopping), or holds the
 * connection open when it returns undefined.
 */
export async function fakeRelay<Request = CorpusRelayLocalRequest, Reply = CorpusRelayLocalReply>(reply: (request: Request) => Reply | "close" | undefined | Promise<Reply | "close" | undefined>): Promise<{
	stateRoot: string;
	socketPath: string;
	requests: Request[];
	stop: () => Promise<void>;
	start: () => Promise<void>;
	close: () => Promise<void>;
}> {
	const directory = await mkdtemp(join(tmpdir(), "mcp-relay-"));
	const stateRoot = join(directory, "state");
	await mkdir(stateRoot, {recursive: true});
	const socketPath = resolveCorpusRelaySocketPath(stateRoot);
	const requests: Request[] = [];
	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
		let received = "";
		socket.on("data", (chunk: Buffer) => {
			received += chunk.toString("utf8");
			const newline = received.indexOf("\n");
			if (newline === -1) return;
			const request = JSON.parse(received.slice(0, newline)) as Request;
			requests.push(request);
			void Promise.resolve(reply(request)).then((answer) => {
				if (socket.destroyed) return;
				if (answer === "close") socket.end();
				else if (answer !== undefined) socket.end(`${JSON.stringify(answer)}\n`);
			});
		});
	});
	async function start(): Promise<void> {
		await new Promise<void>((listening, failed) => {
			server.once("error", failed);
			server.listen(socketPath, () => {
				server.off("error", failed);
				listening();
			});
		});
	}
	async function stop(): Promise<void> {
		for (const socket of sockets) socket.destroy();
		if (server.listening) await new Promise<void>((closed) => server.close(() => closed()));
	}
	await start();
	return {
		stateRoot,
		socketPath,
		requests,
		stop,
		start,
		close: async () => {
			await stop();
			await rm(directory, {recursive: true, force: true});
		},
	};
}
