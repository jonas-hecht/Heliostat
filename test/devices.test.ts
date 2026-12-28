import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModbusException, ModbusTcpClient, RegisterBlock } from '../server/devices/modbus.ts';
import { ShellyPlug } from '../server/devices/shelly.ts';
import { classify, linkProblem, parseChargeState, TeslaBleProxy } from '../server/devices/tesla.ts';
import { nullLogger, type Logger } from '../server/log.ts';
import { desiredPlugState, PlugService } from '../server/services/plugs.ts';

// ------------------------------------------------------------------ Modbus (against a local fake server)

let server: Server | null = null;
afterEach(() => {
  server?.close();
  server = null;
});

function fakeModbus(handler: (req: Buffer, sock: Socket) => void): Promise<number> {
  return new Promise((resolve) => {
    server = createServer((sock) => sock.on('data', (req: Buffer) => handler(req, sock)));
    server.listen(0, '127.0.0.1', () => resolve((server!.address() as { port: number }).port));
  });
}

function response(req: Buffer, regs: number[], opts: { badLength?: boolean } = {}): Buffer {
  const b = Buffer.alloc(9 + regs.length * 2);
  req.copy(b, 0, 0, 4); // tx id + protocol
  b.writeUInt16BE(opts.badLength ? 999 : 3 + regs.length * 2, 4);
  b.writeUInt8(req.readUInt8(6), 6);
  b.writeUInt8(3, 7);
  b.writeUInt8(regs.length * 2, 8);
  regs.forEach((r, i) => b.writeUInt16BE(r, 9 + i * 2));
  return b;
}

describe('ModbusTcpClient', () => {
  it('reads registers, tolerating wrong MBAP length and fragmentation', async () => {
    const port = await fakeModbus((req, sock) => {
      const count = req.readUInt16BE(10);
      const res = response(req, Array.from({ length: count }, (_, i) => i + 1), { badLength: true });
      sock.write(res.subarray(0, 5));
      setTimeout(() => sock.write(res.subarray(5)), 20);
    });
    const c = new ModbusTcpClient('127.0.0.1', port, 247);
    expect(await c.readHolding(100, 4)).toEqual([1, 2, 3, 4]);
    // serialized concurrent requests
    const [a, b] = await Promise.all([c.readHolding(1, 2), c.readHolding(2, 3)]);
    expect(a).toEqual([1, 2]);
    expect(b).toEqual([1, 2, 3]);
    c.close();
  });

  it('reports modbus exceptions', async () => {
    const port = await fakeModbus((req, sock) => {
      const b = Buffer.alloc(9);
      req.copy(b, 0, 0, 4);
      b.writeUInt16BE(3, 4);
      b.writeUInt8(247, 6);
      b.writeUInt8(0x83, 7);
      b.writeUInt8(2, 8);
      sock.write(b);
    });
    const c = new ModbusTcpClient('127.0.0.1', port, 247);
    await expect(c.readHolding(36000, 125)).rejects.toBeInstanceOf(ModbusException);
    c.close();
  });

  it('times out and recovers on the next request', async () => {
    let n = 0;
    const port = await fakeModbus((req, sock) => {
      if (n++ === 0) return; // swallow first request
      sock.write(response(req, [42]));
    });
    const c = new ModbusTcpClient('127.0.0.1', port, 247, { requestTimeoutMs: 200 });
    await expect(c.readHolding(1, 1)).rejects.toThrow(/timed out/);
    expect(await c.readHolding(1, 1)).toEqual([42]);
    c.close();
  });

  it('resets the connection after a timeout instead of leaving it half-open', async () => {
    let ended: Promise<string> | undefined;
    const port = await fakeModbus((_req, sock) => {
      ended = new Promise((resolve) => {
        sock.on('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? 'error'));
        sock.on('end', () => resolve('FIN'));
      });
    });
    const c = new ModbusTcpClient('127.0.0.1', port, 247, { requestTimeoutMs: 100 });
    await expect(c.readHolding(1, 1)).rejects.toThrow(/timed out/);
    expect(await ended).toBe('ECONNRESET');
  });

  it('reuses its connection until it is retired', async () => {
    const socks = new Set<Socket>();
    const port = await fakeModbus((req, sock) => {
      socks.add(sock);
      sock.write(response(req, [42]));
    });
    const c = new ModbusTcpClient('127.0.0.1', port, 247);
    await c.readHolding(1, 1);
    c.retire(60_000);
    await c.readHolding(1, 1);
    expect(socks.size).toBe(1);
    c.retire(0);
    expect(await c.readHolding(1, 1)).toEqual([42]);
    expect(socks.size).toBe(2);
    c.close();
  });

  it('fails fast when nothing listens', async () => {
    const c = new ModbusTcpClient('127.0.0.1', 1, 247, { connectTimeoutMs: 500 });
    await expect(c.readHolding(1, 1)).rejects.toThrow();
  });
});

describe('RegisterBlock', () => {
  it('decodes signed/unsigned values and sentinels', () => {
    const b = new RegisterBlock(10, [0xffff, 0xfffe, 0xffff, 0xfa24, 0x0000, 0x0001, 0xffff, 0xffff, 0xffff, 0xffff, 0, 0, 0, 0x2328]);
    expect(b.u16(10)).toBeNull();
    expect(b.i16(11)).toBe(-2);
    expect(b.i32(12)).toBe(-1500); // 0xfffffa24
    expect(b.u32(14)).toBe(1);
    expect(b.u64(16)).toBeNull();
    expect(b.u64(20)).toBe(9000);
  });
});

// ------------------------------------------------------------------ Tesla proxy

describe('Tesla BLE proxy client', () => {
  it('parses charge_state incl. the 2-phase quirk', () => {
    const cs = parseChargeState({
      timestamp: 1797512643,
      charging_state: 'Charging',
      battery_level: 61,
      usable_battery_level: 60,
      charge_limit_soc: 80,
      charge_amps: 10,
      charger_actual_current: 10,
      charger_voltage: 231,
      charger_phases: 2,
      charge_energy_added: 6.48,
      charge_port_latch: 'Engaged',
    });
    expect(cs).toMatchObject({ charging: true, pluggedIn: true, soc: 60, phases: 3, powerW: 6930, requestedAmps: 10 });
  });

  it('treats Disconnected as unplugged and Complete as plugged', () => {
    expect(parseChargeState({ charging_state: 'Disconnected' }).pluggedIn).toBe(false);
    // real Model 3 data without a cable: the latch is "Engaged" nevertheless
    expect(
      parseChargeState({ charging_state: 'Disconnected', charge_port_door_open: false, charge_port_latch: 'Engaged', conn_charge_cable: '<nil>' }).pluggedIn,
    ).toBe(false);
    expect(parseChargeState({ charging_state: 'Complete', charge_port_latch: 'Engaged' })).toMatchObject({ pluggedIn: true, charging: false });
  });

  it('goes by the cable when the charging state is unknown', () => {
    expect(parseChargeState({ charging_state: 'Unknown', charge_port_latch: 'Engaged', conn_charge_cable: '<nil>' }).pluggedIn).toBe(false);
    expect(parseChargeState({ charging_state: 'Unknown', charge_port_latch: 'Engaged', conn_charge_cable: 'IEC' }).pluggedIn).toBe(true);
  });

  it('classifies proxy errors', () => {
    expect(classify('vehicle is sleeping')).toBe('asleep');
    expect(classify('Vehicle is not in range: ble: failed to scan for X: context deadline exceeded')).toBe('unreachable');
    expect(classify('failed to perform handshake with vehicle (B): x')).toBe('unreachable');
    expect(classify('failed to set charge limit to 80 %: unauthorized')).toBe('command');
  });

  it('tells "not in range" from other BLE problems', () => {
    expect(linkProblem('Vehicle is not in range: ble: failed to scan for X: context deadline exceeded')).toBe('out-of-range');
    expect(linkProblem('failed to get body controller state: context deadline exceeded')).toBe('out-of-range');
    expect(linkProblem('failed to connect to vehicle (A): the vehicle is already connected to the maximum number of BLE devices')).toBe('refused');
    expect(linkProblem("failed to connect to vehicle (A): ble: failed to scan for X: skt: can't read hci socket: broken pipe")).toBe('failed');
    expect(linkProblem('failed to perform handshake with vehicle (B): context deadline exceeded')).toBe('failed');
  });

  it('reads body_controller_state (snake_case JSON) and maps HTTP 503 errors', async () => {
    const fetchFn = (async (url: string) => {
      if (url.endsWith('/body_controller_state')) {
        return new Response(
          JSON.stringify({
            response: {
              result: true,
              response: {
                closure_statuses: { charge_port: 'CLOSURESTATE_OPEN' },
                user_presence: 'VEHICLE_USER_PRESENCE_NOT_PRESENT',
                vehicle_lock_state: 'VEHICLELOCKSTATE_LOCKED',
                vehicle_sleep_status: 'VEHICLE_SLEEP_STATUS_ASLEEP',
              },
            },
          }),
        );
      }
      return new Response(JSON.stringify({ response: { result: false, reason: 'vehicle is sleeping' } }), { status: 503 });
    }) as typeof fetch;
    const p = new TeslaBleProxy('http://proxy:8080/', 'VIN', { fetchFn });
    expect(await p.bodyControllerState()).toEqual({ sleep: 'asleep', chargePort: 'open', userPresent: false, locked: true });
    await expect(p.chargeState()).rejects.toMatchObject({ kind: 'asleep' });
  });

  it('sends commands with wait=true and the right body', async () => {
    const seen: { url: string; body: string }[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      seen.push({ url, body: String(init?.body) });
      return new Response(JSON.stringify({ response: { result: true, reason: 'ok' } }));
    }) as typeof fetch;
    await new TeslaBleProxy('http://proxy', 'VIN', { fetchFn }).setChargingAmps(9.6);
    expect(seen[0]).toEqual({ url: 'http://proxy/api/1/vehicles/VIN/command/set_charging_amps?wait=true', body: '{"charging_amps":10}' });
  });
});

// ------------------------------------------------------------------ Shelly

describe('ShellyPlug', () => {
  const fake = (routes: Record<string, unknown>) =>
    (async (url: string) => {
      const path = new URL(url).pathname + new URL(url).search;
      if (!(path in routes)) return new Response('not found', { status: 404 });
      return new Response(JSON.stringify(routes[path]));
    }) as typeof fetch;

  it('uses the RPC API on Gen3 (Plug M)', async () => {
    const plug = new ShellyPlug('10.0.0.5', {
      fetchFn: fake({
        '/shelly': { gen: 3, auth_en: false },
        '/rpc/Switch.GetStatus?id=0': { output: true, apower: 2001.5, aenergy: { total: 12345 } },
        '/rpc/Switch.Set?id=0&on=false': { was_on: true },
      }),
    });
    expect(await plug.read()).toEqual({ on: true, powerW: 2001.5, energyKwh: 12.345 });
    await plug.set(false);
  });

  it('falls back to the Gen1 API', async () => {
    const plug = new ShellyPlug('http://10.0.0.6/', {
      fetchFn: fake({
        '/shelly': { type: 'SHPLG-S', auth: false },
        '/status': { relays: [{ ison: false }], meters: [{ power: 0, total: 60000 }] },
      }),
    });
    expect(await plug.read()).toEqual({ on: false, powerW: 0, energyKwh: 1 });
  });

  it('reports unreachable plugs', async () => {
    const plug = new ShellyPlug('10.0.0.7', { fetchFn: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch });
    await expect(plug.read()).rejects.toThrow(/not reachable/);
  });
});

describe('desiredPlugState', () => {
  const plug = { id: 'p', name: 'Heater', host: 'x', enabled: true, minBatterySoc: 50 };
  it('is always on with threshold 0', () => {
    expect(desiredPlugState({ ...plug, minBatterySoc: 0 }, null, false).on).toBe(true);
  });
  it('switches by SoC with hysteresis', () => {
    expect(desiredPlugState(plug, 49, true).on).toBe(false);
    expect(desiredPlugState(plug, 50, false).on).toBe(false); // needs 53 to switch on again
    expect(desiredPlugState(plug, 53, false).on).toBe(true);
    expect(desiredPlugState(plug, 50, true).on).toBe(true);
  });
  it('keeps the state when the SoC is unknown', () => {
    expect(desiredPlugState(plug, null, true).on).toBe(true);
    expect(desiredPlugState(plug, null, null).on).toBeNull();
  });
});

describe('PlugService', () => {
  it('logs the home battery SoC and threshold when it switches a (fake) plug', async () => {
    const lines: string[] = [];
    const log: Logger = { ...nullLogger, info: (m: string) => void lines.push(m) };
    let on = true;
    const svc = new PlugService({
      log,
      batterySoc: () => 41.4,
      onChange: () => {},
      factory: () => ({
        read: async () => ({ on, powerW: on ? 2000 : 0, energyKwh: 1 }),
        set: async (v: boolean) => void (on = v),
      }),
    });
    svc.start([{ id: 'rod', name: 'Heating rod', host: 'fake', enabled: true, minBatterySoc: 50 }]);
    await vi.waitFor(() => expect(on).toBe(false));
    svc.stop();
    expect(lines).toContain('Heating rod: switched off (home battery 41%, allowed from 50%)');
  });
});

