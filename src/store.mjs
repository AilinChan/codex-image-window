import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";

const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_IMAGE_BYTES = 64 * 1024 * 1024;
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_STATE_BYTES = 8 * 1024 * 1024;
const IMAGE_ID = /^IWU-[a-f0-9]{64}$/;
const MIME_TYPE = /^image\/[A-Za-z0-9.+-]{1,64}$/i;
const HASH = /^[a-f0-9]{64}$/;

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function ensureDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Image store path must be a real directory: ${path}`);
  }
  return realpathSync(path);
}

function validatePositiveInteger(name, value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${name} must be a positive safe integer`);
  return value;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export class ImageStore {
  constructor(root, options = {}) {
    if (typeof root !== "string" || !root.trim()) throw new TypeError("Image store root is required");
    this.root = ensureDirectory(root);
    this.blobDir = ensureDirectory(join(this.root, "blobs"));
    this.stateDir = ensureDirectory(join(this.root, "sessions"));
    this.lockFile = join(this.root, ".store.lock");
    this.maxBytes = validatePositiveInteger("maxBytes", options.maxBytes ?? DEFAULT_MAX_BYTES);
    this.maxImageBytes = validatePositiveInteger("maxImageBytes", options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES);
    this.maxImages = validatePositiveInteger("maxImages", options.maxImages ?? 10_000);
    this.ttlMs = validatePositiveInteger("ttlMs", options.ttlMs ?? DEFAULT_TTL_MS);
    this.staleLockMs = validatePositiveInteger("staleLockMs", options.staleLockMs ?? 30_000);
  }

  imageIdFor(sessionKey, occurrenceKey) {
    const sessionHash = this.#sessionHash(sessionKey);
    if (typeof occurrenceKey !== "string" || !occurrenceKey || occurrenceKey.length > 8192) {
      throw new TypeError("A bounded occurrence key is required");
    }
    return this.#withLock(() => {
      const secretPath = join(this.root, ".id-key");
      if (!existsSync(secretPath)) writeFileSync(secretPath, randomBytes(32), { flag: "wx", mode: 0o600 });
      const stat = lstatSync(secretPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== 32) throw new Error("Invalid image-store identity key");
      const secret = readFileSync(secretPath);
      return `IWU-${createHmac("sha256", secret).update(`${sessionHash}\0${occurrenceKey}`).digest("hex")}`;
    });
  }

  register(sessionKey, imageId, mimeType, bytes, historyKey) {
    const sessionHash = this.#sessionHash(sessionKey);
    this.#validateImageId(imageId);
    if (historyKey !== undefined && (typeof historyKey !== "string" || !HASH.test(historyKey))) {
      throw new TypeError("Invalid image history key");
    }
    if (typeof mimeType !== "string" || !MIME_TYPE.test(mimeType)) throw new TypeError("Unsupported image MIME type");
    if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > this.maxImageBytes) {
      throw new TypeError(`Image bytes must be a Buffer between 1 and ${this.maxImageBytes} bytes`);
    }
    return this.#withLock(() => {
      const now = Date.now();
      const sha256 = digest(bytes);
      const previous = this.#readState(sessionHash);
      const existing = previous?.images[imageId];
      const file = existing && lstatSync(this.#blobPath(sessionHash, imageId), { throwIfNoEntry: false });
      if (existing?.expiresAt > now && file?.isFile() && !file.isSymbolicLink() && file.size === existing.size) {
        if (existing.sha256 !== sha256 || existing.size !== bytes.length || existing.mimeType !== mimeType.toLowerCase()) {
          throw new Error("Image identifier collision; existing original was retained");
        }
        if (historyKey && !existing.historyKey) {
          existing.historyKey = historyKey;
          this.#writeState(previous);
        }
        return { stored: false, sha256, size: bytes.length };
      }

      if (bytes.length > this.maxBytes) throw new Error("Image exceeds the image-store capacity");
      this.#cleanupLocked(now);
      const states = this.#readAllStates();
      const current = states.get(sessionHash) ?? this.#emptyState(sessionHash);
      this.#makeRoom(states, bytes.length);
      const blobPath = this.#blobPath(sessionHash, imageId);
      const temporary = join(this.blobDir, `.${basename(blobPath)}.${randomUUID()}.tmp`);
      let wroteBlob = false;
      try {
        writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 });
        renameSync(temporary, blobPath);
        wroteBlob = true;
        current.images[imageId] = {
          sha256,
          historyKey,
          mimeType: mimeType.toLowerCase(),
          size: bytes.length,
          createdAt: now,
          expiresAt: now + this.ttlMs,
        };
        states.set(sessionHash, current);
        this.#writeState(current);
        return { stored: true, sha256, size: bytes.length };
      } catch (error) {
        try { unlinkSync(temporary); } catch {}
        if (wroteBlob && !existsSync(this.#statePath(sessionHash))) {
          try { unlinkSync(blobPath); } catch {}
        }
        throw error;
      }
    });
  }

  deliveredHistory(keys) {
    return this.#withLock(() => {
      const matches = new Map();
      const now = Date.now();
      for (const [sessionHash, state] of this.#readAllStates()) {
        for (const imageId of state.delivered) {
          const record = state.images[imageId];
          const key = record.historyKey;
          if (!key || !keys.has(key) || record.expiresAt <= now) continue;
          matches.set(key, {
            id: imageId,
            getOriginal: () => this.#withLock(() => {
              const current = this.#readState(sessionHash);
              if (current?.images[imageId]?.historyKey !== key || !current.delivered.includes(imageId)) return null;
              return this.#getFromState(current, imageId);
            }),
          });
        }
      }
      return matches;
    });
  }

  isDelivered(sessionKey, imageId) {
    const sessionHash = this.#sessionHash(sessionKey);
    this.#validateImageId(imageId);
    return this.#withLock(() => {
      const state = this.#readState(sessionHash);
      return Boolean(state?.images[imageId]?.expiresAt > Date.now() && state.delivered.includes(imageId));
    });
  }

  markDelivered(sessionKey, imageIds) {
    const sessionHash = this.#sessionHash(sessionKey);
    if (!Array.isArray(imageIds)) throw new TypeError("imageIds must be an array");
    for (const imageId of imageIds) this.#validateImageId(imageId);
    return this.#withLock(() => {
      const state = this.#readState(sessionHash);
      if (!state) return 0;
      const delivered = new Set(state.delivered);
      let added = 0;
      for (const imageId of imageIds) {
        if (state.images[imageId]?.expiresAt > Date.now() && !delivered.has(imageId)) {
          delivered.add(imageId);
          added++;
        }
      }
      if (added) {
        state.delivered = [...delivered];
        this.#writeState(state);
      }
      return added;
    });
  }

  get(sessionKey, imageId) {
    const sessionHash = this.#sessionHash(sessionKey);
    this.#validateImageId(imageId);
    return this.#withLock(() => {
      const state = this.#readState(sessionHash);
      return state ? this.#getFromState(state, imageId) : null;
    });
  }

  getById(imageId) {
    this.#validateImageId(imageId);
    return this.#withLock(() => {
      const matches = [...this.#readAllStates().values()].filter((state) => Object.hasOwn(state.images, imageId));
      if (matches.length !== 1) return null;
      return this.#getFromState(matches[0], imageId);
    });
  }

  cleanup() {
    return this.#withLock(() => this.#cleanupLocked(Date.now()));
  }

  close() {}

  #sessionHash(sessionKey) {
    if (typeof sessionKey !== "string" || !sessionKey.trim() || sessionKey.length > 4096) {
      throw new TypeError("A stable session key is required");
    }
    return digest(sessionKey);
  }

  #getFromState(state, imageId) {
    const record = state.images[imageId];
    if (!record) return null;
    const path = this.#blobPath(state.sessionHash, imageId);
    if (record.expiresAt <= Date.now()) {
      try { unlinkSync(path); } catch {}
      this.#removeImage(state, imageId);
      this.#persistOrRemoveState(state);
      return null;
    }
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== record.size || stat.size > this.maxImageBytes) {
      throw new Error("Stored image metadata does not match its file");
    }
    const bytes = readFileSync(path);
    if (digest(bytes) !== record.sha256) throw new Error("Stored image failed its integrity check");
    return { mimeType: record.mimeType, bytes };
  }

  #validateImageId(imageId) {
    if (typeof imageId !== "string" || !IMAGE_ID.test(imageId)) throw new TypeError("Invalid image identifier");
  }

  #statePath(sessionHash) {
    return join(this.stateDir, `${sessionHash}.json`);
  }

  #blobPath(sessionHash, imageId) {
    return join(this.blobDir, `${digest(`${sessionHash}\0${imageId}`)}.bin`);
  }

  #emptyState(sessionHash) {
    return { version: 1, sessionHash, images: {}, delivered: [] };
  }

  #readState(sessionHash) {
    const path = this.#statePath(sessionHash);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_STATE_BYTES) throw new Error("Invalid image-store session file");
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (value.version !== 1 || value.sessionHash !== sessionHash || !value.images || typeof value.images !== "object"
      || Array.isArray(value.images) || !Array.isArray(value.delivered)) {
      throw new Error("Invalid image-store session metadata");
    }
    for (const [imageId, record] of Object.entries(value.images)) {
      this.#validateImageId(imageId);
      if (!record || !HASH.test(record.sha256) || !MIME_TYPE.test(record.mimeType)
        || (record.historyKey !== undefined && (typeof record.historyKey !== "string" || !HASH.test(record.historyKey)))
        || !Number.isSafeInteger(record.size) || record.size < 1 || record.size > this.maxImageBytes
        || !Number.isSafeInteger(record.createdAt) || !Number.isSafeInteger(record.expiresAt)) {
        throw new Error("Invalid image-store image metadata");
      }
    }
    if (value.delivered.some((imageId) => typeof imageId !== "string" || !Object.hasOwn(value.images, imageId))) {
      throw new Error("Invalid image-store delivery metadata");
    }
    return value;
  }

  #readAllStates() {
    const states = new Map();
    for (const entry of readdirSync(this.stateDir, { withFileTypes: true })) {
      if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
      const sessionHash = entry.name.slice(0, -5);
      const state = this.#readState(sessionHash);
      if (state) states.set(sessionHash, state);
    }
    return states;
  }

  #writeState(state) {
    const target = this.#statePath(state.sessionHash);
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(state), { flag: "wx", mode: 0o600 });
      renameSync(temporary, target);
    } finally {
      try { unlinkSync(temporary); } catch {}
    }
  }

  #removeImage(state, imageId) {
    delete state.images[imageId];
    state.delivered = state.delivered.filter((entry) => entry !== imageId);
  }

  #makeRoom(states, incomingBytes) {
    const records = [];
    let total = 0;
    let count = 0;
    for (const [sessionHash, state] of states) {
      for (const [imageId, record] of Object.entries(state.images)) {
        const path = this.#blobPath(sessionHash, imageId);
        const stat = lstatSync(path, { throwIfNoEntry: false });
        if (!stat?.isFile() || stat.isSymbolicLink()) {
          this.#removeImage(state, imageId);
          continue;
        }
        total += stat.size;
        count++;
        records.push({ sessionHash, state, imageId, record, path, size: stat.size });
      }
    }
    records.sort((left, right) => left.record.createdAt - right.record.createdAt);
    const changed = new Set();
    for (const entry of records) {
      if (total + incomingBytes <= this.maxBytes && count + 1 <= this.maxImages) break;
      unlinkSync(entry.path);
      this.#removeImage(entry.state, entry.imageId);
      changed.add(entry.state);
      total -= entry.size;
      count--;
    }
    for (const state of changed) this.#persistOrRemoveState(state);
    if (total + incomingBytes > this.maxBytes || count + 1 > this.maxImages) {
      throw new Error("Image store cannot free enough capacity");
    }
  }

  #cleanupLocked(now) {
    const states = this.#readAllStates();
    const referenced = new Set();
    let removed = 0;
    let bytes = 0;
    for (const [sessionHash, state] of states) {
      let changed = false;
      for (const [imageId, record] of Object.entries(state.images)) {
        const path = this.#blobPath(sessionHash, imageId);
        const stat = lstatSync(path, { throwIfNoEntry: false });
        if (record.expiresAt <= now || !stat || !stat.isFile() || stat.isSymbolicLink() || stat.size !== record.size) {
          if (stat?.isFile() && !stat.isSymbolicLink()) unlinkSync(path);
          this.#removeImage(state, imageId);
          changed = true;
          removed++;
        } else {
          referenced.add(basename(path));
          bytes += stat.size;
        }
      }
      if (changed) this.#persistOrRemoveState(state);
    }
    for (const entry of readdirSync(this.blobDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(this.blobDir, entry.name);
      if (entry.name.endsWith(".tmp") || !referenced.has(entry.name)) {
        unlinkSync(path);
      }
    }
    return { removed, bytes };
  }

  #withLock(operation) {
    const token = randomUUID();
    let acquired = false;
    for (let attempt = 0; attempt < 300; attempt++) {
      try {
        const fd = openSync(this.lockFile, "wx", 0o600);
        try { writeFileSync(fd, token, "utf8"); } finally { closeSync(fd); }
        acquired = true;
        break;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        const stat = lstatSync(this.lockFile, { throwIfNoEntry: false });
        if (stat && Date.now() - stat.mtimeMs > this.staleLockMs) {
          try { unlinkSync(this.lockFile); } catch {}
        } else {
          sleepSync(10);
        }
      }
    }
    if (!acquired) throw new Error("Timed out waiting for image-store lock");
    try {
      return operation();
    } finally {
      try {
        if (readFileSync(this.lockFile, "utf8") === token) unlinkSync(this.lockFile);
      } catch {}
    }
  }

  #persistOrRemoveState(state) {
    if (Object.keys(state.images).length) {
      this.#writeState(state);
      return;
    }
    try { unlinkSync(this.#statePath(state.sessionHash)); } catch {}
  }
}
