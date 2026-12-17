import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// The handshake of ManicTime's socket plugin, as the browser extensions do it
// (Documentation/browser-extensions.md, section Handshake, in the ManicTime repository).
const protocolVersion = 1;
// ManicTime listens on the first free one of these ports.
const ports = Array.from({ length: 10 }, (_, i) => 42870 + i);
// A listener that doesn't prove the key in this time loses its connection.
const handshakeTimeout = 10000;
const encoder = new TextEncoder();

interface Server {
	ws: WebSocket;
	// The key of the file when the connection opened. Pages go only to a ManicTime that proves it.
	publicKey: string;
	path: string | null;
	clientNonce: string;
	clientKeys: CryptoKeyPair | null;
	clientKey: string | null;
	pageKey: CryptoKey | null;
	counter: number;
	queue: Promise<void>;
}

// ManicTime 2027.1 and later writes its public key to this folder. The key is the same for every ManicTime of the OS
// user, and other users can't write the folder.
export function getDefaultKeyFolder(): string {
	switch (process.platform) {
		case 'win32':
			return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'ManicTime', 'PluginPairing');
		case 'darwin':
			return path.join(os.homedir(), 'Library', 'Application Support', 'ManicTime', 'PluginPairing');
		default: {
			// As in .NET, a relative XDG_DATA_HOME isn't used.
			const dataHome = process.env.XDG_DATA_HOME;
			const folder = dataHome && path.isAbsolute(dataHome) ? dataHome : path.join(os.homedir(), '.local', 'share');
			return path.join(folder, 'manictime', 'PluginPairing');
		}
	}
}

// Sends pages only to the ManicTimes of this OS user: each one must prove the key in the public-key file. Without
// the file, the plugin sends nothing.
export class ServerManager {
	private servers: { [port: number]: Server } = {};
	private publicKey: string | null = null;
	private lastPage: string | null = null;
	private timer: ReturnType<typeof setInterval> | null = null;
	private isDisposed = false;
	private readonly keyFile: string;

	constructor(keyFolder: string = getDefaultKeyFolder()) {
		this.keyFile = path.join(keyFolder, 'public-key');
	}

	init() {
		this.refreshServers();
		this.timer = setInterval(() => this.refreshServers(), 60000);
	}

	// ManicTime can start after Obsidian, or get a new key, so the plugin reads the file on each refresh.
	async refreshServers() {
		const publicKey = await this.readPublicKey();
		if (this.isDisposed) {
			return;
		}

		this.publicKey = publicKey;
		for (const port of Object.keys(this.servers).map(Number)) {
			if (this.servers[port].publicKey !== publicKey) {
				this.disconnect(port);
			}
		}

		if (publicKey === null) {
			return;
		}

		ports.forEach(port => this.connect(port, publicKey));
	}

	private async readPublicKey(): Promise<string | null> {
		try {
			const text = (await fs.promises.readFile(this.keyFile, 'utf8')).trim();
			return isPublicKey(text) ? text : null;
		} catch {
			return null;
		}
	}

	private connect(port: number, publicKey: string) {
		if (this.servers[port] || this.isDisposed) {
			return;
		}

		const ws = new WebSocket('ws://127.0.0.1:' + port + '/manictime-document/');
		const server: Server = {
			ws: ws,
			publicKey: publicKey,
			path: null,
			clientNonce: randomNonce(),
			clientKeys: null,
			clientKey: null,
			pageKey: null,
			counter: 0,
			queue: Promise.resolve()
		};
		this.servers[port] = server;

		ws.onopen = () => {
			const opened = Date.now();
			createClientKey(server).then(() => {
				// ManicTime drops a message that comes right after the connection opens.
				setTimeout(() => {
					if (ws.readyState === WebSocket.OPEN) {
						ws.send(JSON.stringify({
							ClientNonce: server.clientNonce,
							Version: protocolVersion,
							ClientKey: server.clientKey
						}));
					}
				}, Math.max(0, 100 - (Date.now() - opened)));
			}).catch(() => ws.close());
			// A listener that never proves the key would keep this port until the connection closes.
			setTimeout(() => {
				if (server.pageKey === null && this.servers[port] === server) {
					this.disconnect(port);
				}
			}, handshakeTimeout);
		};

		ws.onmessage = (event: MessageEvent) => {
			if (server.path !== null || server.clientKey === null) {
				return;
			}

			const answer = parseAnswer(event.data);
			if (answer === null || answer.PublicKey !== server.publicKey) {
				ws.close();
				return;
			}

			const transcript = [
				protocolVersion,
				server.clientNonce,
				server.clientKey,
				answer.ServerNonce,
				answer.PublicKey
			].join(':');
			server.path = answer.Path;
			deriveKeys(server, answer.PublicKey, transcript)
				.then(keys => hmac(keys.proofKey, 'manictime-server:' + transcript + ':' + answer.Path)
					.then(proof => {
						if (this.servers[port] !== server) {
							return;
						}

						if (proof !== answer.ServerProof) {
							ws.close();
							return;
						}

						server.pageKey = keys.pageKey;
						if (this.lastPage !== null) {
							this.seal(server, this.lastPage);
						}
					}))
				.catch(() => ws.close());
		};

		ws.onclose = () => {
			if (this.servers[port] === server) {
				delete this.servers[port];
			}
		};

		ws.onerror = () => {
			// onclose follows and frees the port.
		};
	}

	// Frees the port at once, so the next refresh connects again without waiting for the close.
	private disconnect(port: number) {
		const server = this.servers[port];
		if (!server) {
			return;
		}

		delete this.servers[port];
		const close = () => server.ws.close();
		server.queue.then(close, close);
	}

	// The nonce is the page's number on the connection, so pages are sealed one after another.
	private seal(server: Server, page: string) {
		const pageKey = server.pageKey;
		if (pageKey === null) {
			return;
		}

		server.queue = server.queue.then(() => {
			const iv = new Uint8Array(12);
			// The counter is the last 8 bytes, big-endian. It doesn't come near 2^32 pages.
			new DataView(iv.buffer).setUint32(8, server.counter++);
			return crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, pageKey, encoder.encode(page));
		}).then(sealedPage => {
			if (server.ws.readyState === WebSocket.OPEN) {
				server.ws.send(JSON.stringify({ Sealed: toBase64(sealedPage) }));
			}
		}).catch(() => server.ws.close());
	}

	send(processName: string, documentType: string, document: string, documentGroup: string) {
		this.lastPage = JSON.stringify({
			ProcessName: processName,
			DocumentType: documentType,
			Document: document,
			DocumentGroup: documentGroup
		});

		for (const port of Object.keys(this.servers).map(Number)) {
			this.seal(this.servers[port], this.lastPage);
		}
	}

	getServerInfo() {
		if (this.publicKey === null) {
			return 'ManicTime is not connected. The plugin needs ManicTime 2027.1 or later.';
		}

		const connected = Object.keys(this.servers)
			.map(Number)
			.filter(port => this.servers[port].pageKey !== null);
		if (connected.length === 0) {
			return 'ManicTime client is not connected.';
		}

		return 'ManicTime client is connected on port(s): ' + connected.join(', ') + '.';
	}

	dispose() {
		this.isDisposed = true;
		if (this.timer !== null) {
			clearInterval(this.timer);
		}

		this.timer = null;
		for (const port of Object.keys(this.servers).map(Number)) {
			this.disconnect(port);
		}
	}
}

interface Answer {
	ServerNonce: string;
	PublicKey: string;
	Path: string;
	ServerProof: string;
}

// A listener can send anything; only an object with a key, a path and a proof can be ManicTime's answer.
function parseAnswer(data: unknown): Answer | null {
	if (typeof data !== 'string') {
		return null;
	}

	try {
		const answer = JSON.parse(data);
		// Path must be a string: an array joins to the same proof text.
		return answer !== null && typeof answer === 'object' && typeof answer.ServerNonce === 'string'
			&& typeof answer.PublicKey === 'string' && typeof answer.Path === 'string'
			&& typeof answer.ServerProof === 'string'
			? answer
			: null;
	} catch {
		return null;
	}
}

// The uncompressed P-256 point, base64. The proof joins its fields with ':', so the key can't contain one.
function isPublicKey(text: string): boolean {
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
		return false;
	}

	const bytes = fromBase64(text);
	return bytes.length === 65 && bytes[0] === 0x04;
}

// A new key per connection; only the ManicTime that holds the private key of the file's key derives the same secret.
async function createClientKey(server: Server) {
	const keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
	server.clientKeys = keys;
	server.clientKey = toBase64(await crypto.subtle.exportKey('raw', keys.publicKey));
}

async function deriveKeys(server: Server, publicKey: string, transcript: string) {
	const serverKey = await crypto.subtle.importKey(
		'raw',
		fromBase64(publicKey),
		{ name: 'ECDH', namedCurve: 'P-256' },
		false,
		[]);
	const sharedSecret = await crypto.subtle.deriveBits(
		{ name: 'ECDH', public: serverKey },
		(server.clientKeys as CryptoKeyPair).privateKey,
		256);
	const secret = await crypto.subtle.importKey('raw', sharedSecret, 'HKDF', false, ['deriveBits', 'deriveKey']);
	const salt = encoder.encode(transcript);
	const proofKey = await crypto.subtle.deriveBits(
		{ name: 'HKDF', hash: 'SHA-256', salt: salt, info: encoder.encode('manictime-proof') },
		secret,
		256);
	const pageKey = await crypto.subtle.deriveKey(
		{ name: 'HKDF', hash: 'SHA-256', salt: salt, info: encoder.encode('manictime-pages') },
		secret,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt']);
	return { proofKey: proofKey, pageKey: pageKey };
}

async function hmac(keyBytes: ArrayBuffer, text: string) {
	const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	return toBase64(await crypto.subtle.sign('HMAC', key, encoder.encode(text)));
}

function randomNonce() {
	return toBase64(crypto.getRandomValues(new Uint8Array(32)));
}

function toBase64(buffer: ArrayBuffer | Uint8Array) {
	return Buffer.from(buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)).toString('base64');
}

function fromBase64(text: string) {
	return new Uint8Array(Buffer.from(text, 'base64'));
}
