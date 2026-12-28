import { ModbusException, ModbusTcpClient, RegisterBlock } from './modbus.ts';

/** One reading of the GoodWe ET hybrid inverter. Sign conventions as in shared/types.ts. */
export interface InverterReading {
  ts: number;
  pvW: number;
  /** + import / - export (from the external smart meter) */
  gridW: number;
  /** + discharge / - charge */
  batteryW: number;
  batterySoc: number | null;
  /** Lifetime counters in kWh (null when not available). Used to fill gaps after connection drops. */
  counters: {
    pvKwh: number | null;
    gridImportKwh: number | null;
    gridExportKwh: number | null;
    batteryChargeKwh: number | null;
    batteryDischargeKwh: number | null;
  };
}

/**
 * The dongle silently stops answering on connections that are about 15 or 31 minutes old (measured), after which it is
 * often gone for longer. So the connection is closed properly before that, right after a reading: the dongle then has
 * the whole poll interval to free it.
 */
const MAX_CONNECTION_AGE_MS = 10 * 60_000;

export interface InverterInfo {
  model: string;
  serial: string;
  ratedPowerW: number | null;
}

/**
 * GoodWe ET / ET-20 (G2) hybrid inverter via Modbus TCP (holding registers, unit 247).
 * Registers as used by evcc's goodwe-hybrid template and the goodwe python library.
 */
export class GoodweInverter {
  private client: ModbusTcpClient;
  private extendedMeter: boolean | null = null;

  constructor(host: string, port = 502, unitId = 247) {
    this.client = new ModbusTcpClient(host, port, unitId, { connectTimeoutMs: 5000, requestTimeoutMs: 4000 });
  }

  close(): void {
    this.client.close();
  }

  async readInfo(): Promise<InverterInfo> {
    const b = new RegisterBlock(35000, await this.client.readHolding(35000, 33));
    return {
      ratedPowerW: b.u16(35001),
      serial: ascii(b, 35003, 8),
      model: ascii(b, 35011, 5),
    };
  }

  async read(): Promise<InverterReading> {
    const run = new RegisterBlock(35100, await this.client.readHolding(35100, 125));
    const meter = await this.readMeter();
    const bms = new RegisterBlock(37000, await this.client.readHolding(37000, 24));
    this.client.retire(MAX_CONNECTION_AGE_MS);

    const pvW = [35105, 35109, 35113, 35117].reduce((sum, a) => sum + Math.max(0, run.u32(a) ?? 0), 0);
    const batteryW = run.i32(35182);
    // 36025: total active power at the grid meter, positive = export
    const meterW = meter.i32(36025);
    if (batteryW === null || meterW === null) throw new Error('inverter returned invalid power values');
    const soc = bms.u16(37007);

    const tenth = (v: number | null) => (v === null ? null : v / 10);
    let gridImportKwh: number | null = null;
    let gridExportKwh: number | null = null;
    if (meter.base === 36000 && meter.regs.length >= 124) {
      const imp = meter.u64(36120);
      const exp = meter.u64(36104);
      if (imp !== null && exp !== null && (imp > 0 || exp > 0)) {
        gridImportKwh = imp / 100;
        gridExportKwh = exp / 100;
      }
    }
    if (gridImportKwh === null) {
      const imp = meter.f32(36017);
      const exp = meter.f32(36015);
      if (imp !== null && exp !== null && (imp > 0 || exp > 0)) {
        gridImportKwh = imp / 1000;
        gridExportKwh = exp / 1000;
      }
    }

    return {
      ts: Date.now(),
      pvW,
      gridW: -meterW,
      batteryW,
      batterySoc: soc !== null && soc <= 100 ? soc : null,
      counters: {
        pvKwh: tenth(run.u32(35191)),
        gridImportKwh,
        gridExportKwh,
        batteryChargeKwh: tenth(run.u32(35206)),
        batteryDischargeKwh: tenth(run.u32(35209)),
      },
    };
  }

  /** Meter block incl. the 64-bit energy registers (ET-20); falls back to the short block on older models. */
  private async readMeter(): Promise<RegisterBlock> {
    if (this.extendedMeter !== false) {
      try {
        const b = new RegisterBlock(36000, await this.client.readHolding(36000, 125));
        this.extendedMeter = true;
        return b;
      } catch (err) {
        if (!(err instanceof ModbusException)) throw err;
        this.extendedMeter = false;
      }
    }
    return new RegisterBlock(36000, await this.client.readHolding(36000, 58));
  }
}

function ascii(b: RegisterBlock, addr: number, words: number): string {
  let s = '';
  for (let i = 0; i < words; i++) {
    const r = b.regs[addr - b.base + i];
    s += String.fromCharCode(r >> 8, r & 0xff);
  }
  return s.replace(/\0/g, '').trim();
}
