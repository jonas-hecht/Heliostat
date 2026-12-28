import { Socket } from 'node:net';

/**
 * Minimal Modbus TCP client (function 0x03 "read holding registers" only).
 *
 * Written for the GoodWe WiFi/LAN dongle, which
 *  - sends unreliable MBAP length fields (we validate via the PDU byte count instead),
 *  - may fragment responses across TCP packets,
 *  - copes badly with parallel requests (we serialize everything over one connection).
 * Any error resets the connection; the next request reconnects.
 */
export class ModbusTcpClient {
  private socket: Socket | null = null;
  private connectedAt = 0;
  private connecting: Promise<Socket> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private txId = 0;
  private buffer = Buffer.alloc(0);
  private pending: {
    socket: Socket;
    txId: number;
    count: number;
    resolve: (regs: number[]) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  } | null = null;

  readonly host: string;
  readonly port: number;
  readonly unitId: number;
  private readonly opts: { connectTimeoutMs?: number; requestTimeoutMs?: number };

  constructor(host: string, port: number, unitId: number, opts: { connectTimeoutMs?: number; requestTimeoutMs?: number } = {}) {
    this.host = host;
    this.port = port;
    this.unitId = unitId;
    this.opts = opts;
  }

  /** Read `count` (≤125) holding registers starting at `address`. Requests are serialized. */
  readHolding(address: number, count: number): Promise<number[]> {
    if (count < 1 || count > 125) throw new RangeError('count must be 1..125');
    const run = () => this.doRead(address, count);
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => undefined);
    return p;
  }

  /** Closes a connection older than `maxAgeMs`; the next request opens a new one. Call it between requests. */
  retire(maxAgeMs: number): void {
    if (this.socket && !this.pending && Date.now() - this.connectedAt >= maxAgeMs) this.close();
  }

  close(): void {
    this.drop((s) => s.destroy());
  }

  private drop(end: (s: Socket) => void): void {
    this.failPending(new Error('connection closed'));
    if (this.socket) end(this.socket);
    this.socket = null;
    this.connecting = null;
    this.buffer = Buffer.alloc(0);
  }

  private async doRead(address: number, count: number): Promise<number[]> {
    const socket = await this.connect();
    this.txId = (this.txId + 1) & 0xffff;
    const txId = this.txId;
    const req = Buffer.alloc(12);
    req.writeUInt16BE(txId, 0); // transaction id
    req.writeUInt16BE(0, 2); // protocol id
    req.writeUInt16BE(6, 4); // length
    req.writeUInt8(this.unitId, 6);
    req.writeUInt8(0x03, 7);
    req.writeUInt16BE(address, 8);
    req.writeUInt16BE(count, 10);
    return new Promise<number[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = null;
        // Not a normal close: the kernel would keep retransmitting to the hanging dongle, which would keep its side open.
        this.drop((s) => s.resetAndDestroy());
        reject(new Error(`modbus read ${address}+${count} timed out`));
      }, this.opts.requestTimeoutMs ?? 4000);
      this.pending = { socket, txId, count, resolve, reject, timer };
      this.buffer = Buffer.alloc(0);
      socket.write(req);
    });
  }

  private connect(): Promise<Socket> {
    if (this.socket && !this.socket.destroyed) return Promise.resolve(this.socket);
    if (this.connecting) return this.connecting;
    this.connecting = new Promise<Socket>((resolve, reject) => {
      const s = new Socket();
      const timeout = setTimeout(() => {
        s.destroy();
        reject(new Error(`connect to ${this.host}:${this.port} timed out`));
      }, this.opts.connectTimeoutMs ?? 5000);
      s.setNoDelay(true);
      s.once('connect', () => {
        clearTimeout(timeout);
        this.socket = s;
        this.connectedAt = Date.now();
        resolve(s);
      });
      s.on('data', (chunk: Buffer) => {
        if (this.pending?.socket === s) this.onData(chunk);
      });
      s.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
        this.failPending(err, s);
      });
      s.on('close', () => {
        if (this.socket === s) this.socket = null;
        this.failPending(new Error('connection closed by inverter'), s);
      });
      s.connect(this.port, this.host);
    }).finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const p = this.pending;
    if (!p) {
      this.buffer = Buffer.alloc(0);
      return;
    }
    // MBAP header (7 bytes) + function code + byte count/exception code
    while (this.buffer.length >= 9) {
      const txId = this.buffer.readUInt16BE(0);
      const fc = this.buffer.readUInt8(7);
      if (fc === 0x83) {
        const code = this.buffer.readUInt8(8);
        this.settle(() => p.reject(new ModbusException(code)));
        return;
      }
      if (fc !== 0x03) {
        this.settle(() => p.reject(new Error(`unexpected function code 0x${fc.toString(16)}`)));
        return;
      }
      const byteCount = this.buffer.readUInt8(8);
      if (byteCount !== p.count * 2) {
        // Some other (late) response – drop it.
        this.buffer = Buffer.alloc(0);
        return;
      }
      if (this.buffer.length < 9 + byteCount) return; // wait for more fragments
      if (txId !== p.txId) {
        // Late answer to an old request: discard and keep waiting.
        this.buffer = this.buffer.subarray(9 + byteCount);
        continue;
      }
      const regs: number[] = [];
      for (let i = 0; i < p.count; i++) regs.push(this.buffer.readUInt16BE(9 + i * 2));
      this.buffer = this.buffer.subarray(9 + byteCount);
      this.settle(() => p.resolve(regs));
      return;
    }
  }

  private settle(fn: () => void): void {
    if (this.pending) clearTimeout(this.pending.timer);
    this.pending = null;
    fn();
  }

  /** Fails the pending request – only if it belongs to `socket` (late events of old sockets are ignored). */
  private failPending(err: Error, socket?: Socket): void {
    const p = this.pending;
    if (!p || (socket && p.socket !== socket)) return;
    this.settle(() => p.reject(err));
  }
}

export class ModbusException extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`modbus exception ${code}${code === 2 ? ' (illegal data address)' : ''}`);
    this.code = code;
  }
}

// ------------------------------------------------------------------ register decoding helpers

/** A view on a block of registers starting at `base`. Values equal to the "not available" sentinel yield null. */
export class RegisterBlock {
  readonly base: number;
  readonly regs: number[];
  constructor(base: number, regs: number[]) {
    this.base = base;
    this.regs = regs;
  }

  private at(addr: number): number {
    const i = addr - this.base;
    if (i < 0 || i >= this.regs.length) throw new RangeError(`register ${addr} not in block ${this.base}`);
    return this.regs[i];
  }

  u16(addr: number): number | null {
    const v = this.at(addr);
    return v === 0xffff ? null : v;
  }

  i16(addr: number): number | null {
    const v = this.at(addr);
    if (v === 0x8000 || v === 0x7fff) return null;
    return v >= 0x8000 ? v - 0x10000 : v;
  }

  u32(addr: number): number | null {
    const v = this.at(addr) * 0x10000 + this.at(addr + 1);
    return v === 0xffffffff ? null : v;
  }

  i32(addr: number): number | null {
    const u = this.at(addr) * 0x10000 + this.at(addr + 1);
    if (u === 0x80000000 || u === 0x7fffffff || u === 0xffffffff) return u === 0xffffffff ? -1 : null;
    return u >= 0x80000000 ? u - 0x100000000 : u;
  }

  u64(addr: number): number | null {
    const hi = this.at(addr) * 0x10000 + this.at(addr + 1);
    const lo = this.at(addr + 2) * 0x10000 + this.at(addr + 3);
    if (hi === 0xffffffff && lo === 0xffffffff) return null;
    return hi * 0x100000000 + lo;
  }

  f32(addr: number): number | null {
    const b = Buffer.alloc(4);
    b.writeUInt16BE(this.at(addr), 0);
    b.writeUInt16BE(this.at(addr + 1), 2);
    const v = b.readFloatBE(0);
    return Number.isFinite(v) ? v : null;
  }
}
